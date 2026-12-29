//! Fast directory enumeration built on macOS `getattrlistbulk(2)`.
//!
//! A single `getattrlistbulk` call returns the name, type, sizes, link count,
//! modification time and mount status for hundreds of directory entries at
//! once, instead of one `lstat` per entry. This is the same primitive Finder
//! and Spotlight use, and is several times faster than `readdir` + `lstat` on
//! large trees. If a filesystem rejects the call we fall back to `std::fs`.
//!
//! Directories are opened with `O_NOFOLLOW | O_NOFOLLOW_ANY`, so traversal can
//! never be redirected through a symbolic link — even one swapped in mid-scan.

use std::cell::RefCell;
use std::ffi::{CString, OsStr, OsString};
use std::io;
use std::os::macos::fs::MetadataExt as MacMetadataExt;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// File is a cloud placeholder whose contents are not on disk (iCloud, File Provider).
pub const SF_DATALESS: u32 = 0x4000_0000;
/// Protected by System Integrity Protection.
pub const SF_RESTRICTED: u32 = 0x0008_0000;
/// User "locked" flag (Finder › Get Info › Locked).
pub const UF_IMMUTABLE: u32 = 0x0000_0002;
/// System immutable flag.
pub const SF_IMMUTABLE: u32 = 0x0002_0000;

// Constants missing from the `libc` crate.
const ATTR_CMN_ERROR: u32 = 0x2000_0000;
const DIR_MNTSTATUS_MNTPOINT: u32 = 0x1;
const DIR_MNTSTATUS_TRIGGER: u32 = 0x2;

// `fsobj_type_t` values from <sys/vnode.h>.
const VREG: u32 = 1;
const VDIR: u32 = 2;
const VLNK: u32 = 5;

const COMMON_ATTRS: u32 = libc::ATTR_CMN_RETURNED_ATTRS
    | libc::ATTR_CMN_NAME
    | ATTR_CMN_ERROR
    | libc::ATTR_CMN_DEVID
    | libc::ATTR_CMN_OBJTYPE
    | libc::ATTR_CMN_MODTIME
    | libc::ATTR_CMN_FLAGS
    | libc::ATTR_CMN_FILEID;
const DIR_ATTRS: u32 = libc::ATTR_DIR_MOUNTSTATUS;
const FILE_ATTRS: u32 = libc::ATTR_FILE_LINKCOUNT
    | libc::ATTR_FILE_TOTALSIZE
    | libc::ATTR_FILE_ALLOCSIZE
    | libc::ATTR_FILE_DATALENGTH;

const BULK_BUFFER_SIZE: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

/// Metadata for one directory entry, as returned by the kernel.
#[derive(Debug, Clone)]
pub struct RawEntry {
    pub name: OsString,
    pub kind: EntryKind,
    pub dev: u64,
    pub ino: u64,
    /// Modification time, seconds since the Unix epoch.
    pub mtime: i64,
    /// BSD file flags (`st_flags`).
    pub flags: u32,
    pub nlink: u32,
    /// Logical size of all forks.
    pub logical_size: u64,
    /// Bytes actually allocated on disk for all forks.
    pub alloc_size: u64,
    /// Logical size of the data fork (what is read when hashing contents).
    pub data_size: u64,
    /// Directory is a mount point or an automount trigger.
    pub is_mount_point: bool,
    /// Non-zero errno when the kernel could not read this entry's attributes.
    pub error: i32,
}

impl RawEntry {
    pub fn is_dataless(&self) -> bool {
        self.flags & SF_DATALESS != 0
    }

    pub fn name_lossy(&self) -> std::borrow::Cow<'_, str> {
        self.name.to_string_lossy()
    }
}

thread_local! {
    static BULK_BUFFER: RefCell<Vec<u8>> = RefCell::new(vec![0u8; BULK_BUFFER_SIZE]);
}

struct Fd(libc::c_int);

impl Drop for Fd {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.0);
        }
    }
}

fn c_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))
}

/// Open a directory without following symbolic links anywhere in the path.
///
/// `O_NOFOLLOW_ANY` (macOS 11+) fails with `ELOOP` if *any* path component is
/// a symlink. It must not be combined with `O_NOFOLLOW` (that is `EINVAL`).
/// There is deliberately no lenient fallback: callers pass canonical paths
/// (e.g. `/private/var`, never `/var`), and anything else is refused.
fn open_dir_nofollow(path: &Path) -> io::Result<Fd> {
    let c = c_path(path)?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW_ANY;
    let fd = unsafe { libc::open(c.as_ptr(), flags) };
    if fd >= 0 { Ok(Fd(fd)) } else { Err(io::Error::last_os_error()) }
}

/// Read every entry of `path` into `out` (cleared first).
pub fn read_dir(path: &Path, out: &mut Vec<RawEntry>) -> io::Result<()> {
    out.clear();
    let fd = open_dir_nofollow(path)?;
    match read_bulk(&fd, out) {
        Ok(()) => Ok(()),
        Err(err) if matches!(err.raw_os_error(), Some(libc::ENOTSUP) | Some(libc::EINVAL)) => {
            out.clear();
            read_dir_fallback(path, out)
        }
        Err(err) => Err(err),
    }
}

fn read_bulk(fd: &Fd, out: &mut Vec<RawEntry>) -> io::Result<()> {
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: COMMON_ATTRS,
        volattr: 0,
        dirattr: DIR_ATTRS,
        fileattr: FILE_ATTRS,
        forkattr: 0,
    };
    BULK_BUFFER.with(|cell| {
        let mut buf = cell.borrow_mut();
        loop {
            // SAFETY: `attrs` and `buf` are valid for the duration of the call and
            // the kernel writes at most `buf.len()` bytes.
            let count = unsafe {
                libc::getattrlistbulk(
                    fd.0,
                    &mut attrs as *mut libc::attrlist as *mut libc::c_void,
                    buf.as_mut_ptr() as *mut libc::c_void,
                    buf.len(),
                    libc::FSOPT_PACK_INVAL_ATTRS as u64,
                )
            };
            if count < 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                return Err(err);
            }
            if count == 0 {
                return Ok(());
            }
            parse_bulk_buffer(&buf, count as usize, out)?;
        }
    })
}

/// Little cursor over a packed attribute buffer. All reads are unaligned-safe.
struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl Cursor<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let bytes = self.buf.get(self.pos..self.pos + N)?;
        self.pos += N;
        bytes.try_into().ok()
    }
    fn u32(&mut self) -> Option<u32> {
        self.take::<4>().map(u32::from_ne_bytes)
    }
    fn i32(&mut self) -> Option<i32> {
        self.take::<4>().map(i32::from_ne_bytes)
    }
    fn i64(&mut self) -> Option<i64> {
        self.take::<8>().map(i64::from_ne_bytes)
    }
    fn u64(&mut self) -> Option<u64> {
        self.take::<8>().map(u64::from_ne_bytes)
    }
}

fn corrupt() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "malformed getattrlistbulk buffer")
}

fn parse_bulk_buffer(buf: &[u8], count: usize, out: &mut Vec<RawEntry>) -> io::Result<()> {
    let mut start = 0usize;
    for _ in 0..count {
        let len_bytes = buf.get(start..start + 4).ok_or_else(corrupt)?;
        let len = u32::from_ne_bytes(len_bytes.try_into().unwrap()) as usize;
        if len < 4 || start + len > buf.len() {
            return Err(corrupt());
        }
        if let Some(entry) = parse_entry(&buf[start..start + len]) {
            out.push(entry);
        }
        start += len;
    }
    Ok(())
}

/// Parse one packed entry.
///
/// ```text
/// u32 length | attribute_set_t returned | u32 error | attrreference_t name |
/// dev_t devid | fsobj_type_t type | timespec modtime | u32 flags | u64 fileid |
/// [directories only]      u32 mountstatus
/// [non-directories only]  u32 linkcount | off_t totalsize | off_t allocsize | off_t datalength
/// <variable-length name data>
/// ```
///
/// `ATTR_CMN_RETURNED_ATTRS` is always first and `ATTR_CMN_ERROR` always
/// immediately follows it; the remaining attributes appear in bit order.
/// `FSOPT_PACK_INVAL_ATTRS` zero-fills unsupported *common* attributes, but
/// the kernel packs the directory group only for directories and the file
/// group only for non-directories (verified empirically on APFS), so the
/// fixed part is 76 bytes for directories and 100 bytes for everything else.
fn parse_entry(entry: &[u8]) -> Option<RawEntry> {
    let mut c = Cursor { buf: entry, pos: 4 };
    let returned_common = c.u32()?;
    let _returned_vol = c.u32()?;
    let returned_dir = c.u32()?;
    let returned_file = c.u32()?;
    let _returned_fork = c.u32()?;

    let error = c.u32()? as i32;

    let name_ref_pos = c.pos;
    let name_offset = c.i32()?;
    let name_length = c.u32()? as usize;

    if returned_common & libc::ATTR_CMN_NAME == 0 || name_length == 0 {
        return None;
    }
    let name_start = usize::try_from(name_ref_pos as i64 + name_offset as i64).ok()?;
    let mut name = entry.get(name_start..name_start.checked_add(name_length)?)?;
    // The length includes the trailing NUL.
    if let Some(pos) = name.iter().position(|&b| b == 0) {
        name = &name[..pos];
    }
    if name.is_empty() {
        return None;
    }
    let name = OsStr::from_bytes(name).to_os_string();

    if error != 0 {
        // Only the name is meaningful for an entry the kernel could not stat.
        return Some(RawEntry {
            name,
            kind: EntryKind::Other,
            dev: 0,
            ino: 0,
            mtime: 0,
            flags: 0,
            nlink: 1,
            logical_size: 0,
            alloc_size: 0,
            data_size: 0,
            is_mount_point: false,
            error,
        });
    }

    let dev = c.i32()? as u32 as u64;
    let obj_type = c.u32()?;
    let mtime = c.i64()?;
    let _mtime_nsec = c.i64()?;
    let flags = c.u32()?;
    let file_id = c.u64()?;

    let kind = if returned_common & libc::ATTR_CMN_OBJTYPE == 0 {
        EntryKind::Other
    } else {
        match obj_type {
            VREG => EntryKind::File,
            VDIR => EntryKind::Dir,
            VLNK => EntryKind::Symlink,
            _ => EntryKind::Other,
        }
    };

    let mut raw = RawEntry {
        name,
        kind,
        dev,
        ino: file_id,
        mtime,
        flags,
        nlink: 1,
        logical_size: 0,
        alloc_size: 0,
        data_size: 0,
        is_mount_point: false,
        error: 0,
    };

    if obj_type == VDIR {
        let mount_status = c.u32()?;
        raw.is_mount_point = returned_dir & libc::ATTR_DIR_MOUNTSTATUS != 0
            && mount_status & (DIR_MNTSTATUS_MNTPOINT | DIR_MNTSTATUS_TRIGGER) != 0;
    } else {
        let link_count = c.u32()?;
        let total_size = c.i64()?;
        let alloc_size = c.i64()?;
        let data_length = c.i64()?;
        if returned_file & libc::ATTR_FILE_LINKCOUNT != 0 {
            raw.nlink = link_count.max(1);
        }
        if returned_file & libc::ATTR_FILE_TOTALSIZE != 0 {
            raw.logical_size = total_size.max(0) as u64;
        }
        if returned_file & libc::ATTR_FILE_ALLOCSIZE != 0 {
            raw.alloc_size = alloc_size.max(0) as u64;
        }
        if returned_file & libc::ATTR_FILE_DATALENGTH != 0 {
            raw.data_size = data_length.max(0) as u64;
        }
    }

    // Sanity check: the fixed-size attributes must end before the name data.
    if c.pos > name_start {
        return None;
    }
    Some(raw)
}

/// Portable fallback using `readdir` + `lstat`.
fn read_dir_fallback(path: &Path, out: &mut Vec<RawEntry>) -> io::Result<()> {
    let parent_dev = std::fs::symlink_metadata(path)?.dev();
    for entry in std::fs::read_dir(path)? {
        let Ok(entry) = entry else { continue };
        match entry.metadata() {
            Ok(meta) => {
                let mut raw = entry_from_metadata(entry.file_name(), &meta);
                raw.is_mount_point = raw.kind == EntryKind::Dir && meta.dev() != parent_dev;
                out.push(raw);
            }
            Err(err) => out.push(RawEntry {
                name: entry.file_name(),
                kind: EntryKind::Other,
                dev: 0,
                ino: 0,
                mtime: 0,
                flags: 0,
                nlink: 1,
                logical_size: 0,
                alloc_size: 0,
                data_size: 0,
                is_mount_point: false,
                error: err.raw_os_error().unwrap_or(libc::EIO),
            }),
        }
    }
    Ok(())
}

fn entry_from_metadata(name: OsString, meta: &std::fs::Metadata) -> RawEntry {
    let ft = meta.file_type();
    let kind = if ft.is_symlink() {
        EntryKind::Symlink
    } else if ft.is_dir() {
        EntryKind::Dir
    } else if ft.is_file() {
        EntryKind::File
    } else {
        EntryKind::Other
    };
    let is_dir = kind == EntryKind::Dir;
    RawEntry {
        name,
        kind,
        dev: meta.dev(),
        ino: meta.ino(),
        mtime: meta.mtime(),
        flags: meta.st_flags(),
        nlink: if is_dir { 1 } else { meta.nlink() as u32 },
        logical_size: if is_dir { 0 } else { meta.len() },
        alloc_size: if is_dir { 0 } else { meta.blocks() * 512 },
        data_size: if is_dir { 0 } else { meta.len() },
        is_mount_point: false,
        error: 0,
    }
}

/// `lstat` a single path into a [`RawEntry`]. Never follows a final symlink.
pub fn stat_nofollow(path: &Path) -> io::Result<RawEntry> {
    let meta = std::fs::symlink_metadata(path)?;
    let name = path.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| OsString::from_vec(b"/".to_vec()));
    Ok(entry_from_metadata(name, &meta))
}

/// `lstat` that also fails with `ELOOP` if *any* ancestor directory of the
/// path is a symbolic link. Used to re-verify an item right before removal:
/// the parent is opened with `O_NOFOLLOW_ANY` and the item is examined with
/// `fstatat(AT_SYMLINK_NOFOLLOW)` relative to that descriptor.
pub fn lstat_strict(path: &Path) -> io::Result<RawEntry> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "path has no parent");
    let parent = path.parent().ok_or_else(invalid)?;
    let name = path.file_name().ok_or_else(invalid)?;
    let dir = open_dir_nofollow(parent)?;
    let c_name = CString::new(name.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "name contains a NUL byte"))?;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(dir.0, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let kind = match st.st_mode & libc::S_IFMT {
        libc::S_IFDIR => EntryKind::Dir,
        libc::S_IFREG => EntryKind::File,
        libc::S_IFLNK => EntryKind::Symlink,
        _ => EntryKind::Other,
    };
    let is_dir = kind == EntryKind::Dir;
    Ok(RawEntry {
        name: name.to_os_string(),
        kind,
        dev: st.st_dev as u32 as u64,
        ino: st.st_ino,
        mtime: st.st_mtime,
        flags: st.st_flags,
        nlink: st.st_nlink as u32,
        logical_size: if is_dir { 0 } else { st.st_size.max(0) as u64 },
        alloc_size: if is_dir { 0 } else { st.st_blocks.max(0) as u64 * 512 },
        data_size: if is_dir { 0 } else { st.st_size.max(0) as u64 },
        is_mount_point: false,
        error: 0,
    })
}

/// Time an item was added to its parent directory (`ATTR_CMN_ADDEDTIME`).
/// For items in the Trash this is when they were trashed.
pub fn added_time(path: &Path) -> Option<i64> {
    let c = c_path(path).ok()?;
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: libc::ATTR_CMN_RETURNED_ATTRS | libc::ATTR_CMN_ADDEDTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    // u32 length + attribute_set_t (20) + timespec (16)
    let mut buf = [0u8; 64];
    let rc = unsafe {
        libc::getattrlist(
            c.as_ptr(),
            &mut attrs as *mut libc::attrlist as *mut libc::c_void,
            buf.as_mut_ptr() as *mut libc::c_void,
            buf.len(),
            libc::FSOPT_NOFOLLOW,
        )
    };
    if rc != 0 {
        return None;
    }
    let mut c = Cursor { buf: &buf, pos: 4 };
    let returned = c.u32()?;
    c.pos = 24;
    if returned & libc::ATTR_CMN_ADDEDTIME == 0 {
        return None;
    }
    c.i64()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    fn find<'a>(entries: &'a [RawEntry], name: &str) -> &'a RawEntry {
        entries.iter().find(|e| e.name == OsStr::new(name)).unwrap_or_else(|| panic!("{name} missing"))
    }

    /// Temp dirs live under `/var`, which is a symlink to `/private/var`;
    /// canonicalise like the scanner does for every root.
    fn canonical_tempdir() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap();
        (dir, path)
    }

    #[test]
    fn bulk_reader_matches_lstat() {
        let (_guard, root) = canonical_tempdir();
        let root = root.as_path();
        let mut f = fs::File::create(root.join("small.txt")).unwrap();
        f.write_all(b"hello").unwrap();
        let big = vec![7u8; 300_000];
        fs::write(root.join("big.bin"), &big).unwrap();
        fs::create_dir(root.join("sub dir")).unwrap();
        std::os::unix::fs::symlink(root.join("big.bin"), root.join("link")).unwrap();
        fs::hard_link(root.join("big.bin"), root.join("hard")).unwrap();
        fs::write(root.join("ünïcödé ✓.txt"), b"x").unwrap();

        let mut entries = Vec::new();
        read_dir(root, &mut entries).unwrap();
        assert_eq!(entries.len(), 6);

        for e in &entries {
            let meta = fs::symlink_metadata(root.join(&e.name)).unwrap();
            assert_eq!(e.ino, meta.ino(), "inode for {:?}", e.name);
            assert_eq!(e.mtime, meta.mtime(), "mtime for {:?}", e.name);
            if e.kind == EntryKind::File {
                assert_eq!(e.logical_size, meta.len());
                assert_eq!(e.alloc_size, meta.blocks() * 512, "alloc for {:?}", e.name);
            }
        }
        assert_eq!(find(&entries, "small.txt").kind, EntryKind::File);
        assert_eq!(find(&entries, "big.bin").data_size, 300_000);
        assert_eq!(find(&entries, "big.bin").nlink, 2);
        assert_eq!(find(&entries, "sub dir").kind, EntryKind::Dir);
        assert!(!find(&entries, "sub dir").is_mount_point);
        assert_eq!(find(&entries, "link").kind, EntryKind::Symlink);
        assert_eq!(find(&entries, "ünïcödé ✓.txt").logical_size, 1);
    }

    #[test]
    fn refuses_to_open_symlinked_directory() {
        let (_guard, root) = canonical_tempdir();
        fs::create_dir(root.join("real")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
        let mut entries = Vec::new();
        assert!(read_dir(&root.join("alias"), &mut entries).is_err());
        // A path *through* a symlinked directory must be rejected too.
        fs::create_dir(root.join("real/inner")).unwrap();
        assert!(read_dir(&root.join("alias/inner"), &mut entries).is_err());
        assert!(read_dir(&root.join("real/inner"), &mut entries).is_ok());
        // Non-canonical system paths (/var -> /private/var) are refused as well.
        assert!(read_dir(Path::new("/var"), &mut entries).is_err());
    }

    #[test]
    fn large_directory_spans_multiple_bulk_calls() {
        let (_guard, root) = canonical_tempdir();
        for i in 0..3000 {
            fs::write(root.join(format!("file-with-a-fairly-long-name-{i:05}.dat")), b"").unwrap();
        }
        fs::create_dir(root.join("a-directory-among-files")).unwrap();
        let mut entries = Vec::new();
        read_dir(&root, &mut entries).unwrap();
        assert_eq!(entries.len(), 3001);
        assert_eq!(entries.iter().filter(|e| e.kind == EntryKind::Dir).count(), 1);
    }

    #[test]
    fn detects_mount_points() {
        // /System/Volumes/Data is the data volume's mount point on every modern Mac.
        let mut entries = Vec::new();
        if read_dir(Path::new("/System/Volumes"), &mut entries).is_ok() {
            if let Some(data) = entries.iter().find(|e| e.name == OsStr::new("Data")) {
                assert!(data.is_mount_point);
            }
        }
    }
}
