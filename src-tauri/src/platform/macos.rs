//! Native macOS integration: process I/O policy, Trash, Finder, icons,
//! privacy (TCC) state and running processes.

use std::collections::HashSet;
use std::ffi::{CStr, OsStr};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use objc2::AnyThread;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSWorkspace};
use objc2_foundation::{
    NSArray, NSDictionary, NSError, NSFileManager, NSNumber, NSPoint, NSRect, NSSize, NSString,
    NSURL, NSURLResourceKey,
};

unsafe extern "C" {
    fn setiopolicy_np(iotype: libc::c_int, scope: libc::c_int, policy: libc::c_int) -> libc::c_int;
}

// From <sys/resource.h> (verified against the SDK headers).
const IOPOL_TYPE_VFS_ATIME_UPDATES: libc::c_int = 2;
const IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES: libc::c_int = 3;
const IOPOL_TYPE_VFS_TRIGGER_RESOLVE: libc::c_int = 5;
const IOPOL_SCOPE_PROCESS: libc::c_int = 0;
const IOPOL_ATIME_UPDATES_OFF: libc::c_int = 1;
const IOPOL_MATERIALIZE_DATALESS_FILES_OFF: libc::c_int = 1;
const IOPOL_VFS_TRIGGER_RESOLVE_OFF: libc::c_int = 1;

/// Configure process-wide I/O policies. Called once at startup.
///
/// * Never materialise "dataless" cloud placeholders (iCloud Drive, Dropbox,
///   OneDrive…): reading one fails instead of silently downloading it.
/// * Never resolve automount triggers (e.g. `/System/Volumes/Data/home`).
/// * Don't update access times while scanning or hashing, so analysis never
///   changes file metadata.
/// * Raise the open-file soft limit for parallel traversal.
pub fn init_process_policies() {
    unsafe {
        setiopolicy_np(
            IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES,
            IOPOL_SCOPE_PROCESS,
            IOPOL_MATERIALIZE_DATALESS_FILES_OFF,
        );
        setiopolicy_np(IOPOL_TYPE_VFS_TRIGGER_RESOLVE, IOPOL_SCOPE_PROCESS, IOPOL_VFS_TRIGGER_RESOLVE_OFF);
        setiopolicy_np(IOPOL_TYPE_VFS_ATIME_UPDATES, IOPOL_SCOPE_PROCESS, IOPOL_ATIME_UPDATES_OFF);

        let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 {
            let target = limit.rlim_max.min(8192);
            if limit.rlim_cur < target {
                limit.rlim_cur = target;
                libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
            }
        }
    }
}

/// The current user's home directory (canonical).
pub fn home_dir() -> PathBuf {
    let raw = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .or_else(passwd_home)
        .unwrap_or_else(|| PathBuf::from("/"));
    std::fs::canonicalize(&raw).unwrap_or(raw)
}

fn passwd_home() -> Option<PathBuf> {
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            return None;
        }
        let dir = CStr::from_ptr((*pw).pw_dir);
        Some(PathBuf::from(OsStr::from_bytes(dir.to_bytes())))
    }
}

pub fn current_uid() -> u32 {
    unsafe { libc::getuid() }
}

pub fn user_name() -> String {
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_name.is_null() {
            return String::new();
        }
        CStr::from_ptr((*pw).pw_name).to_string_lossy().into_owned()
    }
}

/// Per-user temporary or cache directory under `/private/var/folders`.
fn darwin_user_dir(name: libc::c_int) -> Option<PathBuf> {
    let mut buf = vec![0u8; 1024];
    let n = unsafe { libc::confstr(name, buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if n == 0 || n > buf.len() {
        return None;
    }
    let s = CStr::from_bytes_until_nul(&buf).ok()?;
    let path = PathBuf::from(OsStr::from_bytes(s.to_bytes()));
    std::fs::canonicalize(path).ok()
}

pub fn user_temp_dir() -> Option<PathBuf> {
    darwin_user_dir(libc::_CS_DARWIN_USER_TEMP_DIR)
}

pub fn user_cache_dir() -> Option<PathBuf> {
    darwin_user_dir(libc::_CS_DARWIN_USER_CACHE_DIR)
}

/// The outermost `.app` bundle containing `path`, if any.
pub fn outermost_app_bundle(path: &Path) -> Option<PathBuf> {
    let mut acc = PathBuf::new();
    for component in path.components() {
        acc.push(component);
        if acc.extension().is_some_and(|e| e.eq_ignore_ascii_case("app")) {
            return Some(acc);
        }
    }
    None
}

/// The app bundle this process runs from; `None` for a development build.
pub fn own_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    outermost_app_bundle(&exe).filter(|bundle| exe.starts_with(bundle.join("Contents")))
}

/// For a process that isn't an app (a development build), the app macOS
/// holds responsible for it, whose privacy permissions — such as Full Disk
/// Access — apply to it: the nearest ancestor process that runs from an app
/// bundle (Terminal, an editor…).
pub fn responsible_app_name() -> Option<String> {
    let mut pid = unsafe { libc::getppid() };
    for _ in 0..64 {
        if pid <= 1 {
            return None;
        }
        if let Some(app) = process_path(pid).as_deref().and_then(outermost_app_bundle) {
            return app.file_stem().map(|s| s.to_string_lossy().into_owned());
        }
        pid = parent_pid(pid)?;
    }
    None
}

fn process_path(pid: libc::pid_t) -> Option<PathBuf> {
    let mut buf = vec![0u8; 4096];
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    Some(PathBuf::from(OsStr::from_bytes(&buf[..n as usize])))
}

fn parent_pid(pid: libc::pid_t) -> Option<libc::pid_t> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
    (n == size).then_some(info.pbi_ppid as libc::pid_t)
}

/// Whether this process has Full Disk Access.
///
/// The TCC databases are readable only with Full Disk Access; without it,
/// `open` fails with `EPERM` even though Unix permissions would allow it.
pub fn has_full_disk_access() -> bool {
    let home = home_dir();
    let probes = [
        home.join("Library/Application Support/com.apple.TCC/TCC.db"),
        PathBuf::from("/Library/Application Support/com.apple.TCC/TCC.db"),
        home.join("Library/Safari/Bookmarks.plist"),
    ];
    probes.iter().any(|p| std::fs::File::open(p).is_ok())
}

/// Translate an `NSError` into an `io::Error`, preserving POSIX codes.
fn nserror_to_io(err: &NSError) -> io::Error {
    autoreleasepool(|_| {
        let domain = err.domain().to_string();
        let code = err.code() as i32;
        if domain == "NSPOSIXErrorDomain" {
            return io::Error::from_raw_os_error(code);
        }
        // Foundation wraps the POSIX error in NSUnderlyingErrorKey.
        let info = err.userInfo();
        let underlying_key = NSString::from_str("NSUnderlyingError");
        if let Some(underlying) = info.objectForKey(&underlying_key) {
            if let Some(inner) = underlying.downcast_ref::<NSError>() {
                if inner.domain().to_string() == "NSPOSIXErrorDomain" {
                    return io::Error::from_raw_os_error(inner.code() as i32);
                }
            }
        }
        let errno = match code {
            4 | 260 => Some(libc::ENOENT),      // NSFileNoSuchFileError / NSFileReadNoSuchFileError
            257 | 513 => Some(libc::EACCES),    // No permission (read / write)
            640 => Some(libc::ENOSPC),          // NSFileWriteOutOfSpaceError
            642 => Some(libc::EROFS),           // NSFileWriteVolumeReadOnlyError
            3328 => Some(libc::ENOTSUP),        // NSFeatureUnsupportedError (no Trash on volume)
            _ => None,
        };
        match errno {
            Some(e) => io::Error::from_raw_os_error(e),
            None => io::Error::other(err.localizedDescription().to_string()),
        }
    })
}

fn file_url(path: &Path) -> Retained<NSURL> {
    NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()))
}

/// Move an item to the Trash of its volume using `NSFileManager`, exactly as
/// Finder's "Move to Trash" does. Returns the item's new location.
pub fn move_to_trash(path: &Path) -> io::Result<Option<PathBuf>> {
    autoreleasepool(|_| {
        let manager = NSFileManager::defaultManager();
        let url = file_url(path);
        let mut resulting: Option<Retained<NSURL>> = None;
        match manager.trashItemAtURL_resultingItemURL_error(&url, Some(&mut resulting)) {
            Ok(()) => Ok(resulting.and_then(|u| u.path()).map(|p| PathBuf::from(p.to_string()))),
            Err(err) => Err(nserror_to_io(&err)),
        }
    })
}

/// Select the given items in a Finder window.
pub fn reveal_in_finder(paths: &[PathBuf]) {
    autoreleasepool(|_| {
        let urls: Vec<Retained<NSURL>> = paths.iter().map(|p| file_url(p)).collect();
        let array = NSArray::from_retained_slice(&urls);
        NSWorkspace::sharedWorkspace().activateFileViewerSelectingURLs(&array);
    });
}

/// Open an item with its default application (folders open in Finder).
pub fn open_with_default_app(path: &Path) -> bool {
    autoreleasepool(|_| NSWorkspace::sharedWorkspace().openURL(&file_url(path)))
}

/// Open System Settings › Privacy & Security › Full Disk Access.
pub fn open_full_disk_access_settings() -> io::Result<()> {
    Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        .status()
        .map(|_| ())
}

/// Render the Finder icon for a file or bundle as PNG bytes.
pub fn icon_png(path: &Path, size: f64) -> Option<Vec<u8>> {
    autoreleasepool(|_| {
        let workspace = NSWorkspace::sharedWorkspace();
        let image = workspace.iconForFile(&NSString::from_str(&path.to_string_lossy()));
        let mut rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(size, size));
        // SAFETY: `rect` is a valid pointer for the duration of the call.
        let cg_image = unsafe { image.CGImageForProposedRect_context_hints(&mut rect, None, None) }?;
        let rep = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg_image);
        let properties = NSDictionary::<NSBitmapImageRepPropertyKey, AnyObject>::new();
        // SAFETY: an empty properties dictionary is always valid.
        let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }?;
        Some(data.to_vec())
    })
}

/// Read a numeric resource value (e.g. a volume capacity) for a path.
pub fn url_resource_i64(path: &Path, key: &NSURLResourceKey) -> Option<i64> {
    autoreleasepool(|_| {
        let url = file_url(path);
        let keys = NSArray::from_slice(&[key]);
        let values = url.resourceValuesForKeys_error(&keys).ok()?;
        let value = values.objectForKey(key)?;
        let number = value.downcast_ref::<NSNumber>()?;
        Some(number.longLongValue())
    })
}

fn all_pids() -> Vec<libc::pid_t> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0 as libc::pid_t; count as usize + 64];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr() as *mut libc::c_void, bytes) };
    if filled <= 0 {
        return Vec::new();
    }
    pids.truncate(filled as usize);
    pids.retain(|&pid| pid > 0);
    pids
}

/// Paths of every `.app` bundle that currently has a running process
/// (including helpers nested inside other bundles).
pub fn running_app_bundles() -> HashSet<PathBuf> {
    let mut bundles = HashSet::new();
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    for pid in all_pids() {
        let len = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
        if len <= 0 {
            continue;
        }
        let exe = Path::new(OsStr::from_bytes(&buf[..len as usize]));
        // Record every enclosing `.app` (e.g. Xcode.app and Simulator.app inside it).
        for ancestor in exe.ancestors() {
            if ancestor.extension().is_some_and(|e| e.eq_ignore_ascii_case("app")) {
                bundles.insert(ancestor.to_path_buf());
            }
        }
    }
    bundles
}

/// Lower-case names of every running process (all users).
pub fn running_process_names() -> HashSet<String> {
    let mut names = HashSet::new();
    let mut buf = [0u8; 256];
    for pid in all_pids() {
        let len = unsafe { libc::proc_name(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
        if len > 0 {
            names.insert(String::from_utf8_lossy(&buf[..len as usize]).to_ascii_lowercase());
        }
    }
    names
}

// <sys/proc_info.h>: not exposed by the libc crate. Layout verified with the
// SDK (sizeof(struct vnode_fdinfowithpath) == 1200, pvip at offset 24).
const PROC_PIDFDVNODEPATHINFO: libc::c_int = 2;

#[repr(C)]
struct ProcFileInfo {
    fi_openflags: u32,
    fi_status: u32,
    fi_offset: i64,
    fi_type: i32,
    fi_guardflags: u32,
}

#[repr(C)]
struct VnodeFdInfoWithPath {
    pfi: ProcFileInfo,
    pvip: libc::vnode_info_path,
}

const _: () = assert!(std::mem::size_of::<VnodeFdInfoWithPath>() == 1200);
const _: () = assert!(std::mem::size_of::<libc::proc_vnodepathinfo>() == 2352);

fn c_path_buf(raw: &[[libc::c_char; 32]; 32]) -> Option<PathBuf> {
    // SAFETY: the array is 1024 contiguous bytes.
    let bytes: &[u8; 1024] = unsafe { &*(raw as *const [[libc::c_char; 32]; 32] as *const [u8; 1024]) };
    let len = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
    (len > 0).then(|| PathBuf::from(OsStr::from_bytes(&bytes[..len])))
}

/// Every file and working directory currently open by a process Kleener is
/// allowed to inspect (the current user's processes), sorted. Used to avoid
/// offering items that are in use.
pub fn open_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut fds: Vec<libc::proc_fdinfo> = Vec::new();
    for pid in all_pids() {
        // Working directory.
        let mut vpi: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        let r = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, &mut vpi as *mut _ as *mut libc::c_void, size) };
        if r != size {
            continue; // not ours to inspect
        }
        paths.extend(c_path_buf(&vpi.pvi_cdir.vip_path));

        // Open file descriptors.
        let needed = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
        if needed <= 0 {
            continue;
        }
        let capacity = needed as usize / std::mem::size_of::<libc::proc_fdinfo>() + 16;
        fds.clear();
        fds.resize_with(capacity, || libc::proc_fdinfo { proc_fd: 0, proc_fdtype: 0 });
        let bytes = (capacity * std::mem::size_of::<libc::proc_fdinfo>()) as libc::c_int;
        let got = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, fds.as_mut_ptr() as *mut libc::c_void, bytes) };
        if got <= 0 {
            continue;
        }
        let count = got as usize / std::mem::size_of::<libc::proc_fdinfo>();
        for fd in &fds[..count.min(fds.len())] {
            if fd.proc_fdtype != libc::PROX_FDTYPE_VNODE as u32 {
                continue;
            }
            let mut info: VnodeFdInfoWithPath = unsafe { std::mem::zeroed() };
            let size = std::mem::size_of::<VnodeFdInfoWithPath>() as libc::c_int;
            let r = unsafe {
                libc::proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDVNODEPATHINFO, &mut info as *mut _ as *mut libc::c_void, size)
            };
            if r == size {
                paths.extend(c_path_buf(&info.pvip.vip_path));
            }
        }
    }
    paths.sort();
    paths.dedup();
    paths
}

/// Whether `path` or anything inside it appears in a sorted `open_paths()` list.
pub fn is_in_use(open: &[PathBuf], path: &Path) -> bool {
    let i = open.partition_point(|p| p.as_path() < path);
    open.get(i).is_some_and(|p| p.starts_with(path))
}

/// Disk images that are currently attached (their image files are in use).
pub fn attached_disk_images() -> HashSet<PathBuf> {
    let mut images = HashSet::new();
    let Ok(output) = Command::new("/usr/bin/hdiutil").args(["info", "-plist"]).output() else { return images };
    let Ok(value) = plist::Value::from_reader(std::io::Cursor::new(output.stdout)) else { return images };
    let list = value.as_dictionary().and_then(|d| d.get("images")).and_then(|v| v.as_array());
    for image in list.into_iter().flatten() {
        if let Some(path) = image.as_dictionary().and_then(|d| d.get("image-path")).and_then(|v| v.as_string()) {
            let path = PathBuf::from(path);
            images.insert(std::fs::canonicalize(&path).unwrap_or(path));
        }
    }
    images
}

/// Ask Finder to empty the Trash. Used when Kleener cannot read the Trash
/// itself (no Full Disk Access). macOS asks the user to allow automation.
pub fn empty_trash_via_finder() -> io::Result<()> {
    run_osascript(&["tell application \"Finder\" to empty trash"], &[])
}

/// Ask Finder to move an item to the Trash. Finder prompts for an
/// administrator password when the item is owned by another user, which
/// Kleener deliberately never does itself. The path is passed as an argument,
/// never interpolated into the script.
pub fn trash_via_finder(path: &Path) -> io::Result<()> {
    run_osascript(
        &[
            "on run argv",
            "tell application \"Finder\" to delete (POSIX file (item 1 of argv) as alias)",
            "end run",
        ],
        &[path.as_os_str()],
    )
}

fn run_osascript(lines: &[&str], args: &[&OsStr]) -> io::Result<()> {
    let mut cmd = Command::new("/usr/bin/osascript");
    for line in lines {
        cmd.arg("-e").arg(line);
    }
    cmd.args(args);
    let output = cmd.output()?;
    if output.status.success() {
        Ok(())
    } else {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        // -1743: the user denied Kleener permission to control Finder.
        if message.contains("-1743") {
            return Err(io::Error::from_raw_os_error(libc::EPERM));
        }
        // -128: the user cancelled (e.g. the administrator password prompt).
        if message.contains("-128") {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "Cancelled in Finder"));
        }
        Err(io::Error::other(if message.is_empty() { "Finder reported an error".into() } else { message }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_app_bundles_and_whoever_started_us() {
        assert_eq!(
            outermost_app_bundle(Path::new("/Applications/Xcode.app/Contents/Applications/Instruments.app")),
            Some(PathBuf::from("/Applications/Xcode.app"))
        );
        assert_eq!(
            outermost_app_bundle(Path::new("/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)")),
            Some(PathBuf::from("/Applications/T3 Code (Beta).app"))
        );
        assert_eq!(outermost_app_bundle(Path::new("/usr/bin/env")), None);
        // A test binary isn't an app bundle.
        assert_eq!(own_app_bundle(), None);
        // Walking up from the test process must stop (an app or nothing).
        let _ = responsible_app_name();
    }

    #[test]
    fn user_dirs_are_canonical() {
        let temp = user_temp_dir().expect("temp dir");
        assert!(temp.starts_with("/private/var/folders"), "{temp:?}");
        assert!(user_cache_dir().is_some());
        assert!(home_dir().is_absolute());
    }

    #[test]
    fn trash_reports_missing_item_as_not_found() {
        // Exercises the NSFileManager binding and NSError → errno mapping
        // without touching the user's real Trash.
        let err = move_to_trash(Path::new("/private/tmp/kleener-definitely-missing-item")).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::ENOENT), "{err:?}");
    }

    /// Success path, run manually against a throwaway disk image:
    /// `KLEENER_TRASH_TEST_DIR=/Volumes/KleenerTest cargo test -- --ignored trash_success`
    #[test]
    #[ignore]
    fn trash_success_on_scratch_volume() {
        let dir = PathBuf::from(std::env::var("KLEENER_TRASH_TEST_DIR").expect("set KLEENER_TRASH_TEST_DIR"));
        let file = dir.join("kleener-trash-test.txt");
        std::fs::write(&file, b"kleener").unwrap();
        let new_location = move_to_trash(&file).expect("trash").expect("new location");
        assert!(!file.exists());
        assert!(new_location.exists(), "{new_location:?}");
        assert!(new_location.to_string_lossy().contains(".Trashes"), "{new_location:?}");
    }

    #[test]
    fn finds_files_open_in_this_process() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let file_path = root.join("held-open.txt");
        let _held = std::fs::File::create(&file_path).unwrap();
        let open = open_paths();
        assert!(is_in_use(&open, &file_path), "open file not reported");
        assert!(is_in_use(&open, &root), "parent folder of an open file must count as in use");
        assert!(!is_in_use(&open, &root.join("held")), "prefix of a name is not a parent");
        assert!(running_process_names().iter().any(|n| n.starts_with("kleener")));
    }

    #[test]
    fn renders_app_icon() {
        let png = icon_png(Path::new("/System/Applications/Calculator.app"), 64.0);
        if let Some(png) = png {
            assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        }
    }
}
