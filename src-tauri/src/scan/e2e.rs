//! Read-only end-to-end runs against the real home folder, for manual
//! verification: `cargo test --lib -- --ignored --nocapture e2e`.
//! Kleener's data goes to a temporary folder; nothing is removed.

use std::time::Instant;

use crate::context::Env;
use crate::scan::walker::ScanControl;
use crate::scan::{apps, junk, smart, trash};

fn env() -> (tempfile::TempDir, Env) {
    let dir = tempfile::tempdir().unwrap();
    let env = Env::new("com.kentjordan.kleener.e2e", dir.path().join("data"), dir.path().join("cache"));
    (dir, env)
}

fn gb(bytes: u64) -> String {
    format!("{:.2} GB", bytes as f64 / 1e9)
}

#[test]
#[ignore]
fn e2e_junk_apps_trash() {
    let (_dir, env) = env();
    let control = ScanControl::detached();
    let t = Instant::now();
    let result = junk::run(&env, &control).unwrap();
    println!("JUNK in {:?}: total {} recommended {} items {} fda {}", t.elapsed(), gb(result.total), gb(result.recommended_total), result.items.len(), result.full_disk_access);
    for c in &result.categories {
        println!("  {:<28} {:>10} rec {:>10} n={}", c.title, gb(c.size), gb(c.recommended_size), c.count);
        for item in result.items.iter().filter(|i| i.category == c.category).take(6) {
            println!(
                "      {:>9} {:?} rec={} in_use={:?} {} — {}",
                gb(item.size), item.safety, item.recommended, item.in_use.is_some(), env.tilde(std::path::Path::new(&item.path)), item.reason
            );
        }
    }
    println!("  issues: privacy {} perm {} other {}", result.issues.privacy_blocked, result.issues.permission_denied, result.issues.other);

    let t = Instant::now();
    let control = ScanControl::detached();
    let apps = apps::run(&env, &control).unwrap();
    println!("APPS in {:?}: {} apps, {}", t.elapsed(), apps.apps.len(), gb(apps.total_size));
    for app in apps.apps.iter().take(8) {
        println!(
            "  {:>9} {} {:?} store={} running={} admin={} last_used={:?} protected={:?}",
            gb(app.size), app.name, app.bundle_id, app.app_store, app.running, app.needs_admin, app.last_used.map(|t| t / 1000), app.protected_reason.is_some()
        );
    }
    if let Some(app) = apps.apps.iter().find(|a| !a.apple && a.bundle_id.is_some()) {
        let t = Instant::now();
        let details = apps::details(&env, std::path::Path::new(&app.path)).unwrap();
        println!("DETAILS {} in {:?}: associated {} ({} items)", app.name, t.elapsed(), gb(details.associated_size), details.associated.len());
        for item in &details.associated {
            println!("  {:>9} {:?} {:?} {}", gb(item.size), item.kind, item.confidence, env.tilde(std::path::Path::new(&item.path)));
        }
    }

    let control = ScanControl::detached();
    let trash = trash::run(&env, &control).unwrap();
    println!("TRASH: complete={} items={} size={}", trash.complete, trash.total_items, gb(trash.total_size));
    for l in &trash.locations {
        println!("  {} accessible={} error={:?}", l.path, l.accessible, l.error.as_ref().map(|e| &e.message));
    }
}

#[test]
#[ignore]
fn e2e_smart() {
    let (_dir, env) = env();
    let control = ScanControl::detached();
    let t = Instant::now();
    let result = smart::run(&env, &control).unwrap();
    println!(
        "SMART in {:?}: recoverable {} recommended {}",
        t.elapsed(), gb(result.summary.total_recoverable), gb(result.summary.recommended_total)
    );
    for s in &result.sections {
        println!("  {:<28} {:>10} rec {:>10} n={} more={} ({:?})", s.title, gb(s.size), gb(s.recommended_size), s.count, s.more, s.safety);
        for item in s.items.iter().take(4) {
            println!("      {:>9} keep={} {} — {}", gb(item.size), item.keep, env.tilde(std::path::Path::new(&item.path)), item.reason);
        }
    }
    let o = &result.overview;
    println!("OVERVIEW scanned {} files {}", o.scanned_files, gb(o.scanned_bytes));
    for c in &o.categories {
        println!("  {:?} {}", c.category, gb(c.bytes));
    }
}
