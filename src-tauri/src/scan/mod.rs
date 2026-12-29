//! Scanning engine: background execution, progress streaming, cancellation,
//! and the individual scan types.

pub mod apps;
pub mod category;
pub mod collect;
pub mod duplicates;
pub mod junk;
pub mod large_files;
pub mod overview;
pub mod smart;
pub mod trash;
pub mod tree;
pub mod walker;

#[cfg(test)]
mod e2e;

use std::collections::HashMap;
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::error::{AppError, AppResult, ErrorCode};
use crate::platform::fsread;
use crate::scan::category::{FileKind, kind_for_name};
use walker::{Progress, ProgressSnapshot, ScanControl};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanKind {
    Overview,
    Analyzer,
    LargeFiles,
    Duplicates,
    Junk,
    Apps,
    Trash,
    Smart,
}

impl ScanKind {
    pub fn title(self) -> &'static str {
        match self {
            ScanKind::Overview => "Storage overview",
            ScanKind::Analyzer => "Storage analysis",
            ScanKind::LargeFiles => "Large files",
            ScanKind::Duplicates => "Duplicates",
            ScanKind::Junk => "Junk files",
            ScanKind::Apps => "Applications",
            ScanKind::Trash => "Trash",
            ScanKind::Smart => "Smart Cleanup",
        }
    }
}

/// Events streamed to the frontend while a scan runs.
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ScanEvent<T: Serialize + Clone> {
    Started { scan_id: u64, kind: ScanKind },
    Progress { scan_id: u64, elapsed_ms: u64, progress: ProgressSnapshot },
    Completed { scan_id: u64, elapsed_ms: u64, result: T },
    Failed { scan_id: u64, error: AppError },
    Cancelled { scan_id: u64 },
}

struct ActiveScan {
    kind: ScanKind,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct ScanManager {
    next_id: AtomicU64,
    active: Mutex<HashMap<u64, ActiveScan>>,
}

const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);

impl ScanManager {
    /// Run `job` on a background thread, streaming progress through `channel`.
    /// Starting a scan cancels any running scan of the same kind.
    pub fn start<T, F>(self: &Arc<Self>, kind: ScanKind, channel: Channel<ScanEvent<T>>, job: F) -> AppResult<u64>
    where
        T: Serialize + Clone + Send + 'static,
        F: FnOnce(&ScanControl, u64) -> AppResult<T> + Send + 'static,
    {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut active) = self.active.lock() {
            for scan in active.values() {
                if scan.kind == kind {
                    scan.cancel.store(true, Ordering::Relaxed);
                }
            }
            active.insert(id, ActiveScan { kind, cancel: cancel.clone() });
        }
        let _ = channel.send(ScanEvent::Started { scan_id: id, kind });

        let manager = Arc::clone(self);
        std::thread::Builder::new()
            .name(format!("kleener-scan-{id}"))
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let started = Instant::now();
                let progress = Arc::new(Progress::default());
                let control = ScanControl::new(cancel.clone(), progress.clone());

                let reporter_stop = Arc::new(AtomicBool::new(false));
                let reporter = {
                    let stop = reporter_stop.clone();
                    let channel = channel.clone();
                    let progress = progress.clone();
                    std::thread::spawn(move || {
                        while !stop.load(Ordering::Relaxed) {
                            std::thread::park_timeout(PROGRESS_INTERVAL);
                            if stop.load(Ordering::Relaxed) {
                                break;
                            }
                            let event = ScanEvent::<T>::Progress {
                                scan_id: id,
                                elapsed_ms: started.elapsed().as_millis() as u64,
                                progress: progress.snapshot(),
                            };
                            if channel.send(event).is_err() {
                                break;
                            }
                        }
                    })
                };

                let outcome = panic::catch_unwind(AssertUnwindSafe(|| job(&control, id)));
                reporter_stop.store(true, Ordering::Relaxed);
                reporter.thread().unpark();
                let _ = reporter.join();

                let cancelled = cancel.load(Ordering::Relaxed);
                let event = match outcome {
                    _ if cancelled => ScanEvent::Cancelled { scan_id: id },
                    Ok(Ok(result)) => {
                        ScanEvent::Completed { scan_id: id, elapsed_ms: started.elapsed().as_millis() as u64, result }
                    }
                    Ok(Err(err)) if err.code == ErrorCode::Cancelled => ScanEvent::Cancelled { scan_id: id },
                    Ok(Err(error)) => ScanEvent::Failed { scan_id: id, error },
                    Err(_) => ScanEvent::Failed {
                        scan_id: id,
                        error: AppError::internal("The scan stopped unexpectedly. Please try again."),
                    },
                };
                let _ = channel.send(event);
                if let Ok(mut active) = manager.active.lock() {
                    active.remove(&id);
                }
            })
            .map_err(|e| AppError::internal(format!("Could not start the scan: {e}")))?;
        Ok(id)
    }

    pub fn cancel(&self, id: u64) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|active| active.get(&id).map(|s| s.cancel.store(true, Ordering::Relaxed)))
            .is_some()
    }

    pub fn running(&self) -> Vec<(u64, ScanKind)> {
        self.active.lock().map(|a| a.iter().map(|(id, s)| (*id, s.kind)).collect()).unwrap_or_default()
    }
}

/// A file or package as presented in result lists.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileItem {
    pub path: String,
    pub name: String,
    /// Allocated bytes — what removing the item frees.
    pub size: u64,
    pub logical_size: u64,
    /// Modification time in milliseconds since the Unix epoch.
    pub modified: i64,
    pub kind: FileKind,
    pub is_dir: bool,
    /// Inside iCloud Drive or a File Provider (Dropbox, OneDrive…).
    pub cloud: bool,
    /// Why the item can't be removed, if it is protected.
    pub protected_reason: Option<String>,
    /// A reason to be careful (e.g. it belongs to a tool's data folder).
    pub warning: Option<String>,
}

impl FileItem {
    pub fn from_path(path: &Path, size: u64, logical: u64, mtime_secs: i64, is_dir: bool, kind: Option<FileKind>) -> Self {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let kind = kind.unwrap_or_else(|| kind_for_name(&name));
        Self {
            path: path.to_string_lossy().into_owned(),
            cloud: is_cloud_path(path),
            name,
            size,
            logical_size: logical,
            modified: mtime_secs.saturating_mul(1000),
            kind,
            is_dir,
            protected_reason: None,
            warning: managed_location_warning(path),
        }
    }
}

/// Folders whose contents are managed by development tools; individual files
/// inside them are never suggested as duplicates.
const MANAGED_DIR_NAMES: &[&str] = &[
    "node_modules", "bower_components", "jspm_packages", "site-packages", "dist-packages", "__pycache__", "venv",
    "Pods", "Carthage", "DerivedData", "anaconda3", "miniconda3", "miniforge3",
];

pub fn is_managed_dir_name(name: &str) -> bool {
    MANAGED_DIR_NAMES.contains(&name)
}

/// A folder under version control (a Git working copy).
pub fn is_repository(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join(".git")).is_ok()
}

/// A folder a tool marked as a cache (Cache Directory Tagging Standard,
/// e.g. Cargo's `target`).
pub fn is_tagged_cache(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join("CACHEDIR.TAG")).is_ok()
}

/// A project or cache folder whose files belong to a tool.
pub fn is_managed_dir(dir: &Path) -> bool {
    is_repository(dir) || is_tagged_cache(dir)
}

/// Explains why removing an item could break a tool or project: it is inside
/// a hidden (tool) folder or a dependency folder. `None` for ordinary files.
pub fn managed_location_warning(path: &Path) -> Option<String> {
    let names: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    let parents = &names[..names.len().saturating_sub(1)];
    if let Some(dir) = parents.iter().find(|n| is_managed_dir_name(n)) {
        return Some(format!("Inside “{dir}”, which a development tool manages. Removing it may break that project."));
    }
    if let Some(dir) = parents.iter().find(|n| n.starts_with('.')) {
        return Some(format!("Inside the hidden folder “{dir}”, which belongs to an app or tool. Removing it may break that tool."));
    }
    // Project folders under version control (not the top-level folders).
    for ancestor in path.ancestors().skip(1) {
        if ancestor.components().count() <= 3 {
            break;
        }
        let name = || ancestor.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if is_tagged_cache(ancestor) {
            return Some(format!("Inside “{}”, a cache folder created by a development tool. The tool rebuilds it when needed.", name()));
        }
        if is_repository(ancestor) {
            return Some(format!("Part of the project “{}”, which is managed by Git. Removing it changes that project.", name()));
        }
    }
    None
}

/// Whether a path lies in iCloud Drive or a File Provider domain.
pub fn is_cloud_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.contains("/Library/Mobile Documents/") || s.contains("/Library/CloudStorage/")
}

/// Canonicalise user-supplied scan roots and drop roots nested in others.
pub fn resolve_roots(raw: &[String], fallback: &Path) -> AppResult<Vec<PathBuf>> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let inputs: Vec<PathBuf> = if raw.is_empty() {
        vec![fallback.to_path_buf()]
    } else {
        raw.iter().map(PathBuf::from).collect()
    };
    for input in inputs {
        if !input.is_absolute() {
            return Err(AppError::invalid(format!("“{}” is not an absolute path.", input.display())));
        }
        let canonical = std::fs::canonicalize(&input).map_err(|e| AppError::from_io(&e, &input))?;
        let meta = fsread::stat_nofollow(&canonical).map_err(|e| AppError::from_io(&e, &canonical))?;
        if meta.kind != fsread::EntryKind::Dir {
            return Err(AppError::invalid(format!("“{}” is not a folder.", canonical.display())).with_path(&canonical));
        }
        roots.push(canonical);
    }
    roots.sort();
    roots.dedup();
    let mut kept: Vec<PathBuf> = Vec::new();
    for root in roots {
        if !kept.iter().any(|k| root.starts_with(k)) {
            kept.push(root);
        }
    }
    Ok(kept)
}

/// Items keyed by path.
pub type PathItems<T> = Vec<(PathBuf, T)>;

/// Sort paths and drop any that lie inside another path in the set.
/// Returns `(kept, nested)`.
pub fn drop_nested<T>(mut items: PathItems<T>) -> (PathItems<T>, PathItems<T>) {
    items.sort_by(|a, b| a.0.cmp(&b.0));
    let mut kept: Vec<(PathBuf, T)> = Vec::with_capacity(items.len());
    let mut nested = Vec::new();
    for item in items {
        if kept.last().is_some_and(|(k, _)| item.0.starts_with(k)) {
            nested.push(item);
        } else {
            kept.push(item);
        }
    }
    (kept, nested)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_and_dependency_folders_are_flagged() {
        assert!(managed_location_warning(Path::new("/Users/a/proj/node_modules/x/lib.js")).is_some());
        assert!(managed_location_warning(Path::new("/Users/a/proj/.venv/lib/python3.13/site-packages/a.so")).is_some());
        assert!(managed_location_warning(Path::new("/Users/a/.ollama/models/blob")).is_some());
        assert!(managed_location_warning(Path::new("/Users/a/Documents/report.pdf")).is_none());
        assert!(managed_location_warning(Path::new("/Users/a/Documents/.notes.txt")).is_none());

        let dir = tempfile::Builder::new().prefix("kleener-test").tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("proj/.git")).unwrap();
        std::fs::create_dir_all(root.join("rust/target")).unwrap();
        std::fs::write(root.join("rust/target/CACHEDIR.TAG"), b"Signature: 8a477f597d28d172789f06886806bc55").unwrap();
        assert!(managed_location_warning(&root.join("rust/target/debug/lib.a")).unwrap().contains("cache folder"));
        std::fs::create_dir_all(root.join("proj/src")).unwrap();
        let warning = managed_location_warning(&root.join("proj/src/big.bin")).unwrap();
        assert!(warning.contains("“proj”"), "{warning}");
        assert!(managed_location_warning(&root.join("other/big.bin")).is_none());
    }

    #[test]
    fn nested_paths_are_collapsed() {
        let items = vec![
            (PathBuf::from("/a/b/c"), 1),
            (PathBuf::from("/a/b"), 2),
            (PathBuf::from("/a/bc"), 3),
            (PathBuf::from("/x"), 4),
        ];
        let (kept, nested) = drop_nested(items);
        let kept: Vec<_> = kept.into_iter().map(|(p, _)| p).collect();
        assert_eq!(kept, vec![PathBuf::from("/a/b"), PathBuf::from("/a/bc"), PathBuf::from("/x")]);
        assert_eq!(nested.len(), 1);
    }
}
