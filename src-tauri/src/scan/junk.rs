//! Junk Cleaner: caches, logs, temporary files, developer caches, data left
//! behind by uninstalled apps, and old installers.
//!
//! Only locations whose purpose is known are examined. Every item is labelled
//! either **Safe** (rebuilt automatically when needed) or **Review** (the
//! user should look first), and items that a running process has open are
//! never recommended. Temporary files must also be untouched for days and
//! must not contain live sockets or pipes.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::context::Env;
use crate::error::AppResult;
use crate::platform::fsread::{self, EntryKind, RawEntry};
use crate::platform::macos;
use crate::registry::ItemSource;
use crate::safety::{self, Action};
use crate::scan::apps::{InstalledIndex, looks_like_bundle_id, normalize_id};
use crate::scan::category::{FileKind, kind_for_name};
use crate::scan::walker::{IssueSummary, ScanControl, Visitor, WalkOptions, Walker};
use crate::store::now_ms;

const DAY: i64 = 86_400;
const KIB: u64 = 1024;
const MIB: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JunkCategory {
    AppCaches,
    BrowserCaches,
    DeveloperCaches,
    Logs,
    TempFiles,
    AppLeftovers,
    Installers,
}

impl JunkCategory {
    pub const ALL: [JunkCategory; 7] = [
        JunkCategory::AppCaches,
        JunkCategory::BrowserCaches,
        JunkCategory::DeveloperCaches,
        JunkCategory::Logs,
        JunkCategory::TempFiles,
        JunkCategory::AppLeftovers,
        JunkCategory::Installers,
    ];

    pub fn title(self) -> &'static str {
        match self {
            JunkCategory::AppCaches => "App caches",
            JunkCategory::BrowserCaches => "Browser caches",
            JunkCategory::DeveloperCaches => "Developer caches",
            JunkCategory::Logs => "Logs & crash reports",
            JunkCategory::TempFiles => "Temporary files",
            JunkCategory::AppLeftovers => "Uninstalled app leftovers",
            JunkCategory::Installers => "Installers",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            JunkCategory::AppCaches => "Data apps keep to speed things up. Apps rebuild it automatically when needed.",
            JunkCategory::BrowserCaches => "Downloaded web content. Removing it does not sign you out or delete history or bookmarks.",
            JunkCategory::DeveloperCaches => "Build products and package downloads that development tools recreate on demand.",
            JunkCategory::Logs => "Diagnostic logs and crash reports. Only needed when troubleshooting a problem.",
            JunkCategory::TempFiles => "Temporary items no app has touched for at least three days.",
            JunkCategory::AppLeftovers => "Support files named after apps that no longer appear to be installed. Review before removing.",
            JunkCategory::Installers => "Disk images and installer packages you have already downloaded. Review before removing.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JunkSafety {
    /// Rebuilt automatically; nothing personal is lost.
    Safe,
    /// Probably unneeded, but the user should check.
    Review,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JunkItem {
    pub path: String,
    pub name: String,
    pub category: JunkCategory,
    pub size: u64,
    pub file_count: u64,
    pub is_dir: bool,
    /// Newest modification time of anything inside, in ms since the epoch.
    pub last_modified: i64,
    pub safety: JunkSafety,
    /// Why the item is considered junk.
    pub reason: String,
    /// The app the item belongs to, when known.
    pub app_name: Option<String>,
    /// Where that app is installed, for showing its icon.
    pub app_path: Option<String>,
    /// Groups related items (all leftovers of one app, one app's caches…).
    pub group: Option<String>,
    /// Why removing it now could disturb a running app.
    pub in_use: Option<String>,
    /// Safe and not in use: pre-selected in the interface.
    pub recommended: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JunkCategorySummary {
    pub category: JunkCategory,
    pub title: String,
    pub description: String,
    pub size: u64,
    pub recommended_size: u64,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JunkResult {
    pub items: Vec<JunkItem>,
    pub categories: Vec<JunkCategorySummary>,
    pub total: u64,
    pub recommended_total: u64,
    pub full_disk_access: bool,
    pub issues: IssueSummary,
}

// ------------------------------------------------------------ classification

/// Caches that are never offered: sync and account state, downloads that may
/// be in progress, personal data and security state. Matched as lower-case
/// prefixes of the folder name.
const PROTECTED_CACHE_PREFIXES: &[&str] = &[
    // iCloud, accounts and sync state (removal can trigger re-syncs or sign-outs).
    "com.apple.bird", "com.apple.cloud", "com.apple.icloud", "cloudkit", "com.apple.akd", "com.apple.accountsd",
    "com.apple.appleaccount", "com.apple.amsaccountsd", "familycircle", "com.apple.familycircle",
    // Downloads and updates that may be in progress.
    "com.apple.nsurlsessiond", "com.apple.appstore", "com.apple.commerce", "com.apple.softwareupdate",
    "com.apple.software-update", "com.apple.storekit", "com.apple.mobileasset",
    // Personal data, security and system state.
    "com.apple.homekit", "com.apple.homed", "com.apple.passd", "passkit", "com.apple.findmy", "com.apple.screentime",
    "com.apple.usagetracking", "com.apple.ap.", "com.apple.containermanagerd", "com.apple.security",
    "com.apple.trustd", "com.apple.keychain", "com.apple.mail", "com.apple.messages", "com.apple.imfoundation",
    "com.apple.addressbook", "com.apple.dataaccess", "com.apple.authenticationservices", "com.apple.cache_delete",
    "com.apple.fileprovider", "com.apple.photo", "com.apple.remind", "com.apple.betaenrollment", "metadata",
    // Password managers may keep offline vault data in their caches.
    "1password", "com.1password", "com.agilebits", "bitwarden", "com.bitwarden", "lastpass", "dashlane", "keepass",
];

fn is_protected_cache(name_lower: &str) -> bool {
    PROTECTED_CACHE_PREFIXES.iter().any(|p| name_lower.starts_with(p))
}

/// Browser cache folders in ~/Library/Caches → (browser, bundle identifier).
fn browser_for(name_lower: &str) -> Option<(&'static str, &'static str)> {
    Some(match name_lower {
        "com.apple.safari" | "com.apple.safari.safebrowsing" => ("Safari", "com.apple.Safari"),
        "com.google.chrome" | "com.google.chrome.beta" | "com.google.chrome.canary" => ("Google Chrome", "com.google.Chrome"),
        "bravesoftware" | "com.brave.browser" => ("Brave", "com.brave.Browser"),
        "firefox" | "mozilla" | "org.mozilla.firefox" => ("Firefox", "org.mozilla.firefox"),
        "microsoft edge" | "com.microsoft.edgemac" => ("Microsoft Edge", "com.microsoft.edgemac"),
        "chromium" | "org.chromium.chromium" => ("Chromium", "org.chromium.Chromium"),
        "arc" | "company.thebrowser.browser" => ("Arc", "company.thebrowser.Browser"),
        "opera" | "com.operasoftware.opera" => ("Opera", "com.operasoftware.Opera"),
        "vivaldi" | "com.vivaldi.vivaldi" => ("Vivaldi", "com.vivaldi.Vivaldi"),
        "com.duckduckgo.macos.browser" => ("DuckDuckGo", "com.duckduckgo.macos.browser"),
        "orion" | "com.kagi.kagimacos" => ("Orion", "com.kagi.kagimacOS"),
        _ => return None,
    })
}

/// Developer-tool caches in ~/Library/Caches → (display name, needs review).
fn developer_tool_for(name_lower: &str) -> Option<(&'static str, bool)> {
    Some(match name_lower {
        "homebrew" => ("Homebrew downloads", false),
        "pip" => ("pip", false),
        "pipx" => ("pipx", false),
        "pypoetry" => ("Poetry", false),
        "yarn" => ("Yarn", false),
        "cocoapods" => ("CocoaPods", false),
        "go-build" => ("Go build cache", false),
        "com.apple.dt.xcode" | "com.apple.dt.xcodebuild" => ("Xcode", false),
        "com.apple.dt.instruments" => ("Instruments", false),
        "jetbrains" => ("JetBrains IDEs", false),
        "node-gyp" => ("node-gyp", false),
        "typescript" => ("TypeScript", false),
        "deno" => ("Deno", false),
        "bazel" | "bazelisk" => ("Bazel", false),
        "org.carthage.carthagekit" | "carthage" => ("Carthage", false),
        "org.swift.swiftpm" => ("Swift Package Manager", false),
        "electron" | "electron-builder" => ("Electron downloads", false),
        "prisma" => ("Prisma", false),
        "pnpm" => ("pnpm", false),
        "bun" => ("Bun", false),
        "composer" => ("Composer", false),
        "coursier" => ("Coursier", false),
        "ccache" | "sccache" => ("Compiler cache", false),
        "flutter_engine" => ("Flutter", false),
        "dotnet-projectdata" => (".NET", false),
        "jna" => ("Java Native Access", false),
        "jedi" => ("Jedi (Python)", false),
        "main.kts.compiled.cache" => ("Kotlin scripts", false),
        "ms-playwright" => ("Playwright browsers", true),
        _ => return None,
    })
}

/// Chromium/Electron cache folders found inside an app's Application Support folder.
pub(crate) const CHROMIUM_CACHE_DIRS: &[&str] = &[
    "Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "GrShaderCache",
    "ShaderCache", "CachedData", "CachedExtensionVSIXs", "CachedExtensions", "CachedProfilesData",
];

/// Leftover locations: (folder in ~/Library, suffix removed to get the identifier).
const LEFTOVER_LOCATIONS: &[(&str, &str, bool)] = &[
    ("Application Support", "", false),
    ("Preferences", ".plist", false),
    ("Saved Application State", ".savedState", false),
    ("HTTPStorages", "", false),
    ("HTTPStorages", ".binarycookies", false),
    ("WebKit", "", false),
    ("Application Scripts", "", false),
    // Reading other apps' containers requires Full Disk Access.
    ("Containers", "", true),
    ("Group Containers", "", true),
];

const INSTALLER_EXTENSIONS: &[&str] = &["dmg", "pkg", "mpkg", "iso", "xip"];

const XCODE_ID: &str = "com.apple.dt.Xcode";

// ----------------------------------------------------------------- candidates

#[derive(Debug, Clone)]
struct Candidate {
    path: PathBuf,
    root: PathBuf,
    category: JunkCategory,
    safety: JunkSafety,
    reason: String,
    display: Option<String>,
    app_name: Option<String>,
    /// Bundle identifier of the app the item belongs to, for its icon.
    app_id: Option<String>,
    /// Name of the app the folder is named after, for its icon.
    app_label: Option<String>,
    group: Option<String>,
    running_app: Option<String>,
    /// Everything inside must be untouched for at least this many days.
    min_age_days: i64,
    min_size: u64,
    /// Skip folders containing sockets or pipes (live IPC endpoints).
    skip_if_ipc: bool,
}

impl Candidate {
    fn new(path: PathBuf, root: &Path, category: JunkCategory, safety: JunkSafety, reason: impl Into<String>) -> Self {
        Self {
            path,
            root: root.to_path_buf(),
            category,
            safety,
            reason: reason.into(),
            display: None,
            app_name: None,
            app_id: None,
            app_label: None,
            group: None,
            running_app: None,
            min_age_days: 0,
            min_size: 256 * KIB,
            skip_if_ipc: false,
        }
    }
}

fn list(dir: &Path) -> Vec<RawEntry> {
    let mut entries = Vec::new();
    if fsread::read_dir(dir, &mut entries).is_err() {
        return Vec::new();
    }
    entries.retain(|e| e.error == 0 && matches!(e.kind, EntryKind::Dir | EntryKind::File) && !e.is_mount_point);
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    entries
}

/// ~/Library/Caches and (with Full Disk Access) sandboxed apps' caches.
fn cache_candidates(env: &Env, index: &InstalledIndex, fda: bool, out: &mut Vec<Candidate>) {
    let root = env.home.join("Library/Caches");
    for entry in list(&root) {
        let name = entry.name_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if is_protected_cache(&lower) || lower.starts_with(&env.bundle_id.to_ascii_lowercase()) {
            continue;
        }
        let path = root.join(&entry.name);

        // ~/Library/Caches/Google holds several products.
        if lower == "google" && entry.kind == EntryKind::Dir {
            for child in list(&path) {
                let child_name = child.name_lossy().into_owned();
                let child_lower = child_name.to_ascii_lowercase();
                let child_path = path.join(&child.name);
                let mut c = if child_lower.starts_with("chrome") && !child_lower.contains("headless") {
                    let mut c = Candidate::new(child_path, &root, JunkCategory::BrowserCaches, JunkSafety::Safe, "Google Chrome's cache of web content.");
                    c.app_name = Some("Google Chrome".into());
                    c.app_id = Some("com.google.Chrome".into());
                    c.running_app = index.is_running_id("com.google.Chrome").then(|| "Google Chrome".into());
                    c
                } else if child_lower.starts_with("androidstudio") || child_lower.contains("headless") {
                    Candidate::new(child_path, &root, JunkCategory::DeveloperCaches, JunkSafety::Safe, format!("Cache of {child_name}, rebuilt on demand."))
                } else {
                    Candidate::new(child_path, &root, JunkCategory::AppCaches, JunkSafety::Safe, format!("Google {child_name} cache."))
                };
                c.display = Some(format!("Google {child_name}"));
                out.push(c);
            }
            continue;
        }

        if let Some((browser, id)) = browser_for(&lower) {
            let mut c = Candidate::new(path, &root, JunkCategory::BrowserCaches, JunkSafety::Safe, format!("{browser}'s cache of web content."));
            c.display = Some(browser.to_string());
            c.app_name = Some(browser.to_string());
            c.app_id = Some(id.to_string());
            c.running_app = index.is_running_id(id).then(|| browser.to_string());
            out.push(c);
            continue;
        }

        if let Some((tool, review)) = developer_tool_for(&lower) {
            let safety = if review { JunkSafety::Review } else { JunkSafety::Safe };
            let mut c = Candidate::new(path, &root, JunkCategory::DeveloperCaches, safety, format!("{tool} cache, downloaded or rebuilt again when needed."));
            c.display = Some(tool.to_string());
            if looks_like_bundle_id(&name) {
                c.app_id = Some(name.clone());
            }
            out.push(c);
            continue;
        }

        let mut c = Candidate::new(path, &root, JunkCategory::AppCaches, JunkSafety::Safe, "App cache, rebuilt automatically when needed.");
        if looks_like_bundle_id(&name) {
            c.app_id = Some(name.clone());
            match index.app_name(&name) {
                Some(app) => {
                    c.reason = format!("Cache of {app}, rebuilt automatically when needed.");
                    c.display = Some(app.clone());
                    c.app_name = Some(app);
                }
                None if !index.is_empty() && !index.is_in_use(&name) => {
                    c.reason = "Cache of an app that no longer appears to be installed.".into();
                }
                None => {}
            }
            c.running_app = index.is_running_id(&name).then(|| c.app_name.clone().unwrap_or_else(|| name.clone()));
        } else {
            c.app_label = Some(name.clone());
            if index.is_running_name(&name) {
                c.running_app = Some(name.clone());
            }
        }
        if lower.starts_with("com.apple.") {
            c.min_size = MIB;
        }
        out.push(c);
    }

    // Sandboxed apps keep caches inside their containers. Reading other apps'
    // containers needs Full Disk Access (otherwise macOS asks for each app).
    if !fda {
        return;
    }
    let containers = env.home.join("Library/Containers");
    for container in list(&containers) {
        if container.kind != EntryKind::Dir {
            continue;
        }
        let id = container.name_lossy().into_owned();
        let caches = containers.join(&container.name).join("Data/Library/Caches");
        let app = index.app_name(&id);
        let label = app.clone().unwrap_or_else(|| id.clone());
        let browser = browser_for(&id.to_ascii_lowercase());
        for child in list(&caches) {
            let lower = child.name_lossy().to_ascii_lowercase();
            if is_protected_cache(&lower) {
                continue;
            }
            let category = if browser.is_some() { JunkCategory::BrowserCaches } else { JunkCategory::AppCaches };
            let mut c = Candidate::new(caches.join(&child.name), &containers, category, JunkSafety::Safe, format!("Cache of {label}, rebuilt automatically when needed."));
            c.display = Some(format!("{label} — {}", child.name_lossy()));
            c.app_name = app.clone();
            c.app_id = Some(id.clone());
            c.group = Some(label.clone());
            c.running_app = index.is_running_id(&id).then(|| label.clone());
            if id.to_ascii_lowercase().starts_with("com.apple.") {
                c.min_size = MIB;
            }
            out.push(c);
        }
    }
}

/// Chromium/Electron caches inside ~/Library/Application Support/<App>/.
fn app_support_cache_candidates(env: &Env, out: &mut Vec<Candidate>) {
    let root = env.home.join("Library/Application Support");
    for app_dir in list(&root) {
        let app = app_dir.name_lossy().into_owned();
        if app_dir.kind != EntryKind::Dir || app.to_ascii_lowercase().starts_with("com.apple.") {
            continue;
        }
        let dir = root.join(&app_dir.name);
        for child in list(&dir) {
            let child_name = child.name_lossy().into_owned();
            if child.kind != EntryKind::Dir || !CHROMIUM_CACHE_DIRS.contains(&child_name.as_str()) {
                continue;
            }
            let mut c = Candidate::new(dir.join(&child.name), &root, JunkCategory::AppCaches, JunkSafety::Safe, format!("{app}'s web content cache, rebuilt automatically."));
            c.display = Some(format!("{app} — {child_name}"));
            c.group = Some(app.clone());
            if looks_like_bundle_id(&app) {
                c.app_id = Some(app.clone());
            } else {
                c.app_label = Some(app.clone());
            }
            out.push(c);
        }
    }
}

fn log_candidates(env: &Env, out: &mut Vec<Candidate>) {
    let root = env.home.join("Library/Logs");
    for entry in list(&root) {
        let name = entry.name_lossy().into_owned();
        let reason = if name == "DiagnosticReports" {
            "Crash and hang reports. Only needed when reporting a problem.".to_string()
        } else {
            "Diagnostic log. Only needed when troubleshooting.".to_string()
        };
        let mut c = Candidate::new(root.join(&entry.name), &root, JunkCategory::Logs, JunkSafety::Safe, reason);
        c.min_size = 64 * KIB;
        if looks_like_bundle_id(&name) {
            c.app_id = Some(name.clone());
        } else {
            c.app_label = Some(name.clone());
        }
        out.push(c);
    }
}

fn temp_candidates(env: &Env, process_names: &HashSet<String>, out: &mut Vec<Candidate>) {
    let Some(root) = env.user_temp.clone() else { return };
    for entry in list(&root) {
        let name = entry.name_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if name.starts_with('.')
            || lower.starts_with("com.apple.")
            || lower == "temporaryitems"
            || ["lock", "token", "sock", "pipe", ".pid", "session", "kleener"].iter().any(|w| lower.contains(w))
            // Per-process folders of running programs (often named after the process).
            || process_names.iter().any(|p| p.len() >= 4 && (lower == *p || lower.starts_with(&format!("{p}-")) || lower.starts_with(&format!("{p}."))))
        {
            continue;
        }
        let mut c = Candidate::new(root.join(&entry.name), &root, JunkCategory::TempFiles, JunkSafety::Safe, "Temporary item untouched for at least 3 days.");
        c.min_age_days = 3;
        c.min_size = 128 * KIB;
        c.skip_if_ipc = true;
        out.push(c);
    }
}

fn developer_candidates(env: &Env, out: &mut Vec<Candidate>) {
    let home = &env.home;
    let dev = home.join("Library/Developer");

    let derived = dev.join("Xcode/DerivedData");
    for entry in list(&derived) {
        let mut c = Candidate::new(derived.join(&entry.name), &derived, JunkCategory::DeveloperCaches, JunkSafety::Safe, "Xcode build products and indexes, rebuilt on the next build.");
        c.group = Some("Xcode DerivedData".into());
        c.app_id = Some(XCODE_ID.into());
        out.push(c);
    }
    for platform in ["iOS", "watchOS", "tvOS", "visionOS", "macOS"] {
        let support = dev.join(format!("Xcode/{platform} DeviceSupport"));
        for entry in list(&support) {
            let mut c = Candidate::new(support.join(&entry.name), &support, JunkCategory::DeveloperCaches, JunkSafety::Review, format!("Debug symbols for a {platform} version. Xcode copies them again when that device connects."));
            c.group = Some(format!("{platform} device support"));
            c.app_id = Some(XCODE_ID.into());
            c.min_size = MIB;
            out.push(c);
        }
    }
    for (path, display, safety, reason) in [
        (dev.join("CoreSimulator/Caches"), "Simulator caches", JunkSafety::Safe, "Simulator runtime caches, rebuilt automatically."),
        (dev.join("Xcode/UserData/Previews"), "SwiftUI previews", JunkSafety::Safe, "SwiftUI preview builds, rebuilt automatically."),
        (home.join(".npm/_cacache"), "npm cache", JunkSafety::Safe, "npm's package download cache. Packages are downloaded again when needed."),
        (home.join(".cargo/registry/cache"), "Cargo downloads", JunkSafety::Safe, "Downloaded Rust crates. Downloaded again when needed."),
        (home.join(".cargo/registry/src"), "Cargo sources", JunkSafety::Safe, "Unpacked Rust crate sources. Recreated when needed."),
        (home.join(".gradle/caches"), "Gradle caches", JunkSafety::Review, "Gradle dependency and build caches. Re-downloaded on the next build (needs a network connection)."),
    ] {
        if path.exists() {
            let root = path.parent().unwrap_or(&path).to_path_buf();
            let xcode = path.starts_with(&dev);
            let mut c = Candidate::new(path, &root, JunkCategory::DeveloperCaches, safety, reason);
            c.display = Some(display.into());
            if xcode {
                c.app_id = Some(XCODE_ID.into());
            }
            out.push(c);
        }
    }
    // ~/.cache is shared by many command-line tools; some keep large models.
    let dot_cache = home.join(".cache");
    for entry in list(&dot_cache) {
        let name = entry.name_lossy().into_owned();
        let mut c = Candidate::new(dot_cache.join(&entry.name), &dot_cache, JunkCategory::DeveloperCaches, JunkSafety::Review, format!("Cache of the “{name}” command-line tool. Some tools keep large downloads (such as AI models) here."));
        c.group = Some("~/.cache".into());
        c.min_size = MIB;
        out.push(c);
    }
}

fn leftover_candidates(env: &Env, index: &InstalledIndex, fda: bool, out: &mut Vec<Candidate>) {
    if index.is_empty() {
        return; // Can't verify what is installed, so claim nothing.
    }
    let library = env.home.join("Library");
    let own = env.bundle_id.to_ascii_lowercase();
    for (folder, suffix, needs_fda) in LEFTOVER_LOCATIONS {
        if *needs_fda && !fda {
            continue;
        }
        let root = library.join(folder);
        for entry in list(&root) {
            let name = entry.name_lossy().into_owned();
            let Some(stem) = (if suffix.is_empty() { Some(name.as_str()) } else { name.strip_suffix(suffix) }) else { continue };
            if *folder == "HTTPStorages" && suffix.is_empty() && entry.kind != EntryKind::Dir {
                continue;
            }
            let id = normalize_id(stem);
            if !looks_like_bundle_id(&id) || id.starts_with(&own) || index.is_in_use(&id) {
                continue;
            }
            let mut c = Candidate::new(
                root.join(&entry.name),
                &root,
                JunkCategory::AppLeftovers,
                JunkSafety::Review,
                format!("{} for “{id}”, which no longer appears to be installed.", leftover_label(folder)),
            );
            c.group = Some(id);
            c.min_size = 0;
            c.min_age_days = 30;
            out.push(c);
        }
    }
}

fn leftover_label(folder: &str) -> &'static str {
    match folder {
        "Application Support" => "Application data",
        "Preferences" => "Preferences",
        "Saved Application State" => "Saved window state",
        "HTTPStorages" | "WebKit" => "Web data",
        "Application Scripts" => "Scripts",
        "Containers" => "Sandbox container",
        "Group Containers" => "Shared container",
        _ => "Support files",
    }
}

fn installer_candidates(env: &Env, out: &mut Vec<Candidate>) {
    let now = now_ms() / 1000;
    let mut consider = |path: PathBuf, root: &Path, entry: &RawEntry| {
        let name = entry.name_lossy();
        let is_installer = entry.kind == EntryKind::File
            && crate::scan::category::extension_lower(&name).is_some_and(|e| INSTALLER_EXTENSIONS.contains(&e.as_str()));
        if !is_installer {
            return;
        }
        let added = fsread::added_time(&path).unwrap_or(entry.mtime);
        if now - entry.mtime.max(added) < 7 * DAY {
            return;
        }
        let kind = kind_for_name(&name);
        let what = if kind == FileKind::DiskImage { "Disk image" } else { "Installer package" };
        let mut c = Candidate::new(path, root, JunkCategory::Installers, JunkSafety::Review, format!("{what} downloaded more than a week ago. You can download it again if needed."));
        c.min_size = MIB;
        out.push(c);
    };
    for (dir, depth) in [(env.home.join("Downloads"), 2), (env.home.join("Desktop"), 1)] {
        for entry in list(&dir) {
            let path = dir.join(&entry.name);
            if entry.kind == EntryKind::Dir && depth > 1 && !crate::scan::category::is_package_name(&entry.name_lossy()) {
                for child in list(&path) {
                    consider(path.join(&child.name), &dir, &child);
                }
            } else {
                consider(path, &dir, &entry);
            }
        }
    }
    // Full macOS installers (12 GB+) left in Applications.
    for apps in [PathBuf::from("/Applications"), env.home.join("Applications")] {
        for entry in list(&apps) {
            let name = entry.name_lossy().into_owned();
            if entry.kind == EntryKind::Dir && name.starts_with("Install macOS") && name.ends_with(".app") {
                let mut c = Candidate::new(apps.join(&entry.name), &apps, JunkCategory::Installers, JunkSafety::Review, "macOS installer. Download it again from the App Store if you need it.");
                c.min_size = MIB;
                out.push(c);
            }
        }
    }
}

// ---------------------------------------------------------------- measuring

#[derive(Default)]
struct Inspect {
    newest: AtomicI64,
    has_ipc: AtomicBool,
}

impl Visitor for Inspect {
    type Ctx = ();

    fn enter_dir(&self, _: &Path, entry: &RawEntry, _: &()) -> Option<()> {
        self.newest.fetch_max(entry.mtime, Ordering::Relaxed);
        Some(())
    }

    fn visit_file(&self, _: &Path, _: &(), entry: &RawEntry, _: u64) {
        self.newest.fetch_max(entry.mtime, Ordering::Relaxed);
        if entry.kind == EntryKind::Other {
            self.has_ipc.store(true, Ordering::Relaxed);
        }
    }
}

pub(crate) struct Measured {
    pub size: u64,
    pub files: u64,
    pub is_dir: bool,
    /// Newest modification time of the item or anything inside (seconds).
    pub newest: i64,
    /// Contains a socket or pipe.
    pub has_ipc: bool,
}

/// Measure an item and find the newest modification time inside it.
pub(crate) fn inspect(path: &Path, control: &ScanControl, opts: &WalkOptions) -> Option<Measured> {
    let meta = fsread::stat_nofollow(path).ok()?;
    match meta.kind {
        EntryKind::Dir => {
            let visitor = Inspect::default();
            let node = Walker::new(opts, &visitor, control).walk(path, ()).ok()?;
            Some(Measured {
                size: node.size,
                files: node.file_count,
                is_dir: true,
                newest: visitor.newest.load(Ordering::Relaxed).max(meta.mtime),
                has_ipc: visitor.has_ipc.load(Ordering::Relaxed),
            })
        }
        EntryKind::File => Some(Measured { size: meta.alloc_size, files: 1, is_dir: false, newest: meta.mtime, has_ipc: false }),
        // Symbolic links, sockets and pipes are never offered.
        EntryKind::Symlink | EntryKind::Other => None,
    }
}

/// Find junk items. Returns each item with the root it was found under, for
/// registration by the caller.
pub fn collect(env: &Env, control: &ScanControl) -> AppResult<Vec<(JunkItem, PathBuf)>> {
    control.progress.set_phase("Checking installed apps");
    let index = InstalledIndex::build(env);
    let fda = macos::has_full_disk_access();
    let process_names = macos::running_process_names();
    control.check_cancelled()?;

    control.progress.set_phase("Looking for junk");
    let mut candidates = Vec::new();
    cache_candidates(env, &index, fda, &mut candidates);
    app_support_cache_candidates(env, &mut candidates);
    developer_candidates(env, &mut candidates);
    log_candidates(env, &mut candidates);
    temp_candidates(env, &process_names, &mut candidates);
    leftover_candidates(env, &index, fda, &mut candidates);
    installer_candidates(env, &mut candidates);

    let excluded = env.excluded();
    let mut seen = HashSet::new();
    candidates.retain(|c| !excluded.iter().any(|e| c.path.starts_with(e)) && seen.insert(c.path.clone()));
    control.check_cancelled()?;

    control.progress.set_phase("Measuring");
    control.progress.set_determinate(0, candidates.len() as u64);
    let opts = WalkOptions { excluded, tree: None };
    let measured: Vec<(Candidate, Measured)> = candidates
        .into_par_iter()
        .filter_map(|c| {
            if control.is_cancelled() {
                return None;
            }
            control.progress.set_current(&c.path);
            let m = inspect(&c.path, control, &opts);
            control.progress.done.fetch_add(1, Ordering::Relaxed);
            m.map(|m| (c, m))
        })
        .collect();
    control.check_cancelled()?;

    control.progress.set_phase("Checking what is in use");
    let open = macos::open_paths();
    let attached = macos::attached_disk_images();
    let now = now_ms() / 1000;

    let mut items: Vec<(JunkItem, PathBuf)> = Vec::new();
    for (c, m) in measured {
        if m.size < c.min_size || m.size == 0 {
            continue;
        }
        if c.min_age_days > 0 && now - m.newest < c.min_age_days * DAY {
            continue;
        }
        if c.skip_if_ipc && m.has_ipc {
            continue;
        }
        if c.category == JunkCategory::Installers && attached.contains(&c.path) {
            continue;
        }
        let open_now = macos::is_in_use(&open, &c.path);
        // Temporary items and leftovers that something has open are not junk.
        if open_now && matches!(c.category, JunkCategory::TempFiles | JunkCategory::AppLeftovers | JunkCategory::Installers) {
            continue;
        }
        let Ok(warnings) = safety::evaluate(&env.safety, &c.path, Action::MoveToTrash) else { continue };
        let in_use = match (&c.running_app, open_now) {
            (Some(app), _) => Some(format!("{app} is running. Quit it first for best results.")),
            (None, true) => Some("A running app is using this. Quit it first for best results.".to_string()),
            (None, false) => None,
        };
        let name = c.display.clone().unwrap_or_else(|| c.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
        let app_path = c
            .app_id
            .as_deref()
            .and_then(|id| index.app_path(id))
            .or_else(|| c.app_label.as_deref().and_then(|label| index.app_path_for_name(label)))
            .map(|p| p.to_string_lossy().into_owned());
        items.push((
            JunkItem {
                path: c.path.to_string_lossy().into_owned(),
                name,
                category: c.category,
                size: m.size,
                file_count: m.files,
                is_dir: m.is_dir,
                last_modified: m.newest.saturating_mul(1000),
                recommended: c.safety == JunkSafety::Safe && in_use.is_none(),
                safety: c.safety,
                reason: c.reason,
                app_name: c.app_name,
                app_path,
                group: c.group,
                in_use,
                warnings,
            },
            c.root,
        ));
    }

    // Leftovers are only worth showing when an app's leftovers add up.
    let mut leftover_totals: HashMap<String, u64> = HashMap::new();
    for (item, _) in &items {
        if item.category == JunkCategory::AppLeftovers {
            *leftover_totals.entry(item.group.clone().unwrap_or_default()).or_default() += item.size;
        }
    }
    items.retain(|(item, _)| {
        item.category != JunkCategory::AppLeftovers
            || leftover_totals.get(item.group.as_deref().unwrap_or_default()).copied().unwrap_or(0) >= 256 * KIB
    });

    items.sort_by(|a, b| a.0.category.cmp(&b.0.category).then(b.0.size.cmp(&a.0.size)).then_with(|| a.0.path.cmp(&b.0.path)));
    Ok(items)
}

/// Register items for cleanup under `source`; items that can't be verified are dropped.
pub fn register(env: &Env, source: ItemSource, collected: Vec<(JunkItem, PathBuf)>) -> Vec<JunkItem> {
    collected
        .into_iter()
        .filter_map(|(item, root)| env.registry.insert_stat(source, Path::new(&item.path), &root, item.size).then_some(item))
        .collect()
}

pub fn summarize(items: &[JunkItem]) -> Vec<JunkCategorySummary> {
    JunkCategory::ALL
        .iter()
        .map(|&category| {
            let of: Vec<&JunkItem> = items.iter().filter(|i| i.category == category).collect();
            JunkCategorySummary {
                category,
                title: category.title().into(),
                description: category.description().into(),
                size: of.iter().map(|i| i.size).sum(),
                recommended_size: of.iter().filter(|i| i.recommended).map(|i| i.size).sum(),
                count: of.len() as u64,
            }
        })
        .collect()
}

pub fn run(env: &Env, control: &ScanControl) -> AppResult<JunkResult> {
    env.registry.clear(ItemSource::Junk);
    let collected = collect(env, control)?;
    let items = register(env, ItemSource::Junk, collected);
    let categories = summarize(&items);
    Ok(JunkResult {
        total: items.iter().map(|i| i.size).sum(),
        recommended_total: items.iter().filter(|i| i.recommended).map(|i| i.size).sum(),
        items,
        categories,
        full_disk_access: macos::has_full_disk_access(),
        issues: control.issues(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protected_caches_are_never_offered() {
        for name in ["com.apple.bird", "CloudKit", "com.apple.nsurlsessiond", "com.apple.appstoreagent", "com.agilebits.onepassword7", "Metadata"] {
            assert!(is_protected_cache(&name.to_ascii_lowercase()), "{name}");
        }
        for name in ["com.spotify.client", "com.apple.Music", "Homebrew", "com.apple.Safari"] {
            assert!(!is_protected_cache(&name.to_ascii_lowercase()), "{name}");
        }
    }

    #[test]
    fn classifies_browsers_and_tools() {
        assert_eq!(browser_for("bravesoftware").map(|b| b.0), Some("Brave"));
        assert_eq!(browser_for("com.apple.safari").map(|b| b.1), Some("com.apple.Safari"));
        assert!(browser_for("com.spotify.client").is_none());
        assert_eq!(developer_tool_for("homebrew").map(|t| t.1), Some(false));
        assert_eq!(developer_tool_for("ms-playwright").map(|t| t.1), Some(true));
    }

    #[test]
    fn inspect_reports_newest_time_and_ipc() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir(root.join("a")).unwrap();
        std::fs::write(root.join("a/f"), vec![0u8; 10_000]).unwrap();
        let control = ScanControl::detached();
        let opts = WalkOptions::default();
        let m = inspect(&root, &control, &opts).unwrap();
        assert!(m.is_dir && m.files == 1 && m.size >= 10_000);
        assert!(now_ms() / 1000 - m.newest < 60);
        assert!(!m.has_ipc);
        let _listener = std::os::unix::net::UnixListener::bind(root.join("a/s.sock")).unwrap();
        assert!(inspect(&root, &control, &opts).unwrap().has_ipc);
        // Symlinks are never offered.
        std::os::unix::fs::symlink("/", root.join("link")).unwrap();
        assert!(inspect(&root.join("link"), &control, &opts).is_none());
    }
}
