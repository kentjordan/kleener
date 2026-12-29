//! Cleanup: the only code in Kleener that removes anything.
//!
//! Removal is a two-step protocol:
//!
//! 1. [`CleanupManager::prepare`] turns the user's selection into a *plan*.
//!    Every path must have been produced by a scan in this session (the
//!    frontend cannot name arbitrary paths), must pass the safety rules, must
//!    still be the same object the scan saw, and must lie inside the folder
//!    that was scanned. Nested selections are merged, and a duplicate group
//!    must always keep at least one copy. The plan lists every full path, its
//!    warnings, and the total that will be recovered.
//! 2. [`CleanupManager::execute`] runs a plan the user confirmed. Each item is
//!    checked again immediately before it is touched. Items are moved to the
//!    Trash; only items that are already in a Trash folder can be deleted
//!    permanently.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::context::Env;
use crate::error::{AppError, AppResult, ErrorCode};
use crate::platform::macos;
use crate::registry::{ItemSource, KnownItem, verify_identity};
use crate::safety::{self, Action};
use crate::scan::{ScanKind, drop_nested};
use crate::store::{HistoryEntry, HistoryKind, now_ms};

const PLAN_LIFETIME: Duration = Duration::from_secs(15 * 60);
const MAX_ITEMS: usize = 250_000;
/// The word the user types to confirm permanent deletion.
pub const CONFIRMATION_WORD: &str = "Delete";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CleanupAction {
    MoveToTrash,
    /// Only for items already in a Trash folder.
    DeletePermanently,
}

impl CleanupAction {
    fn safety_action(self) -> Action {
        match self {
            CleanupAction::MoveToTrash => Action::MoveToTrash,
            CleanupAction::DeletePermanently => Action::DeletePermanently,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupTarget {
    pub path: String,
    pub action: CleanupAction,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupRequest {
    pub source: ItemSource,
    pub items: Vec<CleanupTarget>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
    pub action: CleanupAction,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedItem {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPlan {
    pub id: String,
    pub source: ItemSource,
    pub items: Vec<PlanItem>,
    /// Selected items that will not be touched, with the reason.
    pub rejected: Vec<RejectedItem>,
    /// Selected items already covered by a selected parent folder.
    pub merged: u64,
    pub trash_count: u64,
    pub trash_bytes: u64,
    pub delete_count: u64,
    pub delete_bytes: u64,
    pub total_bytes: u64,
    /// The user must explicitly acknowledge (large total or permanent deletion).
    pub requires_acknowledgement: bool,
    /// The user must type [`CONFIRMATION_WORD`] (permanent deletion).
    pub requires_typing: bool,
    pub confirmation_word: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupProgress {
    pub done: u64,
    pub total: u64,
    pub bytes: u64,
    pub current_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedItem {
    pub path: String,
    pub size: u64,
    pub action: CleanupAction,
    /// Where the item went in the Trash.
    pub trash_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedItem {
    pub path: String,
    pub size: u64,
    pub error: AppError,
    /// Finder can retry after asking for an administrator password.
    pub finder_can_retry: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub plan_id: String,
    pub source: ItemSource,
    pub removed: Vec<RemovedItem>,
    pub failed: Vec<FailedItem>,
    pub trashed_bytes: u64,
    pub deleted_bytes: u64,
    pub duration_ms: u64,
    pub cancelled: bool,
}

/// A selected item that passed validation: identity, action and warnings.
type Accepted = (KnownItem, CleanupAction, Vec<String>);

struct StoredPlan {
    plan: CleanupPlan,
    items: Vec<(PathBuf, KnownItem, CleanupAction)>,
    created: Instant,
}

#[derive(Default)]
pub struct CleanupManager {
    plans: Mutex<HashMap<String, StoredPlan>>,
    counter: AtomicU64,
    running: AtomicBool,
    cancel: AtomicBool,
}

struct RunningGuard<'a>(&'a AtomicBool);

impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn scan_kind_for(source: ItemSource) -> ScanKind {
    match source {
        ItemSource::Analyzer => ScanKind::Analyzer,
        ItemSource::LargeFiles => ScanKind::LargeFiles,
        ItemSource::Duplicates => ScanKind::Duplicates,
        ItemSource::Junk => ScanKind::Junk,
        ItemSource::Apps => ScanKind::Apps,
        ItemSource::Trash => ScanKind::Trash,
        ItemSource::Smart => ScanKind::Smart,
    }
}

/// Every check that must pass before an item is touched.
fn validate(env: &Env, source: ItemSource, path: &Path, known: &KnownItem, action: CleanupAction) -> Result<Vec<String>, String> {
    let warnings = safety::evaluate(&env.safety, path, action.safety_action())?;
    // Never outside the folder the user scanned, and never the folder itself.
    if !path.starts_with(&known.root) || path == known.root {
        return Err("It is outside the folder that was scanned.".into());
    }
    verify_identity(path, known)?;
    if env.registry.get(source, path).is_none() {
        return Err("It was already removed.".into());
    }
    Ok(warnings)
}

/// A duplicate may only be removed while another copy of it remains: a group
/// member that is not being removed and still exists unchanged.
fn other_copy_remains(env: &Env, source: ItemSource, path: &Path, group: u64, removing: &[PathBuf]) -> bool {
    env.registry.group_members(source, group).iter().any(|member| {
        member != path
            && !removing.iter().any(|r| member.starts_with(r))
            && env.registry.get(source, member).is_some_and(|k| verify_identity(member, &k).is_ok())
    })
}

impl CleanupManager {
    pub fn prepare(&self, env: &Env, request: CleanupRequest) -> AppResult<CleanupPlan> {
        if request.items.is_empty() {
            return Err(AppError::invalid("Nothing is selected."));
        }
        if request.items.len() > MAX_ITEMS {
            return Err(AppError::invalid("Too many items are selected at once. Select fewer items and try again."));
        }
        let source = request.source;
        let settings = env.store.settings();

        let mut rejected = Vec::new();
        let mut accepted: Vec<(PathBuf, Accepted)> = Vec::new();
        let mut seen = HashSet::new();
        for target in request.items {
            let path = PathBuf::from(&target.path);
            if !seen.insert(path.clone()) {
                continue;
            }
            let Some(known) = env.registry.get(source, &path) else {
                rejected.push(RejectedItem {
                    path: target.path,
                    reason: "Kleener didn't find this item in a scan during this session. Scan again first.".into(),
                });
                continue;
            };
            match validate(env, source, &path, &known, target.action) {
                Ok(warnings) => accepted.push((path, (known, target.action, warnings))),
                Err(reason) => rejected.push(RejectedItem { path: target.path, reason }),
            }
        }

        // Items inside another selected folder are removed with it.
        let (mut kept, nested) = drop_nested(accepted);
        let merged = nested.len() as u64;

        // Duplicate groups must keep at least one copy.
        let removing: Vec<PathBuf> = kept.iter().map(|(p, _)| p.clone()).collect();
        let mut doomed_groups = HashSet::new();
        for (path, (known, _, _)) in &kept {
            if let Some(group) = known.dup_group {
                if !doomed_groups.contains(&group) && !other_copy_remains(env, source, path, group, &removing) {
                    doomed_groups.insert(group);
                }
            }
        }
        if !doomed_groups.is_empty() {
            kept.retain(|(path, (known, _, _))| {
                let doomed = known.dup_group.is_some_and(|g| doomed_groups.contains(&g));
                if doomed {
                    rejected.push(RejectedItem {
                        path: path.to_string_lossy().into_owned(),
                        reason: "Every copy of this file is selected. Keep at least one copy.".into(),
                    });
                }
                !doomed
            });
        }

        // Apps that are running should be quit first.
        let running = if kept.iter().any(|(p, _)| p.extension().is_some_and(|e| e == "app")) {
            macos::running_app_bundles()
        } else {
            HashSet::new()
        };

        let mut items = Vec::with_capacity(kept.len());
        let mut stored = Vec::with_capacity(kept.len());
        let (mut trash_count, mut trash_bytes, mut delete_count, mut delete_bytes) = (0, 0, 0, 0);
        for (path, (known, action, mut warnings)) in kept {
            if running.contains(&path) {
                warnings.insert(0, format!("{} is running. Quit it before removing it.", name_of(&path).trim_end_matches(".app")));
            }
            match action {
                CleanupAction::MoveToTrash => {
                    trash_count += 1;
                    trash_bytes += known.size;
                }
                CleanupAction::DeletePermanently => {
                    delete_count += 1;
                    delete_bytes += known.size;
                }
            }
            items.push(PlanItem {
                path: path.to_string_lossy().into_owned(),
                name: name_of(&path),
                size: known.size,
                is_dir: known.is_dir,
                action,
                warnings,
            });
            stored.push((path, known, action));
        }
        if items.is_empty() {
            let reason = rejected.first().map(|r| r.reason.clone()).unwrap_or_else(|| "Nothing can be removed.".into());
            return Err(AppError::new(ErrorCode::Protected, format!("None of the selected items can be removed. {reason}")));
        }

        let total_bytes = trash_bytes + delete_bytes;
        let id = format!("plan-{}-{}", now_ms(), self.counter.fetch_add(1, Ordering::Relaxed) + 1);
        let plan = CleanupPlan {
            id: id.clone(),
            source,
            items,
            rejected,
            merged,
            trash_count,
            trash_bytes,
            delete_count,
            delete_bytes,
            total_bytes,
            requires_acknowledgement: delete_count > 0 || total_bytes >= settings.acknowledge_above_bytes,
            requires_typing: delete_count > 0 && settings.confirm_permanent_by_typing,
            confirmation_word: CONFIRMATION_WORD.into(),
            expires_at: now_ms() + PLAN_LIFETIME.as_millis() as i64,
        };
        if let Ok(mut plans) = self.plans.lock() {
            plans.retain(|_, p| p.created.elapsed() < PLAN_LIFETIME);
            plans.insert(id, StoredPlan { plan: plan.clone(), items: stored, created: Instant::now() });
        }
        Ok(plan)
    }

    /// Forget a plan the user dismissed.
    pub fn discard(&self, plan_id: &str) {
        if let Ok(mut plans) = self.plans.lock() {
            plans.remove(plan_id);
        }
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }

    pub fn execute(
        &self,
        env: &Env,
        plan_id: &str,
        acknowledged: bool,
        typed: Option<&str>,
        mut progress: impl FnMut(CleanupProgress),
    ) -> AppResult<CleanupReport> {
        let stored = self
            .plans
            .lock()
            .ok()
            .and_then(|mut plans| plans.remove(plan_id))
            .filter(|p| p.created.elapsed() < PLAN_LIFETIME)
            .ok_or_else(|| AppError::invalid("This cleanup has expired. Review the items again."))?;
        let plan = stored.plan;
        if plan.requires_acknowledgement && !acknowledged {
            return Err(AppError::invalid("Confirm the cleanup before continuing."));
        }
        if plan.requires_typing && typed.map(str::trim) != Some(CONFIRMATION_WORD) {
            return Err(AppError::invalid(format!("Type “{CONFIRMATION_WORD}” to confirm permanent deletion.")));
        }
        if self.running.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return Err(AppError::new(ErrorCode::Busy, "Another cleanup is still running."));
        }
        let _guard = RunningGuard(&self.running);
        self.cancel.store(false, Ordering::SeqCst);

        let started = Instant::now();
        let source = plan.source;
        let total = stored.items.len() as u64;
        let mut removing: Vec<PathBuf> = stored.items.iter().map(|(p, _, _)| p.clone()).collect();
        let mut report = CleanupReport {
            plan_id: plan.id.clone(),
            source,
            removed: Vec::new(),
            failed: Vec::new(),
            trashed_bytes: 0,
            deleted_bytes: 0,
            duration_ms: 0,
            cancelled: false,
        };
        let mut last_report = Instant::now() - Duration::from_secs(1);

        for (index, (path, known, action)) in stored.items.into_iter().enumerate() {
            if self.cancel.load(Ordering::SeqCst) {
                report.cancelled = true;
                break;
            }
            if last_report.elapsed() >= Duration::from_millis(50) {
                progress(CleanupProgress {
                    done: index as u64,
                    total,
                    bytes: report.trashed_bytes + report.deleted_bytes,
                    current_path: path.to_string_lossy().into_owned(),
                });
                last_report = Instant::now();
            }

            let fail = |report: &mut CleanupReport, error: AppError| {
                let finder_can_retry = action == CleanupAction::MoveToTrash && error.code == ErrorCode::PermissionDenied;
                report.failed.push(FailedItem { path: path.to_string_lossy().into_owned(), size: known.size, error, finder_can_retry });
            };

            // Check everything again, immediately before touching the item.
            if let Err(reason) = validate(env, source, &path, &known, action) {
                fail(&mut report, AppError::new(ErrorCode::Changed, format!("Skipped: {reason}")).with_path(&path));
                continue;
            }
            if let Some(group) = known.dup_group {
                if !other_copy_remains(env, source, &path, group, &removing) {
                    fail(
                        &mut report,
                        AppError::new(ErrorCode::Protected, "Kept: no other copy of this file remains.").with_path(&path),
                    );
                    continue;
                }
            }

            let outcome = match action {
                CleanupAction::MoveToTrash => macos::move_to_trash(&path),
                CleanupAction::DeletePermanently => {
                    if known.is_dir { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) }.map(|_| None)
                }
            };
            match outcome {
                Ok(trash_path) => {
                    env.registry.forget(&path);
                    if let Ok(mut analyzer) = env.analyzer.lock() {
                        if let Some(tree) = analyzer.as_mut() {
                            tree.remove_path(&path);
                        }
                    }
                    match action {
                        CleanupAction::MoveToTrash => report.trashed_bytes += known.size,
                        CleanupAction::DeletePermanently => report.deleted_bytes += known.size,
                    }
                    report.removed.push(RemovedItem {
                        path: path.to_string_lossy().into_owned(),
                        size: known.size,
                        action,
                        trash_path: trash_path.map(|p| p.to_string_lossy().into_owned()),
                    });
                }
                Err(err) => {
                    // A failed item is still on disk: it no longer counts as
                    // being removed when checking duplicate groups.
                    removing.retain(|p| p != &path);
                    fail(&mut report, AppError::from_io(&err, &path));
                }
            }
        }
        progress(CleanupProgress {
            done: report.removed.len() as u64 + report.failed.len() as u64,
            total,
            bytes: report.trashed_bytes + report.deleted_bytes,
            current_path: String::new(),
        });
        report.duration_ms = started.elapsed().as_millis() as u64;
        record_history(env, &report);
        Ok(report)
    }

    /// Ask Finder to move an item to the Trash (it prompts for an
    /// administrator password when needed). Same checks as [`Self::execute`].
    pub fn trash_with_finder(&self, env: &Env, source: ItemSource, path: &Path) -> AppResult<()> {
        let known = env
            .registry
            .get(source, path)
            .ok_or_else(|| AppError::invalid("Kleener didn't find this item in a scan during this session. Scan again first."))?;
        validate(env, source, path, &known, CleanupAction::MoveToTrash)
            .map_err(|reason| AppError::new(ErrorCode::Protected, reason).with_path(path))?;
        if let Some(group) = known.dup_group {
            if !other_copy_remains(env, source, path, group, &[path.to_path_buf()]) {
                return Err(AppError::new(ErrorCode::Protected, "No other copy of this file remains, so it was kept.").with_path(path));
            }
        }
        macos::trash_via_finder(path).map_err(|e| finder_error(&e, path))?;
        env.registry.forget(path);
        if let Ok(mut analyzer) = env.analyzer.lock() {
            if let Some(tree) = analyzer.as_mut() {
                tree.remove_path(path);
            }
        }
        record_history(
            env,
            &CleanupReport {
                plan_id: String::new(),
                source,
                removed: vec![RemovedItem {
                    path: path.to_string_lossy().into_owned(),
                    size: known.size,
                    action: CleanupAction::MoveToTrash,
                    trash_path: None,
                }],
                failed: Vec::new(),
                trashed_bytes: known.size,
                deleted_bytes: 0,
                duration_ms: 0,
                cancelled: false,
            },
        );
        Ok(())
    }

    /// Empty every Trash through Finder (used without Full Disk Access).
    pub fn empty_trash_with_finder(&self, env: &Env) -> AppResult<()> {
        macos::empty_trash_via_finder().map_err(|e| finder_error(&e, &env.home.join(".Trash")))?;
        env.registry.clear(ItemSource::Trash);
        env.store.add_history(HistoryEntry {
            id: format!("cleanup-{}", now_ms()),
            timestamp: now_ms(),
            kind: HistoryKind::Cleanup,
            scan_kind: Some(ScanKind::Trash),
            title: "Emptied the Trash with Finder".into(),
            detail: "Finder emptied the Trash.".into(),
            items: 0,
            bytes: 0,
            duration_ms: 0,
            failures: 0,
        });
        Ok(())
    }
}

fn finder_error(err: &std::io::Error, path: &Path) -> AppError {
    match err.raw_os_error() {
        Some(libc::EPERM) => AppError::new(
            ErrorCode::NotPermitted,
            "Kleener isn't allowed to control Finder. Allow it in System Settings › Privacy & Security › Automation.",
        ),
        Some(libc::EINTR) => AppError::cancelled(),
        _ if err.kind() == std::io::ErrorKind::Interrupted => AppError::cancelled(),
        _ => AppError::new(ErrorCode::Io, format!("Finder couldn't complete the request: {err}")).with_path(path),
    }
}

fn record_history(env: &Env, report: &CleanupReport) {
    let removed = report.removed.len() as u64;
    if removed == 0 && report.failed.is_empty() {
        return;
    }
    let trashed = report.removed.iter().filter(|r| r.action == CleanupAction::MoveToTrash).count();
    let deleted = report.removed.len() - trashed;
    let plural = |n: usize| if n == 1 { "item" } else { "items" };
    let title = match (trashed, deleted) {
        (0, 0) => "Cleanup failed".to_string(),
        (t, 0) => format!("Moved {t} {} to the Trash", plural(t)),
        (0, d) => format!("Deleted {d} {} permanently", plural(d)),
        (t, d) => format!("Moved {t} {} to the Trash and deleted {d} permanently", plural(t)),
    };
    let mut detail = scan_kind_for(report.source).title().to_string();
    if !report.failed.is_empty() {
        detail.push_str(&format!(" · {} could not be removed", report.failed.len()));
    }
    if report.cancelled {
        detail.push_str(" · stopped early");
    }
    env.store.add_history(HistoryEntry {
        id: format!("cleanup-{}-{}", now_ms(), report.plan_id),
        timestamp: now_ms(),
        kind: HistoryKind::Cleanup,
        scan_kind: Some(scan_kind_for(report.source)),
        title,
        detail,
        items: removed,
        bytes: report.trashed_bytes + report.deleted_bytes,
        duration_ms: report.duration_ms,
        failures: report.failed.len() as u64,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn test_env(home: &Path) -> Env {
        let data = home.join("Library/Application Support/test.kleener");
        let cache = home.join("Library/Caches/test.kleener");
        let mut env = Env::new("test.kleener", data, cache);
        env.home = home.to_path_buf();
        env.safety.home = home.to_path_buf();
        env
    }

    /// Permanent deletion end to end, inside a fake home folder: only items
    /// in that home's Trash can be deleted, after identity checks.
    #[test]
    fn plans_validate_and_execute_permanent_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(dir.path()).unwrap().join("home");
        let trash = home.join(".Trash");
        fs::create_dir_all(trash.join("folder/sub")).unwrap();
        fs::write(trash.join("folder/sub/a.bin"), vec![1u8; 50_000]).unwrap();
        fs::write(trash.join("b.txt"), b"bye").unwrap();
        fs::create_dir_all(home.join("Documents")).unwrap();
        fs::write(home.join("Documents/keep.txt"), b"keep").unwrap();

        let env = test_env(&home);
        let manager = CleanupManager::default();
        for name in ["folder", "b.txt"] {
            assert!(env.registry.insert_stat(ItemSource::Trash, &trash.join(name), &trash, 1000));
        }
        assert!(env.registry.insert_stat(ItemSource::Trash, &trash.join("folder/sub/a.bin"), &trash, 1000));

        // Unregistered paths and items outside the Trash are rejected.
        let request = CleanupRequest {
            source: ItemSource::Trash,
            items: vec![
                CleanupTarget { path: home.join("Documents/keep.txt").to_string_lossy().into(), action: CleanupAction::DeletePermanently },
                CleanupTarget { path: trash.join("folder").to_string_lossy().into(), action: CleanupAction::DeletePermanently },
                CleanupTarget { path: trash.join("folder/sub/a.bin").to_string_lossy().into(), action: CleanupAction::DeletePermanently },
                CleanupTarget { path: trash.join("b.txt").to_string_lossy().into(), action: CleanupAction::DeletePermanently },
            ],
        };
        let plan = manager.prepare(&env, request).unwrap();
        assert_eq!(plan.items.len(), 2, "{:?}", plan.items);
        assert_eq!(plan.merged, 1);
        assert_eq!(plan.rejected.len(), 1);
        assert!(plan.requires_acknowledgement && plan.requires_typing);

        // Confirmation is enforced by the backend, not only the interface.
        assert!(manager.execute(&env, &plan.id, true, Some("nope"), |_| {}).is_err());
        let plan = manager
            .prepare(
                &env,
                CleanupRequest {
                    source: ItemSource::Trash,
                    items: vec![
                        CleanupTarget { path: trash.join("folder").to_string_lossy().into(), action: CleanupAction::DeletePermanently },
                        CleanupTarget { path: trash.join("b.txt").to_string_lossy().into(), action: CleanupAction::DeletePermanently },
                    ],
                },
            )
            .unwrap();
        // The file changes after planning: it must be skipped.
        std::thread::sleep(Duration::from_millis(1100));
        fs::write(trash.join("b.txt"), b"changed").unwrap();
        let report = manager.execute(&env, &plan.id, true, Some("Delete"), |_| {}).unwrap();
        assert_eq!(report.removed.len(), 1);
        assert_eq!(report.failed.len(), 1, "{:?}", report.failed);
        assert!(!trash.join("folder").exists());
        assert!(trash.join("b.txt").exists());
        assert!(home.join("Documents/keep.txt").exists());
        // Plans are single-use.
        assert!(manager.execute(&env, &plan.id, true, Some("Delete"), |_| {}).is_err());
    }

    #[test]
    fn duplicate_groups_keep_one_copy() {
        // Uses a fake home's Trash and permanent deletion so that a failure
        // could never put anything in the real Trash.
        let dir = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(dir.path()).unwrap().join("home");
        let trash = home.join(".Trash");
        fs::create_dir_all(&trash).unwrap();
        for name in ["a", "b"] {
            fs::write(trash.join(name), b"same").unwrap();
        }
        let env = test_env(&home);
        let manager = CleanupManager::default();
        for name in ["a", "b"] {
            assert!(env.registry.insert_stat(ItemSource::Duplicates, &trash.join(name), &home, 4096));
        }
        env.registry.set_group(ItemSource::Duplicates, 1, vec![trash.join("a"), trash.join("b")]);
        let target = |n: &str| CleanupTarget { path: trash.join(n).to_string_lossy().into(), action: CleanupAction::DeletePermanently };
        let both = CleanupRequest { source: ItemSource::Duplicates, items: vec![target("a"), target("b")] };
        let err = manager.prepare(&env, both).unwrap_err();
        assert_eq!(err.code, ErrorCode::Protected);

        // If the other copy disappears after planning, the last copy is kept.
        let plan = manager.prepare(&env, CleanupRequest { source: ItemSource::Duplicates, items: vec![target("a")] }).unwrap();
        fs::remove_file(trash.join("b")).unwrap();
        let report = manager.execute(&env, &plan.id, true, Some("Delete"), |_| {}).unwrap();
        assert!(report.removed.is_empty());
        assert_eq!(report.failed.len(), 1);
        assert!(trash.join("a").exists());
    }
}
