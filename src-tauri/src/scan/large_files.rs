//! Large File Finder.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::context::Env;
use crate::error::AppResult;
use crate::registry::ItemSource;
use crate::safety::{self, Action};
use crate::scan::collect::{Collectors, LargeFileCollector};
use crate::scan::overview::walk_roots;
use crate::scan::walker::{IssueSummary, ScanControl};
use crate::scan::{FileItem, resolve_roots};
use crate::store::MB;

/// Upper bound on listed items; the total still counts every qualifying file.
pub const MAX_LARGE_FILES: usize = 5000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFilesRequest {
    #[serde(default)]
    pub roots: Vec<String>,
    pub min_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFilesResult {
    pub roots: Vec<String>,
    pub min_size: u64,
    pub items: Vec<FileItem>,
    /// Every qualifying file, including any beyond the listing limit.
    pub qualifying: u64,
    pub qualifying_bytes: u64,
    pub truncated: bool,
    pub scanned_files: u64,
    pub issues: IssueSummary,
}

pub fn root_for<'a>(roots: &'a [PathBuf], path: &Path) -> Option<&'a PathBuf> {
    roots.iter().filter(|r| path.starts_with(r)).max_by_key(|r| r.components().count())
}

/// Annotate items with protection status and register removable ones.
pub fn register_items(env: &Env, source: ItemSource, roots: &[PathBuf], items: &mut [FileItem]) {
    for item in items.iter_mut() {
        let path = PathBuf::from(&item.path);
        item.protected_reason = safety::evaluate(&env.safety, &path, Action::MoveToTrash).err();
        if item.protected_reason.is_none() {
            let root = root_for(roots, &path).cloned().unwrap_or_else(|| path.parent().unwrap_or(&path).to_path_buf());
            if !env.registry.insert_stat(source, &path, &root, item.size) {
                item.protected_reason = Some("This item could not be verified. Scan again.".into());
            }
        }
    }
}

pub fn run(env: &Env, control: &ScanControl, request: LargeFilesRequest) -> AppResult<LargeFilesResult> {
    env.registry.clear(ItemSource::LargeFiles);
    let settings = env.store.settings();
    let min_size = request.min_size.unwrap_or(settings.large_file_min_bytes).max(MB);
    let raw_roots = if request.roots.is_empty() { settings.scan_locations.clone() } else { request.roots };
    let roots = resolve_roots(&raw_roots, &env.home)?;

    control.progress.set_phase("Looking for large files");
    let mut collectors = Collectors::new(&env.locations);
    collectors.large = Some(LargeFileCollector::new(min_size, settings.skip_hidden_files, MAX_LARGE_FILES));
    walk_roots(env, control, &collectors, &roots)?;
    control.check_cancelled()?;

    control.progress.set_phase("Preparing results");
    let large = collectors.large.take().expect("collector");
    let qualifying = large.qualifying.load(std::sync::atomic::Ordering::Relaxed);
    let qualifying_bytes = large.qualifying_bytes.load(std::sync::atomic::Ordering::Relaxed);
    let (mut items, truncated) = large.into_items();
    register_items(env, ItemSource::LargeFiles, &roots, &mut items);

    Ok(LargeFilesResult {
        roots: roots.iter().map(|r| r.to_string_lossy().into_owned()).collect(),
        min_size,
        items,
        qualifying,
        qualifying_bytes,
        truncated,
        scanned_files: control.progress.files.load(std::sync::atomic::Ordering::Relaxed),
        issues: control.issues(),
    })
}
