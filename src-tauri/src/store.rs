//! Persistent settings, scan history and cached results.
//!
//! Files live in Kleener's Application Support folder and are written
//! atomically (temp file + rename). Failing to persist (e.g. a full disk) is
//! reported but never loses the in-memory state.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::scan::ScanKind;

pub const MB: u64 = 1_000_000;
pub const GB: u64 = 1_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: Theme,
    /// Default folders for Large Files and Duplicates scans. Empty = home folder.
    pub scan_locations: Vec<String>,
    pub large_file_min_bytes: u64,
    pub duplicate_min_bytes: u64,
    /// Downloads untouched for this many days are suggested by Smart Cleanup.
    pub old_download_days: u32,
    /// Folders every scan skips.
    pub excluded_paths: Vec<String>,
    /// Include ~/Library (app data) when looking for duplicates.
    pub duplicates_include_library: bool,
    /// Skip hidden files and folders in Large Files and Duplicates.
    pub skip_hidden_files: bool,
    /// Removals larger than this require an extra acknowledgement.
    pub acknowledge_above_bytes: u64,
    /// Require typing "Delete" before deleting permanently from the Trash.
    pub confirm_permanent_by_typing: bool,
    /// Pre-select junk that is always safe to remove (regenerated caches, logs).
    pub preselect_safe_junk: bool,
    pub keep_history: bool,
    pub restore_last_section: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            scan_locations: Vec::new(),
            large_file_min_bytes: 100 * MB,
            duplicate_min_bytes: MB,
            old_download_days: 90,
            excluded_paths: Vec::new(),
            duplicates_include_library: false,
            skip_hidden_files: false,
            acknowledge_above_bytes: 10 * GB,
            confirm_permanent_by_typing: true,
            preselect_safe_junk: true,
            keep_history: true,
            restore_last_section: true,
        }
    }
}

impl Settings {
    /// Clamp values into sane ranges and normalise paths.
    pub fn sanitized(mut self) -> AppResult<Self> {
        self.large_file_min_bytes = self.large_file_min_bytes.clamp(MB, 1000 * GB);
        self.duplicate_min_bytes = self.duplicate_min_bytes.clamp(1, 100 * GB);
        self.old_download_days = self.old_download_days.clamp(1, 3650);
        self.acknowledge_above_bytes = self.acknowledge_above_bytes.clamp(100 * MB, 10_000 * GB);
        self.scan_locations = normalize_paths(&self.scan_locations, "Scan location")?;
        self.excluded_paths = normalize_paths(&self.excluded_paths, "Excluded folder")?;
        Ok(self)
    }
}

fn normalize_paths(paths: &[String], label: &str) -> AppResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for raw in paths {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let path = Path::new(raw);
        if !path.is_absolute() {
            return Err(AppError::invalid(format!("{label} “{raw}” must be an absolute path.")));
        }
        // Canonicalise when the folder exists so comparisons during scans match.
        let normalized = fs::canonicalize(path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| raw.to_string());
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistoryKind {
    Scan,
    Cleanup,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    /// Milliseconds since the Unix epoch.
    pub timestamp: i64,
    pub kind: HistoryKind,
    pub scan_kind: Option<ScanKind>,
    pub title: String,
    pub detail: String,
    pub items: u64,
    pub bytes: u64,
    pub duration_ms: u64,
    pub failures: u64,
}

const HISTORY_LIMIT: usize = 300;

/// One measurement of the startup volume, recorded when the app reads disk
/// usage. At most one sample is kept per hour; a later reading in the same
/// hour replaces it, so the newest value always wins.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSample {
    /// Milliseconds since the Unix epoch.
    pub timestamp: i64,
    pub total_bytes: u64,
    pub available_bytes: u64,
}

const DISK_SAMPLE_LIMIT: usize = 2000;
const DISK_SAMPLE_SPACING_MS: i64 = 60 * 60 * 1000;
/// Readings inside the same hour that differ by less than this are not
/// written to disk again.
const DISK_SAMPLE_MIN_CHANGE: u64 = 50 * MB;

pub struct Store {
    dir: PathBuf,
    settings: RwLock<Settings>,
    history: Mutex<Vec<HistoryEntry>>,
    disk_samples: Mutex<Vec<DiskSample>>,
    last_error: Mutex<Option<String>>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Store {
    pub fn open(dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&dir);
        let settings = read_json::<Settings>(&dir.join("settings.json"))
            .and_then(|s| s.sanitized().ok())
            .unwrap_or_default();
        let history = read_json::<Vec<HistoryEntry>>(&dir.join("history.json")).unwrap_or_default();
        let mut disk_samples = read_json::<Vec<DiskSample>>(&dir.join("disk-history.json")).unwrap_or_default();
        disk_samples.sort_by_key(|s| s.timestamp);
        Self {
            dir,
            settings: RwLock::new(settings),
            history: Mutex::new(history),
            disk_samples: Mutex::new(disk_samples),
            last_error: Mutex::new(None),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn settings(&self) -> Settings {
        self.settings.read().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn save_settings(&self, settings: Settings) -> AppResult<Settings> {
        let settings = settings.sanitized()?;
        if let Ok(mut current) = self.settings.write() {
            *current = settings.clone();
        }
        self.write("settings.json", &settings)?;
        Ok(settings)
    }

    pub fn history(&self) -> Vec<HistoryEntry> {
        self.history.lock().map(|h| h.clone()).unwrap_or_default()
    }

    pub fn add_history(&self, entry: HistoryEntry) {
        if !self.settings().keep_history {
            return;
        }
        let snapshot = {
            let Ok(mut history) = self.history.lock() else { return };
            history.insert(0, entry);
            history.truncate(HISTORY_LIMIT);
            history.clone()
        };
        let _ = self.write("history.json", &snapshot);
    }

    pub fn clear_history(&self) -> AppResult<()> {
        if let Ok(mut history) = self.history.lock() {
            history.clear();
        }
        if let Ok(mut samples) = self.disk_samples.lock() {
            samples.clear();
        }
        self.write("disk-history.json", &Vec::<DiskSample>::new())?;
        self.write("history.json", &Vec::<HistoryEntry>::new())
    }

    pub fn disk_samples(&self) -> Vec<DiskSample> {
        self.disk_samples.lock().map(|s| s.clone()).unwrap_or_default()
    }

    /// Record a reading of the startup volume (skipped when history is off).
    pub fn record_disk_sample(&self, sample: DiskSample) {
        if !self.settings().keep_history || sample.total_bytes == 0 {
            return;
        }
        let snapshot = {
            let Ok(mut samples) = self.disk_samples.lock() else { return };
            if !push_disk_sample(&mut samples, sample) {
                return;
            }
            samples.clone()
        };
        let _ = self.write("disk-history.json", &snapshot);
    }

    pub fn load<T: DeserializeOwned>(&self, name: &str) -> Option<T> {
        read_json(&self.dir.join(name))
    }

    /// Atomically persist a JSON document.
    pub fn write<T: Serialize>(&self, name: &str, value: &T) -> AppResult<()> {
        let result = write_json_atomic(&self.dir.join(name), value);
        if let Ok(mut last) = self.last_error.lock() {
            *last = result.as_ref().err().map(|e| e.message.clone());
        }
        result
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().ok().and_then(|e| e.clone())
    }
}

/// Add a sample to an ascending series. Returns whether the series changed
/// enough to be worth persisting.
fn push_disk_sample(samples: &mut Vec<DiskSample>, sample: DiskSample) -> bool {
    match samples.last_mut() {
        Some(last) if sample.timestamp < last.timestamp => return false,
        Some(last) if sample.timestamp - last.timestamp < DISK_SAMPLE_SPACING_MS => {
            let changed = last.available_bytes.abs_diff(sample.available_bytes) >= DISK_SAMPLE_MIN_CHANGE
                || last.total_bytes != sample.total_bytes;
            if !changed {
                return false;
            }
            *last = sample;
        }
        _ => samples.push(sample),
    }
    if samples.len() > DISK_SAMPLE_LIMIT {
        let excess = samples.len() - DISK_SAMPLE_LIMIT;
        samples.drain(..excess);
    }
    true
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    let data = serde_json::to_vec_pretty(value)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &data).map_err(|e| AppError::from_io(&e, path))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        AppError::from_io(&e, path)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_roundtrip_and_sanitize() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().to_path_buf());
        let mut s = store.settings();
        s.large_file_min_bytes = 5; // below minimum → clamped
        s.excluded_paths = vec!["/tmp".into(), "/tmp".into()];
        let saved = store.save_settings(s).unwrap();
        assert_eq!(saved.large_file_min_bytes, MB);
        assert_eq!(saved.excluded_paths, vec!["/private/tmp".to_string()]);
        let reopened = Store::open(dir.path().to_path_buf());
        assert_eq!(reopened.settings().large_file_min_bytes, MB);

        let mut bad = reopened.settings();
        bad.excluded_paths = vec!["relative".into()];
        assert!(reopened.save_settings(bad).is_err());
    }

    #[test]
    fn disk_samples_are_hourly_and_bounded() {
        let hour = DISK_SAMPLE_SPACING_MS;
        let s = |t: i64, avail: u64| DiskSample { timestamp: t, total_bytes: 500 * GB, available_bytes: avail };
        let mut v = Vec::new();
        assert!(push_disk_sample(&mut v, s(0, 100 * GB)));
        // Same hour, tiny change: ignored.
        assert!(!push_disk_sample(&mut v, s(10, 100 * GB + MB)));
        // Same hour, real change: replaces the reading.
        assert!(push_disk_sample(&mut v, s(20, 90 * GB)));
        assert_eq!(v, vec![s(20, 90 * GB)]);
        // A new hour appends; an older timestamp is ignored.
        assert!(push_disk_sample(&mut v, s(20 + hour, 91 * GB)));
        assert!(!push_disk_sample(&mut v, s(5, 1)));
        assert_eq!(v.len(), 2);
        for i in 0..(DISK_SAMPLE_LIMIT as i64 + 5) {
            push_disk_sample(&mut v, s(hour * (i + 2), GB));
        }
        assert_eq!(v.len(), DISK_SAMPLE_LIMIT);
        assert!(v.windows(2).all(|w| w[0].timestamp < w[1].timestamp));
    }

    #[test]
    fn unknown_or_missing_fields_use_defaults() {
        let s: Settings = serde_json::from_str(r#"{"theme":"dark","futureOption":true}"#).unwrap();
        assert_eq!(s.theme, Theme::Dark);
        assert_eq!(s.old_download_days, 90);
    }
}
