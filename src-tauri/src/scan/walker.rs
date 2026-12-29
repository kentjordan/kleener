//! Parallel, symlink-safe directory traversal shared by every scan.
//!
//! Guarantees:
//! * Symbolic links are never followed (they are counted as tiny files).
//! * Mount points and automount triggers are not crossed, so a scan never
//!   wanders onto another volume or a network share.
//! * Hard links are counted once, so totals match `du`.
//! * Sizes are *allocated* bytes — what deleting the item would actually free.
//! * Unreadable directories are recorded (with the reason) instead of aborting.
//! * Cancellation is checked before every directory.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult, ErrorCode};
use crate::platform::fsread::{self, EntryKind, RawEntry};

/// Live counters for one scan, read by the progress reporter thread.
#[derive(Default)]
pub struct Progress {
    pub files: AtomicU64,
    pub dirs: AtomicU64,
    pub bytes: AtomicU64,
    pub errors: AtomicU64,
    /// Determinate progress (e.g. bytes hashed / bytes to hash).
    pub done: AtomicU64,
    pub total: AtomicU64,
    phase: Mutex<String>,
    current: Mutex<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressSnapshot {
    pub phase: String,
    pub files: u64,
    pub dirs: u64,
    pub bytes: u64,
    pub errors: u64,
    pub done: u64,
    pub total: u64,
    pub current_path: String,
}

impl Progress {
    pub fn set_phase(&self, phase: &str) {
        if let Ok(mut p) = self.phase.lock() {
            p.clear();
            p.push_str(phase);
        }
    }

    /// Record the directory being processed. Uses `try_lock` so worker
    /// threads never wait on the reporter.
    pub fn set_current(&self, path: &Path) {
        if let Ok(mut c) = self.current.try_lock() {
            c.clear();
            c.push_str(&path.to_string_lossy());
        }
    }

    pub fn set_determinate(&self, done: u64, total: u64) {
        self.total.store(total, Ordering::Relaxed);
        self.done.store(done, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> ProgressSnapshot {
        ProgressSnapshot {
            phase: self.phase.lock().map(|p| p.clone()).unwrap_or_default(),
            files: self.files.load(Ordering::Relaxed),
            dirs: self.dirs.load(Ordering::Relaxed),
            bytes: self.bytes.load(Ordering::Relaxed),
            errors: self.errors.load(Ordering::Relaxed),
            done: self.done.load(Ordering::Relaxed),
            total: self.total.load(Ordering::Relaxed),
            current_path: self.current.lock().map(|c| c.clone()).unwrap_or_default(),
        }
    }
}

/// A location the scan could not read, with a user-facing explanation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanIssue {
    pub path: String,
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IssueSummary {
    /// Locations blocked by macOS privacy protection (fixable with Full Disk Access).
    pub privacy_blocked: u64,
    /// Locations blocked by Unix permissions (owned by another user / root).
    pub permission_denied: u64,
    pub other: u64,
    /// A bounded sample of affected paths.
    pub samples: Vec<ScanIssue>,
}

impl IssueSummary {
    pub fn total(&self) -> u64 {
        self.privacy_blocked + self.permission_denied + self.other
    }
}

const MAX_ISSUE_SAMPLES: usize = 40;

/// Cancellation, progress and issue log shared by everything a scan does.
pub struct ScanControl {
    pub cancel: Arc<AtomicBool>,
    pub progress: Arc<Progress>,
    issues: Mutex<IssueSummary>,
}

impl ScanControl {
    pub fn new(cancel: Arc<AtomicBool>, progress: Arc<Progress>) -> Self {
        Self { cancel, progress, issues: Mutex::new(IssueSummary::default()) }
    }

    /// A standalone control for one-off measurements (never cancelled).
    pub fn detached() -> Self {
        Self::new(Arc::new(AtomicBool::new(false)), Arc::new(Progress::default()))
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    pub fn check_cancelled(&self) -> AppResult<()> {
        if self.is_cancelled() { Err(AppError::cancelled()) } else { Ok(()) }
    }

    pub fn record_issue(&self, path: &Path, err: &io::Error) {
        self.progress.errors.fetch_add(1, Ordering::Relaxed);
        let app_err = AppError::from_io(err, path);
        if let Ok(mut issues) = self.issues.lock() {
            match app_err.code {
                ErrorCode::NotPermitted => issues.privacy_blocked += 1,
                ErrorCode::PermissionDenied => issues.permission_denied += 1,
                _ => issues.other += 1,
            }
            if issues.samples.len() < MAX_ISSUE_SAMPLES {
                issues.samples.push(ScanIssue {
                    path: path.to_string_lossy().into_owned(),
                    code: app_err.code,
                    message: app_err.message,
                });
            }
        }
    }

    pub fn issues(&self) -> IssueSummary {
        self.issues.lock().map(|i| i.clone()).unwrap_or_default()
    }
}

/// Flags describing why a directory node is incomplete.
pub mod node_flags {
    /// The directory itself could not be read.
    pub const DENIED: u8 = 1;
    /// A mount point (another volume) that was not crossed.
    pub const MOUNT: u8 = 2;
    /// Excluded by the user's settings.
    pub const EXCLUDED: u8 = 4;
    /// Some entries below this directory could not be read.
    pub const PARTIAL: u8 = 8;
    /// Skipped by the scan (e.g. a package measured as a whole).
    pub const SKIPPED: u8 = 16;
}

/// Kind of a [`FileLeaf`].
pub mod leaf_kind {
    pub const FILE: u8 = 0;
    pub const SYMLINK: u8 = 1;
    pub const OTHER: u8 = 2;
}

/// A file kept individually in the analyzer tree.
#[derive(Debug)]
pub struct FileLeaf {
    pub name: Box<str>,
    pub ino: u64,
    pub mtime: i64,
    pub size: u64,
    pub kind: u8,
}

/// A directory with aggregated totals. Children are only retained when the
/// walk builds a tree; otherwise only the totals are kept, so memory stays flat.
#[derive(Debug)]
pub struct DirNode {
    pub name: Box<str>,
    pub dev: u32,
    pub ino: u64,
    pub mtime: i64,
    /// Allocated bytes of everything below this directory.
    pub size: u64,
    pub file_count: u64,
    pub dir_count: u64,
    pub flags: u8,
    pub dirs: Vec<DirNode>,
    pub files: Vec<FileLeaf>,
    /// Files smaller than the grouping threshold, aggregated.
    pub small_count: u32,
    pub small_size: u64,
}

impl DirNode {
    fn new(name: Box<str>, dev: u64, ino: u64, mtime: i64) -> Self {
        Self {
            name,
            dev: dev as u32,
            ino,
            mtime,
            size: 0,
            file_count: 0,
            dir_count: 0,
            flags: 0,
            dirs: Vec::new(),
            files: Vec::new(),
            small_count: 0,
            small_size: 0,
        }
    }

    fn from_entry(entry: &RawEntry) -> Self {
        Self::new(entry.name_lossy().into(), entry.dev, entry.ino, entry.mtime)
    }

    fn stub(entry: &RawEntry, flags: u8) -> Self {
        let mut node = Self::from_entry(entry);
        node.flags = flags;
        node
    }

    pub fn is_incomplete(&self) -> bool {
        self.flags & (node_flags::DENIED | node_flags::PARTIAL) != 0
    }
}

/// Per-scan hooks. `Ctx` is computed per directory and inherited by its
/// children, so classification work happens once per directory, not per file.
pub trait Visitor: Sync {
    type Ctx: Send + Sync;

    /// Decide whether to descend into a subdirectory. Returning `None` skips it.
    fn enter_dir(&self, path: &Path, entry: &RawEntry, parent: &Self::Ctx) -> Option<Self::Ctx>;

    /// Called for every non-directory entry. `counted_size` is the allocated
    /// size, or 0 for additional hard links to an already-counted file.
    fn visit_file(&self, dir: &Path, ctx: &Self::Ctx, entry: &RawEntry, counted_size: u64);

    /// Called after a directory and everything below it has been processed.
    fn leave_dir(&self, _path: &Path, _ctx: &Self::Ctx, _node: &DirNode) {}
}

/// Visitor that only aggregates sizes.
pub struct SizeOnly;

impl Visitor for SizeOnly {
    type Ctx = ();
    fn enter_dir(&self, _: &Path, _: &RawEntry, _: &()) -> Option<()> {
        Some(())
    }
    fn visit_file(&self, _: &Path, _: &(), _: &RawEntry, _: u64) {}
}

#[derive(Debug, Clone, Default)]
pub struct WalkOptions {
    /// Directories to skip entirely (canonical paths).
    pub excluded: HashSet<PathBuf>,
    /// Retain an in-memory tree; files smaller than the threshold are grouped.
    pub tree: Option<TreeOptions>,
}

#[derive(Debug, Clone, Copy)]
pub struct TreeOptions {
    pub group_below: u64,
}

pub struct Walker<'a, V: Visitor> {
    opts: &'a WalkOptions,
    visitor: &'a V,
    control: &'a ScanControl,
    hard_links: Mutex<HashSet<(u64, u64)>>,
}

impl<'a, V: Visitor> Walker<'a, V> {
    pub fn new(opts: &'a WalkOptions, visitor: &'a V, control: &'a ScanControl) -> Self {
        Self { opts, visitor, control, hard_links: Mutex::new(HashSet::new()) }
    }

    /// Walk the directory at `root` (which must be canonical).
    pub fn walk(&self, root: &Path, ctx: V::Ctx) -> AppResult<DirNode> {
        let meta = fsread::stat_nofollow(root).map_err(|e| AppError::from_io(&e, root))?;
        if meta.kind != EntryKind::Dir {
            return Err(AppError::invalid(format!("“{}” is not a folder.", root.display())).with_path(root));
        }
        let name: Box<str> = root.to_string_lossy().into();
        let node = self.walk_dir(root.to_path_buf(), DirNode::new(name, meta.dev, meta.ino, meta.mtime), ctx);
        self.control.check_cancelled()?;
        Ok(node)
    }

    fn first_link(&self, dev: u64, ino: u64) -> bool {
        self.hard_links.lock().map(|mut set| set.insert((dev, ino))).unwrap_or(true)
    }

    fn walk_dir(&self, path: PathBuf, mut node: DirNode, ctx: V::Ctx) -> DirNode {
        if self.control.is_cancelled() {
            return node;
        }
        let mut entries = Vec::new();
        if let Err(err) = fsread::read_dir(&path, &mut entries) {
            node.flags |= node_flags::DENIED;
            self.control.record_issue(&path, &err);
            return node;
        }
        let progress = &self.control.progress;
        progress.dirs.fetch_add(1, Ordering::Relaxed);
        progress.set_current(&path);

        let building = self.opts.tree;
        let mut subdirs: Vec<(PathBuf, DirNode, V::Ctx)> = Vec::new();
        let (mut files, mut bytes) = (0u64, 0u64);

        for entry in &entries {
            if entry.error != 0 {
                node.flags |= node_flags::PARTIAL;
                self.control.record_issue(&path.join(&entry.name), &io::Error::from_raw_os_error(entry.error));
                continue;
            }
            if entry.kind == EntryKind::Dir {
                let child_path = path.join(&entry.name);
                let skip_flag = if entry.is_mount_point {
                    Some(node_flags::MOUNT)
                } else if self.opts.excluded.contains(&child_path) {
                    Some(node_flags::EXCLUDED)
                } else {
                    None
                };
                if let Some(flag) = skip_flag {
                    if building.is_some() {
                        node.dirs.push(DirNode::stub(entry, flag));
                    }
                    continue;
                }
                match self.visitor.enter_dir(&child_path, entry, &ctx) {
                    Some(child_ctx) => subdirs.push((child_path, DirNode::from_entry(entry), child_ctx)),
                    None => {
                        if building.is_some() {
                            node.dirs.push(DirNode::stub(entry, node_flags::SKIPPED));
                        }
                    }
                }
                continue;
            }

            let counted = if entry.kind == EntryKind::File && entry.nlink > 1 {
                if self.first_link(entry.dev, entry.ino) { entry.alloc_size } else { 0 }
            } else {
                entry.alloc_size
            };
            self.visitor.visit_file(&path, &ctx, entry, counted);
            files += 1;
            bytes += counted;
            if let Some(tree) = building {
                if counted >= tree.group_below && counted > 0 {
                    node.files.push(FileLeaf {
                        name: entry.name_lossy().into(),
                        ino: entry.ino,
                        mtime: entry.mtime,
                        size: counted,
                        kind: match entry.kind {
                            EntryKind::File => leaf_kind::FILE,
                            EntryKind::Symlink => leaf_kind::SYMLINK,
                            _ => leaf_kind::OTHER,
                        },
                    });
                } else {
                    node.small_count = node.small_count.saturating_add(1);
                    node.small_size += counted;
                }
            }
        }
        drop(entries);
        node.size += bytes;
        node.file_count += files;
        progress.files.fetch_add(files, Ordering::Relaxed);
        progress.bytes.fetch_add(bytes, Ordering::Relaxed);

        let children: Vec<DirNode> = if subdirs.len() <= 1 {
            subdirs.into_iter().map(|(p, n, c)| self.walk_dir(p, n, c)).collect()
        } else {
            subdirs.into_par_iter().map(|(p, n, c)| self.walk_dir(p, n, c)).collect()
        };
        for child in &children {
            node.size += child.size;
            node.file_count += child.file_count;
            node.dir_count += child.dir_count + 1;
            if child.is_incomplete() {
                node.flags |= node_flags::PARTIAL;
            }
        }
        self.visitor.leave_dir(&path, &ctx, &node);
        if building.is_some() {
            node.dirs.extend(children);
            node.dirs.shrink_to_fit();
            node.files.shrink_to_fit();
        }
        node
    }
}

/// Size of a single item: a file's allocated size, or a directory's total.
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Measurement {
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub is_dir: bool,
    pub incomplete: bool,
}

pub fn measure(path: &Path, control: &ScanControl) -> AppResult<Measurement> {
    let meta = fsread::stat_nofollow(path).map_err(|e| AppError::from_io(&e, path))?;
    if meta.kind != EntryKind::Dir {
        return Ok(Measurement { size: meta.alloc_size, files: 1, dirs: 0, is_dir: false, incomplete: false });
    }
    let opts = WalkOptions::default();
    let walker = Walker::new(&opts, &SizeOnly, control);
    let node = walker.walk(path, ())?;
    Ok(Measurement {
        size: node.size,
        files: node.file_count,
        dirs: node.dir_count,
        is_dir: true,
        incomplete: node.is_incomplete(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn canonical_tempdir() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap();
        (dir, path)
    }

    fn du_bytes(path: &Path) -> u64 {
        let out = std::process::Command::new("/usr/bin/du").arg("-sk").arg(path).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        text.split_whitespace().next().unwrap().parse::<u64>().unwrap() * 1024
    }

    #[test]
    fn totals_match_du_and_hardlinks_count_once() {
        let (_g, root) = canonical_tempdir();
        fs::create_dir_all(root.join("a/b/c")).unwrap();
        fs::write(root.join("a/one.bin"), vec![1u8; 100_000]).unwrap();
        fs::write(root.join("a/b/two.bin"), vec![2u8; 250_000]).unwrap();
        fs::write(root.join("a/b/c/three.bin"), vec![3u8; 10]).unwrap();
        fs::hard_link(root.join("a/one.bin"), root.join("a/b/c/one-again.bin")).unwrap();
        std::os::unix::fs::symlink("/System", root.join("a/system-link")).unwrap();

        let control = ScanControl::detached();
        let opts = WalkOptions { tree: Some(TreeOptions { group_below: 64 * 1024 }), ..Default::default() };
        let tree = Walker::new(&opts, &SizeOnly, &control).walk(&root, ()).unwrap();

        assert_eq!(tree.size, du_bytes(&root), "walker total should equal du");
        assert_eq!(tree.file_count, 5); // 4 files (one hard link) + 1 symlink
        assert_eq!(tree.dir_count, 3);
        let a = &tree.dirs[0];
        assert_eq!(&*a.name, "a");
        // The symlink was never followed into /System.
        assert!(tree.size < 1_000_000);
        assert_eq!(a.files.len(), 1, "one.bin is above the grouping threshold");
        assert!(a.small_count >= 1, "the symlink is grouped as a small item");
    }

    #[test]
    fn unreadable_directories_are_reported_not_fatal() {
        let (_g, root) = canonical_tempdir();
        let locked = root.join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("secret"), b"x").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let control = ScanControl::detached();
        let opts = WalkOptions { tree: Some(TreeOptions { group_below: 0 }), ..Default::default() };
        let tree = Walker::new(&opts, &SizeOnly, &control).walk(&root, ()).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();

        assert!(tree.dirs[0].flags & node_flags::DENIED != 0);
        assert!(tree.flags & node_flags::PARTIAL != 0);
        let issues = control.issues();
        assert_eq!(issues.permission_denied, 1);
        assert_eq!(issues.samples[0].code, ErrorCode::PermissionDenied);
    }

    #[test]
    fn excluded_directories_are_skipped() {
        let (_g, root) = canonical_tempdir();
        fs::create_dir(root.join("keep")).unwrap();
        fs::create_dir(root.join("skip")).unwrap();
        fs::write(root.join("skip/big"), vec![0u8; 500_000]).unwrap();
        let control = ScanControl::detached();
        let opts = WalkOptions { excluded: [root.join("skip")].into_iter().collect(), tree: None };
        let tree = Walker::new(&opts, &SizeOnly, &control).walk(&root, ()).unwrap();
        assert_eq!(tree.size, 0);
    }

    #[test]
    fn cancellation_stops_the_walk() {
        let (_g, root) = canonical_tempdir();
        fs::create_dir(root.join("x")).unwrap();
        let control = ScanControl::detached();
        control.cancel.store(true, Ordering::Relaxed);
        let opts = WalkOptions::default();
        let result = Walker::new(&opts, &SizeOnly, &control).walk(&root, ());
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
    }
}

#[cfg(test)]
mod bench {
    use super::*;

    /// `cargo test --lib -- --ignored --nocapture bench_home`
    #[test]
    #[ignore]
    fn bench_home() {
        let root = std::fs::canonicalize(std::env::var("KLEENER_BENCH_ROOT").unwrap_or_else(|_| std::env::var("HOME").unwrap())).unwrap();
        let control = ScanControl::detached();
        let start = std::time::Instant::now();
        let opts = WalkOptions { tree: Some(TreeOptions { group_below: 64 * 1024 }), ..Default::default() };
        let tree = Walker::new(&opts, &SizeOnly, &control).walk(&root, ()).unwrap();
        let elapsed = start.elapsed();
        fn count_nodes(n: &DirNode) -> (u64, u64) {
            let mut d = 1; let mut f = n.files.len() as u64;
            for c in &n.dirs { let (cd, cf) = count_nodes(c); d += cd; f += cf; }
            (d, f)
        }
        let (dn, fnodes) = count_nodes(&tree);
        let issues = control.issues();
        println!("root={root:?}\nelapsed={elapsed:?}\nsize={} bytes ({:.2} GiB)\nfiles={} dirs={}\ntree nodes: dirs={dn} file-leaves={fnodes}\nissues: privacy={} perm={} other={}",
            tree.size, tree.size as f64 / 1073741824.0, tree.file_count, tree.dir_count,
            issues.privacy_blocked, issues.permission_denied, issues.other);
        println!("approx tree memory: {:.1} MiB", (dn * std::mem::size_of::<DirNode>() as u64 + fnodes * std::mem::size_of::<FileLeaf>() as u64) as f64 / 1048576.0);
    }
}
