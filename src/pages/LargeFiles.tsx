import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, CircleCheck, FileStack, RotateCw, ScanSearch, Trash } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { BarList } from "../components/charts/BarList";
import { ColumnChart } from "../components/charts/ColumnChart";
import { FileInspector } from "../components/FileInspector";
import { ChartCard, FilterChips, InsightsPanel, type FilterChip } from "../components/Insights";
import { FileGlyph, ItemFlags, NameAndPath, PageHeader, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { LocationPicker } from "../components/LocationPicker";
import { SelectionBar } from "../components/SelectionBar";
import { Button, Checkbox, SearchField, Select } from "../components/ui/controls";
import { EmptyState } from "../components/ui/feedback";
import { AGE_BANDS, ageBandOf, locationOf, tally } from "../lib/bins";
import { cx } from "../lib/cx";
import { formatBytes, formatBytesTick, formatCount, formatDate, formatPercent, plural } from "../lib/format";
import { KIND_GROUPS, kindGroupMeta, kindGroupOf, kindLabel } from "../lib/meta";
import { staggerDelay, useFresh } from "../lib/motion";
import { getHome } from "../lib/paths";
import { sameSet, singleChoice, toggled } from "../lib/sets";
import type { FileItem, LargeFilesResult } from "../lib/types";
import { useApp } from "../stores/app";
import { useCleanup } from "../stores/cleanup";
import { useLargeFilesScan } from "../stores/scans";

const MB = 1_000_000;
const GB = 1_000_000_000;

const MIN_SIZE_OPTIONS = [10 * MB, 50 * MB, 100 * MB, 250 * MB, 500 * MB, GB, 5 * GB].map((v) => ({ value: v, label: `Over ${formatBytes(v)}` }));

/** Quick presets for the age filter; they select bands of the age chart. */
const AGE_PRESETS: { value: string; label: string; bands: string[] }[] = [
  { value: "any", label: "Any date", bands: [] },
  { value: "1m", label: "Older than a month", bands: ["half", "year", "two", "five", "older"] },
  { value: "6m", label: "Older than 6 months", bands: ["year", "two", "five", "older"] },
  { value: "1y", label: "Older than a year", bands: ["two", "five", "older"] },
  { value: "2y", label: "Older than 2 years", bands: ["five", "older"] },
];

type SortKey = "size" | "name" | "modified" | "kind";

function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : "";
}

export function LargeFiles() {
  const scan = useLargeFilesScan();
  const settings = useApp((s) => s.settings);
  const [roots, setRoots] = useState<string[]>(() => scan.args?.roots ?? settings?.scanLocations ?? []);
  const [minSize, setMinSize] = useState<number>(() => scan.args?.minSize ?? settings?.largeFileMinBytes ?? 100 * MB);
  const sizeOptions = MIN_SIZE_OPTIONS.some((o) => o.value === minSize) ? MIN_SIZE_OPTIONS : [...MIN_SIZE_OPTIONS, { value: minSize, label: `Over ${formatBytes(minSize)}` }].sort((a, b) => a.value - b.value);
  const start = () => scan.start({ roots, minSize });
  const scanning = scan.status === "scanning";

  return (
    <>
      <PageHeader
        title="Large Files"
        subtitle="Find the biggest files and decide what to keep"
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
        <Select label="Minimum size" value={minSize} options={sizeOptions} onChange={setMinSize} disabled={scanning} className="w-[150px]" />
        {scan.status !== "done" && (
          <Button variant="primary" icon={ScanSearch} onClick={start} disabled={scanning}>
            Scan
          </Button>
        )}
      </div>
      {scanning ? (
        <div className="scroll-area flex-1">
          <ScanProgress title="Looking for large files" progress={scan.progress} elapsedMs={scan.elapsedMs} onCancel={() => scan.cancel()} />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <Results result={scan.result} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={FileStack}
            title={scan.status === "error" ? "The scan couldn’t finish" : scan.status === "cancelled" ? "Scan stopped" : "Find large files"}
            description={
              scan.status === "error" && scan.error ? (
                <span className="text-danger">{scan.error.message}</span>
              ) : (
                "Choose where to look and how big a file must be, then scan. Files inside apps and system folders are never suggested."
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

interface Entry {
  item: FileItem;
  group: string;
  folder: string;
  age: string;
  ext: string;
}

type Dimension = "kind" | "folder" | "age";

function Results({ result }: { result: LargeFilesResult }) {
  const { selection, setSelection, toggle } = useLargeFilesScan();
  const begin = useCleanup((s) => s.begin);
  const [query, setQuery] = useState("");
  const [kinds, setKinds] = useState<Set<string>>(() => new Set());
  const [folders, setFolders] = useState<Set<string>>(() => new Set());
  const [ages, setAges] = useState<Set<string>>(() => new Set());
  const [ext, setExt] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "size", desc: true });
  const [inspected, setInspected] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // Classify every file once per result.
  const { entries, folderLabels } = useMemo(() => {
    const home = getHome();
    const now = Date.now();
    const labels = new Map<string, string>();
    const entries: Entry[] = result.items.map((item) => {
      const where = locationOf(item.path, home);
      labels.set(where.key, where.label);
      return { item, group: kindGroupOf(item.kind, item.isDir), folder: where.key, age: ageBandOf(item.modified, now), ext: extensionOf(item.name) };
    });
    return { entries, folderLabels: labels };
  }, [result]);

  const extensions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of entries) if (e.ext) counts.set(e.ext, (counts.get(e.ext) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
  }, [entries]);

  const q = query.trim().toLowerCase();
  // Each chart shows the files that pass every filter except its own, so the
  // other choices stay visible.
  const passes = (e: Entry, except?: Dimension) =>
    (!q || e.item.name.toLowerCase().includes(q) || e.item.path.toLowerCase().includes(q)) &&
    (!ext || e.ext === ext) &&
    (except === "kind" || kinds.size === 0 || kinds.has(e.group)) &&
    (except === "folder" || folders.size === 0 || folders.has(e.folder)) &&
    (except === "age" || ages.size === 0 || ages.has(e.age));

  const rows = useMemo(() => {
    const filtered = entries.filter((e) => passes(e)).map((e) => e.item);
    const dir = sort.desc ? -1 : 1;
    return filtered.sort((a, b) => {
      if (sort.key === "name") return dir * a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      if (sort.key === "modified") return dir * (a.modified - b.modified);
      if (sort.key === "kind") return dir * kindLabel(a.kind, a.isDir).localeCompare(kindLabel(b.kind, b.isDir)) || b.size - a.size;
      return dir * (a.size - b.size);
    });
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, ext, kinds, folders, ages, sort]);

  const charts = useMemo(() => {
    const byKind = tally(entries.filter((e) => passes(e, "kind")), (e) => e.group, (e) => e.item.size);
    const byFolder = tally(entries.filter((e) => passes(e, "folder")), (e) => e.folder, (e) => e.item.size);
    const byAge = tally(entries.filter((e) => passes(e, "age")), (e) => e.age, (e) => e.item.size);
    const kindRows = [...byKind.entries()]
      .sort((a, b) => b[1].value - a[1].value)
      .map(([key, t]) => {
        const meta = kindGroupMeta(key);
        return { key, label: meta.label, icon: meta.icon, value: t.value, detail: plural(t.count, "file") };
      });
    const folderRows = [...byFolder.entries()]
      .sort((a, b) => b[1].value - a[1].value)
      .slice(0, 6)
      .map(([key, t]) => ({ key, label: folderLabels.get(key) ?? key, value: t.value, detail: plural(t.count, "file") }));
    // Keep chosen folders visible even when they fall out of the top six.
    for (const key of folders) {
      if (!folderRows.some((r) => r.key === key)) {
        const t = byFolder.get(key);
        folderRows.push({ key, label: folderLabels.get(key) ?? key, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "file") });
      }
    }
    const ageColumns = AGE_BANDS.map((band) => {
      const t = byAge.get(band.key);
      return { key: band.key, label: band.label, title: `Modified ${band.title.toLowerCase()}`, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "file") };
    });
    return { kindRows, folderRows, ageColumns };
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, folderLabels, q, ext, kinds, folders, ages]);

  const allFolders = useMemo(() => {
    const t = tally(entries, (e) => e.folder, (e) => e.item.size);
    return [...t.entries()].sort((a, b) => b[1].value - a[1].value);
  }, [entries]);

  const byPath = useMemo(() => new Map(result.items.map((i) => [i.path, i])), [result]);
  const selected = [...selection].map((p) => byPath.get(p)).filter((i): i is FileItem => !!i);
  const selectedBytes = selected.reduce((s, i) => s + i.size, 0);
  const selectableRows = rows.filter((r) => !r.protectedReason);
  const shownSelected = selectableRows.filter((r) => selection.has(r.path)).length;
  const shownBytes = rows.reduce((s, r) => s + r.size, 0);
  const filterKey = `${q}|${ext}|${[...kinds]}|${[...folders]}|${[...ages]}|${sort.key}${sort.desc}`;
  const fresh = useFresh(filterKey);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 48,
    overscan: 10,
  });

  const clearFilters = () => {
    setKinds(new Set());
    setFolders(new Set());
    setAges(new Set());
    setExt("");
  };

  const chips: FilterChip[] = [
    ...[...kinds].map((k) => ({ key: `k:${k}`, label: kindGroupMeta(k).label, onRemove: () => setKinds(toggled(kinds, k)) })),
    ...[...folders].map((f) => ({ key: `f:${f}`, label: `In ${folderLabels.get(f) ?? f}`, onRemove: () => setFolders(toggled(folders, f)) })),
    ...[...ages].map((a) => ({
      key: `a:${a}`,
      label: `Modified ${AGE_BANDS.find((b) => b.key === a)?.title.toLowerCase() ?? a}`,
      onRemove: () => setAges(toggled(ages, a)),
    })),
    ...(ext ? [{ key: "ext", label: `.${ext}`, onRemove: () => setExt("") }] : []),
  ];

  const agePreset = AGE_PRESETS.find((p) => sameSet(ages, p.bands))?.value ?? "custom";
  const kindChoice = singleChoice(kinds);
  const folderChoice = singleChoice(folders);

  const header = (key: SortKey, label: string, className: string) => (
    <button
      type="button"
      onClick={() => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key === "size" || key === "modified" }))}
      className={cx("inline-flex items-center gap-1 hover:text-fg", sort.key === key && "text-fg", className)}
    >
      {label}
      {sort.key === key && (sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
    </button>
  );

  if (result.items.length === 0) {
    return (
      <div className="scroll-area flex-1">
        <EmptyState
          icon={CircleCheck}
          tone="success"
          title={`No files over ${formatBytes(result.minSize)}`}
          description={`Kleener checked ${formatCount(result.scannedFiles)} files. Try a smaller minimum size or other folders.`}
        />
        <div className="mx-auto max-w-[720px] px-6">
          <ScanIssues issues={result.issues} />
        </div>
      </div>
    );
  }

  const topKind = charts.kindRows[0];

  return (
    <>
      <InsightsPanel
        id="large"
        summary={
          topKind && shownBytes > 0
            ? `${formatPercent(topKind.value, charts.kindRows.reduce((s, r) => s + r.value, 0))} of this space is ${topKind.label.toLowerCase()}`
            : undefined
        }
      >
        <ChartCard title="By type" subtitle="Click to filter">
          <BarList dense rows={charts.kindRows} caption="Space used by large files of each type" selected={kinds} onToggle={(k) => setKinds(toggled(kinds, k))} />
        </ChartCard>
        <ChartCard title="By folder" subtitle="Where these files are">
          <BarList dense rows={charts.folderRows} caption="Space used by large files in each folder" selected={folders} onToggle={(k) => setFolders(toggled(folders, k))} />
        </ChartCard>
        <ChartCard title="By last modified" subtitle="Older files are often safe to archive">
          <ColumnChart
            data={charts.ageColumns}
            format={formatBytes}
            tickFormat={formatBytesTick}
            caption="Space used by large files, by when they were last modified"
            selected={ages}
            onToggle={(k) => setAges(toggled(ages, k))}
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
            ...KIND_GROUPS.filter((g) => entries.some((e) => e.group === g.key)).map((g) => ({ value: g.key, label: g.label })),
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
          label="Last modified"
          value={agePreset}
          onChange={(v) => {
            const preset = AGE_PRESETS.find((p) => p.value === v);
            if (preset) setAges(new Set(preset.bands));
          }}
          options={[...AGE_PRESETS.map((p) => ({ value: p.value, label: p.label })), ...(agePreset === "custom" ? [{ value: "custom", label: "Chosen in chart" }] : [])]}
          className="w-[170px]"
        />
        <Select
          label="Extension"
          value={ext}
          onChange={setExt}
          options={[{ value: "", label: "Any extension" }, ...extensions.map(([e, n]) => ({ value: e, label: `.${e} (${n})` }))]}
          className="w-[140px]"
        />
        <span className="flex-1" />
        <span className="text-[12px] text-fg-2">
          {rows.length === result.items.length
            ? `${plural(result.qualifying, "file")} · ${formatBytes(result.qualifyingBytes)}`
            : `${formatCount(rows.length)} of ${formatCount(result.items.length)} · ${formatBytes(shownBytes)}`}
          {result.truncated && ` · largest ${formatCount(result.items.length)} listed`}
        </span>
        {chips.length > 0 && <FilterChips chips={chips} onClear={clearFilters} className="w-full" />}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-8 shrink-0 items-center gap-3 border-b border-line px-6 text-[11.5px] font-medium text-fg-3">
            <Checkbox
              checked={selectableRows.length > 0 && shownSelected === selectableRows.length}
              indeterminate={shownSelected > 0 && shownSelected < selectableRows.length}
              disabled={selectableRows.length === 0}
              onChange={(on) => {
                const next = new Set(selection);
                for (const r of selectableRows) {
                  if (on) next.add(r.path);
                  else next.delete(r.path);
                }
                setSelection(next);
              }}
              label="Select all shown"
            />
            <span className="w-4" />
            {header("name", "Name", "flex-1")}
            {header("kind", "Kind", "w-[110px]")}
            {header("modified", "Modified", "w-[96px] justify-end")}
            {header("size", "Size", "w-[80px] justify-end")}
            <span className="w-[60px]" />
          </div>
          <div ref={scroller} className="scroll-area min-h-0 flex-1">
            {rows.length === 0 && (
              <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px] text-fg-3 animate-fade-in">
                No files match these filters.
                <Button size="sm" onClick={() => { clearFilters(); setQuery(""); }}>
                  Clear Filters
                </Button>
              </div>
            )}
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {virtualizer.getVirtualItems().map((v) => {
                const item = rows[v.index];
                return (
                  <div
                    key={item.path}
                    className={cx(
                      "group absolute inset-x-0 flex h-[48px] items-center gap-3 border-b border-line px-6 transition-colors",
                      inspected === item.path ? "bg-selected" : "hover:bg-hover",
                    )}
                    style={{ transform: `translateY(${v.start}px)` }}
                    onClick={() => setInspected(item.path)}
                    onDoubleClick={() => toggle(item.path)}
                  >
                    <div
                      className={cx("flex min-w-0 flex-1 items-center gap-3", fresh && "animate-rise-in")}
                      style={fresh ? { animationDelay: staggerDelay(v.index, 22, 400) } : undefined}
                    >
                      <Checkbox checked={selection.has(item.path)} disabled={!!item.protectedReason} onChange={(on) => toggle(item.path, on)} label={`Select ${item.name}`} />
                      <FileGlyph kind={item.kind} isDir={item.isDir} />
                      <NameAndPath name={item.name} path={item.path} extra={<ItemFlags cloud={item.cloud} protectedReason={item.protectedReason} warning={item.warning} />} />
                      <span className="w-[110px] shrink-0 truncate text-[12px] text-fg-2">{kindLabel(item.kind, item.isDir)}</span>
                      <span className="w-[96px] shrink-0 text-right text-[12px] text-fg-2">{formatDate(item.modified)}</span>
                      <span className="tabular w-[80px] shrink-0 text-right text-[12.5px]">{formatBytes(item.size)}</span>
                      <RowActions path={item.path} quickLook={!item.isDir} className="w-[60px] justify-end opacity-0 transition-opacity group-hover:opacity-100" />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="px-6 py-3">
              <ScanIssues issues={result.issues} />
            </div>
          </div>
        </div>
        {inspected && <FileInspector path={inspected} onClose={() => setInspected(null)} />}
      </div>
      <SelectionBar count={selected.length} bytes={selectedBytes} hint="Select files to move them to the Trash. Click a file to see its details, or a chart bar to filter.">
        <Button
          variant="primary"
          icon={Trash}
          disabled={selected.length === 0}
          onClick={() => begin({ source: "largeFiles", items: selected.map((i) => ({ path: i.path, action: "moveToTrash" })) })}
        >
          Move to Trash…
        </Button>
      </SelectionBar>
    </>
  );
}
