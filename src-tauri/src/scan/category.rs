//! File classification: by type (for filtering) and by storage category (for
//! the dashboard breakdown).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// What a file *is*, judged by its extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    Video,
    Image,
    Audio,
    Document,
    Archive,
    DiskImage,
    Installer,
    Application,
    Package,
    Other,
}

/// Where storage goes, as shown on the dashboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageCategory {
    Applications,
    Documents,
    Photos,
    Videos,
    Downloads,
    Caches,
    Other,
}

impl StorageCategory {
    pub const ALL: [StorageCategory; 7] = [
        StorageCategory::Applications,
        StorageCategory::Documents,
        StorageCategory::Photos,
        StorageCategory::Videos,
        StorageCategory::Downloads,
        StorageCategory::Caches,
        StorageCategory::Other,
    ];

    pub fn index(self) -> usize {
        Self::ALL.iter().position(|c| *c == self).unwrap_or(6)
    }
}

pub fn extension_lower(name: &str) -> Option<String> {
    let dot = name.rfind('.')?;
    if dot == 0 || dot + 1 == name.len() {
        return None;
    }
    let ext = &name[dot + 1..];
    if ext.len() > 24 {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

pub fn kind_for_extension(ext: Option<&str>) -> FileKind {
    let Some(ext) = ext else { return FileKind::Other };
    match ext {
        "mov" | "mp4" | "m4v" | "avi" | "mkv" | "wmv" | "flv" | "webm" | "mpg" | "mpeg" | "3gp" | "mts"
        | "m2ts" | "vob" | "mxf" | "braw" | "r3d" | "hevc" | "dv" | "ogv" | "insv" | "lrv" => FileKind::Video,
        "jpg" | "jpeg" | "png" | "gif" | "heic" | "heif" | "tif" | "tiff" | "bmp" | "webp" | "avif" | "jxl"
        | "cr2" | "cr3" | "crw" | "nef" | "nrw" | "arw" | "srf" | "sr2" | "dng" | "orf" | "rw2" | "raf"
        | "srw" | "pef" | "rwl" | "3fr" | "iiq" | "psd" | "psb" | "xcf" | "svg" | "exr" | "hdr" => FileKind::Image,
        "mp3" | "m4a" | "m4b" | "m4p" | "aac" | "wav" | "aiff" | "aif" | "aifc" | "flac" | "ogg" | "oga"
        | "opus" | "wma" | "caf" | "mid" | "midi" | "ape" | "dsf" | "dff" => FileKind::Audio,
        "pdf" | "doc" | "docx" | "pages" | "key" | "numbers" | "xls" | "xlsx" | "xlsm" | "ppt" | "pptx"
        | "txt" | "rtf" | "rtfd" | "md" | "markdown" | "csv" | "tsv" | "odt" | "ods" | "odp" | "epub"
        | "mobi" | "azw3" | "tex" | "djvu" | "xps" | "indd" | "ai" | "sketch" | "fig" => FileKind::Document,
        "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "tbz" | "xz" | "txz" | "zst" | "lz4" | "lzma"
        | "sit" | "sitx" | "cab" | "jar" | "war" | "cpio" => FileKind::Archive,
        "dmg" | "iso" | "img" | "sparseimage" | "sparsebundle" | "vmdk" | "vdi" | "qcow2" | "vhd" | "vhdx"
        | "toast" | "cdr" | "ipsw" => FileKind::DiskImage,
        "pkg" | "mpkg" | "xip" => FileKind::Installer,
        "app" => FileKind::Application,
        _ => FileKind::Other,
    }
}

pub fn kind_for_name(name: &str) -> FileKind {
    kind_for_extension(extension_lower(name).as_deref())
}

/// Directory extensions that macOS presents as single items ("packages").
/// Their insides are managed by an application and must never be edited
/// file-by-file.
pub fn is_package_extension(ext: &str) -> bool {
    matches!(
        ext,
        "app"
            | "photoslibrary"
            | "photolibrary"
            | "migratedphotolibrary"
            | "aplibrary"
            | "musiclibrary"
            | "tvlibrary"
            | "imovielibrary"
            | "theater"
            | "fcpbundle"
            | "logicx"
            | "band"
            | "sparsebundle"
            | "bundle"
            | "framework"
            | "plugin"
            | "appex"
            | "kext"
            | "xpc"
            | "xcarchive"
            | "pvm"
            | "vmwarevm"
            | "utm"
            | "pages"
            | "numbers"
            | "key"
            | "rtfd"
            | "playground"
            | "xcodeproj"
            | "xcworkspace"
            | "lpdf"
    )
}

pub fn is_package_name(name: &str) -> bool {
    extension_lower(name).is_some_and(|e| is_package_extension(&e))
}

/// Libraries whose internals are a database managed by an app (Photos, Music,
/// Final Cut…). Individual files inside must never be removed.
pub fn is_managed_library_extension(ext: &str) -> bool {
    matches!(
        ext,
        "photoslibrary"
            | "photolibrary"
            | "migratedphotolibrary"
            | "aplibrary"
            | "musiclibrary"
            | "tvlibrary"
            | "imovielibrary"
            | "fcpbundle"
            | "logicx"
            | "band"
    )
}

/// Well-known folders used to attribute storage to dashboard categories.
#[derive(Debug, Clone)]
pub struct KnownLocations {
    pub home: PathBuf,
    pub applications: Vec<PathBuf>,
    pub downloads: PathBuf,
    pub library: PathBuf,
    pub caches: Vec<PathBuf>,
    pub pictures: PathBuf,
    pub movies: PathBuf,
    pub documents: PathBuf,
    pub desktop: PathBuf,
}

impl KnownLocations {
    pub fn new(home: &Path, user_cache_dir: Option<&Path>, user_temp_dir: Option<&Path>) -> Self {
        let mut caches = vec![
            home.join("Library/Caches"),
            home.join("Library/Logs"),
            home.join("Library/Developer/Xcode/DerivedData"),
            home.join(".npm/_cacache"),
            home.join(".cache"),
        ];
        caches.extend(user_cache_dir.map(Path::to_path_buf));
        caches.extend(user_temp_dir.map(Path::to_path_buf));
        Self {
            home: home.to_path_buf(),
            applications: vec![PathBuf::from("/Applications"), home.join("Applications")],
            downloads: home.join("Downloads"),
            library: home.join("Library"),
            caches,
            pictures: home.join("Pictures"),
            movies: home.join("Movies"),
            documents: home.join("Documents"),
            desktop: home.join("Desktop"),
        }
    }

    /// Category implied by a directory's location, inherited by everything
    /// inside it. `None` means "classify files by type".
    pub fn category_for_dir(&self, dir: &Path, parent: Option<StorageCategory>) -> Option<StorageCategory> {
        if let Some(parent) = parent {
            // Location-derived categories are sticky, except that caches found
            // inside an app's sandbox container are still caches.
            if parent != StorageCategory::Other {
                return Some(parent);
            }
        }
        if self.applications.iter().any(|a| dir == a)
            || dir.extension().is_some_and(|e| e.eq_ignore_ascii_case("app"))
        {
            return Some(StorageCategory::Applications);
        }
        if dir == self.downloads {
            return Some(StorageCategory::Downloads);
        }
        if self.caches.iter().any(|c| dir == c) {
            return Some(StorageCategory::Caches);
        }
        // Sandboxed apps keep caches at ~/Library/Containers/<id>/Data/Library/Caches.
        if dir.file_name().is_some_and(|n| n == "Caches")
            && dir.parent().and_then(Path::file_name).is_some_and(|n| n == "Library")
            && dir.starts_with(self.library.join("Containers"))
        {
            return Some(StorageCategory::Caches);
        }
        if let Some(ext) = dir.extension().and_then(|e| e.to_str()) {
            let ext = ext.to_ascii_lowercase();
            if matches!(ext.as_str(), "photoslibrary" | "photolibrary" | "migratedphotolibrary" | "aplibrary") {
                return Some(StorageCategory::Photos);
            }
            if matches!(ext.as_str(), "imovielibrary" | "fcpbundle" | "theater") {
                return Some(StorageCategory::Videos);
            }
        }
        // Everything else under ~/Library is application data.
        if dir == self.library {
            return Some(StorageCategory::Other);
        }
        parent
    }
}

/// Category for a file whose directory did not imply one.
pub fn category_for_file_kind(kind: FileKind) -> StorageCategory {
    match kind {
        FileKind::Image => StorageCategory::Photos,
        FileKind::Video => StorageCategory::Videos,
        FileKind::Document => StorageCategory::Documents,
        FileKind::Application => StorageCategory::Applications,
        _ => StorageCategory::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_extensions() {
        assert_eq!(kind_for_name("Holiday.MOV"), FileKind::Video);
        assert_eq!(kind_for_name("IMG_0001.HEIC"), FileKind::Image);
        assert_eq!(kind_for_name("installer.dmg"), FileKind::DiskImage);
        assert_eq!(kind_for_name("Xcode_16.xip"), FileKind::Installer);
        assert_eq!(kind_for_name(".bashrc"), FileKind::Other);
        assert_eq!(kind_for_name("noextension"), FileKind::Other);
        assert_eq!(kind_for_name("archive.tar.gz"), FileKind::Archive);
    }

    #[test]
    fn locations_imply_categories() {
        let home = Path::new("/Users/u");
        let k = KnownLocations::new(home, None, None);
        assert_eq!(k.category_for_dir(Path::new("/Users/u/Downloads"), None), Some(StorageCategory::Downloads));
        assert_eq!(k.category_for_dir(Path::new("/Users/u/Library/Caches"), Some(StorageCategory::Other)), Some(StorageCategory::Caches));
        assert_eq!(
            k.category_for_dir(Path::new("/Users/u/Library/Containers/com.x/Data/Library/Caches"), Some(StorageCategory::Other)),
            Some(StorageCategory::Caches)
        );
        assert_eq!(k.category_for_dir(Path::new("/Users/u/Library/Application Support"), Some(StorageCategory::Other)), Some(StorageCategory::Other));
        assert_eq!(k.category_for_dir(Path::new("/Users/u/Pictures/Photos Library.photoslibrary"), None), Some(StorageCategory::Photos));
        assert_eq!(k.category_for_dir(Path::new("/Users/u/Documents/Work"), None), None);
        // Downloads stays Downloads even for videos inside it.
        assert_eq!(k.category_for_dir(Path::new("/Users/u/Downloads/Films"), Some(StorageCategory::Downloads)), Some(StorageCategory::Downloads));
    }
}
