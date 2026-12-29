import {
  AppWindowMac,
  Copy,
  FileStack,
  FolderTree,
  Gauge,
  HardDrive,
  Settings as SettingsIcon,
  Sparkles,
  Trash,
  TriangleExclamationPoint,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cx } from "../lib/cx";
import { formatBytes } from "../lib/format";
import { useApp, type Section } from "../stores/app";
import { useCleanup } from "../stores/cleanup";
import { useDuplicatesScan, useJunkScan, useLargeFilesScan, useSmartScan, useTrashScan, useAnalyzerScan, useAppsScan } from "../stores/scans";
import { DiskMeter } from "./charts/StorageBar";
import { CleanupDialog } from "./CleanupDialog";
import { AnimatedBytes } from "./ui/AnimatedNumber";
import { Spinner, Toasts } from "./ui/feedback";

interface NavItem {
  section: Section;
  label: string;
  icon: LucideIcon;
}

/** Sidebar order, used to slide pages in from the direction of travel. */
const ORDER: Section[] = ["overview", "smart", "analyzer", "large", "duplicates", "junk", "apps", "trash", "settings"];

const NAV: NavItem[] = [
  { section: "overview", label: "Overview", icon: Gauge },
  { section: "analyzer", label: "Storage Analyzer", icon: FolderTree },
  { section: "large", label: "Large Files", icon: FileStack },
  { section: "duplicates", label: "Duplicates", icon: Copy },
  { section: "junk", label: "Junk Cleaner", icon: Sparkles },
  { section: "apps", label: "Applications", icon: AppWindowMac },
  { section: "trash", label: "Trash", icon: Trash },
];

export function AppShell({ children }: { children: ReactNode }) {
  const section = useApp((s) => s.section);
  const navigate = useApp((s) => s.navigate);

  // Where the next page arrives from: below when moving down the sidebar,
  // above when moving up, and sideways into and out of Smart Cleanup.
  const [page, setPage] = useState({ section, x: 0, y: 10 });
  if (page.section !== section) {
    const drill = (page.section === "overview" && section === "smart") || (page.section === "smart" && section === "overview");
    const down = ORDER.indexOf(section) > ORDER.indexOf(page.section);
    setPage(drill ? { section, x: section === "smart" ? 28 : -28, y: 0 } : { section, x: 0, y: down ? 14 : -14 });
  }

  // ⌘1–⌘7 switch sections, ⌘, opens Settings.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      if (useCleanup.getState().phase !== "closed") return;
      if (e.key === ",") {
        e.preventDefault();
        navigate("settings");
        return;
      }
      const n = Number(e.key);
      if (n >= 1 && n <= NAV.length) {
        e.preventDefault();
        navigate(NAV[n - 1].section);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);

  return (
    <div className="flex h-full text-fg">
      <Sidebar />
      <main className="relative flex min-w-0 flex-1 flex-col border-l border-line bg-bg">
        <div
          key={section}
          className="flex min-h-0 flex-1 flex-col animate-page-in"
          style={{ "--page-x": `${page.x}px`, "--page-y": `${page.y}px` } as CSSProperties}
        >
          {children}
        </div>
      </main>
      <CleanupDialog />
      <Toasts />
    </div>
  );
}

function Sidebar() {
  const section = useApp((s) => s.section);
  const navigate = useApp((s) => s.navigate);
  const active = section === "smart" ? "overview" : section;
  const aside = useRef<HTMLElement>(null);
  // The highlight behind the current item, which glides to the next one.
  const [pill, setPill] = useState<{ top: number; glide: boolean } | null>(null);

  useLayoutEffect(() => {
    const root = aside.current;
    if (!root) return;
    const measure = (glide: boolean) => {
      const item = root.querySelector<HTMLElement>(`[data-section="${active}"]`);
      if (!item) return setPill(null);
      const top = item.getBoundingClientRect().top - root.getBoundingClientRect().top;
      setPill((prev) => (prev && Math.abs(prev.top - top) < 0.5 ? prev : { top, glide: glide && prev != null }));
    };
    measure(true);
    // Settings sits at the bottom, so window resizes move it.
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(root);
    return () => observer.disconnect();
  }, [active]);

  return (
    <aside ref={aside} data-tauri-drag-region className="relative flex w-[216px] shrink-0 flex-col">
      {pill && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-2.5 top-0 h-[30px] rounded-md bg-sidebar-active"
          style={{ transform: `translateY(${pill.top}px)`, transition: pill.glide ? "transform 420ms cubic-bezier(0.25, 1.25, 0.4, 1)" : "none" }}
        />
      )}
      <div data-tauri-drag-region className="h-[52px] shrink-0" />
      <nav className="flex flex-col gap-px px-2.5" aria-label="Sections">
        {NAV.map((item) => (
          <SidebarItem key={item.section} item={item} active={active === item.section} onClick={() => navigate(item.section)} />
        ))}
      </nav>
      <div data-tauri-drag-region className="flex-1" />
      <nav className="px-2.5" aria-label="Preferences">
        <SidebarItem
          item={{ section: "settings", label: "Settings", icon: SettingsIcon }}
          active={active === "settings"}
          onClick={() => navigate("settings")}
        />
      </nav>
      <DiskSummary />
    </aside>
  );
}

function SidebarItem({ item, active, onClick }: { item: NavItem; active: boolean; onClick: () => void }) {
  const Icon = item.icon;
  const status = useSectionStatus(item.section);
  return (
    <button
      type="button"
      onClick={onClick}
      data-section={item.section}
      aria-current={active ? "page" : undefined}
      className={cx(
        "relative flex h-[30px] w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition-colors",
        active ? "font-medium" : "hover:bg-black/[0.04] dark:hover:bg-white/[0.05]",
      )}
      style={{ color: "var(--k-sidebar-fg)" }}
    >
      <Icon key={active ? "on" : "off"} size={16} strokeWidth={1.8} className={cx("shrink-0 text-accent", active && "animate-icon-pop")} />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {status}
    </button>
  );
}

/** Running indicator or headline number for a section, if any. */
function useSectionStatus(section: Section): ReactNode {
  const smart = useSmartScan((s) => s.status);
  const analyzer = useAnalyzerScan((s) => s.status);
  const large = useLargeFilesScan((s) => s.status);
  const dup = useDuplicatesScan((s) => (s.status === "done" ? s.result?.totalReclaimable ?? 0 : s.status));
  const junk = useJunkScan((s) => (s.status === "done" ? s.result?.recommendedTotal ?? 0 : s.status));
  const apps = useAppsScan((s) => s.status);
  const trash = useTrashScan((s) => (s.status === "done" && s.result?.complete ? s.result.totalSize : s.status));
  const value: Partial<Record<Section, string | number>> = {
    overview: smart,
    analyzer,
    large,
    duplicates: dup,
    junk,
    apps,
    trash,
  };
  const v = value[section];
  if (v === "scanning") return <Spinner size={12} className="shrink-0 text-fg-3" />;
  if (typeof v === "number" && v > 0) return <span className="tabular shrink-0 text-[11px] text-fg-3">{formatBytes(v)}</span>;
  return null;
}

function DiskSummary() {
  const disk = useApp((s) => s.disk);
  const navigate = useApp((s) => s.navigate);
  if (!disk) return <div className="h-[72px]" />;
  const v = disk.startup;
  const used = Math.max(0, v.totalBytes - v.availableBytes);
  const ratio = v.totalBytes > 0 ? used / v.totalBytes : 0;
  return (
    <button
      type="button"
      onClick={() => navigate("overview")}
      className="m-2.5 mt-2 rounded-lg px-2 py-2 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
      style={{ color: "var(--k-sidebar-fg)" }}
    >
      <div className="flex items-center gap-2 text-[12px] font-medium">
        <HardDrive size={14} className="shrink-0 opacity-70" />
        <span className="min-w-0 flex-1 truncate">{v.name}</span>
        {ratio >= 0.85 && (
          <span title={ratio >= 0.95 ? "Almost full" : "Getting full"} className={ratio >= 0.95 ? "text-danger" : "text-warning"}>
            <TriangleExclamationPoint size={13} aria-label={ratio >= 0.95 ? "Almost full" : "Getting full"} />
          </span>
        )}
      </div>
      <DiskMeter used={used} total={v.totalBytes} className="mt-1.5" />
      <div className="mt-1 text-[11px] opacity-60">
        <AnimatedBytes value={v.availableBytes} duration={1100} /> available of {formatBytes(v.totalBytes)}
      </div>
    </button>
  );
}
