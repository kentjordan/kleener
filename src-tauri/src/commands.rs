//! Tauri commands: the complete interface between the web view and the
//! backend. Long-running work never runs on the main thread: scans run on
//! their own threads and stream progress through a channel, and everything
//! else runs on the blocking thread pool.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use base64::Engine;
use serde::Serialize;
use tauri::State;
use tauri::ipc::Channel;

use crate::cleanup::{CleanupManager, CleanupPlan, CleanupProgress, CleanupReport, CleanupRequest};
use crate::context::Env;
use crate::error::{AppError, AppResult};
use crate::platform::fsread::{self, EntryKind};
use crate::platform::macos;
use crate::platform::volume::{self, VolumeInfo};
use crate::registry::ItemSource;
use crate::safety::{self, Action};
use crate::scan::apps::{self, AppDetails, AppsResult};
use crate::scan::category::{FileKind, is_package_name, kind_for_name};
use crate::scan::duplicates::{self, DuplicatesRequest, DuplicatesResult};
use crate::scan::junk::{self, JunkResult};
use crate::scan::large_files::{self, LargeFilesRequest, LargeFilesResult};
use crate::scan::overview::{self, OverviewSnapshot};
use crate::scan::smart::{self, SmartResult, SmartSummary};
use crate::scan::trash::{self, TrashResult};
use crate::scan::tree::{self, AnalyzerSummary, TreeEntry, ViewContext};
use crate::scan::walker::{ScanControl, measure};
use crate::scan::{ScanEvent, ScanKind, ScanManager, is_cloud_path};
use crate::store::{DiskSample, HistoryEntry, HistoryKind, Settings, now_ms};

pub struct AppState {
    pub env: Arc<Env>,
    pub scans: Arc<ScanManager>,
    pub cleanup: Arc<CleanupManager>,
    icons: Mutex<HashMap<(String, u32), Option<String>>>,
}

impl AppState {
    pub fn new(env: Arc<Env>) -> Self {
        Self { env, scans: Arc::new(ScanManager::default()), cleanup: Arc::new(CleanupManager::default()), icons: Mutex::new(HashMap::new()) }
    }
}

async fn blocking<T, F>(f: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> AppResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::internal(format!("A background task failed: {e}")))?
}

fn record_scan(env: &Env, kind: ScanKind, title: String, detail: String, items: u64, bytes: u64, started: Instant) {
    env.store.add_history(HistoryEntry {
        id: format!("scan-{}", now_ms()),
        timestamp: now_ms(),
        kind: HistoryKind::Scan,
        scan_kind: Some(kind),
        title,
        detail,
        items,
        bytes,
        duration_ms: started.elapsed().as_millis() as u64,
        failures: 0,
    });
}

fn absolute(path: &str) -> AppResult<PathBuf> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(AppError::invalid("Expected an absolute path.").with_path(&path));
    }
    Ok(path)
}

// ------------------------------------------------------------------ system

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub user_name: String,
    pub home: String,
    pub os_version: String,
    pub app_version: String,
    pub full_disk_access: bool,
    pub data_dir: String,
    pub cpu_count: usize,
    /// The app bundle Kleener runs from; `None` for a development build.
    pub app_bundle: Option<String>,
    /// For a development build: the app whose privacy permissions macOS
    /// applies to it (the app that started it).
    pub permission_app: Option<String>,
}

#[tauri::command]
pub async fn system_info(app: tauri::AppHandle, state: State<'_, AppState>) -> AppResult<SystemInfo> {
    let env = state.env.clone();
    let app_version = app.package_info().version.to_string();
    blocking(move || {
        let os_version = plist::Value::from_file("/System/Library/CoreServices/SystemVersion.plist")
            .ok()
            .and_then(|v| v.as_dictionary().and_then(|d| d.get("ProductVersion")).and_then(|v| v.as_string().map(str::to_string)))
            .unwrap_or_default();
        let bundle = macos::own_app_bundle();
        Ok(SystemInfo {
            user_name: macos::user_name(),
            home: env.home.to_string_lossy().into_owned(),
            os_version,
            app_version,
            full_disk_access: macos::has_full_disk_access(),
            data_dir: env.store.dir().to_string_lossy().into_owned(),
            cpu_count: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
            permission_app: if bundle.is_none() { macos::responsible_app_name() } else { None },
            app_bundle: bundle.map(|b| b.to_string_lossy().into_owned()),
        })
    })
    .await
}

#[tauri::command]
pub async fn check_full_disk_access() -> AppResult<bool> {
    blocking(|| Ok(macos::has_full_disk_access())).await
}

#[tauri::command]
pub async fn open_full_disk_access_settings() -> AppResult<()> {
    blocking(|| {
        macos::open_full_disk_access_settings()
            .map_err(|e| AppError::internal(format!("Could not open System Settings: {e}")))
    })
    .await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
    pub startup: VolumeInfo,
    pub others: Vec<VolumeInfo>,
}

#[tauri::command]
pub async fn disk_info(state: State<'_, AppState>) -> AppResult<DiskInfo> {
    let env = state.env.clone();
    blocking(move || {
        let startup = volume::startup_volume().map_err(|e| AppError::from_io(&e, Path::new("/")))?;
        env.store.record_disk_sample(DiskSample {
            timestamp: now_ms(),
            total_bytes: startup.total_bytes,
            available_bytes: startup.available_bytes,
        });
        Ok(DiskInfo { startup, others: volume::other_volumes() })
    })
    .await
}

/// Hourly readings of the startup volume, oldest first.
#[tauri::command]
pub async fn disk_history(state: State<'_, AppState>) -> AppResult<Vec<DiskSample>> {
    Ok(state.env.store.disk_samples())
}

#[tauri::command]
pub async fn cached_overview(state: State<'_, AppState>) -> AppResult<Option<OverviewSnapshot>> {
    let env = state.env.clone();
    blocking(move || Ok(overview::cached(&env))).await
}

#[tauri::command]
pub async fn cached_smart_summary(state: State<'_, AppState>) -> AppResult<Option<SmartSummary>> {
    let env = state.env.clone();
    blocking(move || Ok(smart::cached_summary(&env))).await
}

// ------------------------------------------------------------------- scans

#[tauri::command]
pub async fn start_overview_scan(state: State<'_, AppState>, channel: Channel<ScanEvent<OverviewSnapshot>>) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Overview, channel, move |control, _| {
        let started = Instant::now();
        let snapshot = overview::run(&env, control)?;
        record_scan(
            &env,
            ScanKind::Overview,
            "Measured storage".into(),
            format!("{} files in your folders", snapshot.scanned_files),
            snapshot.scanned_files,
            snapshot.scanned_bytes,
            started,
        );
        Ok(snapshot)
    })
}

#[tauri::command]
pub async fn start_analyzer_scan(
    state: State<'_, AppState>,
    root: String,
    channel: Channel<ScanEvent<AnalyzerSummary>>,
) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Analyzer, channel, move |control, scan_id| {
        let started = Instant::now();
        let summary = tree::run(&env, control, scan_id, &root)?;
        record_scan(
            &env,
            ScanKind::Analyzer,
            format!("Analyzed {}", env.tilde(Path::new(&summary.root_path))),
            format!("{} files in {} folders", summary.total_files, summary.total_dirs),
            summary.total_files,
            summary.total_size,
            started,
        );
        Ok(summary)
    })
}

#[tauri::command]
pub async fn analyzer_view(state: State<'_, AppState>, path: String, depth: u32, limit: u32) -> AppResult<TreeEntry> {
    let env = state.env.clone();
    blocking(move || {
        let path = absolute(&path)?;
        let guard = env.analyzer.lock().map_err(|_| AppError::internal("The analysis is unavailable."))?;
        let tree = guard.as_ref().ok_or_else(|| AppError::invalid("Analyze a folder first."))?;
        tree.view(&path, depth.min(4), limit as usize, &ViewContext { safety: &env.safety, registry: &env.registry })
    })
    .await
}

#[tauri::command]
pub async fn analyzer_summary(state: State<'_, AppState>) -> AppResult<Option<AnalyzerSummary>> {
    let env = state.env.clone();
    blocking(move || {
        let guard = env.analyzer.lock().map_err(|_| AppError::internal("The analysis is unavailable."))?;
        match guard.as_ref() {
            Some(tree) => tree.summary(&ViewContext { safety: &env.safety, registry: &env.registry }).map(Some),
            None => Ok(None),
        }
    })
    .await
}

#[tauri::command]
pub async fn start_large_files_scan(
    state: State<'_, AppState>,
    request: LargeFilesRequest,
    channel: Channel<ScanEvent<LargeFilesResult>>,
) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::LargeFiles, channel, move |control, _| {
        let started = Instant::now();
        let result = large_files::run(&env, control, request)?;
        record_scan(
            &env,
            ScanKind::LargeFiles,
            format!("Found {} large files", result.qualifying),
            format!("{} files scanned", result.scanned_files),
            result.qualifying,
            result.qualifying_bytes,
            started,
        );
        Ok(result)
    })
}

#[tauri::command]
pub async fn start_duplicates_scan(
    state: State<'_, AppState>,
    request: DuplicatesRequest,
    channel: Channel<ScanEvent<DuplicatesResult>>,
) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Duplicates, channel, move |control, _| {
        let started = Instant::now();
        let result = duplicates::run(&env, control, request)?;
        record_scan(
            &env,
            ScanKind::Duplicates,
            format!("Found {} duplicate files", result.duplicate_files),
            format!("{} groups of identical files", result.groups.len()),
            result.duplicate_files,
            result.total_reclaimable,
            started,
        );
        Ok(result)
    })
}

#[tauri::command]
pub async fn start_junk_scan(state: State<'_, AppState>, channel: Channel<ScanEvent<JunkResult>>) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Junk, channel, move |control, _| {
        let started = Instant::now();
        let result = junk::run(&env, control)?;
        record_scan(
            &env,
            ScanKind::Junk,
            "Found junk files".into(),
            format!("{} items", result.items.len()),
            result.items.len() as u64,
            result.total,
            started,
        );
        Ok(result)
    })
}

#[tauri::command]
pub async fn start_apps_scan(state: State<'_, AppState>, channel: Channel<ScanEvent<AppsResult>>) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Apps, channel, move |control, _| apps::run(&env, control))
}

#[tauri::command]
pub async fn app_details(state: State<'_, AppState>, path: String) -> AppResult<AppDetails> {
    let env = state.env.clone();
    blocking(move || apps::details(&env, &absolute(&path)?)).await
}

/// PNG icons as data URLs, keyed by path. Missing icons are omitted.
#[tauri::command]
pub async fn app_icons(state: State<'_, AppState>, paths: Vec<String>, size: u32) -> AppResult<HashMap<String, String>> {
    let size = size.clamp(16, 512);
    let mut out = HashMap::new();
    let mut missing = Vec::new();
    if let Ok(cache) = state.icons.lock() {
        for path in paths.into_iter().take(500) {
            match cache.get(&(path.clone(), size)) {
                Some(Some(url)) => {
                    out.insert(path, url.clone());
                }
                Some(None) => {}
                None => missing.push(path),
            }
        }
    }
    if missing.is_empty() {
        return Ok(out);
    }
    let rendered: Vec<(String, Option<String>)> = blocking(move || {
        Ok(missing
            .into_iter()
            .map(|path| {
                let url = Path::new(&path)
                    .is_absolute()
                    .then(|| macos::icon_png(Path::new(&path), f64::from(size)))
                    .flatten()
                    .map(|png| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)));
                (path, url)
            })
            .collect())
    })
    .await?;
    if let Ok(mut cache) = state.icons.lock() {
        for (path, url) in rendered {
            if let Some(url) = &url {
                out.insert(path.clone(), url.clone());
            }
            cache.insert((path, size), url);
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn start_trash_scan(state: State<'_, AppState>, channel: Channel<ScanEvent<TrashResult>>) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Trash, channel, move |control, _| trash::run(&env, control))
}

#[tauri::command]
pub async fn start_smart_scan(state: State<'_, AppState>, channel: Channel<ScanEvent<SmartResult>>) -> AppResult<u64> {
    let env = state.env.clone();
    state.scans.start(ScanKind::Smart, channel, move |control, _| {
        let started = Instant::now();
        let result = smart::run(&env, control)?;
        record_scan(
            &env,
            ScanKind::Smart,
            "Smart Cleanup scan".into(),
            format!("{} categories with recoverable space", result.sections.len()),
            result.sections.iter().map(|s| s.count).sum(),
            result.summary.total_recoverable,
            started,
        );
        Ok(result)
    })
}

#[tauri::command]
pub async fn cancel_scan(state: State<'_, AppState>, scan_id: u64) -> AppResult<bool> {
    Ok(state.scans.cancel(scan_id))
}

// ----------------------------------------------------------------- cleanup

#[tauri::command]
pub async fn prepare_cleanup(state: State<'_, AppState>, request: CleanupRequest) -> AppResult<CleanupPlan> {
    let (env, cleanup) = (state.env.clone(), state.cleanup.clone());
    blocking(move || cleanup.prepare(&env, request)).await
}

#[tauri::command]
pub async fn discard_cleanup(state: State<'_, AppState>, plan_id: String) -> AppResult<()> {
    state.cleanup.discard(&plan_id);
    Ok(())
}

#[tauri::command]
pub async fn execute_cleanup(
    state: State<'_, AppState>,
    plan_id: String,
    acknowledged: bool,
    typed: Option<String>,
    channel: Channel<CleanupProgress>,
) -> AppResult<CleanupReport> {
    let (env, cleanup) = (state.env.clone(), state.cleanup.clone());
    blocking(move || {
        cleanup.execute(&env, &plan_id, acknowledged, typed.as_deref(), |progress| {
            let _ = channel.send(progress);
        })
    })
    .await
}

#[tauri::command]
pub async fn cancel_cleanup(state: State<'_, AppState>) -> AppResult<()> {
    state.cleanup.cancel();
    Ok(())
}

#[tauri::command]
pub async fn trash_with_finder(state: State<'_, AppState>, source: ItemSource, path: String) -> AppResult<()> {
    let (env, cleanup) = (state.env.clone(), state.cleanup.clone());
    blocking(move || cleanup.trash_with_finder(&env, source, &absolute(&path)?)).await
}

#[tauri::command]
pub async fn empty_trash_with_finder(state: State<'_, AppState>) -> AppResult<()> {
    let (env, cleanup) = (state.env.clone(), state.cleanup.clone());
    blocking(move || cleanup.empty_trash_with_finder(&env)).await
}

// ------------------------------------------------------------ file actions

fn existing(path: &str) -> AppResult<PathBuf> {
    let path = absolute(path)?;
    fsread::stat_nofollow(&path).map_err(|e| AppError::from_io(&e, &path))?;
    Ok(path)
}

#[tauri::command]
pub async fn reveal_in_finder(paths: Vec<String>) -> AppResult<()> {
    blocking(move || {
        let paths: Vec<PathBuf> = paths.iter().take(100).map(|p| existing(p)).collect::<AppResult<_>>()?;
        macos::reveal_in_finder(&paths);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn open_path(path: String) -> AppResult<()> {
    blocking(move || {
        let path = existing(&path)?;
        if macos::open_with_default_app(&path) { Ok(()) } else { Err(AppError::internal("macOS couldn't open the item.").with_path(&path)) }
    })
    .await
}

/// Show a Quick Look preview of a file.
#[tauri::command]
pub async fn quick_look(path: String) -> AppResult<()> {
    blocking(move || {
        let path = existing(&path)?;
        std::process::Command::new("/usr/bin/qlmanage")
            .arg("-p")
            .arg(&path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| AppError::internal(format!("Quick Look is unavailable: {e}")))
    })
    .await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub path: String,
    pub name: String,
    pub kind: FileKind,
    pub is_dir: bool,
    pub is_package: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub logical_size: u64,
    pub file_count: u64,
    pub created: Option<i64>,
    pub modified: i64,
    pub added: Option<i64>,
    pub cloud: bool,
    pub owned_by_you: bool,
    pub locked: bool,
    pub protected_reason: Option<String>,
    pub warnings: Vec<String>,
}

#[tauri::command]
pub async fn file_info(state: State<'_, AppState>, path: String) -> AppResult<FileInfo> {
    let env = state.env.clone();
    blocking(move || {
        let path = absolute(&path)?;
        let meta = std::fs::symlink_metadata(&path).map_err(|e| AppError::from_io(&e, &path))?;
        let raw = fsread::stat_nofollow(&path).map_err(|e| AppError::from_io(&e, &path))?;
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let is_dir = raw.kind == EntryKind::Dir;
        let measured = if is_dir { measure(&path, &ScanControl::detached()).ok() } else { None };
        let evaluation = safety::evaluate(&env.safety, &path, Action::MoveToTrash);
        use std::os::unix::fs::MetadataExt;
        Ok(FileInfo {
            kind: if is_dir && !is_package_name(&name) { FileKind::Other } else { kind_for_name(&name) },
            is_package: is_dir && is_package_name(&name),
            is_symlink: raw.kind == EntryKind::Symlink,
            size: measured.map_or(raw.alloc_size, |m| m.size),
            logical_size: if is_dir { measured.map_or(0, |m| m.size) } else { raw.logical_size },
            file_count: measured.map_or(1, |m| m.files),
            created: meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64),
            modified: raw.mtime.saturating_mul(1000),
            added: fsread::added_time(&path).map(|t| t.saturating_mul(1000)),
            cloud: is_cloud_path(&path),
            owned_by_you: meta.uid() == env.uid,
            locked: raw.flags & (fsread::UF_IMMUTABLE | fsread::SF_IMMUTABLE) != 0,
            protected_reason: evaluation.as_ref().err().cloned(),
            warnings: evaluation.unwrap_or_default(),
            path: path.to_string_lossy().into_owned(),
            is_dir,
            name,
        })
    })
    .await
}

/// Canonicalise a folder chosen by the user (for scan locations and exclusions).
#[tauri::command]
pub async fn resolve_folder(path: String) -> AppResult<String> {
    blocking(move || {
        let path = absolute(&path)?;
        let canonical = std::fs::canonicalize(&path).map_err(|e| AppError::from_io(&e, &path))?;
        if !canonical.is_dir() {
            return Err(AppError::invalid("Choose a folder.").with_path(&canonical));
        }
        Ok(canonical.to_string_lossy().into_owned())
    })
    .await
}

// ------------------------------------------------------- settings & history

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> AppResult<Settings> {
    Ok(state.env.store.settings())
}

#[tauri::command]
pub async fn save_settings(state: State<'_, AppState>, settings: Settings) -> AppResult<Settings> {
    let env = state.env.clone();
    blocking(move || env.store.save_settings(settings)).await
}

#[tauri::command]
pub async fn get_history(state: State<'_, AppState>) -> AppResult<Vec<HistoryEntry>> {
    Ok(state.env.store.history())
}

#[tauri::command]
pub async fn clear_history(state: State<'_, AppState>) -> AppResult<()> {
    let env = state.env.clone();
    blocking(move || env.store.clear_history()).await
}

#[tauri::command]
pub async fn clear_hash_cache(state: State<'_, AppState>) -> AppResult<()> {
    let env = state.env.clone();
    blocking(move || {
        env.hash_cache.clear();
        Ok(())
    })
    .await
}
