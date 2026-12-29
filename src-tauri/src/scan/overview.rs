//! Dashboard storage breakdown: one traversal of the user's data that
//! attributes every byte to a category (Applications, Documents, Photos…).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::context::Env;
use crate::error::{AppResult, ErrorCode};
use crate::platform::macos;
use crate::scan::category::StorageCategory;
use crate::scan::collect::{CategoryAccumulator, Collectors};
use crate::scan::resolve_roots;
use crate::scan::walker::{IssueSummary, ScanControl, WalkOptions, Walker};
use crate::store::now_ms;

pub const OVERVIEW_FILE: &str = "overview.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryTotal {
    pub category: StorageCategory,
    pub bytes: u64,
    pub files: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewSnapshot {
    pub scanned_at: i64,
    pub duration_ms: u64,
    pub roots: Vec<String>,
    pub categories: Vec<CategoryTotal>,
    pub scanned_bytes: u64,
    pub scanned_files: u64,
    pub issues: IssueSummary,
    pub full_disk_access: bool,
}

/// The user's data: home folder, Applications, Shared, and per-user temp/cache.
pub fn overview_roots(env: &Env) -> Vec<PathBuf> {
    let mut raw: Vec<String> = vec![env.home.to_string_lossy().into_owned(), "/Applications".into(), "/Users/Shared".into()];
    raw.extend(env.user_temp.iter().map(|p| p.to_string_lossy().into_owned()));
    raw.extend(env.user_cache.iter().map(|p| p.to_string_lossy().into_owned()));
    raw.into_iter()
        .filter(|p| Path::new(p).exists())
        .filter_map(|p| resolve_roots(&[p], &env.home).ok())
        .flatten()
        .collect()
}

/// Walk `roots` with `collectors`, continuing past roots that can't be read.
pub fn walk_roots(env: &Env, control: &ScanControl, collectors: &Collectors, roots: &[PathBuf]) -> AppResult<()> {
    let opts = WalkOptions { excluded: env.excluded(), tree: None };
    let walker = Walker::new(&opts, collectors, control);
    for root in roots {
        match walker.walk(root, collectors.root_ctx(root)) {
            Ok(_) => {}
            Err(err) if err.code == ErrorCode::Cancelled => return Err(err),
            Err(err) => control.record_issue(root, &std::io::Error::other(err.message)),
        }
    }
    Ok(())
}

pub fn snapshot_from(
    categories: &CategoryAccumulator,
    roots: &[PathBuf],
    control: &ScanControl,
    duration_ms: u64,
) -> OverviewSnapshot {
    let totals = categories.totals();
    OverviewSnapshot {
        scanned_at: now_ms(),
        duration_ms,
        roots: roots.iter().map(|r| r.to_string_lossy().into_owned()).collect(),
        scanned_bytes: totals.iter().map(|t| t.1).sum(),
        scanned_files: totals.iter().map(|t| t.2).sum(),
        categories: totals.into_iter().map(|(category, bytes, files)| CategoryTotal { category, bytes, files }).collect(),
        issues: control.issues(),
        full_disk_access: macos::has_full_disk_access(),
    }
}

pub fn run(env: &Env, control: &ScanControl) -> AppResult<OverviewSnapshot> {
    let started = std::time::Instant::now();
    control.progress.set_phase("Measuring your storage");
    let roots = overview_roots(env);
    let mut collectors = Collectors::new(&env.locations);
    collectors.categories = Some(CategoryAccumulator::default());
    walk_roots(env, control, &collectors, &roots)?;
    let categories = collectors.categories.take().unwrap_or_default();
    let snapshot = snapshot_from(&categories, &roots, control, started.elapsed().as_millis() as u64);
    let _ = env.store.write(OVERVIEW_FILE, &snapshot);
    Ok(snapshot)
}

pub fn cached(env: &Env) -> Option<OverviewSnapshot> {
    env.store.load(OVERVIEW_FILE)
}
