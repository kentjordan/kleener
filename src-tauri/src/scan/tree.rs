//! Storage Analyzer: an in-memory tree of a scanned folder and the queries
//! the UI needs (children for drill-down, nested levels for the treemap,
//! folders where space is concentrated).

use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::context::Env;
use crate::error::{AppError, AppResult};
use crate::registry::{ItemSource, KnownItem, Registry};
use crate::safety::{self, Action, SafetyContext};
use crate::scan::category::{FileKind, is_package_name, kind_for_name};
use crate::scan::resolve_roots;
use crate::scan::walker::{
    DirNode, FileLeaf, IssueSummary, ScanControl, SizeOnly, TreeOptions, WalkOptions, Walker, leaf_kind, node_flags,
};

/// Files smaller than this are grouped per folder to keep memory flat.
pub const GROUP_SMALL_FILES_BELOW: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TreeEntryKind {
    Directory,
    File,
    Symlink,
    Other,
    /// Files below the grouping threshold, aggregated.
    SmallFiles,
    /// Children beyond the requested limit, aggregated.
    Remainder,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum NodeNote {
    /// Could not be read (permissions / privacy protection).
    Denied,
    /// Some content below could not be read; the size is a lower bound.
    Partial,
    /// Another volume mounted here; not included.
    MountPoint,
    /// Excluded in Settings.
    Excluded,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub path: String,
    pub name: String,
    pub kind: TreeEntryKind,
    pub size: u64,
    pub file_count: u64,
    pub dir_count: u64,
    /// Milliseconds since the Unix epoch (0 when not applicable).
    pub modified: i64,
    pub note: Option<NodeNote>,
    pub is_package: bool,
    pub file_kind: Option<FileKind>,
    /// Number of direct children (for disclosure triangles).
    pub child_count: u64,
    /// Why this item can't be removed (`None` = removable).
    pub protected_reason: Option<String>,
    pub children: Option<Vec<TreeEntry>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderHotspot {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// Bytes held directly by this folder rather than by its largest subfolder.
    pub concentrated: u64,
    pub file_count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzerSummary {
    pub scan_id: u64,
    pub root_path: String,
    pub root: TreeEntry,
    pub hotspots: Vec<FolderHotspot>,
    pub total_size: u64,
    pub total_files: u64,
    pub total_dirs: u64,
    pub issues: IssueSummary,
}

pub struct AnalyzerTree {
    pub scan_id: u64,
    pub root_path: PathBuf,
    pub root: DirNode,
    pub issues: IssueSummary,
}

fn note_for(flags: u8) -> Option<NodeNote> {
    if flags & node_flags::DENIED != 0 {
        Some(NodeNote::Denied)
    } else if flags & node_flags::MOUNT != 0 {
        Some(NodeNote::MountPoint)
    } else if flags & node_flags::EXCLUDED != 0 {
        Some(NodeNote::Excluded)
    } else if flags & node_flags::PARTIAL != 0 {
        Some(NodeNote::Partial)
    } else {
        None
    }
}

fn direct_child_count(node: &DirNode) -> u64 {
    node.dirs.len() as u64 + node.files.len() as u64 + u64::from(node.small_count > 0)
}

enum Child<'a> {
    Dir(&'a DirNode),
    File(&'a FileLeaf),
}

impl Child<'_> {
    fn size(&self) -> u64 {
        match self {
            Child::Dir(d) => d.size,
            Child::File(f) => f.size,
        }
    }
}

pub struct ViewContext<'a> {
    pub safety: &'a SafetyContext,
    pub registry: &'a Registry,
}

impl AnalyzerTree {
    pub fn new(scan_id: u64, root_path: PathBuf, root: DirNode, issues: IssueSummary) -> Self {
        Self { scan_id, root_path, root, issues }
    }

    /// Path components of `path` relative to the root, or an error if outside.
    fn relative<'p>(&self, path: &'p Path) -> AppResult<Vec<&'p std::ffi::OsStr>> {
        let rest = path
            .strip_prefix(&self.root_path)
            .map_err(|_| AppError::invalid("That folder is not part of the current analysis.").with_path(path))?;
        let mut comps = Vec::new();
        for c in rest.components() {
            match c {
                Component::Normal(name) => comps.push(name),
                _ => return Err(AppError::invalid("Invalid path.").with_path(path)),
            }
        }
        Ok(comps)
    }

    fn find_dir(&self, path: &Path) -> AppResult<&DirNode> {
        let mut node = &self.root;
        for name in self.relative(path)? {
            let name = name.to_string_lossy();
            node = node
                .dirs
                .iter()
                .find(|d| *d.name == *name)
                .ok_or_else(|| AppError::invalid("That folder is not part of the current analysis.").with_path(path))?;
        }
        Ok(node)
    }

    pub fn summary(&self, ctx: &ViewContext) -> AppResult<AnalyzerSummary> {
        Ok(AnalyzerSummary {
            scan_id: self.scan_id,
            root_path: self.root_path.to_string_lossy().into_owned(),
            root: self.view(&self.root_path, 1, 400, ctx)?,
            hotspots: self.hotspots(24),
            total_size: self.root.size,
            total_files: self.root.file_count,
            total_dirs: self.root.dir_count,
            issues: self.issues.clone(),
        })
    }

    /// The folder at `path` with `depth` levels of children, at most `limit`
    /// per level (the rest aggregated into a "remainder" entry).
    pub fn view(&self, path: &Path, depth: u32, limit: usize, ctx: &ViewContext) -> AppResult<TreeEntry> {
        let node = self.find_dir(path)?;
        let is_root = path == self.root_path;
        Ok(self.dir_entry(node, path, depth, limit.clamp(1, 5000), ctx, is_root))
    }

    fn dir_entry(&self, node: &DirNode, path: &Path, depth: u32, limit: usize, ctx: &ViewContext, is_root: bool) -> TreeEntry {
        let name = if is_root { path.to_string_lossy().into_owned() } else { node.name.to_string() };
        let protected_reason = if is_root { Some("This is the folder being analyzed.".to_string()) } else { self.protection(path, ctx) };
        if protected_reason.is_none() && !is_root && node.flags & (node_flags::MOUNT | node_flags::EXCLUDED) == 0 {
            ctx.registry.insert(
                ItemSource::Analyzer,
                path.to_path_buf(),
                KnownItem { dev: node.dev as u64, ino: node.ino, is_dir: true, size: node.size, root: self.root_path.clone(), dup_group: None, mtime: node.mtime },
            );
        }
        let children = (depth > 0).then(|| self.children(node, path, depth - 1, limit, ctx));
        TreeEntry {
            path: path.to_string_lossy().into_owned(),
            is_package: !is_root && is_package_name(&node.name),
            name,
            kind: TreeEntryKind::Directory,
            size: node.size,
            file_count: node.file_count,
            dir_count: node.dir_count,
            modified: node.mtime.saturating_mul(1000),
            note: note_for(node.flags),
            file_kind: None,
            child_count: direct_child_count(node),
            protected_reason,
            children,
        }
    }

    fn protection(&self, path: &Path, ctx: &ViewContext) -> Option<String> {
        safety::evaluate(ctx.safety, path, Action::MoveToTrash).err()
    }

    fn children(&self, node: &DirNode, path: &Path, depth: u32, limit: usize, ctx: &ViewContext) -> Vec<TreeEntry> {
        let mut all: Vec<Child> = node.dirs.iter().map(Child::Dir).chain(node.files.iter().map(Child::File)).collect();
        all.sort_by_key(|c| std::cmp::Reverse(c.size()));
        let mut out = Vec::with_capacity(all.len().min(limit) + 2);
        let mut rest_size = 0u64;
        let mut rest_count = 0u64;
        for (i, child) in all.iter().enumerate() {
            if i >= limit {
                rest_size += child.size();
                rest_count += 1;
                continue;
            }
            match child {
                Child::Dir(d) => {
                    let child_path = path.join(&*d.name);
                    out.push(self.dir_entry(d, &child_path, depth, limit, ctx, false));
                }
                Child::File(f) => out.push(self.file_entry(node, f, path, ctx)),
            }
        }
        if node.small_count > 0 {
            out.push(TreeEntry {
                path: path.to_string_lossy().into_owned(),
                name: format!("{} smaller file{}", node.small_count, if node.small_count == 1 { "" } else { "s" }),
                kind: TreeEntryKind::SmallFiles,
                size: node.small_size,
                file_count: node.small_count as u64,
                dir_count: 0,
                modified: 0,
                note: None,
                is_package: false,
                file_kind: None,
                child_count: 0,
                protected_reason: Some("Files under 64 KB are grouped. Open the folder in Finder to manage them.".into()),
                children: None,
            });
        }
        if rest_count > 0 {
            out.push(TreeEntry {
                path: path.to_string_lossy().into_owned(),
                name: format!("{rest_count} more item{}", if rest_count == 1 { "" } else { "s" }),
                kind: TreeEntryKind::Remainder,
                size: rest_size,
                file_count: rest_count,
                dir_count: 0,
                modified: 0,
                note: None,
                is_package: false,
                file_kind: None,
                child_count: 0,
                protected_reason: Some("Too many items to list individually.".into()),
                children: None,
            });
        }
        out
    }

    fn file_entry(&self, parent: &DirNode, leaf: &FileLeaf, dir: &Path, ctx: &ViewContext) -> TreeEntry {
        let path = dir.join(&*leaf.name);
        let protected_reason = self.protection(&path, ctx);
        if protected_reason.is_none() {
            ctx.registry.insert(
                ItemSource::Analyzer,
                path.clone(),
                KnownItem { dev: parent.dev as u64, ino: leaf.ino, is_dir: false, size: leaf.size, root: self.root_path.clone(), dup_group: None, mtime: leaf.mtime },
            );
        }
        TreeEntry {
            path: path.to_string_lossy().into_owned(),
            name: leaf.name.to_string(),
            kind: match leaf.kind {
                leaf_kind::FILE => TreeEntryKind::File,
                leaf_kind::SYMLINK => TreeEntryKind::Symlink,
                _ => TreeEntryKind::Other,
            },
            size: leaf.size,
            file_count: 1,
            dir_count: 0,
            modified: leaf.mtime.saturating_mul(1000),
            note: None,
            is_package: false,
            file_kind: Some(kind_for_name(&leaf.name)),
            child_count: 0,
            protected_reason,
            children: None,
        }
    }

    /// Folders where space is concentrated: ranked by the bytes they hold
    /// directly or spread across several subfolders, rather than via one
    /// dominant subfolder. This surfaces e.g. `…/Docker/vms/0` instead of
    /// every ancestor of it.
    pub fn hotspots(&self, limit: usize) -> Vec<FolderHotspot> {
        let threshold = (self.root.size / 200).max(50 * 1024 * 1024);
        let mut found: Vec<FolderHotspot> = Vec::new();
        let mut path = self.root_path.clone();
        fn visit(node: &DirNode, path: &mut PathBuf, threshold: u64, is_root: bool, out: &mut Vec<FolderHotspot>) {
            if node.size < threshold {
                return;
            }
            let largest_child = node.dirs.iter().map(|d| d.size).max().unwrap_or(0);
            let concentrated = node.size - largest_child;
            if !is_root && concentrated >= threshold {
                out.push(FolderHotspot {
                    path: path.to_string_lossy().into_owned(),
                    name: node.name.to_string(),
                    size: node.size,
                    concentrated,
                    file_count: node.file_count,
                });
            }
            for child in &node.dirs {
                path.push(&*child.name);
                visit(child, path, threshold, false, out);
                path.pop();
            }
        }
        visit(&self.root, &mut path, threshold, true, &mut found);
        found.sort_by_key(|h| std::cmp::Reverse(h.concentrated));
        found.truncate(limit);
        found
    }

    /// Remove an item from the tree after it was deleted, updating the totals
    /// of every ancestor. Returns false if the path is not in the tree.
    pub fn remove_path(&mut self, path: &Path) -> bool {
        let Ok(comps) = self.relative(path) else { return false };
        let Some((last, parents)) = comps.split_last() else { return false };
        let names: Vec<String> = parents.iter().map(|c| c.to_string_lossy().into_owned()).collect();
        let last = last.to_string_lossy().into_owned();

        fn walk(node: &mut DirNode, names: &[String], last: &str) -> Option<(u64, u64, u64)> {
            let removed = if let Some((first, rest)) = names.split_first() {
                let child = node.dirs.iter_mut().find(|d| *d.name == **first)?;
                walk(child, rest, last)?
            } else if let Some(pos) = node.dirs.iter().position(|d| *d.name == *last) {
                let dir = node.dirs.remove(pos);
                (dir.size, dir.file_count, dir.dir_count + 1)
            } else {
                let pos = node.files.iter().position(|f| *f.name == *last)?;
                let file = node.files.remove(pos);
                (file.size, 1, 0)
            };
            node.size = node.size.saturating_sub(removed.0);
            node.file_count = node.file_count.saturating_sub(removed.1);
            node.dir_count = node.dir_count.saturating_sub(removed.2);
            Some(removed)
        }
        walk(&mut self.root, &names, &last).is_some()
    }
}

/// Analyze `root` and keep the resulting tree for drill-down. The previous
/// analysis stays available until the new one completes.
pub fn run(env: &Env, control: &ScanControl, scan_id: u64, root: &str) -> AppResult<AnalyzerSummary> {
    let root = resolve_roots(&[root.to_string()], &env.home)?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::invalid("Choose a folder to analyze."))?;
    control.progress.set_phase("Analyzing");
    let opts = WalkOptions { excluded: env.excluded(), tree: Some(TreeOptions { group_below: GROUP_SMALL_FILES_BELOW }) };
    let node = Walker::new(&opts, &SizeOnly, control).walk(&root, ())?;
    control.check_cancelled()?;

    control.progress.set_phase("Preparing results");
    let tree = AnalyzerTree::new(scan_id, root, node, control.issues());
    let mut current = env.analyzer.lock().map_err(|_| AppError::internal("The analysis is unavailable."))?;
    env.registry.clear(ItemSource::Analyzer);
    let summary = tree.summary(&ViewContext { safety: &env.safety, registry: &env.registry })?;
    *current = Some(tree);
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::walker::{ScanControl, SizeOnly, TreeOptions, WalkOptions, Walker};
    use std::fs;

    fn build(root: &Path) -> AnalyzerTree {
        let control = ScanControl::detached();
        let opts = WalkOptions { tree: Some(TreeOptions { group_below: GROUP_SMALL_FILES_BELOW }), ..Default::default() };
        let node = Walker::new(&opts, &SizeOnly, &control).walk(root, ()).unwrap();
        AnalyzerTree::new(1, root.to_path_buf(), node, control.issues())
    }

    fn ctx(home: &Path) -> SafetyContext {
        SafetyContext { home: home.to_path_buf(), uid: 501, user_temp: None, user_cache: None, own_paths: vec![] }
    }

    #[test]
    fn view_hotspots_and_removal() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(root.join("media/videos")).unwrap();
        fs::write(root.join("media/videos/a.mov"), vec![1u8; 300_000]).unwrap();
        fs::write(root.join("media/b.jpg"), vec![1u8; 100_000]).unwrap();
        for i in 0..5 {
            fs::write(root.join(format!("media/tiny{i}.txt")), b"x").unwrap();
        }
        let mut tree = build(&root);
        let registry = Registry::default();
        // Pretend the temp dir is the home folder so items are removable.
        let safety = ctx(root.parent().unwrap());
        let vctx = ViewContext { safety: &safety, registry: &registry };

        let view = tree.view(&root, 2, 10, &vctx).unwrap();
        let media = &view.children.as_ref().unwrap()[0];
        assert_eq!(media.name, "media");
        let kids = media.children.as_ref().unwrap();
        assert_eq!(kids[0].name, "videos");
        assert!(kids.iter().any(|k| k.kind == TreeEntryKind::SmallFiles && k.file_count == 5));
        assert!(registry.get(ItemSource::Analyzer, &root.join("media/b.jpg")).is_some());

        let before = tree.root.size;
        let video_size = tree.find_dir(&root.join("media/videos")).unwrap().size;
        assert!(tree.remove_path(&root.join("media/videos")));
        assert_eq!(tree.root.size, before - video_size);
        assert!(tree.find_dir(&root.join("media/videos")).is_err());
        assert!(!tree.remove_path(Path::new("/elsewhere/x")));
    }
}
