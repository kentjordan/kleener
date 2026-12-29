import { useVirtualizer } from "@tanstack/react-virtual";
import { CircleCheck, Copy, RotateCw, ScanSearch, Trash } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { BarList } from "../components/charts/BarList";
import { ColumnChart } from "../components/charts/ColumnChart";
import { SizeMeter } from "../components/charts/StorageBar";
import { FileGlyph, ItemFlags, NameAndPath, PageHeader, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { ChartCard, FilterChips, InsightsPanel, type FilterChip } from "../components/Insights";
import { LocationPicker } from "../components/LocationPicker";
import { SelectionBar } from "../components/SelectionBar";
import { Button, Checkbox, SearchField, Select } from "../components/ui/controls";
import { Badge, EmptyState } from "../components/ui/feedback";
import { locationOf, tally } from "../lib/bins";
import { cx } from "../lib/cx";
import { formatBytes, formatBytesTick, formatCount, formatDate, formatPercent, plural } from "../lib/format";
import { KIND_GROUPS, kindGroupMeta, kindGroupOf } from "../lib/meta";
import { staggerDelay, useFresh } from "../lib/motion";
import { getHome } from "../lib/paths";
import { singleChoice, toggled } from "../lib/sets";
import type { DuplicateFile, DuplicateGroup, DuplicatesResult } from "../lib/types";
import { useApp } from "../stores/app";
import { useCleanup } from "../stores/cleanup";
import { useDuplicatesScan } from "../stores/scans";
import { toast } from "../stores/toasts";

const KB = 1000;
const MB = 1_000_000;

const MIN_SIZES = [
  { value: 10 * KB, label: "Over 10 KB" },
  { value: 100 * KB, label: "Over 100 KB" },
  { value: MB, label: "Over 1 MB" },
  { value: 10 * MB, label: "Over 10 MB" },
  { value: 100 * MB, label: "Over 100 MB" },
];

type GroupSort = "reclaimable" | "size" | "copies" | "name" | "newest" | "oldest";

/** Bands of the "copies per file" chart. */
const COPY_BANDS: { key: string; label: string; title: string; min: number; max: number }[] = [
  { key: "c2", label: "2", title: "Files with 2 copies", min: 2, max: 2 },
  { key: "c3", label: "3", title: "Files with 3 copies", min: 3, max: 3 },
  { key: "c4", label: "4", title: "Files with 4 copies", min: 4, max: 4 },
  { key: "c5", label: "5", title: "Files with 5 copies", min: 5, max: 5 },
  { key: "c6", label: "6–10", title: "Files with 6 to 10 copies", min: 6, max: 10 },
  { key: "c11", label: "11+", title: "Files with more than 10 copies", min: 11, max: Number.POSITIVE_INFINITY },
];

function copyBandOf(copies: number): string {
  return (COPY_BANDS.find((b) => copies >= b.min && copies <= b.max) ?? COPY_BANDS[COPY_BANDS.length - 1]).key;
}

interface GroupEntry {
  group: DuplicateGroup;
  keep: DuplicateFile;
  kind: string;
  copies: string;
  /** Folder of every copy, and of each copy that isn't the suggested keep. */
  folders: Set<string>;
  extras: { folder: string; size: number }[];
  modified: number;
}

type Dimension = "kind" | "folder" | "copies";

type Row = { type: "group"; group: DuplicateGroup } | { type: "file"; group: DuplicateGroup; file: DuplicateFile; last: boolean };

export function Duplicates() {
  const scan = useDuplicatesScan();
  const settings = useApp((s) => s.settings);
  const [roots, setRoots] = useState<string[]>(() => scan.args?.roots ?? settings?.scanLocations ?? []);
  const [minSize, setMinSize] = useState<number>(() => scan.args?.minSize ?? settings?.duplicateMinBytes ?? MB);
  const sizes = MIN_SIZES.some((o) => o.value === minSize) ? MIN_SIZES : [...MIN_SIZES, { value: minSize, label: `Over ${formatBytes(minSize)}` }].sort((a, b) => a.value - b.value);
  const scanning = scan.status === "scanning";
  const start = () => scan.start({ roots, minSize });

  return (
    <>
      <PageHeader
        title="Duplicates"
        subtitle="Files with identical contents, compared byte for byte"
        actions={
          scan.status === "done" ? (
            <Button icon={RotateCw} onClick={start}>
              Scan Again
            </Button>
          ) : null
        }
      />
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line px-6 py-2.5">
        <span className="text-[12px] text-fg-3">Search in</span>
        <LocationPicker roots={roots} onChange={setRoots} disabled={scanning} />
        <span className="flex-1" />
        <Select label="Minimum size" value={minSize} options={sizes} onChange={setMinSize} disabled={scanning} className="w-[140px]" />
        {scan.status !== "done" && (
          <Button variant="primary" icon={ScanSearch} onClick={start} disabled={scanning}>
            Scan
          </Button>
        )}
      </div>
      {scanning ? (
        <div className="scroll-area flex-1">
          <ScanProgress
            title="Looking for duplicates"
            progress={scan.progress}
            elapsedMs={scan.elapsedMs}
            onCancel={() => scan.cancel()}
            hint="Only files of the same size are compared, and their contents are hashed. Hashes are cached so later scans are faster."
          />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <Results result={scan.result} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={Copy}
            title={scan.status === "error" ? "The scan couldn’t finish" : scan.status === "cancelled" ? "Scan stopped" : "Find duplicate files"}
            description={
              scan.status === "error" && scan.error ? (
                <span className="text-danger">{scan.error.message}</span>
              ) : (
                "Kleener compares file contents, never just names. App bundles, libraries, hidden folders, code dependencies and Git repositories are skipped."
              )
            }
          >
            <Button variant="primary" icon={ScanSearch} onClick={start}>
              Scan
            </Button>
          </EmptyState>
        </div>
      )}
    </>
  );
}

function Results({ result }: { result: DuplicatesResult }) {
  const { selection, setSelection, toggle } = useDuplicatesScan();
  const begin = useCleanup((s) => s.begin);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<GroupSort>("reclaimable");
  const [kinds, setKinds] = useState<Set<string>>(() => new Set());
  const [folders, setFolders] = useState<Set<string>>(() => new Set());
  const [copies, setCopies] = useState<Set<string>>(() => new Set());
  const scroller = useRef<HTMLDivElement>(null);

  const { entries, folderLabels } = useMemo(() => {
    const home = getHome();
    const labels = new Map<string, string>();
    const entries: GroupEntry[] = result.groups.map((group) => {
      const keep = group.files.find((f) => f.keep) ?? group.files[0];
      const folders = new Set<string>();
      const extras: { folder: string; size: number }[] = [];
      for (const f of group.files) {
        const where = locationOf(f.path, home);
        labels.set(where.key, where.label);
        folders.add(where.key);
        if (f !== keep) extras.push({ folder: where.key, size: f.size });
      }
      const modified = Math.max(...group.files.map((f) => f.modified));
      return { group, keep, kind: kindGroupOf(keep.kind), copies: copyBandOf(group.files.length), folders, extras, modified };
    });
    return { entries, folderLabels: labels };
  }, [result]);

  const q = query.trim().toLowerCase();
  const passes = (e: GroupEntry, except?: Dimension) =>
    (!q || e.group.files.some((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q))) &&
    (except === "kind" || kinds.size === 0 || kinds.has(e.kind)) &&
    (except === "copies" || copies.size === 0 || copies.has(e.copies)) &&
    (except === "folder" || folders.size === 0 || [...folders].some((f) => e.folders.has(f)));

  const shown = useMemo(() => {
    const filtered = entries.filter((e) => passes(e));
    return filtered.sort((a, b) => {
      if (sort === "size") return b.group.size - a.group.size;
      if (sort === "copies") return b.group.files.length - a.group.files.length || b.group.reclaimable - a.group.reclaimable;
      if (sort === "name") return a.keep.name.localeCompare(b.keep.name, undefined, { numeric: true });
      if (sort === "newest") return b.modified - a.modified;
      if (sort === "oldest") return a.modified - b.modified;
      return b.group.reclaimable - a.group.reclaimable;
    });
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, kinds, folders, copies, sort]);
  const groups = useMemo(() => shown.map((e) => e.group), [shown]);
  const maxReclaimable = useMemo(() => Math.max(0, ...result.groups.map((g) => g.reclaimable)), [result]);
  const shownReclaimable = groups.reduce((s, g) => s + g.reclaimable, 0);

  const charts = useMemo(() => {
    const byKind = tally(entries.filter((e) => passes(e, "kind")), (e) => e.kind, (e) => e.group.reclaimable);
    const byCopies = tally(entries.filter((e) => passes(e, "copies")), (e) => e.copies, (e) => e.group.reclaimable);
    const byFolder = tally(
      entries.filter((e) => passes(e, "folder")).flatMap((e) => e.extras),
      (x) => x.folder,
      (x) => x.size,
    );
    const kindRows = [...byKind.entries()]
      .sort((a, b) => b[1].value - a[1].value)
      .map(([key, t]) => {
        const meta = kindGroupMeta(key);
        return { key, label: meta.label, icon: meta.icon, value: t.value, detail: plural(t.count, "file") };
      });
    const folderRows = [...byFolder.entries()]
      .sort((a, b) => b[1].value - a[1].value)
      .slice(0, 6)
      .map(([key, t]) => ({ key, label: folderLabels.get(key) ?? key, value: t.value, detail: plural(t.count, "copy", "copies") }));
    for (const key of folders) {
      if (!folderRows.some((r) => r.key === key)) {
        const t = byFolder.get(key);
        folderRows.push({ key, label: folderLabels.get(key) ?? key, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "copy", "copies") });
      }
    }
    const copyColumns = COPY_BANDS.map((b) => {
      const t = byCopies.get(b.key);
      return { key: b.key, label: b.label, title: b.title, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "file") };
    });
    return { kindRows, folderRows, copyColumns };
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, folderLabels, q, kinds, folders, copies]);

  const allFolders = useMemo(() => {
    const t = tally(entries.flatMap((e) => e.extras), (x) => x.folder, (x) => x.size);
    return [...t.entries()].sort((a, b) => b[1].value - a[1].value);
  }, [entries]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    for (const group of groups) {
      out.push({ type: "group", group });
      group.files.forEach((file, i) => out.push({ type: "file", group, file, last: i === group.files.length - 1 }));
    }
    return out;
  }, [groups]);

  const fileIndex = useMemo(() => {
    const m = new Map<string, { file: DuplicateFile; group: DuplicateGroup }>();
    for (const group of result.groups) for (const file of group.files) m.set(file.path, { file, group });
    return m;
  }, [result]);

  const selected = [...selection].map((p) => fileIndex.get(p)).filter((x): x is { file: DuplicateFile; group: DuplicateGroup } => !!x);
  const selectedBytes = selected.reduce((s, x) => s + x.file.size, 0);
  const fresh = useFresh(`${q}|${[...kinds]}|${[...folders]}|${[...copies]}|${sort}`);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => (rows[i].type === "group" ? 50 : 46),
    overscan: 12,
  });

  const toggleFile = (group: DuplicateGroup, file: DuplicateFile, on?: boolean) => {
    const want = on ?? !selection.has(file.path);
    if (want) {
      const remaining = group.files.filter((f) => f.path !== file.path && !selection.has(f.path));
      if (remaining.length === 0) {
        toast.warning("Keep at least one copy", "Every other copy of this file is already selected.");
        return;
      }
    }
    toggle(file.path, want);
  };

  /**
   * In the groups shown, select every copy except the suggested keep (which
   * is deselected, so one copy always stays). Other groups keep their choice.
   */
  const autoSelect = () => {
    const next = new Set(selection);
    for (const g of groups) {
      const keepPath = (g.files.find((f) => f.keep) ?? g.files[0]).path;
      for (const f of g.files) {
        if (f.path !== keepPath && !f.protectedReason) next.add(f.path);
        else next.delete(f.path);
      }
    }
    setSelection(next);
  };

  const clearFilters = () => {
    setKinds(new Set());
    setFolders(new Set());
    setCopies(new Set());
  };

  const chips: FilterChip[] = [
    ...[...kinds].map((k) => ({ key: `k:${k}`, label: kindGroupMeta(k).label, onRemove: () => setKinds(toggled(kinds, k)) })),
    ...[...folders].map((f) => ({ key: `f:${f}`, label: `Copies in ${folderLabels.get(f) ?? f}`, onRemove: () => setFolders(toggled(folders, f)) })),
    ...[...copies].map((c) => ({ key: `c:${c}`, label: COPY_BANDS.find((b) => b.key === c)?.title ?? c, onRemove: () => setCopies(toggled(copies, c)) })),
  ];
  const kindChoice = singleChoice(kinds);
  const folderChoice = singleChoice(folders);

  if (result.groups.length === 0) {
    return (
      <div className="scroll-area flex-1">
        <EmptyState
          icon={CircleCheck}
          tone="success"
          title="No duplicates found"
          description={`Kleener compared ${formatCount(result.filesCompared)} files over ${formatBytes(result.minSize)}.`}
        />
        <div className="mx-auto max-w-[720px] px-6">
          <ScanIssues issues={result.issues} />
        </div>
      </div>
    );
  }

  const extraBytes = result.totalReclaimable;
  const topKind = charts.kindRows[0];

  return (
    <>
      <InsightsPanel
        id="duplicates"
        summary={topKind ? `${formatPercent(topKind.value, extraBytes)} of the extra space is ${topKind.label.toLowerCase()}` : undefined}
      >
        <ChartCard title="Extra copies by type" subtitle="Space recovered by keeping one copy">
          <BarList dense rows={charts.kindRows} caption="Space in extra copies, by file type" selected={kinds} onToggle={(k) => setKinds(toggled(kinds, k))} />
        </ChartCard>
        <ChartCard title="Where the extra copies are" subtitle="Copies other than the suggested keep">
          <BarList dense rows={charts.folderRows} caption="Space in extra copies, by folder" selected={folders} onToggle={(k) => setFolders(toggled(folders, k))} />
        </ChartCard>
        <ChartCard title="Copies per file" subtitle="Space to recover, by number of copies">
          <ColumnChart
            data={charts.copyColumns}
            format={formatBytes}
            tickFormat={formatBytesTick}
            caption="Space in extra copies, by how many copies each file has"
            selected={copies}
            onToggle={(k) => setCopies(toggled(copies, k))}
          />
        </ChartCard>
      </InsightsPanel>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-6 py-2">
        <SearchField value={query} onChange={setQuery} placeholder="Filter by name or folder" className="w-[200px]" />
        <Select
          label="Kind"
          value={kindChoice}
          onChange={(v) => v !== "multiple" && setKinds(v === "all" ? new Set() : new Set([v]))}
          options={[
            { value: "all", label: "All kinds" },
            ...KIND_GROUPS.filter((g) => entries.some((e) => e.kind === g.key)).map((g) => ({ value: g.key, label: g.label })),
            ...(kindChoice === "multiple" ? [{ value: "multiple", label: `${kinds.size} kinds` }] : []),
          ]}
          className="w-[150px]"
        />
        <Select
          label="Folder"
          value={folderChoice}
          onChange={(v) => v !== "multiple" && setFolders(v === "all" ? new Set() : new Set([v]))}
          options={[
            { value: "all", label: "All folders" },
            ...allFolders.map(([key, t]) => ({ value: key, label: `${folderLabels.get(key) ?? key} (${formatBytes(t.value)})` })),
            ...(folderChoice === "multiple" ? [{ value: "multiple", label: `${folders.size} folders` }] : []),
          ]}
          className="w-[170px]"
        />
        <Select
          label="Sort groups"
          value={sort}
          onChange={setSort}
          options={[
            { value: "reclaimable", label: "Most space to recover" },
            { value: "size", label: "Largest files" },
            { value: "copies", label: "Most copies" },
            { value: "newest", label: "Recently modified" },
            { value: "oldest", label: "Least recently modified" },
            { value: "name", label: "Name" },
          ]}
          className="w-[190px]"
        />
        <Button onClick={autoSelect} title="Select every copy except the one Kleener suggests keeping, in the groups shown">
          Select Extra Copies
        </Button>
        <Button variant="ghost" disabled={selection.size === 0} onClick={() => setSelection(new Set())}>
          Deselect All
        </Button>
        <span className="flex-1" />
        <span className="text-[12px] text-fg-2">
          {groups.length === result.groups.length
            ? `${plural(result.groups.length, "group")} · ${formatBytes(result.totalReclaimable)} in extra copies`
            : `${formatCount(groups.length)} of ${plural(result.groups.length, "group")} · ${formatBytes(shownReclaimable)}`}
          {result.truncated && " · largest groups listed"}
        </span>
        {chips.length > 0 && <FilterChips chips={chips} onClear={clearFilters} className="w-full" />}
      </div>
      <div ref={scroller} className="scroll-area min-h-0 flex-1">
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualizer.getVirtualItems().map((v) => {
            const row = rows[v.index];
            const style = { transform: `translateY(${v.start}px)`, height: v.size };
            if (row.type === "group") {
              const g = row.group;
              const keep = g.files.find((f) => f.keep) ?? g.files[0];
              return (
                <div key={`g${g.id}`} className="absolute inset-x-0 border-b border-line bg-bg/80 px-6 pt-1.5" style={style}>
                  <div
                    className={cx("flex h-full items-center gap-3", fresh && "animate-rise-in")}
                    style={fresh ? { animationDelay: staggerDelay(v.index, 18, 400) } : undefined}
                  >
                    <FileGlyph kind={keep.kind} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold">{keep.name}</div>
                      <div className="truncate text-[11.5px] text-fg-2">
                        {g.files.length} copies · {formatBytes(g.size)} each · {g.keepReason}
                      </div>
                    </div>
                    <SizeMeter value={g.reclaimable} max={maxReclaimable} className="w-[72px] shrink-0" />
                    <span className="w-[150px] shrink-0 text-right text-[12px] text-fg-2">
                      <span className="tabular font-semibold text-fg">{formatBytes(g.reclaimable)}</span> recoverable
                    </span>
                  </div>
                </div>
              );
            }
            const { file, group } = row;
            return (
              <div
                key={file.path}
                className={cx(
                  "group absolute inset-x-0 flex items-center gap-3 px-6 pl-9 transition-colors hover:bg-hover",
                  row.last ? "border-b border-line-strong" : "border-b border-line",
                  selection.has(file.path) && "bg-selected/60",
                  fresh && "animate-fade-in",
                )}
                style={style}
                onClick={() => !file.protectedReason && toggleFile(group, file)}
              >
                <Checkbox checked={selection.has(file.path)} disabled={!!file.protectedReason} onChange={(on) => toggleFile(group, file, on)} label={`Select ${file.name}`} />
                <NameAndPath
                  name={file.name}
                  path={file.path}
                  extra={
                    <>
                      {file.keep && (
                        <Badge tone="accent" title={group.keepReason}>
                          Suggested to keep
                        </Badge>
                      )}
                      <ItemFlags cloud={file.cloud} protectedReason={file.protectedReason} warning={file.warning} />
                    </>
                  }
                />
                <span className="w-[96px] shrink-0 text-right text-[12px] text-fg-2">{formatDate(file.modified)}</span>
                <span className="tabular w-[76px] shrink-0 text-right text-[12.5px]">{formatBytes(file.size)}</span>
                <RowActions path={file.path} className="w-[60px] justify-end opacity-0 transition-opacity group-hover:opacity-100" />
              </div>
            );
          })}
        </div>
        {groups.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px] text-fg-3 animate-fade-in">
            No groups match these filters.
            <Button size="sm" onClick={() => { clearFilters(); setQuery(""); }}>
              Clear Filters
            </Button>
          </div>
        )}
        <div className="px-6 py-3">
          <ScanIssues issues={result.issues} />
        </div>
      </div>
      <SelectionBar count={selected.length} bytes={selectedBytes} hint="Select the copies you don’t need. One copy of each file is always kept.">
        <Button
          variant="primary"
          icon={Trash}
          disabled={selected.length === 0}
          onClick={() => begin({ source: "duplicates", items: selected.map((x) => ({ path: x.file.path, action: "moveToTrash" })) })}
        >
          Move to Trash…
        </Button>
      </SelectionBar>
    </>
  );
}
