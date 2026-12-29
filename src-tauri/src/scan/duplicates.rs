//! Duplicate File Finder.
//!
//! Files are only ever considered duplicates when their *contents* are
//! identical — names are irrelevant. To avoid unnecessary I/O:
//!
//! 1. Files are grouped by exact size; unique sizes are discarded.
//! 2. A cheap fingerprint (first and last 16 KiB) splits each size group.
//! 3. Only files that still collide are hashed completely with BLAKE3.
//!    Full hashes are cached by (path, size, mtime, inode) for later scans.
//!
//! Cloud placeholders are never read, and extra hard links to the same file
//! are not reported (deleting one would free nothing).

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::context::Env;
use crate::error::AppResult;
use crate::registry::ItemSource;
use crate::scan::collect::{Candidate, Collectors, DuplicateCandidates};
use crate::scan::large_files::register_items;
use crate::scan::overview::walk_roots;
use crate::scan::walker::{IssueSummary, ScanControl};
use crate::scan::{FileItem, resolve_roots};
use crate::store::now_ms;

const SAMPLE: usize = 16 * 1024;
const CHUNK: usize = 1024 * 1024;
pub const MAX_GROUPS: usize = 5000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicatesRequest {
    #[serde(default)]
    pub roots: Vec<String>,
    pub min_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateFile {
    #[serde(flatten)]
    pub item: FileItem,
    /// Recommended copy to keep.
    pub keep: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub id: u64,
    /// Short content hash, for display.
    pub hash: String,
    /// Allocated size of one copy.
    pub size: u64,
    pub logical_size: u64,
    pub files: Vec<DuplicateFile>,
    /// Space freed by removing every copy except the recommended one.
    pub reclaimable: u64,
    pub keep_reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicatesResult {
    pub roots: Vec<String>,
    pub min_size: u64,
    pub groups: Vec<DuplicateGroup>,
    pub total_reclaimable: u64,
    pub duplicate_files: u64,
    pub files_compared: u64,
    pub bytes_hashed: u64,
    pub truncated: bool,
    pub issues: IssueSummary,
}

// ---------------------------------------------------------------- hash cache

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheRecord {
    path: String,
    size: u64,
    mtime: i64,
    ino: u64,
    hash: String,
    used: i64,
}

/// Persistent cache of full-content hashes.
pub struct HashCache {
    file: PathBuf,
    map: Mutex<HashMap<String, CacheRecord>>,
    dirty: AtomicBool,
}

const CACHE_LIMIT: usize = 100_000;

impl HashCache {
    pub fn load(file: PathBuf) -> Self {
        let records: Vec<CacheRecord> =
            std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let map = records.into_iter().map(|r| (r.path.clone(), r)).collect();
        Self { file, map: Mutex::new(map), dirty: AtomicBool::new(false) }
    }

    fn get(&self, c: &Candidate) -> Option<String> {
        let key = c.path.to_string_lossy();
        let mut map = self.map.lock().ok()?;
        let record = map.get_mut(key.as_ref())?;
        if record.size == c.size && record.mtime == c.mtime && record.ino == c.ino {
            record.used = now_ms();
            Some(record.hash.clone())
        } else {
            None
        }
    }

    fn put(&self, c: &Candidate, hash: &str) {
        if let Ok(mut map) = self.map.lock() {
            let path = c.path.to_string_lossy().into_owned();
            map.insert(path.clone(), CacheRecord { path, size: c.size, mtime: c.mtime, ino: c.ino, hash: hash.to_string(), used: now_ms() });
            self.dirty.store(true, Ordering::Relaxed);
        }
    }

    pub fn save(&self) {
        if !self.dirty.swap(false, Ordering::Relaxed) {
            return;
        }
        let mut records: Vec<CacheRecord> = match self.map.lock() {
            Ok(map) => map.values().cloned().collect(),
            Err(_) => return,
        };
        records.sort_by_key(|r| std::cmp::Reverse(r.used));
        records.truncate(CACHE_LIMIT);
        if let Some(dir) = self.file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(data) = serde_json::to_vec(&records) {
            let tmp = self.file.with_extension("json.tmp");
            if std::fs::write(&tmp, data).is_ok() {
                let _ = std::fs::rename(&tmp, &self.file);
            }
        }
    }

    pub fn clear(&self) {
        if let Ok(mut map) = self.map.lock() {
            map.clear();
        }
        let _ = std::fs::remove_file(&self.file);
    }

    pub fn len(&self) -> usize {
        self.map.lock().map(|m| m.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

// ------------------------------------------------------------------- hashing

/// Open for reading without following symlinks anywhere in the path, and
/// without polluting the page cache.
fn open_for_hashing(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW_ANY | libc::O_CLOEXEC).open(path)?;
    unsafe {
        libc::fcntl(file.as_raw_fd(), libc::F_NOCACHE, 1);
    }
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

fn read_exact_or_changed(file: &mut File, buf: &mut [u8]) -> io::Result<()> {
    file.read_exact(buf).map_err(|e| {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            io::Error::other("the file changed while it was being compared")
        } else {
            e
        }
    })
}

/// Fingerprint from the first and last 16 KiB (the whole file if small).
fn fingerprint(c: &Candidate) -> io::Result<[u8; 32]> {
    let mut file = open_for_hashing(&c.path)?;
    let mut hasher = blake3::Hasher::new();
    hasher.update(&c.size.to_le_bytes());
    let head = (c.size as usize).min(SAMPLE);
    let mut buf = vec![0u8; head];
    read_exact_or_changed(&mut file, &mut buf)?;
    hasher.update(&buf);
    if c.size as usize > SAMPLE * 2 {
        file.seek(SeekFrom::Start(c.size - SAMPLE as u64))?;
        buf.resize(SAMPLE, 0);
        read_exact_or_changed(&mut file, &mut buf)?;
        hasher.update(&buf);
    } else if c.size as usize > SAMPLE {
        let mut rest = Vec::new();
        file.read_to_end(&mut rest)?;
        hasher.update(&rest);
    }
    Ok(*hasher.finalize().as_bytes())
}

fn full_hash(c: &Candidate, control: &ScanControl, hashed: &AtomicU64) -> io::Result<String> {
    let mut file = open_for_hashing(&c.path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; CHUNK];
    let mut total = 0u64;
    loop {
        if control.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
        }
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
        hashed.fetch_add(n as u64, Ordering::Relaxed);
        control.progress.done.fetch_add(n as u64, Ordering::Relaxed);
    }
    if total != c.size {
        return Err(io::Error::other("the file changed while it was being compared"));
    }
    Ok(hasher.finalize().to_hex().to_string())
}

// --------------------------------------------------------------- the search

/// Choose which copy to keep: prefer copies outside Downloads, Desktop and
/// temporary folders, without "copy"/"(1)"-style names, then the oldest.
fn recommend_keep(env: &Env, files: &[Candidate]) -> (usize, String) {
    let downloads = env.home.join("Downloads");
    let desktop = env.home.join("Desktop");
    let library = env.home.join("Library");
    let score = |c: &Candidate| -> i64 {
        let mut penalty = 0i64;
        if c.path.starts_with(&downloads) {
            penalty += 40;
        }
        if c.path.starts_with(&desktop) {
            penalty += 15;
        }
        if c.path.starts_with(&library) {
            penalty += 10;
        }
        if env.user_temp.as_ref().is_some_and(|t| c.path.starts_with(t)) {
            penalty += 60;
        }
        let name = c.path.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        if name.contains(" copy") || name.starts_with("copy of") || name.ends_with(')') || name.ends_with(" 2") || name.ends_with(" 3") {
            penalty += 20;
        }
        penalty
    };
    let best = (0..files.len())
        .min_by(|&a, &b| {
            score(&files[a])
                .cmp(&score(&files[b]))
                .then(files[a].mtime.cmp(&files[b].mtime))
                .then(files[a].path.as_os_str().len().cmp(&files[b].path.as_os_str().len()))
                .then(files[a].path.cmp(&files[b].path))
        })
        .unwrap_or(0);
    let keep = &files[best];
    let mut reasons = Vec::new();
    if !keep.path.starts_with(&downloads) && files.iter().any(|f| f.path.starts_with(&downloads)) {
        reasons.push("outside Downloads");
    }
    if files.iter().all(|f| f.mtime >= keep.mtime) {
        reasons.push("oldest copy");
    }
    if reasons.is_empty() {
        reasons.push("best location");
    }
    let mut reason = reasons.join(", ");
    if let Some(first) = reason.get(..1) {
        reason = first.to_uppercase() + &reason[1..];
    }
    (best, reason)
}

/// Run stages 2 and 3 on size groups produced by a traversal.
pub fn find_duplicates(
    env: &Env,
    control: &ScanControl,
    size_groups: Vec<Vec<Candidate>>,
    source: ItemSource,
    roots: &[PathBuf],
) -> AppResult<(Vec<DuplicateGroup>, u64, u64, bool)> {
    // Different paths to the same inode are one file, not duplicates.
    let size_groups: Vec<Vec<Candidate>> = size_groups
        .into_iter()
        .map(|mut g| {
            g.sort_by(|a, b| a.path.cmp(&b.path));
            let mut seen = std::collections::HashSet::new();
            g.retain(|c| seen.insert((c.dev, c.ino)));
            g
        })
        .filter(|g| g.len() > 1)
        .collect();

    // Stage 2: fingerprints.
    control.progress.set_phase("Comparing files");
    let flat: Vec<Candidate> = size_groups.into_iter().flatten().collect();
    let files_compared = flat.len() as u64;
    control.progress.set_determinate(0, files_compared);
    let fingerprinted: Vec<(Candidate, [u8; 32])> = flat
        .into_par_iter()
        .filter_map(|c| {
            if control.is_cancelled() {
                return None;
            }
            let result = fingerprint(&c);
            control.progress.done.fetch_add(1, Ordering::Relaxed);
            match result {
                Ok(fp) => Some((c, fp)),
                Err(err) => {
                    control.record_issue(&c.path, &err);
                    None
                }
            }
        })
        .collect();
    control.check_cancelled()?;

    let mut by_fp: HashMap<(u64, [u8; 32]), Vec<Candidate>> = HashMap::new();
    for (c, fp) in fingerprinted {
        by_fp.entry((c.size, fp)).or_default().push(c);
    }
    let fp_groups: Vec<Vec<Candidate>> = by_fp.into_values().filter(|g| g.len() > 1).collect();

    // Stage 3: full hashes, only where the fingerprint did not already cover
    // the whole file.
    control.progress.set_phase("Verifying identical contents");
    let (covered, need_full): (Vec<_>, Vec<_>) = fp_groups.into_iter().partition(|g| g[0].size as usize <= SAMPLE * 2);
    let to_hash: Vec<Candidate> = need_full.into_iter().flatten().collect();
    let total_bytes: u64 = to_hash.iter().map(|c| c.size).sum();
    control.progress.set_determinate(0, total_bytes);
    let hashed = AtomicU64::new(0);
    let hashes: Vec<(Candidate, String)> = to_hash
        .into_par_iter()
        .filter_map(|c| {
            if control.is_cancelled() {
                return None;
            }
            if let Some(hash) = env.hash_cache.get(&c) {
                control.progress.done.fetch_add(c.size, Ordering::Relaxed);
                return Some((c, hash));
            }
            match full_hash(&c, control, &hashed) {
                Ok(hash) => {
                    env.hash_cache.put(&c, &hash);
                    Some((c, hash))
                }
                Err(err) => {
                    if err.kind() != io::ErrorKind::Interrupted {
                        control.record_issue(&c.path, &err);
                    }
                    None
                }
            }
        })
        .collect();
    env.hash_cache.save();
    control.check_cancelled()?;

    let mut by_hash: HashMap<(u64, String), Vec<Candidate>> = HashMap::new();
    for (c, hash) in hashes {
        by_hash.entry((c.size, hash)).or_default().push(c);
    }
    let mut final_groups: Vec<(String, Vec<Candidate>)> =
        by_hash.into_iter().filter(|(_, g)| g.len() > 1).map(|((_, h), g)| (h, g)).collect();
    for group in covered {
        // The fingerprint read the entire (small) file, so it is a full hash.
        if let Ok(fp) = fingerprint(&group[0]) {
            final_groups.push((blake3::Hash::from(fp).to_hex().to_string(), group));
        }
    }

    // Build results, largest savings first.
    let mut groups: Vec<DuplicateGroup> = final_groups
        .into_iter()
        .map(|(hash, mut files)| {
            files.sort_by(|a, b| a.path.cmp(&b.path));
            let (keep_index, keep_reason) = recommend_keep(env, &files);
            let size = files.iter().map(|f| f.alloc).max().unwrap_or(0);
            let reclaimable: u64 = files.iter().enumerate().filter(|(i, _)| *i != keep_index).map(|(_, f)| f.alloc).sum();
            let mut items: Vec<FileItem> = files
                .iter()
                .map(|f| FileItem::from_path(&f.path, f.alloc, f.size, f.mtime, false, None))
                .collect();
            register_items(env, source, roots, &mut items);
            DuplicateGroup {
                id: 0,
                hash: hash.chars().take(12).collect(),
                size,
                logical_size: files[0].size,
                reclaimable,
                files: items.into_iter().enumerate().map(|(i, item)| DuplicateFile { item, keep: i == keep_index }).collect(),
                keep_reason,
            }
        })
        .collect();
    groups.sort_by(|a, b| b.reclaimable.cmp(&a.reclaimable).then_with(|| a.hash.cmp(&b.hash)));
    let truncated = groups.len() > MAX_GROUPS;
    groups.truncate(MAX_GROUPS);
    for (i, group) in groups.iter_mut().enumerate() {
        group.id = i as u64 + 1;
        let members = group.files.iter().map(|f| PathBuf::from(&f.item.path)).collect();
        env.registry.set_group(source, group.id, members);
    }
    Ok((groups, files_compared, hashed.load(Ordering::Relaxed), truncated))
}

pub fn run(env: &Env, control: &ScanControl, request: DuplicatesRequest) -> AppResult<DuplicatesResult> {
    env.registry.clear(ItemSource::Duplicates);
    let settings = env.store.settings();
    let min_size = request.min_size.unwrap_or(settings.duplicate_min_bytes).max(1);
    let raw_roots = if request.roots.is_empty() { settings.scan_locations.clone() } else { request.roots };
    let roots = resolve_roots(&raw_roots, &env.home)?;

    control.progress.set_phase("Finding files with matching sizes");
    let mut collectors = Collectors::new(&env.locations);
    collectors.duplicates =
        Some(DuplicateCandidates::new(min_size, settings.duplicates_include_library, settings.skip_hidden_files));
    walk_roots(env, control, &collectors, &roots)?;
    control.check_cancelled()?;
    let size_groups = collectors.duplicates.take().expect("collector").into_groups();

    let (groups, files_compared, bytes_hashed, truncated) =
        find_duplicates(env, control, size_groups, ItemSource::Duplicates, &roots)?;
    Ok(DuplicatesResult {
        roots: roots.iter().map(|r| r.to_string_lossy().into_owned()).collect(),
        min_size,
        total_reclaimable: groups.iter().map(|g| g.reclaimable).sum(),
        duplicate_files: groups.iter().map(|g| g.files.len() as u64 - 1).sum(),
        groups,
        files_compared,
        bytes_hashed,
        truncated,
        issues: control.issues(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn candidate(path: &Path) -> Candidate {
        let meta = fs::metadata(path).unwrap();
        use std::os::unix::fs::MetadataExt;
        Candidate { path: path.to_path_buf(), dev: meta.dev(), ino: meta.ino(), size: meta.len(), alloc: meta.blocks() * 512, mtime: meta.mtime() }
    }

    #[test]
    fn fingerprint_distinguishes_head_and_tail() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let mut a = vec![0u8; 200_000];
        let mut b = a.clone();
        fs::write(root.join("a"), &a).unwrap();
        fs::write(root.join("same"), &a).unwrap();
        b[199_999] = 1; // differs only in the last byte
        fs::write(root.join("b"), &b).unwrap();
        a[100_000] = 7; // differs only in the middle (fingerprint can't see it)
        fs::write(root.join("middle"), &a).unwrap();

        let ca = candidate(&root.join("a"));
        assert_eq!(fingerprint(&ca).unwrap(), fingerprint(&candidate(&root.join("same"))).unwrap());
        assert_ne!(fingerprint(&ca).unwrap(), fingerprint(&candidate(&root.join("b"))).unwrap());
        // Same fingerprint, but the full hash must tell them apart.
        let cm = candidate(&root.join("middle"));
        assert_eq!(fingerprint(&ca).unwrap(), fingerprint(&cm).unwrap());
        let control = ScanControl::detached();
        let counter = AtomicU64::new(0);
        assert_ne!(full_hash(&ca, &control, &counter).unwrap(), full_hash(&cm, &control, &counter).unwrap());
    }

    #[test]
    fn refuses_symlinked_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::write(root.join("real"), vec![1u8; 10]).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
        let mut c = candidate(&root.join("real"));
        c.path = root.join("link");
        assert!(fingerprint(&c).is_err());
    }
}
