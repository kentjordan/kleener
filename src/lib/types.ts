// TypeScript mirrors of the Rust types exchanged with the backend
// (serde camelCase). Keep in sync with src-tauri/src.

export type ErrorCode =
  | "permissionDenied"
  | "notPermitted"
  | "notFound"
  | "invalidRequest"
  | "protected"
  | "changed"
  | "cancelled"
  | "busy"
  | "io"
  | "internal";

export interface AppError {
  code: ErrorCode;
  message: string;
  path?: string;
}

export type ScanKind = "overview" | "analyzer" | "largeFiles" | "duplicates" | "junk" | "apps" | "trash" | "smart";

export interface ProgressSnapshot {
  phase: string;
  files: number;
  dirs: number;
  bytes: number;
  errors: number;
  done: number;
  total: number;
  currentPath: string;
}

export type ScanEvent<T> =
  | { type: "started"; scanId: number; kind: ScanKind }
  | { type: "progress"; scanId: number; elapsedMs: number; progress: ProgressSnapshot }
  | { type: "completed"; scanId: number; elapsedMs: number; result: T }
  | { type: "failed"; scanId: number; error: AppError }
  | { type: "cancelled"; scanId: number };

export interface ScanIssue {
  path: string;
  code: ErrorCode;
  message: string;
}

export interface IssueSummary {
  privacyBlocked: number;
  permissionDenied: number;
  other: number;
  samples: ScanIssue[];
}

export type FileKind =
  | "video"
  | "image"
  | "audio"
  | "document"
  | "archive"
  | "diskImage"
  | "installer"
  | "application"
  | "package"
  | "other";

export type StorageCategory = "applications" | "documents" | "photos" | "videos" | "downloads" | "caches" | "other";

export interface FileItem {
  path: string;
  name: string;
  size: number;
  logicalSize: number;
  modified: number;
  kind: FileKind;
  isDir: boolean;
  cloud: boolean;
  protectedReason: string | null;
  warning: string | null;
}

// ---------------------------------------------------------------- system

export interface SystemInfo {
  userName: string;
  home: string;
  osVersion: string;
  appVersion: string;
  fullDiskAccess: boolean;
  dataDir: string;
  cpuCount: number;
  /** The app bundle Kleener runs from; null for a development build. */
  appBundle: string | null;
  /** For a development build: the app whose privacy permissions macOS applies to it. */
  permissionApp: string | null;
}

export interface VolumeInfo {
  name: string;
  mountPoint: string;
  fileSystem: string;
  totalBytes: number;
  freeBytes: number;
  availableBytes: number;
  purgeableBytes: number;
  usedBytes: number;
  isRoot: boolean;
  isLocal: boolean;
  isReadOnly: boolean;
}

export interface DiskInfo {
  startup: VolumeInfo;
  others: VolumeInfo[];
}

/** An hourly reading of the startup volume, recorded by the backend. */
export interface DiskSample {
  timestamp: number;
  totalBytes: number;
  availableBytes: number;
}

export interface CategoryTotal {
  category: StorageCategory;
  bytes: number;
  files: number;
}

export interface OverviewSnapshot {
  scannedAt: number;
  durationMs: number;
  roots: string[];
  categories: CategoryTotal[];
  scannedBytes: number;
  scannedFiles: number;
  issues: IssueSummary;
  fullDiskAccess: boolean;
}

// -------------------------------------------------------------- analyzer

export type TreeEntryKind = "directory" | "file" | "symlink" | "other" | "smallFiles" | "remainder";
export type NodeNote = "denied" | "partial" | "mountPoint" | "excluded";

export interface TreeEntry {
  path: string;
  name: string;
  kind: TreeEntryKind;
  size: number;
  fileCount: number;
  dirCount: number;
  modified: number;
  note: NodeNote | null;
  isPackage: boolean;
  fileKind: FileKind | null;
  childCount: number;
  protectedReason: string | null;
  children: TreeEntry[] | null;
}

export interface FolderHotspot {
  path: string;
  name: string;
  size: number;
  concentrated: number;
  fileCount: number;
}

export interface AnalyzerSummary {
  scanId: number;
  rootPath: string;
  root: TreeEntry;
  hotspots: FolderHotspot[];
  totalSize: number;
  totalFiles: number;
  totalDirs: number;
  issues: IssueSummary;
}

// ----------------------------------------------------------- large files

export interface LargeFilesRequest {
  roots: string[];
  minSize?: number;
}

export interface LargeFilesResult {
  roots: string[];
  minSize: number;
  items: FileItem[];
  qualifying: number;
  qualifyingBytes: number;
  truncated: boolean;
  scannedFiles: number;
  issues: IssueSummary;
}

// ------------------------------------------------------------ duplicates

export interface DuplicatesRequest {
  roots: string[];
  minSize?: number;
}

export interface DuplicateFile extends FileItem {
  keep: boolean;
}

export interface DuplicateGroup {
  id: number;
  hash: string;
  size: number;
  logicalSize: number;
  files: DuplicateFile[];
  reclaimable: number;
  keepReason: string;
}

export interface DuplicatesResult {
  roots: string[];
  minSize: number;
  groups: DuplicateGroup[];
  totalReclaimable: number;
  duplicateFiles: number;
  filesCompared: number;
  bytesHashed: number;
  truncated: boolean;
  issues: IssueSummary;
}

// ------------------------------------------------------------------ junk

export type JunkCategory =
  | "appCaches"
  | "browserCaches"
  | "developerCaches"
  | "logs"
  | "tempFiles"
  | "appLeftovers"
  | "installers";

export type JunkSafety = "safe" | "review";

export interface JunkItem {
  path: string;
  name: string;
  category: JunkCategory;
  size: number;
  fileCount: number;
  isDir: boolean;
  lastModified: number;
  safety: JunkSafety;
  reason: string;
  appName: string | null;
  /** Where the owning app is installed, for its icon. */
  appPath: string | null;
  group: string | null;
  inUse: string | null;
  recommended: boolean;
  warnings: string[];
}

export interface JunkCategorySummary {
  category: JunkCategory;
  title: string;
  description: string;
  size: number;
  recommendedSize: number;
  count: number;
}

export interface JunkResult {
  items: JunkItem[];
  categories: JunkCategorySummary[];
  total: number;
  recommendedTotal: number;
  fullDiskAccess: boolean;
  issues: IssueSummary;
}

// ------------------------------------------------------------------ apps

export interface AppInfo {
  path: string;
  name: string;
  bundleId: string | null;
  version: string | null;
  size: number;
  fileCount: number;
  modified: number;
  lastUsed: number | null;
  location: string;
  appStore: boolean;
  iosApp: boolean;
  apple: boolean;
  running: boolean;
  needsAdmin: boolean;
  protectedReason: string | null;
}

export interface AppsResult {
  apps: AppInfo[];
  totalSize: number;
  issues: IssueSummary;
}

export type AssociatedKind =
  | "applicationSupport"
  | "caches"
  | "preferences"
  | "containers"
  | "groupContainers"
  | "savedState"
  | "logs"
  | "webData"
  | "launchAgents"
  | "applicationScripts";

export type Confidence = "high" | "medium";

export interface AssociatedItem {
  path: string;
  name: string;
  kind: AssociatedKind;
  size: number;
  isDir: boolean;
  confidence: Confidence;
  reason: string;
  protectedReason: string | null;
}

export interface AppDetails {
  app: AppInfo;
  associated: AssociatedItem[];
  associatedSize: number;
  fullDiskAccess: boolean;
}

// ----------------------------------------------------------------- trash

export interface TrashItem {
  path: string;
  name: string;
  size: number;
  fileCount: number;
  isDir: boolean;
  kind: FileKind;
  modified: number;
  trashedAt: number | null;
  location: string;
}

export interface TrashLocation {
  path: string;
  volume: string;
  accessible: boolean;
  size: number;
  itemCount: number;
  error: AppError | null;
}

export interface TrashResult {
  items: TrashItem[];
  locations: TrashLocation[];
  totalSize: number;
  totalItems: number;
  complete: boolean;
  fullDiskAccess: boolean;
  issues: IssueSummary;
}

// ----------------------------------------------------------------- smart

export type SmartSectionKind =
  | "trash"
  | "appCaches"
  | "browserCaches"
  | "developerCaches"
  | "logs"
  | "tempFiles"
  | "duplicates"
  | "installers"
  | "oldDownloads"
  | "appLeftovers"
  | "largeFiles";

export interface SmartItem {
  path: string;
  name: string;
  size: number;
  modified: number;
  isDir: boolean;
  kind: FileKind;
  reason: string;
  safety: JunkSafety;
  recommended: boolean;
  group: string | null;
  /** Where the owning app is installed, for its icon. */
  appPath: string | null;
  dupGroup: number | null;
  keep: boolean;
  inUse: string | null;
  warnings: string[];
  protectedReason: string | null;
  inTrash: boolean;
}

export interface SmartSection {
  kind: SmartSectionKind;
  title: string;
  description: string;
  action: string;
  safety: JunkSafety;
  size: number;
  recommendedSize: number;
  count: number;
  more: number;
  items: SmartItem[];
}

export interface SectionSummary {
  kind: SmartSectionKind;
  title: string;
  action: string;
  size: number;
  recommendedSize: number;
  count: number;
}

export interface SmartSummary {
  scannedAt: number;
  durationMs: number;
  totalRecoverable: number;
  recommendedTotal: number;
  sections: SectionSummary[];
}

export interface SmartResult {
  summary: SmartSummary;
  sections: SmartSection[];
  trashComplete: boolean;
  overview: OverviewSnapshot;
  fullDiskAccess: boolean;
  issues: IssueSummary;
}

// --------------------------------------------------------------- cleanup

export type ItemSource = "analyzer" | "largeFiles" | "duplicates" | "junk" | "apps" | "trash" | "smart";
export type CleanupAction = "moveToTrash" | "deletePermanently";

export interface CleanupTarget {
  path: string;
  action: CleanupAction;
}

export interface CleanupRequest {
  source: ItemSource;
  items: CleanupTarget[];
}

export interface PlanItem {
  path: string;
  name: string;
  size: number;
  isDir: boolean;
  action: CleanupAction;
  warnings: string[];
}

export interface RejectedItem {
  path: string;
  reason: string;
}

export interface CleanupPlan {
  id: string;
  source: ItemSource;
  items: PlanItem[];
  rejected: RejectedItem[];
  merged: number;
  trashCount: number;
  trashBytes: number;
  deleteCount: number;
  deleteBytes: number;
  totalBytes: number;
  requiresAcknowledgement: boolean;
  requiresTyping: boolean;
  confirmationWord: string;
  expiresAt: number;
}

export interface CleanupProgress {
  done: number;
  total: number;
  bytes: number;
  currentPath: string;
}

export interface RemovedItem {
  path: string;
  size: number;
  action: CleanupAction;
  trashPath: string | null;
}

export interface FailedItem {
  path: string;
  size: number;
  error: AppError;
  finderCanRetry: boolean;
}

export interface CleanupReport {
  planId: string;
  source: ItemSource;
  removed: RemovedItem[];
  failed: FailedItem[];
  trashedBytes: number;
  deletedBytes: number;
  durationMs: number;
  cancelled: boolean;
}

// -------------------------------------------------------------- settings

export type Theme = "system" | "light" | "dark";

export interface Settings {
  theme: Theme;
  scanLocations: string[];
  largeFileMinBytes: number;
  duplicateMinBytes: number;
  oldDownloadDays: number;
  excludedPaths: string[];
  duplicatesIncludeLibrary: boolean;
  skipHiddenFiles: boolean;
  acknowledgeAboveBytes: number;
  confirmPermanentByTyping: boolean;
  preselectSafeJunk: boolean;
  keepHistory: boolean;
  restoreLastSection: boolean;
}

export type HistoryKind = "scan" | "cleanup";

export interface HistoryEntry {
  id: string;
  timestamp: number;
  kind: HistoryKind;
  scanKind: ScanKind | null;
  title: string;
  detail: string;
  items: number;
  bytes: number;
  durationMs: number;
  failures: number;
}

export interface FileInfo {
  path: string;
  name: string;
  kind: FileKind;
  isDir: boolean;
  isPackage: boolean;
  isSymlink: boolean;
  size: number;
  logicalSize: number;
  fileCount: number;
  created: number | null;
  modified: number;
  added: number | null;
  cloud: boolean;
  ownedByYou: boolean;
  locked: boolean;
  protectedReason: string | null;
  warnings: string[];
}
