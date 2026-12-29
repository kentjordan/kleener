//! Shared environment handed to every scan and cleanup job.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::platform::macos;
use crate::registry::Registry;
use crate::safety::SafetyContext;
use crate::scan::category::KnownLocations;
use crate::scan::duplicates::HashCache;
use crate::scan::tree::AnalyzerTree;
use crate::store::Store;

pub struct Env {
    pub home: PathBuf,
    pub uid: u32,
    pub user_temp: Option<PathBuf>,
    pub user_cache: Option<PathBuf>,
    pub bundle_id: String,
    pub safety: SafetyContext,
    pub locations: KnownLocations,
    pub registry: Arc<Registry>,
    pub store: Arc<Store>,
    pub hash_cache: Arc<HashCache>,
    pub analyzer: Mutex<Option<AnalyzerTree>>,
}

impl Env {
    pub fn new(bundle_id: &str, data_dir: PathBuf, cache_dir: PathBuf) -> Self {
        let home = macos::home_dir();
        let uid = macos::current_uid();
        let user_temp = macos::user_temp_dir();
        let user_cache = macos::user_cache_dir();

        // Kleener must never remove itself, its data or its web view's storage.
        let mut own_paths = vec![
            data_dir.clone(),
            cache_dir.clone(),
            home.join("Library/Caches").join(bundle_id),
            home.join("Library/WebKit").join(bundle_id),
            home.join("Library/HTTPStorages").join(bundle_id),
            home.join("Library/Saved Application State").join(format!("{bundle_id}.savedState")),
            home.join("Library/Preferences").join(format!("{bundle_id}.plist")),
        ];
        if let Ok(exe) = std::env::current_exe() {
            if let Some(bundle) = exe.ancestors().find(|a| a.extension().is_some_and(|e| e == "app")) {
                own_paths.push(bundle.to_path_buf());
            }
            // Unbundled (development) builds: the web view keys its storage by
            // executable name.
            if let Some(exe_name) = exe.file_name() {
                for dir in ["Library/Caches", "Library/WebKit", "Library/HTTPStorages"] {
                    own_paths.push(home.join(dir).join(exe_name));
                }
            }
        }

        let safety = SafetyContext { home: home.clone(), uid, user_temp: user_temp.clone(), user_cache: user_cache.clone(), own_paths };
        let locations = KnownLocations::new(&home, user_cache.as_deref(), user_temp.as_deref());
        let store = Arc::new(Store::open(data_dir));
        let hash_cache = Arc::new(HashCache::load(cache_dir.join("hash-cache.json")));
        Self {
            home,
            uid,
            user_temp,
            user_cache,
            bundle_id: bundle_id.to_string(),
            safety,
            locations,
            registry: Arc::new(Registry::default()),
            store,
            hash_cache,
            analyzer: Mutex::new(None),
        }
    }

    /// Folders excluded from every scan (from Settings), canonicalised.
    pub fn excluded(&self) -> HashSet<PathBuf> {
        self.store
            .settings()
            .excluded_paths
            .iter()
            .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p)))
            .collect()
    }

    /// Display form of a path, with the home folder abbreviated to `~`.
    pub fn tilde(&self, path: &Path) -> String {
        match path.strip_prefix(&self.home) {
            Ok(rest) if rest.as_os_str().is_empty() => "~".to_string(),
            Ok(rest) => format!("~/{}", rest.display()),
            Err(_) => path.display().to_string(),
        }
    }
}
