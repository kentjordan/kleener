//! Disk capacity, measured with `statfs(2)` plus Foundation's
//! "available for important usage" figure (which includes purgeable space).

use std::ffi::{CStr, CString};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use objc2_foundation::{NSURLVolumeAvailableCapacityForImportantUsageKey, NSURLVolumeLocalizedNameKey};
use serde::Serialize;

use super::macos;

const MNT_DONTBROWSE: u32 = 0x0010_0000;
const MNT_LOCAL: u32 = 0x0000_1000;
const MNT_RDONLY: u32 = 0x0000_0001;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeInfo {
    pub name: String,
    pub mount_point: String,
    pub file_system: String,
    /// Capacity of the volume (for APFS: of its container).
    pub total_bytes: u64,
    /// Space that is free right now.
    pub free_bytes: u64,
    /// Space macOS can make available for important work, including purgeable
    /// data (local snapshots, evictable caches). Always >= `free_bytes`.
    pub available_bytes: u64,
    pub purgeable_bytes: u64,
    /// `total - free`: everything currently stored, across all APFS volumes
    /// that share the container (system, data, VM, snapshots).
    pub used_bytes: u64,
    pub is_root: bool,
    pub is_local: bool,
    pub is_read_only: bool,
}

fn c_chars_to_string(chars: &[libc::c_char]) -> String {
    let bytes: Vec<u8> = chars.iter().take_while(|&&c| c != 0).map(|&c| c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn from_statfs(st: &libc::statfs) -> VolumeInfo {
    let block = st.f_bsize as u64;
    let total = st.f_blocks.saturating_mul(block);
    let free = st.f_bavail.saturating_mul(block);
    let mount_point = c_chars_to_string(&st.f_mntonname);
    let flags = st.f_flags;
    VolumeInfo {
        name: String::new(),
        file_system: c_chars_to_string(&st.f_fstypename),
        total_bytes: total,
        free_bytes: free,
        available_bytes: free,
        purgeable_bytes: 0,
        used_bytes: total.saturating_sub(free),
        is_root: mount_point == "/",
        is_local: flags & MNT_LOCAL != 0,
        is_read_only: flags & MNT_RDONLY != 0,
        mount_point,
    }
}

fn enrich(info: &mut VolumeInfo) {
    let path = Path::new(&info.mount_point);
    // SAFETY: Foundation's constant keys are immutable statics.
    let key = unsafe { NSURLVolumeAvailableCapacityForImportantUsageKey };
    if let Some(important) = macos::url_resource_i64(path, key) {
        let important = important.max(0) as u64;
        if important > info.free_bytes && important <= info.total_bytes {
            info.available_bytes = important;
            info.purgeable_bytes = important - info.free_bytes;
        }
    }
    let name_key = unsafe { NSURLVolumeLocalizedNameKey };
    info.name = url_resource_string(path, name_key).unwrap_or_else(|| {
        path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Disk".into())
    });
}

fn url_resource_string(path: &Path, key: &objc2_foundation::NSURLResourceKey) -> Option<String> {
    use objc2::rc::autoreleasepool;
    use objc2_foundation::{NSArray, NSString, NSURL};
    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let keys = NSArray::from_slice(&[key]);
        let values = url.resourceValuesForKeys_error(&keys).ok()?;
        let value = values.objectForKey(key)?;
        value.downcast_ref::<NSString>().map(|s| s.to_string())
    })
}

/// Capacity of the volume containing `path`.
pub fn volume_for_path(path: &Path) -> io::Result<VolumeInfo> {
    let c = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid path"))?;
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut info = from_statfs(&st);
    enrich(&mut info);
    Ok(info)
}

/// The startup disk.
pub fn startup_volume() -> io::Result<VolumeInfo> {
    volume_for_path(Path::new("/"))
}

/// User-visible mounted volumes other than the startup disk (external drives,
/// disk images, network shares). Hidden system volumes are excluded.
pub fn other_volumes() -> Vec<VolumeInfo> {
    let mut mounts: *mut libc::statfs = std::ptr::null_mut();
    let count = unsafe { libc::getmntinfo(&mut mounts, libc::MNT_NOWAIT) };
    if count <= 0 || mounts.is_null() {
        return Vec::new();
    }
    // SAFETY: getmntinfo returns `count` contiguous statfs structs it owns.
    let entries = unsafe { std::slice::from_raw_parts(mounts, count as usize) };
    let mut volumes = Vec::new();
    for st in entries {
        if st.f_flags & MNT_DONTBROWSE != 0 {
            continue;
        }
        let mount_point = unsafe { CStr::from_ptr(st.f_mntonname.as_ptr()) }.to_string_lossy().into_owned();
        if mount_point == "/" || !mount_point.starts_with("/Volumes/") {
            continue;
        }
        let mut info = from_statfs(st);
        enrich(&mut info);
        volumes.push(info);
    }
    volumes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_volume_is_consistent() {
        let v = startup_volume().unwrap();
        assert!(v.is_root);
        assert!(v.total_bytes > 0);
        assert!(v.free_bytes <= v.total_bytes);
        assert!(v.available_bytes >= v.free_bytes);
        assert_eq!(v.used_bytes, v.total_bytes - v.free_bytes);
        assert!(!v.name.is_empty());
    }
}
