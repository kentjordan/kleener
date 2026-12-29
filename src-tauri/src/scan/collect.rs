//! Composable collectors driven by a single traversal. Standalone scans enable
//! one collector; Smart Cleanup enables several and walks the disk only once.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::platform::fsread::{EntryKind, RawEntry};
use crate::scan::category::{
    FileKind, KnownLocations, StorageCategory, category_for_file_kind, is_package_name, kind_for_name,
};
use crate::scan::walker::{DirNode, Visitor};
use crate::scan::{FileItem, is_cloud_path};

/// Per-directory context, inherited by children.
#[derive(Debug, Clone, Copy, Default)]
pub struct DirCtx {
    pub category: Option<StorageCategory>,
    /// Somewhere inside a package (below its root).
    pub in_package: bool,
    /// This directory is a package (e.g. `.app`, `.photoslibrary`).
    pub package_root: bool,
    pub hidden: bool,
    pub in_library: bool,
    pub in_trash: bool,
    /// Inside a dependency folder managed by a development tool.
    pub managed: bool,
}

impl DirCtx {
    fn inside_any_package(&self) -> bool {
        self.in_package || self.package_root
    }
}

/// Storage bytes per dashboard category.
#[derive(Default)]
pub struct CategoryAccumulator {
    pub bytes: [AtomicU64; 7],
    pub files: [AtomicU64; 7],
}

impl CategoryAccumulator {
    fn add(&self, ctx: &DirCtx, entry: &RawEntry, counted: u64) {
        let category = ctx.category.unwrap_or_else(|| category_for_file_kind(kind_for_name(&entry.name_lossy())));
        let i = category.index();
        self.bytes[i].fetch_add(counted, Ordering::Relaxed);
        self.files[i].fetch_add(1, Ordering::Relaxed);
    }

    pub fn totals(&self) -> Vec<(StorageCategory, u64, u64)> {
        StorageCategory::ALL
            .iter()
            .map(|c| (*c, self.bytes[c.index()].load(Ordering::Relaxed), self.files[c.index()].load(Ordering::Relaxed)))
            .collect()
    }
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Ranked {
    size: u64,
    path: PathBuf,
    logical: u64,
    mtime: i64,
    is_dir: bool,
}

/// Keeps the largest files (and packages) at or above a size threshold.
pub struct LargeFileCollector {
    pub min_size: u64,
    pub skip_hidden: bool,
    pub max_items: usize,
    heap: Mutex<BinaryHeap<Reverse<Ranked>>>,
    pub qualifying: AtomicU64,
    pub qualifying_bytes: AtomicU64,
}

impl LargeFileCollector {
    pub fn new(min_size: u64, skip_hidden: bool, max_items: usize) -> Self {
        Self {
            min_size,
            skip_hidden,
            max_items,
            heap: Mutex::new(BinaryHeap::new()),
            qualifying: AtomicU64::new(0),
            qualifying_bytes: AtomicU64::new(0),
        }
    }

    fn push(&self, ranked: Ranked) {
        self.qualifying.fetch_add(1, Ordering::Relaxed);
        self.qualifying_bytes.fetch_add(ranked.size, Ordering::Relaxed);
        if let Ok(mut heap) = self.heap.lock() {
            if heap.len() < self.max_items {
                heap.push(Reverse(ranked));
            } else if heap.peek().is_some_and(|Reverse(smallest)| ranked.size > smallest.size) {
                heap.pop();
                heap.push(Reverse(ranked));
            }
        }
    }

    fn consider_file(&self, dir: &Path, ctx: &DirCtx, entry: &RawEntry, counted: u64) {
        if entry.kind != EntryKind::File || counted < self.min_size || ctx.inside_any_package() || ctx.in_trash {
            return;
        }
        let name = entry.name_lossy();
        if self.skip_hidden && (ctx.hidden || name.starts_with('.')) {
            return;
        }
        self.push(Ranked { size: counted, path: dir.join(&entry.name), logical: entry.logical_size, mtime: entry.mtime, is_dir: false });
    }

    fn consider_package(&self, path: &Path, ctx: &DirCtx, node: &DirNode) {
        if node.size < self.min_size || ctx.in_trash || (self.skip_hidden && ctx.hidden) {
            return;
        }
        self.push(Ranked { size: node.size, path: path.to_path_buf(), logical: node.size, mtime: node.mtime, is_dir: true });
    }

    /// Results sorted by size, largest first.
    pub fn into_items(self) -> (Vec<FileItem>, bool) {
        let truncated = self.qualifying.load(Ordering::Relaxed) as usize > self.max_items;
        let heap = self.heap.into_inner().unwrap_or_default();
        let mut ranked: Vec<Ranked> = heap.into_iter().map(|Reverse(r)| r).collect();
        ranked.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.path.cmp(&b.path)));
        let items = ranked
            .into_iter()
            .map(|r| {
                let kind = if r.is_dir {
                    let name = r.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    if kind_for_name(&name) == FileKind::Application { FileKind::Application } else { FileKind::Package }
                } else {
                    kind_for_name(&r.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
                };
                FileItem::from_path(&r.path, r.size, r.logical, r.mtime, r.is_dir, Some(kind))
            })
            .collect();
        (items, truncated)
    }
}

/// A file that may have identical copies.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub path: PathBuf,
    pub dev: u64,
    pub ino: u64,
    /// Data-fork length (what is compared).
    pub size: u64,
    pub alloc: u64,
    pub mtime: i64,
}

/// Groups files by size, the first stage of duplicate detection.
pub struct DuplicateCandidates {
    pub min_size: u64,
    pub include_library: bool,
    pub skip_hidden: bool,
    pub by_size: Mutex<HashMap<u64, Vec<Candidate>>>,
}

impl DuplicateCandidates {
    pub fn new(min_size: u64, include_library: bool, skip_hidden: bool) -> Self {
        Self { min_size: min_size.max(1), include_library, skip_hidden, by_size: Mutex::new(HashMap::new()) }
    }

    fn consider(&self, dir: &Path, ctx: &DirCtx, entry: &RawEntry, counted: u64) {
        if entry.kind != EntryKind::File
            || entry.data_size < self.min_size
            || counted == 0 // an additional hard link to a file already seen
            || entry.is_dataless() // cloud placeholder: never read (would download)
            || entry.alloc_size == 0
            || ctx.inside_any_package()
            || ctx.in_trash
            || (ctx.in_library && !self.include_library)
        {
            return;
        }
        // Hidden files and folders hold app and tool data, and dependency
        // folders are managed by development tools: identical files there are
        // expected, and removing one would break the tool or project.
        if ctx.hidden || ctx.managed || entry.name_lossy().starts_with('.') {
            return;
        }
        let candidate = Candidate {
            path: dir.join(&entry.name),
            dev: entry.dev,
            ino: entry.ino,
            size: entry.data_size,
            alloc: entry.alloc_size,
            mtime: entry.mtime,
        };
        if let Ok(mut map) = self.by_size.lock() {
            map.entry(entry.data_size).or_default().push(candidate);
        }
    }

    pub fn into_groups(self) -> Vec<Vec<Candidate>> {
        let map = self.by_size.into_inner().unwrap_or_default();
        map.into_values().filter(|g| g.len() > 1).collect()
    }
}

/// Visitor combining any subset of the collectors.
pub struct Collectors<'a> {
    pub locations: &'a KnownLocations,
    pub categories: Option<CategoryAccumulator>,
    pub large: Option<LargeFileCollector>,
    pub duplicates: Option<DuplicateCandidates>,
}

impl<'a> Collectors<'a> {
    pub fn new(locations: &'a KnownLocations) -> Self {
        Self { locations, categories: None, large: None, duplicates: None }
    }

    /// Context for a scan root (roots may start anywhere).
    pub fn root_ctx(&self, root: &Path) -> DirCtx {
        let locs = self.locations;
        let mut category = None;
        for ancestor in root.ancestors().collect::<Vec<_>>().into_iter().rev() {
            category = locs.category_for_dir(ancestor, category);
        }
        let in_package = root
            .ancestors()
            .skip(1)
            .any(|a| a.file_name().is_some_and(|n| is_package_name(&n.to_string_lossy())));
        let package_root = !in_package && root.file_name().is_some_and(|n| is_package_name(&n.to_string_lossy()));
        let hidden = root
            .strip_prefix(&locs.home)
            .map(|rel| rel.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')))
            .unwrap_or(false);
        DirCtx {
            category,
            in_package,
            package_root,
            hidden,
            in_library: root.starts_with(&locs.library),
            in_trash: root.starts_with(locs.home.join(".Trash")),
            managed: root.components().any(|c| crate::scan::is_managed_dir_name(&c.as_os_str().to_string_lossy()))
                || ((self.duplicates.is_some() || self.large.is_some())
                    && root.ancestors().take_while(|a| a.components().count() > 3).any(crate::scan::is_managed_dir)),
        }
    }
}

impl Visitor for Collectors<'_> {
    type Ctx = DirCtx;

    fn enter_dir(&self, path: &Path, entry: &RawEntry, parent: &DirCtx) -> Option<DirCtx> {
        let name = entry.name_lossy();
        let inside = parent.inside_any_package();
        Some(DirCtx {
            category: if self.categories.is_some() { self.locations.category_for_dir(path, parent.category) } else { None },
            in_package: inside,
            package_root: !inside && is_package_name(&name),
            hidden: parent.hidden || name.starts_with('.'),
            in_library: parent.in_library || path == self.locations.library,
            in_trash: parent.in_trash || (name == ".Trash" && path.parent() == Some(self.locations.home.as_path())),
            // Checking for a repository costs one lookup per folder, so it is
            // only done when files may be suggested for removal.
            managed: parent.managed
                || crate::scan::is_managed_dir_name(&name)
                || ((self.duplicates.is_some() || self.large.is_some()) && crate::scan::is_managed_dir(path)),
        })
    }

    fn visit_file(&self, dir: &Path, ctx: &DirCtx, entry: &RawEntry, counted: u64) {
        if let Some(categories) = &self.categories {
            categories.add(ctx, entry, counted);
        }
        if let Some(large) = &self.large {
            large.consider_file(dir, ctx, entry, counted);
        }
        if let Some(dups) = &self.duplicates {
            dups.consider(dir, ctx, entry, counted);
        }
    }

    fn leave_dir(&self, path: &Path, ctx: &DirCtx, node: &DirNode) {
        if ctx.package_root {
            if let Some(large) = &self.large {
                large.consider_package(path, ctx, node);
            }
        }
    }
}

/// Whether removing this item would affect cloud-synced data.
pub fn cloud_flag(path: &Path) -> bool {
    is_cloud_path(path)
}
