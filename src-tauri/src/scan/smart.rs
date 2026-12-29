//! Smart Cleanup: one scan that finds everything worth reviewing — junk,
//! duplicates, old downloads and installers, large files and the Trash — and
//! turns it into a report with recommended actions. The user's data is
//! traversed only once; nothing is removed until the user approves it.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use serde::{Deserialize, Serialize};

use crate::context::Env;
use crate::error::AppResult;
use crate::platform::fsread::{self, EntryKind};
use crate::platform::macos;
use crate::registry::ItemSource;
use crate::scan::collect::{CategoryAccumulator, Collectors, DuplicateCandidates, LargeFileCollector};
use crate::scan::duplicates::find_duplicates;
use crate::scan::junk::{self, JunkCategory, JunkItem, JunkSafety, inspect};
use crate::scan::large_files::register_items;
use crate::scan::overview::{OVERVIEW_FILE, OverviewSnapshot, overview_roots, snapshot_from, walk_roots};
use crate::scan::trash;
use crate::scan::walker::{IssueSummary, ScanControl, WalkOptions};
use crate::scan::{FileItem, drop_nested};
use crate::scan::category::FileKind;
use crate::store::{MB, now_ms};

pub const SMART_SUMMARY_FILE: &str = "smart-summary.json";
const MAX_LARGE_ITEMS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SmartSectionKind {
    Trash,
    AppCaches,
    BrowserCaches,
    DeveloperCaches,
    Logs,
    TempFiles,
    Duplicates,
    Installers,
    OldDownloads,
    AppLeftovers,
    LargeFiles,
}

impl SmartSectionKind {
    fn from_junk(category: JunkCategory) -> Self {
        match category {
            JunkCategory::AppCaches => SmartSectionKind::AppCaches,
            JunkCategory::BrowserCaches => SmartSectionKind::BrowserCaches,
            JunkCategory::DeveloperCaches => SmartSectionKind::DeveloperCaches,
            JunkCategory::Logs => SmartSectionKind::Logs,
            JunkCategory::TempFiles => SmartSectionKind::TempFiles,
            JunkCategory::AppLeftovers => SmartSectionKind::AppLeftovers,
            JunkCategory::Installers => SmartSectionKind::Installers,
        }
    }

    fn describe(self) -> (&'static str, &'static str, &'static str) {
        match self {
            SmartSectionKind::Trash => (
                "Trash",
                "Items you already moved to the Trash still use space until the Trash is emptied.",
                "Empty the Trash",
            ),
            SmartSectionKind::Duplicates => (
                "Duplicate files",
                "Files with identical contents, compared byte for byte. One copy of each is always kept.",
                "Remove extra copies",
            ),
            SmartSectionKind::OldDownloads => (
                "Old downloads",
                "Items in Downloads you have not touched for a long time.",
                "Review and remove what you no longer need",
            ),
            SmartSectionKind::LargeFiles => (
                "Large files",
                "The biggest files in your home folder. Only you can tell whether you still need them.",
                "Review the largest files",
            ),
            SmartSectionKind::AppLeftovers => (
                JunkCategory::AppLeftovers.title(),
                JunkCategory::AppLeftovers.description(),
                "Review and remove leftovers",
            ),
            SmartSectionKind::Installers => (
                JunkCategory::Installers.title(),
                JunkCategory::Installers.description(),
                "Remove installers you no longer need",
            ),
            SmartSectionKind::AppCaches => (JunkCategory::AppCaches.title(), JunkCategory::AppCaches.description(), "Clear caches"),
            SmartSectionKind::BrowserCaches => {
                (JunkCategory::BrowserCaches.title(), JunkCategory::BrowserCaches.description(), "Clear browser caches")
            }
            SmartSectionKind::DeveloperCaches => {
                (JunkCategory::DeveloperCaches.title(), JunkCategory::DeveloperCaches.description(), "Clear developer caches")
            }
            SmartSectionKind::Logs => (JunkCategory::Logs.title(), JunkCategory::Logs.description(), "Remove old logs"),
            SmartSectionKind::TempFiles => {
                (JunkCategory::TempFiles.title(), JunkCategory::TempFiles.description(), "Remove temporary files")
            }
        }
    }

    /// Lower values win when the same item qualifies for several sections.
    fn priority(self) -> u8 {
        match self {
            SmartSectionKind::Trash => 0,
            SmartSectionKind::AppCaches
            | SmartSectionKind::BrowserCaches
            | SmartSectionKind::DeveloperCaches
            | SmartSectionKind::Logs
            | SmartSectionKind::TempFiles => 1,
            SmartSectionKind::Duplicates => 2,
            SmartSectionKind::Installers => 3,
            SmartSectionKind::AppLeftovers => 4,
            SmartSectionKind::OldDownloads => 5,
            SmartSectionKind::LargeFiles => 6,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartItem {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified: i64,
    pub is_dir: bool,
    pub kind: FileKind,
    pub reason: String,
    /// Safe: rebuilt automatically. Review: the user should decide.
    pub safety: JunkSafety,
    pub recommended: bool,
    pub group: Option<String>,
    /// Installed app the item belongs to, for showing its icon.
    pub app_path: Option<String>,
    /// Duplicate group: at least one member is always kept.
    pub dup_group: Option<u64>,
    /// The copy Kleener suggests keeping (duplicates only).
    pub keep: bool,
    pub in_use: Option<String>,
    pub warnings: Vec<String>,
    /// Set when the item can't be removed (only shown for context).
    pub protected_reason: Option<String>,
    /// Already in the Trash: removing it deletes it permanently.
    pub in_trash: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartSection {
    pub kind: SmartSectionKind,
    pub title: String,
    pub description: String,
    pub action: String,
    pub safety: JunkSafety,
    /// Space freed by removing every removable item in the section.
    pub size: u64,
    pub recommended_size: u64,
    pub count: u64,
    /// Items beyond those listed (large files only).
    pub more: u64,
    pub items: Vec<SmartItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionSummary {
    pub kind: SmartSectionKind,
    pub title: String,
    pub action: String,
    pub size: u64,
    pub recommended_size: u64,
    pub count: u64,
}

/// Persisted so the dashboard can show the last result after a restart.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartSummary {
    pub scanned_at: i64,
    pub duration_ms: u64,
    pub total_recoverable: u64,
    pub recommended_total: u64,
    pub sections: Vec<SectionSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartResult {
    pub summary: SmartSummary,
    pub sections: Vec<SmartSection>,
    /// The Trash could only be partly read (no Full Disk Access).
    pub trash_complete: bool,
    pub overview: OverviewSnapshot,
    pub full_disk_access: bool,
    pub issues: IssueSummary,
}

struct Entry {
    section: SmartSectionKind,
    item: SmartItem,
}

fn junk_entry(item: JunkItem) -> Entry {
    Entry {
        section: SmartSectionKind::from_junk(item.category),
        item: SmartItem {
            kind: if item.is_dir { FileKind::Other } else { crate::scan::category::kind_for_name(&item.name) },
            path: item.path,
            name: item.name,
            size: item.size,
            modified: item.last_modified,
            is_dir: item.is_dir,
            reason: item.reason,
            safety: item.safety,
            recommended: item.recommended,
            group: item.group.or(item.app_name),
            app_path: item.app_path,
            dup_group: None,
            keep: false,
            in_use: item.in_use,
            warnings: item.warnings,
            protected_reason: None,
            in_trash: false,
        },
    }
}

fn file_entry(section: SmartSectionKind, item: FileItem, reason: String, recommended: bool) -> Entry {
    Entry {
        section,
        item: SmartItem {
            path: item.path,
            name: item.name,
            size: item.size,
            modified: item.modified,
            is_dir: item.is_dir,
            kind: item.kind,
            reason,
            safety: JunkSafety::Review,
            recommended: recommended && item.protected_reason.is_none(),
            group: None,
            app_path: None,
            dup_group: None,
            keep: false,
            in_use: None,
            warnings: item.warning.into_iter().collect(),
            protected_reason: item.protected_reason,
            in_trash: false,
        },
    }
}

/// Items in Downloads untouched for `days` days (by date added and modified).
fn old_downloads(env: &Env, control: &ScanControl, days: u32) -> Vec<(FileItem, PathBuf)> {
    let downloads = env.home.join("Downloads");
    let mut entries = Vec::new();
    if fsread::read_dir(&downloads, &mut entries).is_err() {
        return Vec::new();
    }
    let cutoff = now_ms() / 1000 - i64::from(days) * 86_400;
    let opts = WalkOptions { excluded: env.excluded(), tree: None };
    let mut out = Vec::new();
    for entry in entries {
        if control.is_cancelled() {
            break;
        }
        let name = entry.name_lossy().into_owned();
        if name.starts_with('.') || !matches!(entry.kind, EntryKind::File | EntryKind::Dir) {
            continue;
        }
        let path = downloads.join(&entry.name);
        let added = fsread::added_time(&path).unwrap_or(entry.mtime);
        if entry.mtime.max(added) > cutoff {
            continue;
        }
        let Some(m) = inspect(&path, control, &opts) else { continue };
        if m.newest > cutoff || m.size < MB {
            continue;
        }
        let kind = if m.is_dir && !crate::scan::category::is_package_name(&name) { Some(FileKind::Other) } else { None };
        out.push((FileItem::from_path(&path, m.size, m.size, entry.mtime.max(added), m.is_dir, kind), downloads.clone()));
    }
    out
}

fn days_ago(ms: i64) -> String {
    let days = ((now_ms() - ms) / 86_400_000).max(0);
    match days {
        0 => "today".into(),
        1 => "yesterday".into(),
        d if d < 60 => format!("{d} days ago"),
        d if d < 730 => format!("{} months ago", d / 30),
        d => format!("{} years ago", d / 365),
    }
}

pub fn run(env: &Env, control: &ScanControl) -> AppResult<SmartResult> {
    let started = std::time::Instant::now();
    env.registry.clear(ItemSource::Smart);
    let settings = env.store.settings();
    let mut entries: Vec<Entry> = Vec::new();

    // 1. Junk (caches, logs, temporary files, leftovers, installers).
    let junk = junk::collect(env, control)?;
    let junk_roots: Vec<(String, PathBuf)> = junk.iter().map(|(item, root)| (item.path.clone(), root.clone())).collect();
    entries.extend(junk.into_iter().map(|(item, _)| junk_entry(item)));

    // 2. One traversal for storage categories, large files and duplicate candidates.
    control.progress.set_phase("Scanning your files");
    let roots = overview_roots(env);
    let mut collectors = Collectors::new(&env.locations);
    collectors.categories = Some(CategoryAccumulator::default());
    collectors.large = Some(LargeFileCollector::new(settings.large_file_min_bytes, settings.skip_hidden_files, 2_000));
    collectors.duplicates = Some(DuplicateCandidates::new(
        settings.duplicate_min_bytes.max(MB),
        settings.duplicates_include_library,
        settings.skip_hidden_files,
    ));
    walk_roots(env, control, &collectors, &roots)?;
    control.check_cancelled()?;
    let overview = snapshot_from(&collectors.categories.take().unwrap_or_default(), &roots, control, started.elapsed().as_millis() as u64);

    // Only the user's own files are suggested (not apps, caches or temp folders).
    let user_roots = [env.home.clone(), PathBuf::from("/Users/Shared")];
    let library = env.home.join("Library");
    let in_user_files = |p: &Path| user_roots.iter().any(|r| p.starts_with(r)) && !p.starts_with(&library);

    // 3. Duplicates (content hashes; registered under Smart with their groups).
    let size_groups: Vec<_> = collectors
        .duplicates
        .take()
        .map(|d| d.into_groups())
        .unwrap_or_default()
        .into_iter()
        .map(|g| g.into_iter().filter(|c| in_user_files(&c.path)).collect::<Vec<_>>())
        .filter(|g| g.len() > 1)
        .collect();
    let (groups, _, _, _) = find_duplicates(env, control, size_groups, ItemSource::Smart, &user_roots)?;
    for group in groups {
        let copies = group.files.len();
        for file in group.files {
            let reason = if file.keep {
                format!("Suggested copy to keep — {}.", group.keep_reason.to_lowercase())
            } else {
                format!("Identical to {} other {}.", copies - 1, if copies == 2 { "copy" } else { "copies" })
            };
            let mut entry = file_entry(SmartSectionKind::Duplicates, file.item, reason, !file.keep);
            entry.item.dup_group = Some(group.id);
            entry.item.keep = file.keep;
            entries.push(entry);
        }
    }
    control.check_cancelled()?;

    // 4. Large files (regular files only; apps and libraries have their own screens).
    let (large, _) = collectors.large.take().map(|l| l.into_items()).unwrap_or_default();
    let mut large: Vec<FileItem> = large
        .into_iter()
        .filter(|i| {
            !i.is_dir
                && i.warning.is_none()
                && in_user_files(Path::new(&i.path))
                && !matches!(i.kind, FileKind::Application | FileKind::Package)
        })
        .collect();
    let large_more = large.len().saturating_sub(MAX_LARGE_ITEMS) as u64;
    large.truncate(MAX_LARGE_ITEMS);
    register_items(env, ItemSource::Smart, &user_roots, &mut large);
    for item in large {
        let reason = format!("Last modified {}.", days_ago(item.modified));
        entries.push(file_entry(SmartSectionKind::LargeFiles, item, reason, false));
    }

    // 5. Old downloads.
    control.progress.set_phase("Checking Downloads");
    let old = old_downloads(env, control, settings.old_download_days);
    for (mut item, root) in old {
        let path = PathBuf::from(&item.path);
        item.protected_reason = crate::safety::evaluate(&env.safety, &path, crate::safety::Action::MoveToTrash).err();
        if item.protected_reason.is_some() || !env.registry.insert_stat(ItemSource::Smart, &path, &root, item.size) {
            continue;
        }
        let reason = format!("Downloaded or last changed {}.", days_ago(item.modified));
        entries.push(file_entry(SmartSectionKind::OldDownloads, item, reason, false));
    }
    control.check_cancelled()?;

    // 6. Trash.
    let trash = trash::run(env, control)?;
    let trash_roots: Vec<PathBuf> = trash::trash_locations(env).into_iter().map(|(p, _)| p).collect();
    for item in trash.items {
        let path = PathBuf::from(&item.path);
        let Some(root) = trash_roots.iter().find(|t| path.starts_with(t)).cloned() else { continue };
        if !env.registry.insert_stat(ItemSource::Smart, &path, &root, item.size) {
            continue;
        }
        let reason = match item.trashed_at {
            Some(t) => format!("Moved to the Trash {}.", days_ago(t)),
            None => "In the Trash.".to_string(),
        };
        entries.push(Entry {
            section: SmartSectionKind::Trash,
            item: SmartItem {
                path: item.path,
                name: item.name,
                size: item.size,
                modified: item.modified,
                is_dir: item.is_dir,
                kind: item.kind,
                reason,
                safety: JunkSafety::Safe,
                recommended: true,
                group: Some(item.location),
                app_path: None,
                dup_group: None,
                keep: false,
                in_use: None,
                warnings: vec!["Deleted permanently — this can't be undone.".into()],
                protected_reason: None,
                in_trash: true,
            },
        });
    }

    // Register junk under Smart too.
    for (path, root) in junk_roots {
        if let Some(entry) = entries.iter().find(|e| e.item.path == path) {
            env.registry.insert_stat(ItemSource::Smart, Path::new(&path), &root, entry.item.size);
        }
    }

    // Each item appears once, in its highest-priority section; items inside a
    // folder claimed by a higher-priority section are dropped.
    control.progress.set_phase("Preparing your report");
    entries.sort_by_key(|e| e.section.priority());
    let mut claimed: Vec<PathBuf> = Vec::new();
    let mut claimed_set: HashSet<String> = HashSet::new();
    let mut kept: Vec<Entry> = Vec::new();
    for entry in entries {
        let path = PathBuf::from(&entry.item.path);
        if claimed_set.contains(&entry.item.path) || claimed.iter().any(|c| path.starts_with(c) && *c != path) {
            continue;
        }
        if !entry.item.keep {
            claimed.push(path);
            claimed_set.insert(entry.item.path.clone());
        }
        kept.push(entry);
    }

    let order = [
        SmartSectionKind::Trash,
        SmartSectionKind::AppCaches,
        SmartSectionKind::BrowserCaches,
        SmartSectionKind::DeveloperCaches,
        SmartSectionKind::Logs,
        SmartSectionKind::TempFiles,
        SmartSectionKind::Duplicates,
        SmartSectionKind::Installers,
        SmartSectionKind::OldDownloads,
        SmartSectionKind::AppLeftovers,
        SmartSectionKind::LargeFiles,
    ];
    let mut sections = Vec::new();
    for kind in order {
        let mut items: Vec<SmartItem> = kept.iter().filter(|e| e.section == kind).map(|e| e.item.clone()).collect();
        if items.is_empty() {
            continue;
        }
        if kind == SmartSectionKind::Duplicates {
            items.sort_by(|a, b| a.dup_group.cmp(&b.dup_group).then(b.keep.cmp(&a.keep)));
        } else {
            items.sort_by_key(|i| std::cmp::Reverse(i.size));
        }
        let removable = |i: &&SmartItem| !i.keep && i.protected_reason.is_none();
        let (title, description, action) = kind.describe();
        let safety = if items.iter().all(|i| i.safety == JunkSafety::Safe) { JunkSafety::Safe } else { JunkSafety::Review };
        sections.push(SmartSection {
            kind,
            title: title.into(),
            description: description.into(),
            action: action.into(),
            safety,
            size: items.iter().filter(removable).map(|i| i.size).sum(),
            recommended_size: items.iter().filter(removable).filter(|i| i.recommended).map(|i| i.size).sum(),
            count: items.iter().filter(removable).count() as u64,
            more: if kind == SmartSectionKind::LargeFiles { large_more } else { 0 },
            items,
        });
    }

    // Grand totals without double counting nested items.
    let total_of = |recommended_only: bool| -> u64 {
        let all: Vec<(PathBuf, u64)> = sections
            .iter()
            .flat_map(|s| s.items.iter())
            .filter(|i| !i.keep && i.protected_reason.is_none() && (!recommended_only || i.recommended))
            .map(|i| (PathBuf::from(&i.path), i.size))
            .collect();
        drop_nested(all).0.iter().map(|(_, size)| size).sum()
    };
    let summary = SmartSummary {
        scanned_at: now_ms(),
        duration_ms: started.elapsed().as_millis() as u64,
        total_recoverable: total_of(false),
        recommended_total: total_of(true),
        sections: sections
            .iter()
            .map(|s| SectionSummary {
                kind: s.kind,
                title: s.title.clone(),
                action: s.action.clone(),
                size: s.size,
                recommended_size: s.recommended_size,
                count: s.count,
            })
            .collect(),
    };
    let _ = env.store.write(SMART_SUMMARY_FILE, &summary);
    let mut overview = overview;
    overview.duration_ms = summary.duration_ms;
    let _ = env.store.write(OVERVIEW_FILE, &overview);
    control.progress.done.store(0, Ordering::Relaxed);

    Ok(SmartResult {
        summary,
        sections,
        trash_complete: trash.complete,
        overview,
        full_disk_access: macos::has_full_disk_access(),
        issues: control.issues(),
    })
}

pub fn cached_summary(env: &Env) -> Option<SmartSummary> {
    env.store.load(SMART_SUMMARY_FILE)
}
