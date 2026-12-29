//! Trash Manager: what is in the Trash, and how much space it uses.
//!
//! The user's Trash (`~/.Trash`) is protected by macOS privacy controls, so
//! listing it requires Full Disk Access. Without it Kleener reports that the
//! contents are unavailable instead of guessing, and can still ask Finder to
//! empty the Trash.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use rayon::prelude::*;
use serde::Serialize;

use crate::context::Env;
use crate::error::{AppError, AppResult, ErrorCode};
use crate::platform::fsread::{self, EntryKind};
use crate::platform::macos;
use crate::registry::ItemSource;
use crate::scan::category::{FileKind, kind_for_name};
use crate::scan::walker::{IssueSummary, ScanControl, measure};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashItem {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub file_count: u64,
    pub is_dir: bool,
    pub kind: FileKind,
    pub modified: i64,
    /// When the item was moved to the Trash (ms), if known.
    pub trashed_at: Option<i64>,
    /// The trash folder it is in.
    pub location: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashLocation {
    pub path: String,
    /// "Your Mac" or the external volume's name.
    pub volume: String,
    pub accessible: bool,
    pub size: u64,
    pub item_count: u64,
    pub error: Option<AppError>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashResult {
    pub items: Vec<TrashItem>,
    pub locations: Vec<TrashLocation>,
    pub total_size: u64,
    pub total_items: u64,
    /// Every trash location could be read.
    pub complete: bool,
    pub full_disk_access: bool,
    pub issues: IssueSummary,
}

/// The user's Trash plus the per-user trash folders of mounted volumes.
pub fn trash_locations(env: &Env) -> Vec<(PathBuf, String)> {
    let mut locations = vec![(env.home.join(".Trash"), "Your Mac".to_string())];
    let mut volumes = Vec::new();
    if fsread::read_dir(Path::new("/Volumes"), &mut volumes).is_ok() {
        for volume in volumes {
            // Mounted volumes appear as mount points; symlinks (the startup
            // disk's alias) are skipped.
            if volume.kind != EntryKind::Dir {
                continue;
            }
            let trash = Path::new("/Volumes").join(&volume.name).join(".Trashes").join(env.uid.to_string());
            if fsread::stat_nofollow(&trash).is_ok_and(|m| m.kind == EntryKind::Dir) {
                locations.push((trash, volume.name_lossy().into_owned()));
            }
        }
    }
    locations
}

pub fn run(env: &Env, control: &ScanControl) -> AppResult<TrashResult> {
    env.registry.clear(ItemSource::Trash);
    control.progress.set_phase("Reading the Trash");
    let mut locations = Vec::new();
    let mut entries: Vec<(PathBuf, PathBuf, String)> = Vec::new(); // (item, trash, volume)
    for (trash, volume) in trash_locations(env) {
        let mut raw = Vec::new();
        match fsread::read_dir(&trash, &mut raw) {
            Ok(()) => {
                let before = entries.len();
                for entry in raw {
                    // Finder's view settings file is not something the user trashed.
                    if entry.name == ".DS_Store" {
                        continue;
                    }
                    entries.push((trash.join(&entry.name), trash.clone(), volume.clone()));
                }
                locations.push(TrashLocation {
                    path: trash.to_string_lossy().into_owned(),
                    volume,
                    accessible: true,
                    size: 0,
                    item_count: (entries.len() - before) as u64,
                    error: None,
                });
            }
            Err(err) => {
                let error = AppError::from_io(&err, &trash);
                let error = if error.code == ErrorCode::NotPermitted {
                    AppError::new(
                        ErrorCode::NotPermitted,
                        "macOS only lets apps with Full Disk Access see what is in the Trash. Grant Kleener Full Disk Access to review items, or empty the Trash with Finder.",
                    )
                    .with_path(&trash)
                } else {
                    error
                };
                locations.push(TrashLocation {
                    path: trash.to_string_lossy().into_owned(),
                    volume,
                    accessible: false,
                    size: 0,
                    item_count: 0,
                    error: Some(error),
                });
            }
        }
    }
    control.check_cancelled()?;

    control.progress.set_phase("Measuring");
    control.progress.set_determinate(0, entries.len() as u64);
    let measured: Vec<(TrashItem, PathBuf)> = entries
        .into_par_iter()
        .filter_map(|(path, trash, volume)| {
            if control.is_cancelled() {
                return None;
            }
            control.progress.set_current(&path);
            let meta = fsread::stat_nofollow(&path).ok()?;
            let m = measure(&path, control).ok()?;
            control.progress.done.fetch_add(1, Ordering::Relaxed);
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            Some((
                TrashItem {
                    kind: if m.is_dir && !crate::scan::category::is_package_name(&name) { FileKind::Other } else { kind_for_name(&name) },
                    path: path.to_string_lossy().into_owned(),
                    name,
                    size: m.size,
                    file_count: m.files,
                    is_dir: m.is_dir,
                    modified: meta.mtime.saturating_mul(1000),
                    trashed_at: fsread::added_time(&path).map(|t| t.saturating_mul(1000)),
                    location: volume,
                },
                trash,
            ))
        })
        .collect();
    control.check_cancelled()?;

    let mut items = Vec::with_capacity(measured.len());
    for (item, trash) in measured {
        if env.registry.insert_stat(ItemSource::Trash, Path::new(&item.path), &trash, item.size) {
            if let Some(location) = locations.iter_mut().find(|l| Path::new(&l.path) == trash) {
                location.size += item.size;
            }
            items.push(item);
        }
    }
    items.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
    Ok(TrashResult {
        total_size: items.iter().map(|i| i.size).sum(),
        total_items: items.len() as u64,
        complete: locations.iter().all(|l| l.accessible),
        items,
        locations,
        full_disk_access: macos::has_full_disk_access(),
        issues: control.issues(),
    })
}
