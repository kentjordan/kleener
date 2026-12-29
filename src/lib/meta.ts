// Display metadata for backend enums: labels, icons and chart colors.

import {
  AppWindowMac,
  Archive,
  AudioLines,
  Disc3,
  File,
  FileText,
  Film,
  Folder,
  Image,
  Package,
  PackageOpen,
  type LucideIcon,
} from "lucide-react";
import type { FileKind, JunkCategory, SmartSectionKind, StorageCategory } from "./types";

export interface CategoryMeta {
  label: string;
  /** Categorical slot, fixed per category (never assigned by rank). */
  color: string;
}

export const CATEGORY_ORDER: StorageCategory[] = [
  "applications",
  "documents",
  "photos",
  "videos",
  "downloads",
  "caches",
  "other",
];

export const CATEGORY_META: Record<StorageCategory, CategoryMeta> = {
  applications: { label: "Applications", color: "var(--series-1)" },
  documents: { label: "Documents", color: "var(--series-2)" },
  photos: { label: "Photos", color: "var(--series-3)" },
  videos: { label: "Videos", color: "var(--series-4)" },
  downloads: { label: "Downloads", color: "var(--series-5)" },
  caches: { label: "System & app caches", color: "var(--series-6)" },
  other: { label: "Other files", color: "var(--series-7)" },
};

export const SYSTEM_META: CategoryMeta = { label: "macOS & system data", color: "var(--series-rest)" };

export const KIND_META: Record<FileKind, { label: string; icon: LucideIcon }> = {
  video: { label: "Video", icon: Film },
  image: { label: "Image", icon: Image },
  audio: { label: "Audio", icon: AudioLines },
  document: { label: "Document", icon: FileText },
  archive: { label: "Archive", icon: Archive },
  diskImage: { label: "Disk image", icon: Disc3 },
  installer: { label: "Installer", icon: PackageOpen },
  application: { label: "Application", icon: AppWindowMac },
  package: { label: "Package", icon: Package },
  other: { label: "File", icon: File },
};

export function kindIcon(kind: FileKind | null | undefined, isDir = false): LucideIcon {
  if (kind && kind !== "other") return KIND_META[kind].icon;
  return isDir ? Folder : File;
}

export function kindLabel(kind: FileKind | null | undefined, isDir = false): string {
  if (kind && kind !== "other") return KIND_META[kind].label;
  return isDir ? "Folder" : "File";
}

/** Kinds grouped the way people think about them, for filters and charts. */
export interface KindGroup {
  key: string;
  label: string;
  kinds: FileKind[];
  icon: LucideIcon;
}

export const KIND_GROUPS: KindGroup[] = [
  { key: "video", label: "Videos", kinds: ["video"], icon: Film },
  { key: "image", label: "Images", kinds: ["image"], icon: Image },
  { key: "audio", label: "Audio", kinds: ["audio"], icon: AudioLines },
  { key: "document", label: "Documents", kinds: ["document"], icon: FileText },
  { key: "archive", label: "Archives", kinds: ["archive"], icon: Archive },
  { key: "installers", label: "Disk images & installers", kinds: ["diskImage", "installer"], icon: Disc3 },
  { key: "apps", label: "Apps & packages", kinds: ["application", "package"], icon: AppWindowMac },
  { key: "other", label: "Other files", kinds: ["other"], icon: File },
];

const KIND_TO_GROUP = new Map<FileKind, string>(KIND_GROUPS.flatMap((g) => g.kinds.map((k) => [k, g.key] as const)));

export function kindGroupOf(kind: FileKind, isDir = false): string {
  if (isDir && kind === "other") return "folders";
  return KIND_TO_GROUP.get(kind) ?? "other";
}

export const FOLDER_GROUP: KindGroup = { key: "folders", label: "Folders", kinds: [], icon: Folder };

export function kindGroupMeta(key: string): KindGroup {
  return KIND_GROUPS.find((g) => g.key === key) ?? (key === "folders" ? FOLDER_GROUP : KIND_GROUPS[KIND_GROUPS.length - 1]);
}

export const JUNK_ORDER: JunkCategory[] = [
  "appCaches",
  "browserCaches",
  "developerCaches",
  "logs",
  "tempFiles",
  "installers",
  "appLeftovers",
];

/** Categorical slot per junk category, in JUNK_ORDER (fixed, never by rank). */
export const JUNK_COLOR: Record<JunkCategory, string> = {
  appCaches: "var(--series-1)",
  browserCaches: "var(--series-2)",
  developerCaches: "var(--series-3)",
  logs: "var(--series-4)",
  tempFiles: "var(--series-5)",
  installers: "var(--series-6)",
  appLeftovers: "var(--series-7)",
};

/** Where each Smart Cleanup section can be reviewed in full. */
export const SMART_SECTION_PAGE: Record<SmartSectionKind, "trash" | "junk" | "duplicates" | "large"> = {
  trash: "trash",
  appCaches: "junk",
  browserCaches: "junk",
  developerCaches: "junk",
  logs: "junk",
  tempFiles: "junk",
  installers: "junk",
  appLeftovers: "junk",
  duplicates: "duplicates",
  oldDownloads: "large",
  largeFiles: "large",
};
