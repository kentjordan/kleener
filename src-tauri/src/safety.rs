//! Deletion safety rules. Every removal — whatever screen it comes from —
//! is checked here, both when a cleanup plan is prepared and again right
//! before each item is removed.
//!
//! The rules are an *allowlist* of user-owned zones, then a denylist of
//! protected locations inside those zones:
//!
//! 1. **Hygiene** – absolute, normalised paths only.
//! 2. **Zones** – only the home folder, app bundles in /Applications,
//!    /Users/Shared, external volumes and the per-user temp/cache folders
//!    can ever be modified. Nothing in the system, other users' folders, or
//!    elsewhere on disk.
//! 3. **Protected locations** – the home folder itself, standard folders
//!    (Documents, Library…), credential stores, Mail, Messages, Keychains,
//!    iCloud metadata, Apple app containers, Kleener's own files.
//! 4. **Package integrity** – nothing *inside* an app bundle or a managed
//!    library (Photos, Music, Final Cut…) can be removed individually.
//! 5. **Trash rules** – permanent deletion is only possible for items that
//!    are already in a Trash folder.

use std::path::{Component, Path, PathBuf};

use crate::scan::category::{extension_lower, is_managed_library_extension, is_package_extension};
use crate::scan::junk::CHROMIUM_CACHE_DIRS;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    MoveToTrash,
    DeletePermanently,
}

#[derive(Debug, Clone)]
pub struct SafetyContext {
    pub home: PathBuf,
    pub uid: u32,
    pub user_temp: Option<PathBuf>,
    pub user_cache: Option<PathBuf>,
    /// Kleener's own bundle and data folders.
    pub own_paths: Vec<PathBuf>,
}

/// Standard home folders that may be emptied but never removed themselves.
const PROTECTED_HOME_FOLDERS: &[&str] = &[
    "Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public", "Applications",
    ".Trash", "Sites", "iCloud Drive (Archive)",
];

/// Library folders that may contain removable items but must never be
/// removed as a whole.
const PROTECTED_LIBRARY_FOLDERS: &[&str] = &[
    "Application Scripts", "Application Support", "Caches", "CloudStorage", "Containers", "Cookies",
    "Developer", "Fonts", "Frameworks", "Group Containers", "HTTPStorages", "Input Methods", "LaunchAgents",
    "Logs", "Mobile Documents", "Preferences", "Saved Application State", "Services", "Sounds", "Spelling",
    "WebKit", "Autosave Information", "Daemon Containers", "Metadata",
];

/// Library subtrees holding personal data or credentials managed by macOS.
/// Nothing inside these can be removed.
const PROTECTED_LIBRARY_SUBTREES: &[&str] = &[
    "Keychains", "Mail", "Messages", "Accounts", "Calendars", "Safari", "IdentityServices", "Suggestions",
    "Biome", "Sharing", "Photos", "Passes", "PersonalizationPortrait", "Assistant", "Trial", "Shortcuts",
    "Finance", "HomeKit", "News", "Reminders", "Recents", "Cookies", "Preferences/ByHost",
    "Application Support/AddressBook", "Application Support/CallHistoryDB",
    "Application Support/CallHistoryTransactions", "Application Support/com.apple.TCC",
    "Application Support/com.apple.sharedfilelist", "Application Support/CloudDocs",
    "Application Support/FileProvider", "Application Support/Knowledge", "Application Support/iCloud",
    "Application Support/com.apple.backgroundtaskmanagementagent", "Application Support/Dock",
    "Group Containers/group.com.apple.notes", "Group Containers/group.com.apple.reminders",
    "Group Containers/group.com.apple.calendar", "Group Containers/group.com.apple.mail",
    "Group Containers/group.com.apple.secure-control-center-preferences",
    "Mobile Documents/.Trash",
];

/// Dotfolders containing credentials or keys.
const PROTECTED_HOME_SUBTREES: &[&str] = &[".ssh", ".gnupg", ".aws", ".kube", ".password-store", ".config/gcloud", ".azure"];

fn eq_ci(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// Component-wise, ASCII-case-insensitive `starts_with` (APFS is usually
/// case-insensitive, so `~/library/keychains` must match `~/Library/Keychains`).
pub fn starts_with_ci(path: &Path, prefix: &Path) -> bool {
    let mut p = path.components();
    for want in prefix.components() {
        match p.next() {
            Some(have) => {
                if !eq_ci(&have.as_os_str().to_string_lossy(), &want.as_os_str().to_string_lossy()) {
                    return false;
                }
            }
            None => return false,
        }
    }
    true
}

pub fn eq_path_ci(a: &Path, b: &Path) -> bool {
    a.components().count() == b.components().count() && starts_with_ci(a, b)
}

/// Relative components of `path` below `base` (case-insensitive match).
fn relative_components(path: &Path, base: &Path) -> Option<Vec<String>> {
    if !starts_with_ci(path, base) {
        return None;
    }
    Some(path.components().skip(base.components().count()).map(|c| c.as_os_str().to_string_lossy().into_owned()).collect())
}

/// Reject anything that is not a plain, absolute, normalised path.
pub fn check_hygiene(path: &Path) -> Result<(), String> {
    let s = path.as_os_str().to_string_lossy();
    if s.is_empty() || !path.is_absolute() {
        return Err("Only absolute paths can be removed.".into());
    }
    if s.contains('\0') || s.len() >= 1024 {
        return Err("The path is not valid.".into());
    }
    // `Path::components()` silently normalises these, so check the raw string.
    if (s.len() > 1 && s.ends_with('/'))
        || s.contains("//")
        || s.contains("/./")
        || s.contains("/../")
        || s.ends_with("/.")
        || s.ends_with("/..")
    {
        return Err("The path is not in canonical form.".into());
    }
    for c in path.components() {
        match c {
            Component::RootDir | Component::Normal(_) => {}
            _ => return Err("Paths containing “.” or “..” are not allowed.".into()),
        }
    }
    if path.components().count() < 3 {
        return Err("Top-level system folders can never be removed.".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Zone {
    Home,
    Applications,
    Shared,
    Volume,
    UserTemp,
}

/// The trash folder containing `path`, if any (user Trash or a volume's .Trashes/<uid>).
pub fn containing_trash(ctx: &SafetyContext, path: &Path) -> Option<PathBuf> {
    let user_trash = ctx.home.join(".Trash");
    if starts_with_ci(path, &user_trash) {
        return Some(user_trash);
    }
    let comps: Vec<String> = path.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    // ["/", "Volumes", <name>, ".Trashes", <uid>, ...]
    if comps.len() >= 5 && comps[1] == "Volumes" && comps[3] == ".Trashes" && comps[4] == ctx.uid.to_string() {
        return Some(comps[..5].iter().collect());
    }
    None
}

fn zone_of(ctx: &SafetyContext, path: &Path) -> Option<Zone> {
    if starts_with_ci(path, &ctx.home) && !eq_path_ci(path, &ctx.home) {
        return Some(Zone::Home);
    }
    if let Some(temp) = &ctx.user_temp {
        if starts_with_ci(path, temp) && !eq_path_ci(path, temp) {
            return Some(Zone::UserTemp);
        }
    }
    if let Some(cache) = &ctx.user_cache {
        if starts_with_ci(path, cache) && !eq_path_ci(path, cache) {
            return Some(Zone::UserTemp);
        }
    }
    if starts_with_ci(path, Path::new("/Applications")) {
        return Some(Zone::Applications);
    }
    if starts_with_ci(path, Path::new("/Users/Shared")) && path.components().count() > 3 {
        return Some(Zone::Shared);
    }
    if starts_with_ci(path, Path::new("/Volumes")) && path.components().count() > 3 {
        return Some(Zone::Volume);
    }
    None
}

/// Returns the name of the package that contains `path` (not counting the
/// last component), scanning only below `base`.
fn enclosing_package(path: &Path, base: &Path) -> Option<String> {
    let rel = relative_components(path, base)?;
    if rel.len() < 2 {
        return None;
    }
    rel[..rel.len() - 1]
        .iter()
        .find(|name| extension_lower(name).is_some_and(|e| is_package_extension(&e)))
        .cloned()
}

/// Evaluate whether `path` may be removed. Returns user-facing warnings for
/// items that are allowed but deserve a second look, or the reason the item
/// is protected.
pub fn evaluate(ctx: &SafetyContext, path: &Path, action: Action) -> Result<Vec<String>, String> {
    check_hygiene(path)?;
    let mut warnings = Vec::new();

    for own in &ctx.own_paths {
        if starts_with_ci(path, own) || starts_with_ci(own, path) {
            return Err("Kleener can't remove itself or the files it is using.".into());
        }
    }

    let trash = containing_trash(ctx, path);
    match action {
        Action::DeletePermanently => {
            let Some(trash) = trash else {
                return Err("Only items that are already in the Trash can be deleted permanently.".into());
            };
            if eq_path_ci(path, &trash) {
                return Err("The Trash folder itself can't be removed.".into());
            }
            return Ok(warnings);
        }
        Action::MoveToTrash => {
            if trash.is_some() {
                return Err("This item is already in the Trash.".into());
            }
        }
    }

    let Some(zone) = zone_of(ctx, path) else {
        return Err(
            "Kleener only removes items in your home folder, Applications, Shared and external drives. \
             System locations are never modified."
                .into(),
        );
    };

    match zone {
        Zone::Applications => {
            // Only whole application bundles, never their contents.
            let rel = relative_components(path, Path::new("/Applications")).unwrap_or_default();
            if let Some(pkg) = enclosing_package(path, Path::new("/Applications")) {
                return Err(format!("Items inside “{pkg}” can't be removed individually. Uninstall the app instead."));
            }
            let is_app = rel.last().and_then(|n| extension_lower(n)).is_some_and(|e| e == "app");
            if !is_app {
                return Err("Only application bundles can be removed from the Applications folder.".into());
            }
            warnings.push("Application — make sure you no longer need it.".into());
        }
        Zone::Volume => {
            let rel = relative_components(path, Path::new("/Volumes")).unwrap_or_default();
            if let Some(top) = rel.get(1) {
                if matches!(top.as_str(), ".Spotlight-V100" | ".fseventsd" | ".DocumentRevisions-V100" | ".Trashes" | ".TemporaryItems" | "Backups.backupdb") {
                    return Err("This is system data of the volume and can't be removed.".into());
                }
            }
            if let Some(pkg) = enclosing_package(path, &PathBuf::from("/Volumes").join(&rel[0])) {
                return Err(format!("Items inside “{pkg}” can't be removed individually."));
            }
        }
        Zone::Shared => {
            if let Some(pkg) = enclosing_package(path, Path::new("/Users/Shared")) {
                return Err(format!("Items inside “{pkg}” can't be removed individually."));
            }
        }
        Zone::UserTemp => {
            warnings.push("Temporary item — apps that are running may still be using it.".into());
        }
        Zone::Home => evaluate_home(ctx, path, &mut warnings)?,
    }

    Ok(warnings)
}

fn evaluate_home(ctx: &SafetyContext, path: &Path, warnings: &mut Vec<String>) -> Result<(), String> {
    let rel = relative_components(path, &ctx.home).unwrap_or_default();
    let Some(first) = rel.first() else {
        return Err("Your home folder can't be removed.".into());
    };

    if rel.len() == 1 && PROTECTED_HOME_FOLDERS.iter().any(|f| eq_ci(f, first)) {
        return Err(format!("“{first}” is a standard macOS folder. You can remove items inside it, but not the folder itself."));
    }
    for sub in PROTECTED_HOME_SUBTREES {
        if starts_with_ci(path, &ctx.home.join(sub)) {
            return Err("This folder holds credentials or keys and is never removed.".into());
        }
    }

    // Package integrity everywhere in the home folder.
    if let Some(pkg) = enclosing_package(path, &ctx.home) {
        let ext = extension_lower(&pkg).unwrap_or_default();
        if is_managed_library_extension(&ext) {
            return Err(format!("“{pkg}” is a library managed by its app. Remove items from inside the app instead."));
        }
        return Err(format!("Items inside “{pkg}” can't be removed individually."));
    }

    if eq_ci(first, "Library") {
        let library = ctx.home.join("Library");
        if rel.len() == 2 && PROTECTED_LIBRARY_FOLDERS.iter().any(|f| eq_ci(f, &rel[1])) {
            return Err(format!("“{}” is a system-managed Library folder and can't be removed as a whole.", rel[1]));
        }
        for sub in PROTECTED_LIBRARY_SUBTREES {
            if starts_with_ci(path, &library.join(sub)) {
                return Err("This location holds personal data managed by macOS and is never modified.".into());
            }
        }
        let second = rel.get(1).map(String::as_str).unwrap_or("");
        // Apple's own sandbox containers: only their caches may be cleared.
        if eq_ci(second, "Containers") || eq_ci(second, "Group Containers") {
            if let Some(container) = rel.get(2) {
                let is_apple = container.to_ascii_lowercase().starts_with("com.apple.")
                    || container.to_ascii_lowercase().starts_with("group.com.apple.");
                let in_caches = rel.len() > 6
                    && eq_ci(&rel[3], "Data")
                    && eq_ci(&rel[4], "Library")
                    && eq_ci(&rel[5], "Caches");
                if is_apple && !in_caches {
                    return Err("This container belongs to a built-in Apple app and is never modified.".into());
                }
                if eq_ci(second, "Group Containers") && rel.len() == 3 {
                    warnings.push("Shared app data — other apps from the same developer may use it.".into());
                }
            }
        }
        if eq_ci(second, "Mobile Documents") || eq_ci(second, "CloudStorage") {
            if rel.len() == 3 {
                return Err("This is the root of a cloud storage provider and can't be removed.".into());
            }
            warnings.push("Synced to the cloud — removing it also removes it from your other devices.".into());
        }
        if eq_ci(second, "Application Support") {
            // Chromium/Electron cache folders directly inside an app's
            // folder are rebuilt automatically; everything else is app data.
            let in_web_cache = rel.get(3).is_some_and(|n| CHROMIUM_CACHE_DIRS.iter().any(|d| eq_ci(d, n)));
            if rel.get(2).is_some_and(|n| eq_ci(n, "MobileSync")) {
                warnings.push("Device backup — removing it deletes this iPhone/iPad backup.".into());
            } else if !in_web_cache {
                warnings.push("Application data — the app may lose settings or content.".into());
            }
        }
        if eq_ci(second, "Containers") && rel.len() == 3 {
            warnings.push("Application data — the app may lose settings or content.".into());
        }
        if eq_ci(second, "Preferences") {
            warnings.push("Preference file — the app will reset to its default settings.".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> SafetyContext {
        SafetyContext {
            home: PathBuf::from("/Users/alex"),
            uid: 501,
            user_temp: Some(PathBuf::from("/private/var/folders/ab/xyz/T")),
            user_cache: Some(PathBuf::from("/private/var/folders/ab/xyz/C")),
            own_paths: vec![
                PathBuf::from("/Applications/Kleener.app"),
                PathBuf::from("/Users/alex/Library/Application Support/com.kentjordan.kleener"),
            ],
        }
    }

    fn ok(p: &str) -> bool {
        evaluate(&ctx(), Path::new(p), Action::MoveToTrash).is_ok()
    }

    #[test]
    fn allows_ordinary_user_files() {
        assert!(ok("/Users/alex/Downloads/installer.dmg"));
        assert!(ok("/Users/alex/Documents/Old Project"));
        assert!(ok("/Users/alex/Library/Caches/com.spotify.client"));
        assert!(ok("/Users/alex/Library/Logs/DiagnosticReports"));
        assert!(ok("/Users/alex/Library/Developer/Xcode/DerivedData"));
        assert!(ok("/Applications/Slack.app"));
        assert!(ok("/Applications/Python 3.14/IDLE.app"));
        assert!(ok("/Volumes/External/Movies/big.mov"));
        assert!(ok("/Users/Shared/Installers/thing.pkg"));
        assert!(ok("/private/var/folders/ab/xyz/T/old-temp-item"));
        assert!(ok("/Users/alex/Library/Containers/com.apple.Safari/Data/Library/Caches/x"));
        assert!(ok("/Users/alex/Pictures/Photos Library.photoslibrary"), "a whole library may be removed");
    }

    #[test]
    fn blocks_system_and_other_users() {
        for p in [
            "/", "/System/Library", "/Library/Caches/x", "/usr/local/bin", "/private/var/db/x", "/bin/ls",
            "/Users/bob/Documents/x", "/Users", "/Applications", "/Volumes/External", "/opt/homebrew/x",
            "/private/var/folders/ab/xyz/T", "/Users/Shared",
        ] {
            assert!(!ok(p), "{p} must be protected");
        }
    }

    #[test]
    fn blocks_protected_home_locations() {
        for p in [
            "/Users/alex", "/Users/alex/Documents", "/Users/alex/Library", "/Users/alex/Downloads",
            "/Users/alex/.Trash", "/Users/alex/Library/Caches", "/Users/alex/Library/Application Support",
            "/Users/alex/Library/Keychains/login.keychain-db", "/Users/alex/Library/Mail/V10",
            "/Users/alex/library/keychains/login.keychain-db", // case-insensitive
            "/Users/alex/Library/Messages/chat.db", "/Users/alex/.ssh/id_ed25519",
            "/Users/alex/Library/Containers/com.apple.Notes", "/Users/alex/Library/Containers/com.apple.mail/Data/x",
            "/Users/alex/Library/Group Containers/group.com.apple.notes/x",
            "/Users/alex/Library/Mobile Documents/com~apple~CloudDocs",
            "/Users/alex/Library/Application Support/com.kentjordan.kleener/settings.json",
            "/Applications/Kleener.app",
        ] {
            assert!(!ok(p), "{p} must be protected");
        }
    }

    #[test]
    fn blocks_package_internals() {
        for p in [
            "/Applications/Xcode.app/Contents/Developer",
            "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
            "/Users/alex/Pictures/Photos Library.photoslibrary/originals/0/IMG.HEIC",
            "/Users/alex/Music/Music/Music Library.musiclibrary/Library.musicdb",
            "/Users/alex/Downloads/Some.app/Contents/MacOS/Some",
            "/Applications/Utilities",
            "/Applications/README.txt",
        ] {
            assert!(!ok(p), "{p} must be protected");
        }
    }

    #[test]
    fn rejects_malformed_paths() {
        for p in ["relative/path", "/Users/alex/../bob/x", "/Users/alex/./x", "", "/Users/alex/Downloads/"] {
            assert!(!ok(p), "{p:?} must be rejected");
        }
    }

    #[test]
    fn trash_rules() {
        let c = ctx();
        assert!(evaluate(&c, Path::new("/Users/alex/.Trash/old.dmg"), Action::DeletePermanently).is_ok());
        assert!(evaluate(&c, Path::new("/Volumes/Ext/.Trashes/501/old.mov"), Action::DeletePermanently).is_ok());
        assert!(evaluate(&c, Path::new("/Volumes/Ext/.Trashes/502/other-user.mov"), Action::DeletePermanently).is_err());
        assert!(evaluate(&c, Path::new("/Users/alex/Downloads/x.dmg"), Action::DeletePermanently).is_err());
        assert!(evaluate(&c, Path::new("/Users/alex/.Trash"), Action::DeletePermanently).is_err());
        assert!(evaluate(&c, Path::new("/Users/alex/.Trash/x"), Action::MoveToTrash).is_err());
    }

    #[test]
    fn warnings_for_sensitive_but_allowed_items() {
        let w = evaluate(&ctx(), Path::new("/Users/alex/Library/Application Support/OldApp"), Action::MoveToTrash).unwrap();
        assert!(!w.is_empty());
        let w = evaluate(&ctx(), Path::new("/Users/alex/Library/Mobile Documents/com~apple~CloudDocs/Big.mov"), Action::MoveToTrash).unwrap();
        assert!(w.iter().any(|m| m.contains("cloud")));
    }

    #[test]
    fn web_caches_in_application_support_are_not_app_data() {
        let w = evaluate(&ctx(), Path::new("/Users/alex/Library/Application Support/Code/Cache"), Action::MoveToTrash).unwrap();
        assert!(w.is_empty(), "{w:?}");
        let w = evaluate(&ctx(), Path::new("/Users/alex/Library/Application Support/Code/code cache/js"), Action::MoveToTrash).unwrap();
        assert!(w.is_empty(), "{w:?}");
        let w = evaluate(&ctx(), Path::new("/Users/alex/Library/Application Support/Code/User"), Action::MoveToTrash).unwrap();
        assert!(w.iter().any(|m| m.starts_with("Application data")));
    }
}
