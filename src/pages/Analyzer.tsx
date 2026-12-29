import { useVirtualizer } from "@tanstack/react-virtual";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  EyeOff,
  FolderOpen,
  FolderTree,
  HardDrive,
  House,
  Lock,
  RotateCw,
  Trash,
  TriangleExclamationPoint,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { SizeMeter } from "../components/charts/StorageBar";
import { Treemap } from "../components/charts/Treemap";
import { FileGlyph, PageHeader, PathText, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { SelectionBar } from "../components/SelectionBar";
import { Button, Checkbox, SearchField, SegmentedControl, Select } from "../components/ui/controls";
import { Badge, EmptyState, Spinner } from "../components/ui/feedback";
import { api, toAppError } from "../lib/api";
import { cx } from "../lib/cx";
import { formatBytes, formatCount, formatDate, plural } from "../lib/format";
import { staggerDelay, useFresh } from "../lib/motion";
import { basename, breadcrumbs, dirname, getHome, isWithin, tilde } from "../lib/paths";
import type { AnalyzerSummary, NodeNote, TreeEntry } from "../lib/types";
import { useCleanup } from "../stores/cleanup";
import { useAnalyzerScan, useAnalyzerSizes } from "../stores/scans";
import { toast } from "../stores/toasts";

type SortKey = "size" | "name" | "modified" | "items";
type Show = "all" | "folders" | "files";

const MIN_SIZES = [
  { value: 0, label: "Any size" },
  { value: 10_000_000, label: "Over 10 MB" },
  { value: 100_000_000, label: "Over 100 MB" },
  { value: 1_000_000_000, label: "Over 1 GB" },
];

export function Analyzer() {
  const scan = useAnalyzerScan();
  const home = getHome();

  const chooseFolder = async () => {
    const picked = await openDialog({ directory: true, multiple: false, title: "Choose a folder to analyze", defaultPath: home });
    if (typeof picked !== "string") return;
    try {
      const resolved = await api.resolveFolder(picked);
      void scan.start(resolved);
    } catch (e) {
      toast.error("Can’t analyze that folder", toAppError(e).message);
    }
  };

  const rootLabel = (root: string | null) => (!root ? "" : root === "/" ? "Macintosh HD" : root === home ? "Home folder" : tilde(root));

  return (
    <>
      <PageHeader
        title="Storage Analyzer"
        subtitle={
          scan.status === "done" && scan.result
            ? `${rootLabel(scan.result.rootPath)} · ${formatCount(scan.result.totalFiles)} files · ${formatBytes(scan.result.totalSize)}`
            : "See which folders and files take up space"
        }
        actions={
          scan.status === "done" && scan.result ? (
            <>
              <Button icon={FolderOpen} onClick={chooseFolder}>
                Choose Folder…
              </Button>
              <Button icon={RotateCw} onClick={() => scan.start(scan.result!.rootPath)}>
                Rescan
              </Button>
            </>
          ) : null
        }
      />
      {scan.status === "scanning" ? (
        <div className="scroll-area flex-1">
          <ScanProgress
            title={`Analyzing ${rootLabel(scan.args)}`}
            progress={scan.progress}
            elapsedMs={scan.elapsedMs}
            onCancel={() => scan.cancel()}
          />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <Browser summary={scan.result} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={FolderTree}
            title={scan.status === "error" ? "The analysis couldn’t finish" : scan.status === "cancelled" ? "Analysis stopped" : "Analyze a location"}
            description={
              scan.status === "error" && scan.error ? (
                <span className="text-danger">{scan.error.message}</span>
              ) : (
                "Kleener measures every folder and file, then shows where space goes. Other volumes inside the location are not included."
              )
            }
          >
            <Button variant="primary" icon={House} onClick={() => scan.start(home)}>
              Home Folder
            </Button>
            <Button icon={HardDrive} onClick={() => scan.start("/")}>
              Entire Disk
            </Button>
            <Button icon={FolderOpen} onClick={chooseFolder}>
              Choose Folder…
            </Button>
          </EmptyState>
        </div>
      )}
    </>
  );
}

function Browser({ summary }: { summary: AnalyzerSummary }) {
  const { selection, setSelection } = useAnalyzerScan();
  const sizes = useAnalyzerSizes((s) => s.sizes);
  const rememberSizes = useAnalyzerSizes((s) => s.remember);
  const begin = useCleanup((s) => s.begin);
  const [current, setCurrent] = useState(summary.rootPath);
  const [list, setList] = useState<TreeEntry | null>(null);
  const [map, setMap] = useState<TreeEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<"contents" | "largest">("contents");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "size", desc: true });
  const [focused, setFocused] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [minSize, setMinSize] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);

  // A new scan starts at its root.
  useEffect(() => {
    setCurrent(summary.rootPath);
  }, [summary.scanId, summary.rootPath]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([api.analyzerView(current, 1, 500), api.analyzerView(current, 2, 40)]).then(
      ([l, m]) => {
        if (!alive) return;
        setList(l);
        setMap(m);
        setLoading(false);
        rememberSizes(l.children ?? []);
      },
      (e) => {
        if (!alive) return;
        setLoading(false);
        // The folder may have been removed; go back to the scanned root.
        if (current !== summary.rootPath) setCurrent(summary.rootPath);
        else toast.error("Couldn’t show this folder", toAppError(e).message);
      },
    );
    return () => {
      alive = false;
    };
    // `summary` changes after removals, which refreshes the view.
  }, [current, summary, rememberSizes]);

  // Filters apply to the folder being shown. The selection is kept, so items
  // can be gathered from several folders and removed together.
  useEffect(() => {
    setFocused(null);
    setQuery("");
  }, [current]);

  const filtering = query.trim() !== "" || show !== "all" || minSize > 0;
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const children = list?.children ?? [];
    // Grouped small items aren't real entries, so filters hide them.
    const special = filtering ? [] : children.filter((c) => c.kind === "smallFiles" || c.kind === "remainder");
    const normal = children.filter(
      (c) =>
        c.kind !== "smallFiles" &&
        c.kind !== "remainder" &&
        (!q || c.name.toLowerCase().includes(q)) &&
        (show === "all" || (show === "folders") === (c.kind === "directory")) &&
        c.size >= minSize,
    );
    const dir = sort.desc ? -1 : 1;
    normal.sort((a, b) => {
      if (sort.key === "name") return dir * a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      if (sort.key === "modified") return dir * (a.modified - b.modified);
      if (sort.key === "items") return dir * (a.fileCount - b.fileCount) || b.size - a.size;
      return dir * (a.size - b.size);
    });
    return [...normal, ...special];
  }, [list, sort, query, show, minSize, filtering]);
  const totalChildren = (list?.children ?? []).filter((c) => c.kind !== "smallFiles" && c.kind !== "remainder").length;
  const fresh = useFresh(`${list?.path}|${query}|${show}|${minSize}|${sort.key}${sort.desc}`);

  const maxSize = rows.reduce((m, r) => Math.max(m, r.size), 0);
  const selectable = (e: TreeEntry) => !e.protectedReason && (e.kind === "file" || e.kind === "directory" || e.kind === "symlink" || e.kind === "other") && e.note !== "mountPoint";

  // A selected folder that contains the one shown: everything here goes with it.
  const includedBy = useMemo(() => {
    for (const path of selection) if (isWithin(current, path)) return path;
    return null;
  }, [selection, current]);
  // Selected items deeper inside each folder shown here, for a partial check.
  const selectedInside = useMemo(() => {
    const counts = new Map<string, number>();
    const prefix = current.endsWith("/") ? current : `${current}/`;
    for (const path of selection) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) continue;
      const child = prefix + rest.slice(0, slash);
      counts.set(child, (counts.get(child) ?? 0) + 1);
    }
    return counts;
  }, [selection, current]);
  const selectedBytes = [...selection].reduce((s, p) => s + (sizes.get(p) ?? 0), 0);
  const selectedFolders = new Set([...selection].map(dirname)).size;
  const selectableRows = includedBy ? [] : rows.filter(selectable);
  const shownSelected = selectableRows.filter((r) => selection.has(r.path)).length;
  const allSelected = selectableRows.length > 0 && shownSelected === selectableRows.length;

  const select = (paths: string[], on: boolean) => {
    const next = new Set(selection);
    for (const path of paths) {
      if (!on) {
        next.delete(path);
        continue;
      }
      // A selected folder includes everything inside it.
      for (const s of next) if (s !== path && isWithin(s, path)) next.delete(s);
      next.add(path);
    }
    setSelection(next);
  };

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 44,
    overscan: 10,
  });

  const openEntry = (entry: TreeEntry) => {
    if (entry.kind === "directory" && !entry.isPackage && entry.note !== "mountPoint") {
      setCurrent(entry.path);
      setMode("contents");
    }
  };

  const focusEntry = (entry: TreeEntry) => {
    setFocused(entry.path);
    const index = rows.findIndex((r) => r.path === entry.path);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: "center" });
  };

  const crumbs = breadcrumbs(summary.rootPath, current);
  const parent = crumbs.length > 1 ? crumbs[crumbs.length - 2].path : null;

  const sortHeader = (key: SortKey, label: string, className?: string) => (
    <button
      type="button"
      onClick={() => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "name" }))}
      className={cx("inline-flex items-center gap-1 hover:text-fg", sort.key === key && "text-fg", className)}
    >
      {label}
      {sort.key === key && (sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
    </button>
  );

  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
        <button
          type="button"
          aria-label="Up one level"
          disabled={!parent}
          onClick={() => parent && setCurrent(parent)}
          className="inline-flex size-7 items-center justify-center rounded-md text-fg-2 hover:bg-hover disabled:opacity-30"
        >
          <ChevronLeft size={16} />
        </button>
        <nav aria-label="Folder path" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden text-[13px]">
          {crumbs.map((c, i) => (
            <span key={c.path} className={cx("flex min-w-0 items-center", i < crumbs.length - 2 && "shrink", i === crumbs.length - 1 && i > 0 && "animate-slide-in")}>
              {i > 0 && <ChevronRight size={13} className="mx-0.5 shrink-0 text-fg-3" />}
              <button
                type="button"
                onClick={() => setCurrent(c.path)}
                className={cx(
                  "truncate rounded px-1.5 py-0.5 hover:bg-hover",
                  i === crumbs.length - 1 ? "font-semibold text-fg" : "text-fg-2",
                )}
                title={c.path}
              >
                {i === 0 && summary.rootPath === getHome() ? "Home" : c.name}
              </button>
            </span>
          ))}
          {loading && <Spinner size={13} className="ml-2 shrink-0 text-fg-3" />}
        </nav>
        <span className="tabular shrink-0 text-[12px] text-fg-2">
          {list ? `${formatBytes(list.size)} · ${formatCount(list.fileCount)} files` : ""}
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="h-[40%] min-h-[200px] shrink-0 border-b border-line bg-card p-2">
          {map && map.size > 0 ? (
            <Treemap root={map} onOpen={openEntry} onSelect={focusEntry} selectedPath={focused} dimmed={loading} className="h-full w-full" />
          ) : (
            <div className="flex h-full items-center justify-center text-[12.5px] text-fg-3">{map ? "This folder is empty." : ""}</div>
          )}
        </div>

        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-4">
          <SegmentedControl
            size="sm"
            value={mode}
            onChange={setMode}
            label="List"
            options={[
              { value: "contents", label: "Contents" },
              { value: "largest", label: "Largest Folders" },
            ]}
          />
          {mode === "contents" && (
            <>
              <SearchField value={query} onChange={setQuery} placeholder="Filter this folder" className="ml-1 w-[180px]" />
              <Select
                label="Show"
                value={show}
                onChange={setShow}
                options={[
                  { value: "all", label: "Folders & files" },
                  { value: "folders", label: "Folders only" },
                  { value: "files", label: "Files only" },
                ]}
                className="w-[140px]"
              />
              <Select label="Minimum size" value={minSize} onChange={setMinSize} options={MIN_SIZES} className="w-[120px]" />
              <span className="flex-1" />
              <span className="tabular text-[12px] text-fg-2">
                {filtering ? `${formatCount(rows.length)} of ${plural(totalChildren, "item")}` : plural(totalChildren, "item")}
              </span>
            </>
          )}
        </div>
        {mode === "contents" && (
          <div className="flex h-8 shrink-0 items-center gap-3 border-b border-line px-4 text-[11.5px] font-medium text-fg-3">
            <Checkbox
              checked={includedBy != null || allSelected}
              indeterminate={!includedBy && shownSelected > 0 && !allSelected}
              disabled={selectableRows.length === 0}
              onChange={(on) => select(selectableRows.map((r) => r.path), on)}
              label="Select all shown"
            />
            <span className="w-4" />
            {sortHeader("name", "Name", "flex-1")}
            {sortHeader("items", "Items", "w-[90px] justify-end")}
            {sortHeader("modified", "Modified", "w-[100px] justify-end")}
            <span className="w-[160px]" />
            {sortHeader("size", "Size", "w-[80px] justify-end")}
            <span className="w-[60px]" />
          </div>
        )}

        {mode === "contents" && includedBy && (
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-accent-soft/50 px-4 text-[12px] text-fg-2 animate-fade-in">
            <CircleCheck size={13} className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate">
              {includedBy === current
                ? "This folder is selected, so everything in it is included."
                : `Everything here is included because “${basename(includedBy)}” is selected.`}
            </span>
            <button type="button" className="shrink-0 font-medium text-accent hover:underline" onClick={() => select([includedBy], false)}>
              Deselect “{basename(includedBy)}”
            </button>
          </div>
        )}

        {mode === "largest" ? (
          <Hotspots
            summary={summary}
            onOpen={(path) => {
              setCurrent(path);
              setMode("contents");
            }}
          />
        ) : (
          <div ref={scroller} className="scroll-area min-h-0 flex-1">
            {rows.length === 0 && list && (
              <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px] text-fg-3 animate-fade-in">
                {filtering ? "Nothing here matches these filters." : "This folder is empty."}
                {filtering && (
                  <Button
                    size="sm"
                    onClick={() => {
                      setQuery("");
                      setShow("all");
                      setMinSize(0);
                    }}
                  >
                    Clear Filters
                  </Button>
                )}
              </div>
            )}
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {virtualizer.getVirtualItems().map((v) => {
                const entry = rows[v.index];
                const canSelect = selectable(entry);
                const checked = includedBy != null || selection.has(entry.path);
                const inside = checked ? 0 : (selectedInside.get(entry.path) ?? 0);
                const openable = entry.kind === "directory" && !entry.isPackage && entry.note !== "mountPoint";
                return (
                  <div
                    key={entry.path + entry.kind}
                    className={cx(
                      "group absolute inset-x-0 flex h-[44px] items-center gap-3 border-b border-line px-4 transition-colors",
                      focused === entry.path ? "bg-selected" : checked ? "bg-selected/40 hover:bg-selected/60" : "hover:bg-hover",
                      openable && "cursor-pointer",
                    )}
                    style={{ transform: `translateY(${v.start}px)` }}
                    onClick={() => (openable ? openEntry(entry) : setFocused(entry.path))}
                  >
                    <div
                      className={cx("flex min-w-0 flex-1 items-center gap-3", fresh && "animate-rise-in")}
                      style={fresh ? { animationDelay: staggerDelay(v.index, 20, 360) } : undefined}
                    >
                    <Checkbox
                      checked={checked}
                      indeterminate={inside > 0}
                      disabled={!canSelect || includedBy != null}
                      onChange={(on) => select([entry.path], on)}
                      label={`Select ${entry.name}`}
                    />
                    <FileGlyph kind={entry.fileKind} isDir={entry.kind === "directory"} className={openable ? "text-accent" : undefined} />
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className={cx("truncate text-[13px]", entry.kind === "smallFiles" || entry.kind === "remainder" ? "text-fg-2" : "text-fg")} title={entry.name}>
                        {entry.name}
                      </span>
                      <NoteBadge note={entry.note} />
                      {inside > 0 && (
                        <Badge tone="accent" title="Items selected inside this folder">
                          {inside} selected
                        </Badge>
                      )}
                      {entry.protectedReason && entry.kind !== "smallFiles" && (
                        <span title={entry.protectedReason} className="text-fg-3">
                          <Lock size={12} />
                        </span>
                      )}
                    </div>
                    <span className="tabular w-[90px] shrink-0 text-right text-[12px] text-fg-2">
                      {entry.kind === "directory" || entry.kind === "smallFiles" ? formatCount(entry.fileCount) : ""}
                    </span>
                    <span className="w-[100px] shrink-0 text-right text-[12px] text-fg-2">{entry.modified ? formatDate(entry.modified) : ""}</span>
                    <SizeMeter value={entry.size} max={maxSize} className="w-[160px] shrink-0" grow={fresh && staggerDelay(v.index, 20, 360)} />
                    <span className="tabular w-[80px] shrink-0 text-right text-[12.5px]">{formatBytes(entry.size)}</span>
                    <span className="flex w-[60px] shrink-0 justify-end">
                      {entry.kind !== "smallFiles" && entry.kind !== "remainder" && (
                        <RowActions path={entry.path} quickLook={entry.kind === "file"} className="opacity-0 transition-opacity group-hover:opacity-100" />
                      )}
                    </span>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="px-4 py-3">
              <ScanIssues issues={summary.issues} />
            </div>
          </div>
        )}
      </div>

      <SelectionBar
        count={selection.size}
        bytes={selectedBytes}
        hint="Select files or folders to move them to the Trash. Your selection stays as you move between folders."
        extra={selectedFolders > 1 ? <span className="text-fg-2"> · in {selectedFolders} folders</span> : undefined}
      >
        {selection.size > 0 && (
          <Button variant="ghost" onClick={() => setSelection(new Set())}>
            Clear
          </Button>
        )}
        <Button
          variant="primary"
          icon={Trash}
          disabled={selection.size === 0}
          onClick={() => begin({ source: "analyzer", items: [...selection].map((path) => ({ path, action: "moveToTrash" })) })}
        >
          Move to Trash…
        </Button>
      </SelectionBar>
    </>
  );
}

function NoteBadge({ note }: { note: NodeNote | null }) {
  if (!note) return null;
  switch (note) {
    case "denied":
      return (
        <Badge tone="warning" icon={Lock} title="macOS didn’t allow Kleener to read this folder, so its size is unknown.">
          No access
        </Badge>
      );
    case "partial":
      return (
        <Badge tone="warning" icon={TriangleExclamationPoint} title="Some items inside couldn’t be read; the size may be larger.">
          Partial
        </Badge>
      );
    case "mountPoint":
      return (
        <Badge icon={HardDrive} title="Another volume is mounted here. It isn’t included.">
          Volume
        </Badge>
      );
    case "excluded":
      return (
        <Badge icon={EyeOff} title="Excluded in Settings.">
          Excluded
        </Badge>
      );
  }
}

function Hotspots({ summary, onOpen }: { summary: AnalyzerSummary; onOpen: (path: string) => void }) {
  const max = summary.hotspots.reduce((m, h) => Math.max(m, h.size), 0);
  if (summary.hotspots.length === 0) {
    return <div className="py-10 text-center text-[12.5px] text-fg-3">No folders stand out in this location.</div>;
  }
  return (
    <div className="scroll-area min-h-0 flex-1">
      <div className="px-4 pb-1 pt-2.5 text-[12px] text-fg-2">Folders that hold the most space directly or across several subfolders.</div>
      <ul>
        {summary.hotspots
          .filter((h) => isWithin(h.path, summary.rootPath))
          .map((h, i) => (
            <li key={h.path} className="animate-rise-in" style={{ animationDelay: staggerDelay(i, 25, 400) }}>
              <button type="button" className="group flex h-[46px] w-full items-center gap-3 border-b border-line px-4 text-left hover:bg-hover" onClick={() => onOpen(h.path)}>
                <FileGlyph isDir className="text-accent" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">{h.name}</div>
                  <PathText path={h.path} parent className="text-[11.5px] text-fg-3" />
                </div>
                <span className="w-[110px] shrink-0 text-right text-[12px] text-fg-2">{formatCount(h.fileCount)} files</span>
                <SizeMeter value={h.size} max={max} className="w-[160px] shrink-0" grow={staggerDelay(i, 25, 400)} />
                <span className="tabular w-[80px] shrink-0 text-right text-[12.5px]">{formatBytes(h.size)}</span>
                <ChevronRight size={14} className="shrink-0 text-fg-3 transition-transform group-hover:translate-x-0.5" />
              </button>
            </li>
          ))}
      </ul>
    </div>
  );
}
