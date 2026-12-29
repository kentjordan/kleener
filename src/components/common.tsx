// Shared building blocks for the feature pages.

import { CircleStop, Cloud, Eye, FolderSearch, Lock, ScanSearch, ShieldCheck, TriangleExclamationPoint } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api, toAppError } from "../lib/api";
import { cx } from "../lib/cx";
import { formatBytes, formatCount, formatDuration } from "../lib/format";
import { kindIcon } from "../lib/meta";
import { dirname, tilde } from "../lib/paths";
import { notGrantedHint } from "../lib/permissions";
import type { FileKind, IssueSummary, ProgressSnapshot } from "../lib/types";
import { useApp } from "../stores/app";
import { toast } from "../stores/toasts";
import { Button, IconButton } from "./ui/controls";
import { Badge, Banner, ProgressBar } from "./ui/feedback";

// ------------------------------------------------------------ page header

interface PageHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  leading?: ReactNode;
}

/** Top bar of a page. It doubles as the window's drag area. */
export function PageHeader({ title, subtitle, actions, leading }: PageHeaderProps) {
  return (
    <header data-tauri-drag-region className="flex h-[52px] shrink-0 items-center gap-3 border-b border-line px-6">
      {leading}
      <div data-tauri-drag-region className="min-w-0 flex-1">
        <h1 data-tauri-drag-region className="truncate text-[15px] font-semibold leading-tight text-fg">
          {title}
        </h1>
        {subtitle && (
          <div data-tauri-drag-region className="truncate text-[11.5px] leading-tight text-fg-2">
            {subtitle}
          </div>
        )}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

// -------------------------------------------------------------- path text

interface PathTextProps {
  path: string;
  /** Show the full path instead of shortening the home folder to ~. */
  full?: boolean;
  className?: string;
  /** Show only the parent folder. */
  parent?: boolean;
}

/** A path that truncates at the start, so the most specific part stays visible. */
export function PathText({ path, full, className, parent }: PathTextProps) {
  const shown = parent ? dirname(path) : path;
  const text = full ? shown : tilde(shown);
  return (
    <span className={cx("block min-w-0 truncate [direction:rtl] text-left", className)} title={path}>
      {/* RTL truncates at the start; the isolated LTR run keeps the path in order. */}
      <bdi className="[direction:ltr]">{text}</bdi>
    </span>
  );
}

// ---------------------------------------------------------- file glyphs

export function FileGlyph({ kind, isDir, size = 16, className }: { kind?: FileKind | null; isDir?: boolean; size?: number; className?: string }) {
  const Icon = kindIcon(kind, isDir);
  return <Icon size={size} strokeWidth={1.7} className={cx("shrink-0 text-fg-2", className)} />;
}

export function ItemFlags({ cloud, protectedReason, warning }: { cloud?: boolean; protectedReason?: string | null; warning?: string | null }) {
  return (
    <>
      {protectedReason && (
        <Badge tone="neutral" icon={Lock} title={protectedReason}>
          Protected
        </Badge>
      )}
      {warning && (
        <Badge tone="warning" icon={TriangleExclamationPoint} title={warning}>
          Check first
        </Badge>
      )}
      {cloud && (
        <span title="Stored in iCloud — removing it here also removes it from iCloud." className="text-fg-3">
          <Cloud size={13} />
        </span>
      )}
    </>
  );
}

// ----------------------------------------------------------- row actions

/** Reveal in Finder and Quick Look buttons for a path. */
export function RowActions({ path, quickLook = true, className }: { path: string; quickLook?: boolean; className?: string }) {
  return (
    <span className={cx("flex items-center", className)}>
      {quickLook && (
        <IconButton
          icon={Eye}
          label="Quick Look"
          onClick={(e) => {
            e.stopPropagation();
            api.quickLook(path).catch((err) => toast.error("Quick Look failed", toAppError(err).message));
          }}
        />
      )}
      <IconButton
        icon={FolderSearch}
        label="Show in Finder"
        onClick={(e) => {
          e.stopPropagation();
          api.revealInFinder([path]).catch((err) => toast.error("Couldn’t show in Finder", toAppError(err).message));
        }}
      />
    </span>
  );
}

// ---------------------------------------------------------- scan progress

interface ScanProgressProps {
  title: string;
  progress: ProgressSnapshot | null;
  elapsedMs: number;
  onCancel: () => void;
  hint?: ReactNode;
}

export function ScanProgress({ title, progress, elapsedMs, onCancel, hint }: ScanProgressProps) {
  const determinate = progress && progress.total > 0 ? Math.min(1, progress.done / progress.total) : null;
  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col items-stretch px-6 py-16 animate-rise-in">
      <div className="flex items-center gap-4">
        <div aria-hidden className="relative flex size-12 shrink-0 items-center justify-center">
          <span className="absolute inset-0 rounded-full bg-accent/20 animate-pulse-ring" />
          <span className="absolute inset-0 rounded-full bg-accent/20 animate-pulse-ring [animation-delay:1s]" />
          <span className="relative flex size-11 items-center justify-center rounded-full bg-accent-soft text-accent">
            <ScanSearch size={21} strokeWidth={1.8} className="animate-float" />
          </span>
        </div>
        <div className="min-w-0">
          <div className="text-[15px] font-semibold">{title}</div>
          <div key={progress?.phase ?? ""} className="mt-0.5 truncate text-[13px] text-fg-2 animate-fade-in">
            {progress?.phase || "Starting…"}
          </div>
        </div>
      </div>
      <ProgressBar value={determinate} className="mt-5" label={title} />
      <div className="mt-3 grid grid-cols-4 gap-3">
        <Stat label="Files" value={progress ? formatCount(progress.files) : "—"} />
        <Stat label="Folders" value={progress ? formatCount(progress.dirs) : "—"} />
        <Stat label="Size" value={progress ? formatBytes(progress.bytes) : "—"} />
        <Stat label="Time" value={formatDuration(elapsedMs)} />
      </div>
      <div className="mt-3 h-4 text-[11.5px] text-fg-3">
        {progress?.currentPath && <PathText path={progress.currentPath} />}
      </div>
      <div className="mt-6 flex items-center justify-between gap-4">
        <div className="text-[12px] leading-relaxed text-fg-3">{hint ?? "Kleener only reads your files while scanning. Nothing is changed."}</div>
        <Button icon={CircleStop} onClick={onCancel}>
          Stop
        </Button>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] text-fg-3">{label}</div>
      <div className="tabular text-[13px] font-medium">{value}</div>
    </div>
  );
}

// ------------------------------------------------------------ scan issues

/** Explains folders that couldn't be read during a scan. */
export function ScanIssues({ issues, className }: { issues: IssueSummary; className?: string }) {
  const [open, setOpen] = useState(false);
  const fullDiskAccess = useApp((s) => s.fullDiskAccess);
  const total = issues.privacyBlocked + issues.permissionDenied + issues.other;
  if (total === 0) return null;
  const parts: string[] = [];
  if (issues.privacyBlocked) parts.push(`${formatCount(issues.privacyBlocked)} protected by macOS privacy settings`);
  if (issues.permissionDenied) parts.push(`${formatCount(issues.permissionDenied)} without read permission`);
  if (issues.other) parts.push(`${formatCount(issues.other)} with other errors`);
  return (
    <div className={cx("text-[12px] text-fg-2", className)}>
      <button type="button" className="inline-flex items-center gap-1.5 hover:text-fg" onClick={() => setOpen(!open)}>
        <TriangleExclamationPoint size={13} className="text-warning" />
        {formatCount(total)} {total === 1 ? "location" : "locations"} couldn’t be read — sizes may be incomplete.
        <span className="text-accent">{open ? "Hide" : "Details"}</span>
      </button>
      {open && (
        <div className="mt-2 rounded-lg border border-line bg-bg/60 p-3 animate-fade-in">
          <div>{parts.join(", ")}.</div>
          {issues.privacyBlocked > 0 && !fullDiskAccess && (
            <div className="mt-1">Grant Full Disk Access in System Settings to include folders protected by macOS.</div>
          )}
          <ul className="selectable mt-2 space-y-1">
            {issues.samples.map((s) => (
              <li key={s.path} className="min-w-0">
                <PathText path={s.path} className="font-medium text-fg" />
                <div className="text-fg-3">{s.message}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------ full disk access

export function FullDiskAccessBanner({ context }: { context: string }) {
  const { fullDiskAccess, checkFullDiskAccess, system } = useApp();
  const [checking, setChecking] = useState(false);
  if (fullDiskAccess) return null;
  return (
    <Banner
      tone="info"
      icon={ShieldCheck}
      title="Some locations need Full Disk Access"
      actions={
        <>
          <Button
            size="sm"
            loading={checking}
            onClick={async () => {
              setChecking(true);
              const granted = await checkFullDiskAccess();
              setChecking(false);
              if (granted) toast.success("Full Disk Access is on", "Scan again to include every location.");
              else toast.info("Not granted yet", notGrantedHint(system));
            }}
          >
            Check Again
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => api.openFullDiskAccessSettings().catch((e) => toast.error("Couldn’t open System Settings", toAppError(e).message))}
          >
            Open Settings
          </Button>
        </>
      }
    >
      {context}
      <FullDiskAccessHelp className="mt-1" />
    </Banner>
  );
}

/** How to grant Full Disk Access to the copy of Kleener that is running. */
export function FullDiskAccessHelp({ className }: { className?: string }) {
  const system = useApp((s) => s.system);
  if (!system) return null;
  const bundle = system.appBundle;
  if (bundle) {
    return (
      <div className={className}>
        In System Settings, turn on Kleener. If it isn’t in the list, click + and choose it, or drag it into the list from Finder.{" "}
        <button
          type="button"
          className="font-medium text-accent hover:underline"
          onClick={() => api.revealInFinder([bundle]).catch((e) => toast.error("Couldn’t show in Finder", toAppError(e).message))}
        >
          Show Kleener in Finder
        </button>
      </div>
    );
  }
  const app = system.permissionApp;
  return (
    <div className={className}>
      This development build isn’t a separate app, so macOS lists it as {app ? <span className="font-medium text-fg">“{app}”</span> : "the app that started it"}{" "}
      instead of Kleener. Turning that on gives everything {app ? "it" : "that app"} runs Full Disk Access. To give Kleener its own entry, build and open Kleener.app.
    </div>
  );
}

// ------------------------------------------------------------ name + path

export function NameAndPath({ name, path, extra }: { name: string; path: string; extra?: ReactNode }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[13px] text-fg" title={name}>
          {name}
        </span>
        {extra}
      </div>
      <PathText path={path} parent className="text-[11.5px] text-fg-3" />
    </div>
  );
}
