//! Application Manager: installed apps, their sizes, and the user data that
//! belongs to them.

use std::collections::{HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use rayon::prelude::*;
use serde::Serialize;

use crate::context::Env;
use crate::error::{AppError, AppResult};
use crate::platform::{fsread, macos};
use crate::registry::{ItemSource, KnownItem};
use crate::safety::{self, Action};
use crate::scan::walker::{IssueSummary, ScanControl, measure};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub path: String,
    pub name: String,
    pub bundle_id: Option<String>,
    pub version: Option<String>,
    pub size: u64,
    pub file_count: u64,
    pub modified: i64,
    pub last_used: Option<i64>,
    /// Folder the app lives in, for display.
    pub location: String,
    pub app_store: bool,
    pub ios_app: bool,
    pub apple: bool,
    pub running: bool,
    /// Owned by another user (usually root): removal needs an administrator.
    pub needs_admin: bool,
    pub protected_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppsResult {
    pub apps: Vec<AppInfo>,
    pub total_size: u64,
    pub issues: IssueSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AssociatedKind {
    ApplicationSupport,
    Caches,
    Preferences,
    Containers,
    GroupContainers,
    SavedState,
    Logs,
    WebData,
    LaunchAgents,
    ApplicationScripts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Confidence {
    /// Named exactly after the app's bundle identifier.
    High,
    /// Named after the app; very likely but not certain.
    Medium,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssociatedItem {
    pub path: String,
    pub name: String,
    pub kind: AssociatedKind,
    pub size: u64,
    pub is_dir: bool,
    pub confidence: Confidence,
    pub reason: String,
    pub protected_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDetails {
    pub app: AppInfo,
    pub associated: Vec<AssociatedItem>,
    pub associated_size: u64,
    pub full_disk_access: bool,
}

// ----------------------------------------------------------- bundle metadata

#[derive(Debug, Clone, Default)]
pub struct BundleMeta {
    pub bundle_id: Option<String>,
    pub name: Option<String>,
    pub version: Option<String>,
    /// CFBundleName, CFBundleDisplayName and CFBundleExecutable.
    pub names: Vec<String>,
}

pub fn read_bundle_meta(app: &Path) -> BundleMeta {
    let mut plist_path = app.join("Contents/Info.plist");
    // iOS apps installed on Apple silicon are wrapped.
    if !plist_path.exists() {
        if let Ok(entries) = std::fs::read_dir(app.join("Wrapper")) {
            for entry in entries.flatten() {
                let candidate = entry.path().join("Info.plist");
                if entry.path().extension().is_some_and(|e| e == "app") && candidate.exists() {
                    plist_path = candidate;
                    break;
                }
            }
        }
    }
    let Ok(value) = plist::Value::from_file(&plist_path) else { return BundleMeta::default() };
    let Some(dict) = value.as_dictionary() else { return BundleMeta::default() };
    let get = |key: &str| dict.get(key).and_then(|v| v.as_string()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    BundleMeta {
        bundle_id: get("CFBundleIdentifier"),
        name: get("CFBundleDisplayName").or_else(|| get("CFBundleName")),
        version: get("CFBundleShortVersionString").or_else(|| get("CFBundleVersion")),
        names: ["CFBundleName", "CFBundleDisplayName", "CFBundleExecutable"].iter().filter_map(|k| get(k)).collect(),
    }
}

fn display_name(app: &Path, meta: &BundleMeta) -> String {
    let stem = app.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    // Finder shows the bundle's file name; fall back to the plist name.
    if !stem.is_empty() { stem } else { meta.name.clone().unwrap_or_default() }
}

/// Find `.app` bundles below `dir` (not descending into bundles or symlinks).
pub fn find_app_bundles(dir: &Path, max_depth: usize, out: &mut Vec<PathBuf>) {
    if max_depth == 0 {
        return;
    }
    let mut entries = Vec::new();
    if fsread::read_dir(dir, &mut entries).is_err() {
        return;
    }
    for entry in entries {
        if entry.kind != fsread::EntryKind::Dir || entry.is_mount_point {
            continue;
        }
        let path = dir.join(&entry.name);
        if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("app")) {
            out.push(path);
        } else if !entry.name_lossy().starts_with('.') {
            find_app_bundles(&path, max_depth - 1, out);
        }
    }
}

// ------------------------------------------------------- installed-app index

/// Every bundle identifier known to be installed or running, used to decide
/// whether a support folder belongs to an app that is still present.
#[derive(Debug, Default)]
pub struct InstalledIndex {
    ids: HashSet<String>,
    /// Developer namespaces of installed apps (first two identifier parts,
    /// e.g. `com.google`).
    vendors: HashSet<String>,
    names_by_id: HashMap<String, String>,
    running_ids: HashSet<String>,
    running_names: HashSet<String>,
    vendor_apps: HashMap<String, usize>,
    /// Where each identifier's app is installed (the outer app for helpers).
    paths_by_id: HashMap<String, PathBuf>,
    /// App names → identifier; `None` when several apps share the name.
    ids_by_name: HashMap<String, Option<String>>,
    /// The same for names without a release-channel suffix
    /// ("T3 Code (Beta)" → "t3code", "Code - Insiders" → "code").
    ids_by_base_name: HashMap<String, Option<String>>,
}

/// Words that mark a release channel at the end of an app's name.
const CHANNEL_WORDS: &[&str] = &["beta", "alpha", "preview", "insiders", "canary", "nightly", "dev", "developer", "eap", "next"];

/// Lower-case letters and digits only: "Visual Studio Code" → "visualstudiocode".
fn name_key(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// An app name without its release channel, when it has one.
fn base_name_key(name: &str) -> Option<String> {
    let mut s = name.trim();
    if s.ends_with(')') {
        if let Some(i) = s.rfind('(') {
            s = s[..i].trim_end();
        }
    }
    let mut words: Vec<String> = s.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect();
    if words.len() > 1 && words.last().is_some_and(|w| CHANNEL_WORDS.contains(&w.as_str())) {
        words.pop();
    }
    let key = words.concat();
    (key.len() >= 3 && key != name_key(name)).then_some(key)
}

/// Keys for finding the app a folder is named after: the name itself, then
/// without updater and version suffixes ("t3code-v2", "Foo-updater").
fn folder_name_keys(name: &str) -> Vec<String> {
    let mut keys = vec![name_key(name)];
    let lower = name.to_lowercase();
    let mut stem = lower.as_str();
    for suffix in ["-updater", ".shipit", "-shipit"] {
        stem = stem.strip_suffix(suffix).unwrap_or(stem);
    }
    if let Some(i) = stem.rfind(['-', '_', ' ']) {
        let tail = &stem[i + 1..];
        if tail.len() >= 2 && tail.starts_with('v') && tail[1..].chars().all(|c| c.is_ascii_digit()) {
            stem = &stem[..i];
        }
    }
    let key = name_key(stem);
    if !key.is_empty() && !keys.contains(&key) {
        keys.push(key);
    }
    keys
}

fn add_alias(map: &mut HashMap<String, Option<String>>, key: String, id: &str) {
    match map.get_mut(&key) {
        None => {
            map.insert(key, Some(id.to_string()));
        }
        Some(slot) => {
            if slot.as_deref() != Some(id) {
                *slot = None;
            }
        }
    }
}

/// Prefer apps in the Applications folders, then shorter paths.
fn bundle_rank(path: &Path) -> (u8, usize) {
    let s = path.to_string_lossy();
    let place = if s.starts_with("/Applications/") || s.starts_with("/System/Applications/") {
        0
    } else if s.starts_with("/Volumes/") {
        2
    } else {
        1
    };
    (place, s.len())
}

/// Lower-case identifier without a team-ID or `group.` prefix.
pub fn normalize_id(id: &str) -> String {
    let lower = id.to_ascii_lowercase();
    let lower = lower.strip_prefix("group.").map(str::to_string).unwrap_or(lower);
    strip_team_prefix(&lower)
}

/// Dot-prefixes of an identifier with at least two parts, longest first.
fn id_prefixes(id: &str) -> Vec<String> {
    let parts: Vec<&str> = id.split('.').collect();
    (2..=parts.len()).rev().map(|n| parts[..n].join(".")).collect()
}

impl InstalledIndex {
    pub fn build(env: &Env) -> Self {
        let mut bundles = Vec::new();
        for (dir, depth) in [
            (PathBuf::from("/Applications"), 3),
            (env.home.join("Applications"), 3),
            (PathBuf::from("/System/Applications"), 2),
            (PathBuf::from("/System/Library/CoreServices"), 2),
            (PathBuf::from("/System/Cryptexes/App/System/Applications"), 1),
            (PathBuf::from("/Library/Application Support"), 3),
            (env.home.join("Library/Application Support"), 2),
        ] {
            find_app_bundles(&dir, depth, &mut bundles);
        }
        bundles.extend(spotlight_app_bundles());
        let running = macos::running_app_bundles();
        bundles.extend(running.iter().cloned());
        bundles.sort();
        bundles.dedup();

        let metas: Vec<(PathBuf, BundleMeta)> = bundles.into_par_iter().map(|b| {
            let meta = read_bundle_meta(&b);
            (b, meta)
        }).collect();

        let mut index = InstalledIndex::default();
        for (path, meta) in metas {
            let Some(id) = meta.bundle_id.as_deref().map(normalize_id) else { continue };
            let name = display_name(&path, &meta);
            if running.contains(&path) {
                index.running_ids.insert(id.clone());
                index.running_names.insert(name.to_ascii_lowercase());
            }
            if let Some(vendor) = id_prefixes(&id).last() {
                index.vendors.insert(vendor.clone());
                if !index.ids.contains(&id) {
                    *index.vendor_apps.entry(vendor.clone()).or_default() += 1;
                }
            }
            // Helpers inside another app show that app's icon.
            let outer = macos::outermost_app_bundle(&path).unwrap_or_else(|| path.clone());
            if index.paths_by_id.get(&id).is_none_or(|known| bundle_rank(&outer) < bundle_rank(known)) {
                index.paths_by_id.insert(id.clone(), outer.clone());
            }
            if outer == path {
                let mut names = meta.names.clone();
                names.push(name.clone());
                let keys: HashSet<String> = names.iter().map(|n| name_key(n)).filter(|k| k.len() >= 2).collect();
                for key in keys {
                    add_alias(&mut index.ids_by_name, key, &id);
                }
                let bases: HashSet<String> = names.iter().filter_map(|n| base_name_key(n)).collect();
                for key in bases {
                    add_alias(&mut index.ids_by_base_name, key, &id);
                }
            }
            index.names_by_id.entry(id.clone()).or_insert(name);
            index.ids.insert(id);
        }
        index
    }

    /// The installed app an identifier belongs to: the longest installed
    /// identifier equal to it or a dot-prefix of it (helpers, extensions).
    pub fn owner_id(&self, id: &str) -> Option<String> {
        id_prefixes(&normalize_id(id)).into_iter().find(|p| self.ids.contains(p))
    }

    /// Whether an identifier-named item may belong to software that is still
    /// installed. Deliberately conservative: any installed app from the same
    /// developer namespace (e.g. `com.google.*`) counts, because developers
    /// share data and updaters between their apps.
    pub fn is_in_use(&self, id: &str) -> bool {
        let id = normalize_id(id);
        if id.starts_with("com.apple.") || id.starts_with("systemgroup.") || id.starts_with("apple.") {
            return true;
        }
        if id_prefixes(&id).last().is_some_and(|vendor| self.vendors.contains(vendor)) {
            return true;
        }
        self.owner_id(&id).is_some()
    }

    pub fn app_name(&self, id: &str) -> Option<String> {
        self.owner_id(id).and_then(|owner| self.names_by_id.get(&owner).cloned())
    }

    /// Where the app owning an identifier is installed.
    pub fn app_path(&self, id: &str) -> Option<&Path> {
        self.owner_id(id).and_then(|owner| self.paths_by_id.get(&owner)).map(PathBuf::as_path)
    }

    /// The installed app a folder is named after ("Code" → Visual Studio
    /// Code), only when exactly one installed app has that name.
    pub fn app_path_for_name(&self, name: &str) -> Option<&Path> {
        for key in folder_name_keys(name) {
            if key.len() < 2 {
                continue;
            }
            let found = match self.ids_by_name.get(&key) {
                Some(found) => found,
                None => match self.ids_by_base_name.get(&key) {
                    Some(found) => found,
                    None => continue,
                },
            };
            // Several apps share the name: don't guess.
            return found.as_deref().and_then(|id| self.paths_by_id.get(id)).map(PathBuf::as_path);
        }
        None
    }

    pub fn is_running_id(&self, id: &str) -> bool {
        id_prefixes(&normalize_id(id)).iter().any(|p| self.running_ids.contains(p))
    }

    pub fn is_running_name(&self, name: &str) -> bool {
        self.running_names.contains(&name.to_ascii_lowercase())
    }

    pub fn len(&self) -> usize {
        self.ids.len()
    }

    /// Number of installed apps whose identifier starts with `vendor`.
    pub fn apps_from_vendor(&self, vendor: &str) -> usize {
        self.vendor_apps.get(vendor).copied().unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }
}

/// `ABCDE12345.com.vendor.app` → `com.vendor.app`.
fn strip_team_prefix(id: &str) -> String {
    match id.split_once('.') {
        Some((team, rest)) if team.len() == 10 && team.chars().all(|c| c.is_ascii_alphanumeric()) && rest.contains('.') => {
            rest.to_string()
        }
        _ => id.to_string(),
    }
}

/// `com.vendor.app`-style names (at least three components).
pub fn looks_like_bundle_id(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    parts.len() >= 3
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        && parts[0].chars().next().is_some_and(|c| c.is_ascii_alphabetic())
}

/// Every application bundle Spotlight knows about (best effort, bounded time).
fn spotlight_app_bundles() -> Vec<PathBuf> {
    let output = Command::new("/usr/bin/mdfind")
        .arg("-0")
        .arg("kMDItemContentType == 'com.apple.application-bundle'")
        .output();
    let Ok(output) = output else { return Vec::new() };
    output
        .stdout
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| PathBuf::from(std::ffi::OsStr::new(&*String::from_utf8_lossy(s))))
        .filter(|p| !p.starts_with("/Volumes") && !p.to_string_lossy().contains("/.Trash/"))
        .collect()
}

// --------------------------------------------------------------- app listing

/// Parse dates printed by `mdls`, e.g. `2026-12-20 18:22:10 +0000`.
fn parse_mdls_date(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date, rest) = s.split_once(' ')?;
    let (time, tz) = rest.split_once(' ').unwrap_or((rest, "+0000"));
    let d: Vec<i64> = date.split('-').map(|p| p.parse().ok()).collect::<Option<_>>()?;
    let t: Vec<i64> = time.split(':').map(|p| p.parse().ok()).collect::<Option<_>>()?;
    if d.len() != 3 || t.len() != 3 {
        return None;
    }
    // Days from civil (Howard Hinnant's algorithm).
    let (y, m, day) = (if d[1] <= 2 { d[0] - 1 } else { d[0] }, d[1], d[2]);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let sign = if tz.starts_with('-') { -1 } else { 1 };
    let tzv: i64 = tz.trim_start_matches(['+', '-']).parse().unwrap_or(0);
    let offset = sign * ((tzv / 100) * 3600 + (tzv % 100) * 60);
    Some((days * 86_400 + t[0] * 3600 + t[1] * 60 + t[2] - offset) * 1000)
}

/// Spotlight's "last opened" date for each app, in one `mdls` call.
fn last_used_dates(paths: &[PathBuf]) -> HashMap<PathBuf, i64> {
    let mut out = HashMap::new();
    if paths.is_empty() {
        return out;
    }
    let output = Command::new("/usr/bin/mdls").args(["-raw", "-name", "kMDItemLastUsedDate"]).args(paths).output();
    let Ok(output) = output else { return out };
    let values: Vec<String> = output.stdout.split(|b| *b == 0).map(|v| String::from_utf8_lossy(v).into_owned()).collect();
    if values.len() < paths.len() {
        return out;
    }
    for (path, value) in paths.iter().zip(values) {
        if let Some(ms) = parse_mdls_date(&value) {
            out.insert(path.clone(), ms);
        }
    }
    out
}

fn location_label(env: &Env, app: &Path) -> String {
    app.parent().map(|p| env.tilde(p).trim_start_matches('/').to_string()).unwrap_or_default()
}

fn app_info(env: &Env, path: &Path, running: &HashSet<PathBuf>) -> AppInfo {
    let meta = read_bundle_meta(path);
    let stat = std::fs::symlink_metadata(path).ok();
    let bundle_id = meta.bundle_id.clone();
    // Apple's App Store apps (Xcode, Pages…) live in /Applications and can be
    // removed; the built-in apps live on the sealed system volume and are
    // never listed.
    let apple = bundle_id.as_deref().is_some_and(|id| id.starts_with("com.apple."));
    let mut protected_reason = safety::evaluate(&env.safety, path, Action::MoveToTrash).err();
    let flags = stat.as_ref().map(|m| { use std::os::macos::fs::MetadataExt; m.st_flags() }).unwrap_or(0);
    if flags & fsread::SF_RESTRICTED != 0 {
        protected_reason = Some("Protected by System Integrity Protection.".into());
    }
    AppInfo {
        path: path.to_string_lossy().into_owned(),
        name: display_name(path, &meta),
        version: meta.version.clone(),
        size: 0,
        file_count: 0,
        modified: stat.as_ref().map(|m| m.mtime() * 1000).unwrap_or(0),
        last_used: None,
        location: location_label(env, path),
        app_store: path.join("Contents/_MASReceipt/receipt").exists(),
        ios_app: path.join("Wrapper").is_dir(),
        apple,
        running: running.contains(path),
        needs_admin: stat.as_ref().is_some_and(|m| m.uid() != env.uid),
        protected_reason,
        bundle_id,
    }
}

pub fn run(env: &Env, control: &ScanControl) -> AppResult<AppsResult> {
    env.registry.clear(ItemSource::Apps);
    control.progress.set_phase("Finding applications");
    let mut bundles = Vec::new();
    find_app_bundles(Path::new("/Applications"), 3, &mut bundles);
    find_app_bundles(&env.home.join("Applications"), 3, &mut bundles);
    bundles.sort();
    bundles.dedup();
    let running = macos::running_app_bundles();
    let mut apps: Vec<AppInfo> = bundles.iter().map(|b| app_info(env, b, &running)).collect();

    control.progress.set_phase("Measuring applications");
    control.progress.set_determinate(0, apps.len() as u64);
    let done = AtomicU64::new(0);
    let sizes: Vec<(u64, u64)> = bundles
        .par_iter()
        .map(|b| {
            if control.is_cancelled() {
                return (0, 0);
            }
            control.progress.set_current(b);
            let m = measure(b, control).unwrap_or_default();
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            control.progress.done.store(n, Ordering::Relaxed);
            (m.size, m.files)
        })
        .collect();
    control.check_cancelled()?;
    let last_used = last_used_dates(&bundles);
    for ((app, (size, files)), bundle) in apps.iter_mut().zip(sizes).zip(&bundles) {
        app.size = size;
        app.file_count = files;
        app.last_used = last_used.get(bundle).copied();
        if app.protected_reason.is_none() {
            env.registry.insert_stat(ItemSource::Apps, bundle, bundle.parent().unwrap_or(Path::new("/")), size);
        }
    }
    apps.sort_by_key(|a| std::cmp::Reverse(a.size));
    Ok(AppsResult { total_size: apps.iter().map(|a| a.size).sum(), apps, issues: control.issues() })
}

// ---------------------------------------------------------- associated data

/// Names too generic to identify an app's folders.
const GENERIC_NAMES: &[&str] = &[
    "google", "microsoft", "adobe", "apple", "mozilla", "jetbrains", "app", "data", "cache", "caches", "logs",
    "electron", "helper", "default", "temp", "tmp", "shared", "common", "support", "settings", "user", "users",
];

/// Developer namespaces shared by unrelated projects.
const GENERIC_VENDORS: &[&str] = &["com.apple", "com.github", "io.github", "com.electron", "org.electron", "com.example", "org.example", "com.company"];

/// Why an item was associated with an app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchBasis {
    /// Named with the app's bundle identifier.
    Identifier,
    /// Named with the identifier namespace of the app's developer, and no other
    /// installed app comes from that developer.
    Developer,
    /// Named after the app.
    Name,
}

fn kind_label(kind: AssociatedKind) -> &'static str {
    match kind {
        AssociatedKind::ApplicationSupport => "Application data",
        AssociatedKind::Caches => "Cache",
        AssociatedKind::Preferences => "Preferences",
        AssociatedKind::Containers => "Sandbox container",
        AssociatedKind::GroupContainers => "Shared container",
        AssociatedKind::SavedState => "Saved window state",
        AssociatedKind::Logs => "Logs",
        AssociatedKind::WebData => "Web data",
        AssociatedKind::LaunchAgents => "Background agent",
        AssociatedKind::ApplicationScripts => "Scripts",
    }
}

/// Matches `item` against the app's identifier: exact, or a sub-identifier
/// (`com.vendor.app.helper`), optionally with a suffix like `.plist`.
fn matches_id(item: &str, id: &str, suffixes: &[&str]) -> bool {
    let stem = strip_suffixes(&item.to_ascii_lowercase(), suffixes);
    let stem = strip_team_prefix(&stem);
    stem == id || stem.starts_with(&format!("{id}."))
}

fn strip_suffixes(lower: &str, suffixes: &[&str]) -> String {
    for suffix in suffixes {
        if let Some(s) = lower.strip_suffix(suffix) {
            return s.to_string();
        }
    }
    lower.to_string()
}

fn compact(name: &str) -> String {
    name.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase()
}

/// Folders in ~/Library searched for an app's data: (folder, kind, suffixes, match by name).
const ASSOCIATED_LOCATIONS: &[(&str, AssociatedKind, &[&str], bool)] = &[
    ("Application Support", AssociatedKind::ApplicationSupport, &[], true),
    ("Caches", AssociatedKind::Caches, &[], true),
    ("Preferences", AssociatedKind::Preferences, &[".plist"], false),
    ("Containers", AssociatedKind::Containers, &[], false),
    ("Group Containers", AssociatedKind::GroupContainers, &[], false),
    ("Saved Application State", AssociatedKind::SavedState, &[".savedstate"], false),
    ("HTTPStorages", AssociatedKind::WebData, &[".binarycookies"], false),
    ("WebKit", AssociatedKind::WebData, &[], false),
    ("Logs", AssociatedKind::Logs, &[], true),
    ("LaunchAgents", AssociatedKind::LaunchAgents, &[".plist"], false),
    ("Application Scripts", AssociatedKind::ApplicationScripts, &[], false),
];

/// User data associated with an app. Only the current user's Library is
/// searched; nothing outside it is ever proposed. Matches by identifier are
/// high confidence; matches by developer namespace or name are medium
/// confidence and are never pre-selected.
pub fn associated_items(env: &Env, app: &AppInfo, index: &InstalledIndex) -> Vec<(PathBuf, AssociatedKind, Confidence, MatchBasis)> {
    let lib = env.home.join("Library");
    let id = app.bundle_id.as_deref().map(normalize_id);
    let meta = read_bundle_meta(Path::new(&app.path));
    let mut names: Vec<String> = std::iter::once(app.name.clone()).chain(meta.names).map(|n| n.to_ascii_lowercase()).collect();
    names.retain(|n| n.len() >= 3 && !GENERIC_NAMES.contains(&n.as_str()) && !looks_like_bundle_id(n));
    names.sort();
    names.dedup();
    let compact_names: Vec<String> = names.iter().map(|n| compact(n)).filter(|n| n.len() >= 5).collect();
    let vendor = id.as_deref().and_then(|id| id_prefixes(id).last().cloned());
    let vendor_unique = vendor
        .as_deref()
        .is_some_and(|v| !GENERIC_VENDORS.contains(&v) && index.apps_from_vendor(v) <= 1);

    let mut found = Vec::new();
    for (folder, kind, suffixes, by_name) in ASSOCIATED_LOCATIONS {
        let base = lib.join(folder);
        let mut entries = Vec::new();
        if fsread::read_dir(&base, &mut entries).is_err() {
            continue;
        }
        for entry in entries {
            let item_name = entry.name_lossy().into_owned();
            let lower = item_name.to_ascii_lowercase();
            let stem = normalize_id(&strip_suffixes(&lower, suffixes));
            let owner = index.owner_id(&stem);
            let owned_by_other = owner.as_deref().is_some_and(|o| Some(o) != id.as_deref());
            let basis = if id.as_deref().is_some_and(|id| matches_id(&item_name, id, suffixes) || stem == id) && !owned_by_other {
                Some(MatchBasis::Identifier)
            } else if vendor_unique
                && !owned_by_other
                && vendor.as_deref().is_some_and(|v| stem == v || stem.starts_with(&format!("{v}.")))
            {
                Some(MatchBasis::Developer)
            } else if stem.starts_with("com.electron.") && !owned_by_other {
                // Electron's default identifiers: com.electron.<product name>.
                let rest = compact(&stem["com.electron.".len()..]);
                compact_names.iter().any(|n| rest.starts_with(n.as_str())).then_some(MatchBasis::Name)
            } else if *by_name && names.iter().any(|n| lower == *n || (n.len() >= 4 && lower.starts_with(&format!("{n} ")))) {
                Some(MatchBasis::Name)
            } else {
                None
            };
            let Some(basis) = basis else { continue };
            // Shared containers can be used by several apps of one developer.
            let confidence = if basis == MatchBasis::Identifier && *kind != AssociatedKind::GroupContainers {
                Confidence::High
            } else {
                Confidence::Medium
            };
            found.push((base.join(&entry.name), *kind, confidence, basis));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    found.dedup_by(|a, b| a.0 == b.0);
    found
}

pub fn details(env: &Env, app_path: &Path) -> AppResult<AppDetails> {
    let canonical = std::fs::canonicalize(app_path).map_err(|e| AppError::from_io(&e, app_path))?;
    if canonical.extension().is_none_or(|e| e != "app") {
        return Err(AppError::invalid("That is not an application.").with_path(app_path));
    }
    let running = macos::running_app_bundles();
    let mut app = app_info(env, &canonical, &running);
    let measurement = measure(&canonical, &ScanControl::detached()).unwrap_or_default();
    app.size = measurement.size;
    app.file_count = measurement.files;

    let index = InstalledIndex::build(env);
    let candidates = associated_items(env, &app, &index);
    let measured: Vec<AssociatedItem> = candidates
        .into_par_iter()
        .map(|(path, kind, confidence, basis)| {
            let m = measure(&path, &ScanControl::detached()).unwrap_or_default();
            let protected_reason = safety::evaluate(&env.safety, &path, Action::MoveToTrash).err();
            let id = app.bundle_id.as_deref().unwrap_or("the app");
            let reason = match basis {
                MatchBasis::Identifier if confidence == Confidence::High => format!("{} named with {id}", kind_label(kind)),
                MatchBasis::Identifier => format!("{} named with {id} — other apps from the same developer may share it", kind_label(kind)),
                MatchBasis::Developer => format!("{} from the same developer as {} — likely related, check before removing", kind_label(kind), app.name),
                MatchBasis::Name => format!("{} named like {} — likely related, check before removing", kind_label(kind), app.name),
            };
            AssociatedItem {
                name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                path: path.to_string_lossy().into_owned(),
                kind,
                size: m.size,
                is_dir: m.is_dir,
                confidence,
                reason,
                protected_reason,
            }
        })
        .collect();

    // Register the bundle and every removable associated item for cleanup.
    if app.protected_reason.is_none() {
        env.registry.insert_stat(ItemSource::Apps, &canonical, canonical.parent().unwrap_or(Path::new("/")), app.size);
    }
    for item in &measured {
        if item.protected_reason.is_none() {
            let path = PathBuf::from(&item.path);
            if let Ok(meta) = fsread::lstat_strict(&path) {
                env.registry.insert(
                    ItemSource::Apps,
                    path.clone(),
                    KnownItem {
                        dev: meta.dev,
                        ino: meta.ino,
                        is_dir: meta.kind == fsread::EntryKind::Dir,
                        size: item.size,
                        root: env.home.join("Library"),
                        dup_group: None,
                        mtime: meta.mtime,
                    },
                );
            }
        }
    }
    let associated_size = measured.iter().map(|i| i.size).sum();
    let mut associated = measured;
    associated.sort_by_key(|a| std::cmp::Reverse(a.size));
    Ok(AppDetails { app, associated, associated_size, full_disk_access: macos::has_full_disk_access() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_named_after_apps() {
        assert_eq!(name_key("Visual Studio Code"), "visualstudiocode");
        assert_eq!(base_name_key("T3 Code (Beta)").as_deref(), Some("t3code"));
        assert_eq!(base_name_key("Code - Insiders").as_deref(), Some("code"));
        assert_eq!(base_name_key("Spotify"), None);
        assert_eq!(base_name_key("Beta"), None);
        assert_eq!(folder_name_keys("t3code-v2"), ["t3codev2", "t3code"]);
        assert_eq!(folder_name_keys("t3code-updater"), ["t3codeupdater", "t3code"]);
        assert_eq!(folder_name_keys("Code"), ["code"]);

        let mut index = InstalledIndex::default();
        index.paths_by_id.insert("com.microsoft.vscode".into(), PathBuf::from("/Applications/Visual Studio Code.app"));
        index.paths_by_id.insert("com.t3tools.t3code".into(), PathBuf::from("/Applications/T3 Code (Beta).app"));
        index.paths_by_id.insert("com.microsoft.vscodeinsiders".into(), PathBuf::from("/Applications/Visual Studio Code - Insiders.app"));
        index.ids.extend(["com.microsoft.vscode".to_string(), "com.t3tools.t3code".to_string()]);
        add_alias(&mut index.ids_by_name, "code".into(), "com.microsoft.vscode");
        add_alias(&mut index.ids_by_base_name, "code".into(), "com.microsoft.vscodeinsiders");
        add_alias(&mut index.ids_by_base_name, "t3code".into(), "com.t3tools.t3code");
        // Two different apps called "Notes": no icon rather than a wrong one.
        add_alias(&mut index.ids_by_name, "notes".into(), "com.apple.notes");
        add_alias(&mut index.ids_by_name, "notes".into(), "com.example.notes");

        // An exact name wins over a name without its channel.
        assert_eq!(index.app_path_for_name("Code"), Some(Path::new("/Applications/Visual Studio Code.app")));
        assert_eq!(index.app_path_for_name("t3code-v2"), Some(Path::new("/Applications/T3 Code (Beta).app")));
        assert_eq!(index.app_path_for_name("Notes"), None);
        assert_eq!(index.app_path_for_name("Homebrew"), None);
        // Identifiers resolve through their owning app (helpers, ShipIt…).
        assert_eq!(index.app_path("com.microsoft.VSCode.ShipIt"), Some(Path::new("/Applications/Visual Studio Code.app")));
    }

    #[test]
    fn bundle_id_heuristics() {
        assert!(looks_like_bundle_id("com.spotify.client"));
        assert!(looks_like_bundle_id("org.mozilla.firefox"));
        assert!(!looks_like_bundle_id("Spotify"));
        assert!(!looks_like_bundle_id("com.foo"));
        assert!(!looks_like_bundle_id("Some Folder.with.dots and spaces"));
        assert_eq!(strip_team_prefix("ubf8t346g9.com.microsoft.office"), "com.microsoft.office");
        assert_eq!(strip_team_prefix("com.foo.bar"), "com.foo.bar");
        assert!(matches_id("com.foo.app.plist", "com.foo.app", &[".plist"]));
        assert!(matches_id("com.foo.app.helper", "com.foo.app", &[]));
        assert!(!matches_id("com.foo.apples", "com.foo.app", &[]));
    }

    #[test]
    fn installed_index_prefix_rules() {
        let mut index = InstalledIndex::default();
        index.ids.insert("com.vendor.app".into());
        index.ids.insert("com.vendor.app.pro".into());
        index.vendors.insert("com.vendor".into());
        index.names_by_id.insert("com.vendor.app".into(), "App".into());
        index.names_by_id.insert("com.vendor.app.pro".into(), "App Pro".into());
        assert!(index.is_in_use("com.vendor.app"));
        assert!(index.is_in_use("com.vendor.app.ShareExtension"));
        assert!(index.is_in_use("ABCDE12345.com.vendor.app"));
        assert!(index.is_in_use("group.com.vendor.shared"));
        assert!(index.is_in_use("com.apple.anything"));
        // Same developer: conservatively treated as in use.
        assert!(index.is_in_use("com.vendor.otherapp"));
        assert!(!index.is_in_use("com.gone.app"));
        assert!(!index.is_in_use("org.vendor.app"));
        assert_eq!(index.owner_id("com.vendor.app.helper").as_deref(), Some("com.vendor.app"));
        assert_eq!(index.owner_id("com.vendor.app.pro.helper").as_deref(), Some("com.vendor.app.pro"));
        assert_eq!(index.app_name("com.vendor.app.pro").as_deref(), Some("App Pro"));
        assert_eq!(index.owner_id("com.gone.app"), None);
    }

    #[test]
    fn parses_mdls_dates() {
        assert_eq!(parse_mdls_date("1970-01-01 00:00:10 +0000"), Some(10_000));
        assert_eq!(parse_mdls_date("2024-02-29 12:00:00 +0000"), Some(1_709_208_000_000));
        assert_eq!(parse_mdls_date("2024-02-29 13:00:00 +0100"), Some(1_709_208_000_000));
        assert_eq!(parse_mdls_date("(null)"), None);
    }
}
