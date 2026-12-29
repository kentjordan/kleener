// Typed wrappers around the backend commands. Every filesystem operation goes
// through here; the web view has no direct filesystem access.

import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AnalyzerSummary,
  AppDetails,
  AppError,
  AppsResult,
  CleanupPlan,
  CleanupProgress,
  CleanupReport,
  CleanupRequest,
  DiskInfo,
  DiskSample,
  DuplicatesRequest,
  DuplicatesResult,
  FileInfo,
  HistoryEntry,
  ItemSource,
  JunkResult,
  LargeFilesRequest,
  LargeFilesResult,
  OverviewSnapshot,
  ScanEvent,
  Settings,
  SmartResult,
  SmartSummary,
  SystemInfo,
  TrashResult,
  TreeEntry,
} from "./types";

/** Normalise anything thrown by `invoke` into an AppError. */
export function toAppError(error: unknown): AppError {
  if (error && typeof error === "object" && "message" in error && "code" in error) {
    return error as AppError;
  }
  if (typeof error === "string") return { code: "internal", message: error };
  if (error instanceof Error) return { code: "internal", message: error.message };
  return { code: "internal", message: "Something went wrong." };
}

export type ScanStarter<T, A> = (args: A, channel: Channel<ScanEvent<T>>) => Promise<number>;

export const api = {
  systemInfo: () => invoke<SystemInfo>("system_info"),
  checkFullDiskAccess: () => invoke<boolean>("check_full_disk_access"),
  openFullDiskAccessSettings: () => invoke<void>("open_full_disk_access_settings"),
  diskInfo: () => invoke<DiskInfo>("disk_info"),
  diskHistory: () => invoke<DiskSample[]>("disk_history"),
  cachedOverview: () => invoke<OverviewSnapshot | null>("cached_overview"),
  cachedSmartSummary: () => invoke<SmartSummary | null>("cached_smart_summary"),

  startOverviewScan: (_: void, channel: Channel<ScanEvent<OverviewSnapshot>>) =>
    invoke<number>("start_overview_scan", { channel }),
  startAnalyzerScan: (root: string, channel: Channel<ScanEvent<AnalyzerSummary>>) =>
    invoke<number>("start_analyzer_scan", { root, channel }),
  analyzerView: (path: string, depth: number, limit: number) =>
    invoke<TreeEntry>("analyzer_view", { path, depth, limit }),
  analyzerSummary: () => invoke<AnalyzerSummary | null>("analyzer_summary"),
  startLargeFilesScan: (request: LargeFilesRequest, channel: Channel<ScanEvent<LargeFilesResult>>) =>
    invoke<number>("start_large_files_scan", { request, channel }),
  startDuplicatesScan: (request: DuplicatesRequest, channel: Channel<ScanEvent<DuplicatesResult>>) =>
    invoke<number>("start_duplicates_scan", { request, channel }),
  startJunkScan: (_: void, channel: Channel<ScanEvent<JunkResult>>) => invoke<number>("start_junk_scan", { channel }),
  startAppsScan: (_: void, channel: Channel<ScanEvent<AppsResult>>) => invoke<number>("start_apps_scan", { channel }),
  appDetails: (path: string) => invoke<AppDetails>("app_details", { path }),
  appIcons: (paths: string[], size: number) => invoke<Record<string, string>>("app_icons", { paths, size }),
  startTrashScan: (_: void, channel: Channel<ScanEvent<TrashResult>>) => invoke<number>("start_trash_scan", { channel }),
  startSmartScan: (_: void, channel: Channel<ScanEvent<SmartResult>>) => invoke<number>("start_smart_scan", { channel }),
  cancelScan: (scanId: number) => invoke<boolean>("cancel_scan", { scanId }),

  prepareCleanup: (request: CleanupRequest) => invoke<CleanupPlan>("prepare_cleanup", { request }),
  discardCleanup: (planId: string) => invoke<void>("discard_cleanup", { planId }),
  executeCleanup: (planId: string, acknowledged: boolean, typed: string | null, channel: Channel<CleanupProgress>) =>
    invoke<CleanupReport>("execute_cleanup", { planId, acknowledged, typed, channel }),
  cancelCleanup: () => invoke<void>("cancel_cleanup"),
  trashWithFinder: (source: ItemSource, path: string) => invoke<void>("trash_with_finder", { source, path }),
  emptyTrashWithFinder: () => invoke<void>("empty_trash_with_finder"),

  revealInFinder: (paths: string[]) => invoke<void>("reveal_in_finder", { paths }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  quickLook: (path: string) => invoke<void>("quick_look", { path }),
  fileInfo: (path: string) => invoke<FileInfo>("file_info", { path }),
  resolveFolder: (path: string) => invoke<string>("resolve_folder", { path }),

  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) => invoke<Settings>("save_settings", { settings }),
  getHistory: () => invoke<HistoryEntry[]>("get_history"),
  clearHistory: () => invoke<void>("clear_history"),
  clearHashCache: () => invoke<void>("clear_hash_cache"),
};
