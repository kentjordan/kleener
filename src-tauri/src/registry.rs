//! Registry of the items scans have shown to the user.
//!
//! The frontend can only ask to remove paths that a backend scan produced in
//! this session. Each entry records the item's identity (device + inode) and
//! the scan root it was found under, so a removal is refused if the path now
//! refers to a different object than the one the user reviewed.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::platform::fsread::{self, EntryKind};

/// The screen (scan) that produced an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemSource {
    Analyzer,
    LargeFiles,
    Duplicates,
    Junk,
    Apps,
    Trash,
    Smart,
}

#[derive(Debug, Clone)]
pub struct KnownItem {
    pub dev: u64,
    pub ino: u64,
    pub is_dir: bool,
    /// Allocated size measured by the scan.
    pub size: u64,
    /// The canonical scan root the item was found under.
    pub root: PathBuf,
    /// Duplicate group, used to guarantee at least one copy is kept.
    pub dup_group: Option<u64>,
    /// Modification time (seconds) seen by the scan. Files must be unchanged
    /// when they are removed; folders (whose contents churn) are not checked.
    pub mtime: i64,
}

#[derive(Default)]
struct Inner {
    items: HashMap<ItemSource, HashMap<PathBuf, KnownItem>>,
    groups: HashMap<ItemSource, HashMap<u64, Vec<PathBuf>>>,
}

#[derive(Default)]
pub struct Registry {
    inner: Mutex<Inner>,
}

impl Registry {
    fn with<R>(&self, f: impl FnOnce(&mut Inner) -> R) -> R {
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        f(&mut guard)
    }

    /// Forget everything a previous scan of this source produced.
    pub fn clear(&self, source: ItemSource) {
        self.with(|inner| {
            inner.items.remove(&source);
            inner.groups.remove(&source);
        });
    }

    pub fn insert(&self, source: ItemSource, path: PathBuf, item: KnownItem) {
        self.with(|inner| {
            inner.items.entry(source).or_default().insert(path, item);
        });
    }

    /// Register an item, reading its identity from disk now.
    pub fn insert_stat(&self, source: ItemSource, path: &Path, root: &Path, size: u64) -> bool {
        match fsread::lstat_strict(path) {
            Ok(meta) => {
                self.insert(
                    source,
                    path.to_path_buf(),
                    KnownItem {
                        dev: meta.dev,
                        ino: meta.ino,
                        is_dir: meta.kind == EntryKind::Dir,
                        size,
                        root: root.to_path_buf(),
                        dup_group: None,
                        mtime: meta.mtime,
                    },
                );
                true
            }
            Err(_) => false,
        }
    }

    pub fn get(&self, source: ItemSource, path: &Path) -> Option<KnownItem> {
        self.with(|inner| inner.items.get(&source).and_then(|m| m.get(path)).cloned())
    }

    pub fn set_group(&self, source: ItemSource, group: u64, members: Vec<PathBuf>) {
        self.with(|inner| {
            for member in &members {
                if let Some(item) = inner.items.get_mut(&source).and_then(|m| m.get_mut(member)) {
                    item.dup_group = Some(group);
                }
            }
            inner.groups.entry(source).or_default().insert(group, members);
        });
    }

    pub fn group_members(&self, source: ItemSource, group: u64) -> Vec<PathBuf> {
        self.with(|inner| inner.groups.get(&source).and_then(|g| g.get(&group)).cloned().unwrap_or_default())
    }

    /// Forget a path that has been removed, in every source.
    pub fn forget(&self, path: &Path) {
        self.with(|inner| {
            for items in inner.items.values_mut() {
                items.remove(path);
            }
            for groups in inner.groups.values_mut() {
                for members in groups.values_mut() {
                    members.retain(|m| m != path);
                }
            }
        });
    }

    pub fn len(&self, source: ItemSource) -> usize {
        self.with(|inner| inner.items.get(&source).map_or(0, HashMap::len))
    }
}

/// Confirm that `path` still refers to the object the scan recorded and that
/// no folder on the way to it has been replaced by a symbolic link.
pub fn verify_identity(path: &Path, item: &KnownItem) -> Result<(), String> {
    match fsread::lstat_strict(path) {
        Ok(meta) => {
            if meta.dev != item.dev || meta.ino != item.ino || (meta.kind == EntryKind::Dir) != item.is_dir {
                return Err("It changed after the scan. Scan again before removing it.".into());
            }
            if !item.is_dir && meta.mtime != item.mtime {
                return Err("It was modified after the scan. Scan again before removing it.".into());
            }
            Ok(())
        }
        Err(err) => Err(match err.raw_os_error() {
            Some(libc::ENOENT) => "It no longer exists.".to_string(),
            Some(libc::ELOOP) => "A folder in its path is now a symbolic link, so it was skipped.".to_string(),
            Some(libc::ENOTDIR) => "Its location changed after the scan.".to_string(),
            _ => crate::error::AppError::from_io(&err, path).message,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn identity_detects_replacement_and_symlinked_parents() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let file = root.join("a.txt");
        fs::write(&file, b"one").unwrap();
        let registry = Registry::default();
        assert!(registry.insert_stat(ItemSource::LargeFiles, &file, &root, 4096));
        let item = registry.get(ItemSource::LargeFiles, &file).unwrap();
        assert!(verify_identity(&file, &item).is_ok());

        // Replaced by a different file with the same name.
        fs::remove_file(&file).unwrap();
        fs::write(root.join("other.txt"), b"two").unwrap();
        fs::write(&file, b"three").unwrap();
        assert!(verify_identity(&file, &item).is_err());

        // A parent folder swapped for a symlink to somewhere else.
        fs::create_dir(root.join("real")).unwrap();
        fs::write(root.join("real/f"), b"x").unwrap();
        assert!(registry.insert_stat(ItemSource::LargeFiles, &root.join("real/f"), &root, 1));
        let f_item = registry.get(ItemSource::LargeFiles, &root.join("real/f")).unwrap();
        fs::rename(root.join("real"), root.join("moved")).unwrap();
        std::os::unix::fs::symlink(root.join("moved"), root.join("real")).unwrap();
        let err = verify_identity(&root.join("real/f"), &f_item).unwrap_err();
        assert!(err.contains("symbolic link"), "{err}");

        // Sources are isolated.
        assert!(registry.get(ItemSource::Junk, &file).is_none());
    }
}
