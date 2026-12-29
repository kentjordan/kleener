//! Kleener — a fast, safety-first storage cleaner for macOS.

pub mod cleanup;
pub mod commands;
pub mod context;
pub mod error;
pub mod platform;
pub mod registry;
pub mod safety;
pub mod scan;
pub mod store;

use std::sync::Arc;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Never download cloud placeholders, trigger automounts or touch access
    // times while scanning.
    platform::macos::init_process_policies();
    // Deep directory trees recurse on the worker threads.
    let _ = rayon::ThreadPoolBuilder::new()
        .stack_size(8 * 1024 * 1024)
        .thread_name(|i| format!("kleener-worker-{i}"))
        .build_global();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let identifier = app.config().identifier.clone();
            let data_dir = app.path().app_data_dir()?;
            let cache_dir = app.path().app_cache_dir()?;
            let env = Arc::new(context::Env::new(&identifier, data_dir, cache_dir));
            app.manage(commands::AppState::new(env));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::system_info,
            commands::check_full_disk_access,
            commands::open_full_disk_access_settings,
            commands::disk_info,
            commands::disk_history,
            commands::cached_overview,
            commands::cached_smart_summary,
            commands::start_overview_scan,
            commands::start_analyzer_scan,
            commands::analyzer_view,
            commands::analyzer_summary,
            commands::start_large_files_scan,
            commands::start_duplicates_scan,
            commands::start_junk_scan,
            commands::start_apps_scan,
            commands::app_details,
            commands::app_icons,
            commands::start_trash_scan,
            commands::start_smart_scan,
            commands::cancel_scan,
            commands::prepare_cleanup,
            commands::discard_cleanup,
            commands::execute_cleanup,
            commands::cancel_cleanup,
            commands::trash_with_finder,
            commands::empty_trash_with_finder,
            commands::reveal_in_finder,
            commands::open_path,
            commands::quick_look,
            commands::file_info,
            commands::resolve_folder,
            commands::get_settings,
            commands::save_settings,
            commands::get_history,
            commands::clear_history,
            commands::clear_hash_cache,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Kleener");
}
