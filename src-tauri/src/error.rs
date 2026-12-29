//! Structured, serialisable errors shared by every command.
//!
//! Errors carry a machine-readable [`ErrorCode`] so the frontend can choose the
//! right recovery UI (e.g. a "Grant Full Disk Access" button), plus a message
//! that is safe to show to the user verbatim.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::io;
use std::path::Path;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// Blocked by Unix permissions (EACCES): owned by root or another user.
    PermissionDenied,
    /// Blocked by macOS privacy protection, SIP or a locked flag (EPERM).
    NotPermitted,
    NotFound,
    InvalidRequest,
    /// The path is protected by Kleener's own safety rules.
    Protected,
    /// The item changed after it was scanned.
    Changed,
    Cancelled,
    Busy,
    Io,
    Internal,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), path: None }
    }

    pub fn with_path(mut self, path: &Path) -> Self {
        self.path = Some(path.to_string_lossy().into_owned());
        self
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn cancelled() -> Self {
        Self::new(ErrorCode::Cancelled, "The operation was cancelled.")
    }

    pub fn protected(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Protected, message)
    }

    /// Translate an OS error into a user-facing message that explains *why*
    /// the operation failed and what the user can do about it.
    pub fn from_io(err: &io::Error, path: &Path) -> Self {
        let name = display_name(path);
        let (code, message) = match err.raw_os_error() {
            Some(libc::EPERM) => (
                ErrorCode::NotPermitted,
                format!(
                    "macOS blocked access to “{name}”. It may be protected by privacy settings, \
                     System Integrity Protection, or marked as locked. Granting Full Disk Access \
                     to Kleener resolves privacy restrictions."
                ),
            ),
            Some(libc::EACCES) => (
                ErrorCode::PermissionDenied,
                format!(
                    "You don't have permission to modify “{name}”. It is probably owned by the \
                     system or another user — Finder can remove it after asking for an \
                     administrator password."
                ),
            ),
            Some(libc::ENOENT) => (ErrorCode::NotFound, format!("“{name}” no longer exists.")),
            Some(libc::EBUSY) => (ErrorCode::Busy, format!("“{name}” is in use by another process.")),
            Some(libc::EROFS) => (
                ErrorCode::NotPermitted,
                format!("“{name}” is on a read-only volume."),
            ),
            Some(libc::ENOSPC) => (
                ErrorCode::Io,
                "The disk is full, so the operation could not complete.".to_string(),
            ),
            _ => (ErrorCode::Io, format!("Could not access “{name}”: {err}")),
        };
        Self { code, message, path: Some(path.to_string_lossy().into_owned()) }
    }
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        AppError::internal(format!("Data format error: {err}"))
    }
}

/// True for errors that indicate the OS refused access (as opposed to I/O failures).
pub fn is_access_error(err: &io::Error) -> bool {
    matches!(err.raw_os_error(), Some(libc::EPERM) | Some(libc::EACCES))
}
