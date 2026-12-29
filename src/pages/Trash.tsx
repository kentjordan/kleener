import { useVirtualizer } from "@tanstack/react-virtual";
import { CircleCheck, HardDrive, RotateCw, Trash, TriangleExclamationPoint } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { BarList } from "../components/charts/BarList";
import { ColumnChart } from "../components/charts/ColumnChart";
import { FileGlyph, FullDiskAccessBanner, NameAndPath, PageHeader, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { ChartCard, FilterChips, InsightsPanel, type FilterChip } from "../components/Insights";
import { SelectionBar } from "../components/SelectionBar";
import { AnimatedBytes } from "../components/ui/AnimatedNumber";
import { Button, Card, Checkbox, SearchField, Select } from "../components/ui/controls";
import { Banner, EmptyState } from "../components/ui/feedback";
import { AGE_BANDS, ageBandOf, tally } from "../lib/bins";
import { cx } from "../lib/cx";
import { formatBytes, formatBytesTick, formatDate, formatRelative, plural } from "../lib/format";
import { KIND_GROUPS, kindGroupMeta, kindGroupOf } from "../lib/meta";
import { staggerDelay, useFresh } from "../lib/motion";
import { sameSet, singleChoice, toggled } from "../lib/sets";
import type { TrashItem, TrashResult } from "../lib/types";
import { useApp } from "../stores/app";
import { emptyTrashViaFinder, useCleanup } from "../stores/cleanup";
import { useTrashScan } from "../stores/scans";

type TrashSort = "size" | "name" | "recent" | "oldest";

const TRASHED_PRESETS: { value: string; label: string; bands: string[] }[] = [
  { value: "any", label: "Trashed any time", bands: [] },
  { value: "1w", label: "Over a week ago", bands: ["month", "half", "year", "two", "five", "older"] },
  { value: "1m", label: "Over a month ago", bands: ["half", "year", "two", "five", "older"] },
  { value: "6m", label: "Over 6 months ago", bands: ["year", "two", "five", "older"] },
];

export function TrashPage() {
  const scan = useTrashScan();

  // Reading the Trash is quick, so it refreshes on every visit when needed.
  useEffect(() => {
    const s = useTrashScan.getState();
    if (s.status === "idle" || s.stale) void s.start();
  }, []);

  return (
    <>
      <PageHeader
        title="Trash"
        subtitle="Items stay in the Trash, using space, until it’s emptied"
        actions={
          scan.status === "done" || scan.status === "error" ? (
            <Button icon={RotateCw} onClick={() => scan.start()}>
              Refresh
            </Button>
          ) : null
        }
      />
      {scan.status === "scanning" ? (
        <div className="scroll-area flex-1">
          <ScanProgress title="Reading the Trash" progress={scan.progress} elapsedMs={scan.elapsedMs} onCancel={() => scan.cancel()} />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <Contents result={scan.result} stale={scan.stale} onRefresh={() => scan.start()} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={Trash}
            title={scan.status === "error" ? "Couldn’t read the Trash" : "Trash"}
            description={scan.status === "error" && scan.error ? <span className="text-danger">{scan.error.message}</span> : undefined}
          >
            <Button variant="primary" onClick={() => scan.start()}>
              Read Trash
            </Button>
            <Button onClick={() => emptyTrashViaFinder()}>Empty Trash with Finder…</Button>
          </EmptyState>
        </div>
      )}
    </>
  );
}

function Contents({ result, stale, onRefresh }: { result: TrashResult; stale: boolean; onRefresh: () => void }) {
  const { selection, setSelection, toggle } = useTrashScan();
  const fullDiskAccess = useApp((s) => s.fullDiskAccess);
  const begin = useCleanup((s) => s.begin);
  const [query, setQuery] = useState("");
  const [kinds, setKinds] = useState<Set<string>>(() => new Set());
  const [ages, setAges] = useState<Set<string>>(() => new Set());
  const [sort, setSort] = useState<TrashSort>("size");
  const [emptying, setEmptying] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const entries = useMemo(() => {
    const now = Date.now();
    return result.items.map((item) => ({ item, group: kindGroupOf(item.kind, item.isDir), age: item.trashedAt ? ageBandOf(item.trashedAt, now) : null }));
  }, [result]);

  const q = query.trim().toLowerCase();
  const passes = (e: (typeof entries)[number], except?: "kind" | "age") =>
    (!q || e.item.name.toLowerCase().includes(q)) &&
    (except === "kind" || kinds.size === 0 || kinds.has(e.group)) &&
    (except === "age" || ages.size === 0 || (e.age != null && ages.has(e.age)));

  const rows = useMemo(() => {
    const out = entries.filter((e) => passes(e)).map((e) => e.item);
    return out.sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      if (sort === "recent") return (b.trashedAt ?? 0) - (a.trashedAt ?? 0);
      if (sort === "oldest") return (a.trashedAt ?? Number.MAX_SAFE_INTEGER) - (b.trashedAt ?? Number.MAX_SAFE_INTEGER);
      return b.size - a.size;
    });
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, kinds, ages, sort]);

  const charts = useMemo(() => {
    const byKind = tally(entries.filter((e) => passes(e, "kind")), (e) => e.group, (e) => e.item.size);
    const byAge = tally(entries.filter((e) => passes(e, "age")), (e) => e.age, (e) => e.item.size);
    const kindRows = [...byKind.entries()]
      .sort((a, b) => b[1].value - a[1].value)
      .map(([key, t]) => {
        const meta = kindGroupMeta(key);
        return { key, label: meta.label, icon: meta.icon, value: t.value, detail: plural(t.count, "item") };
      });
    const ageColumns = AGE_BANDS.map((b) => {
      const t = byAge.get(b.key);
      return { key: b.key, label: b.label, title: `Trashed ${b.title.toLowerCase()}`, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "item") };
    });
    return { kindRows, ageColumns };
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, kinds, ages]);

  const fresh = useFresh(`${q}|${[...kinds]}|${[...ages]}|${sort}`);
  const shownBytes = rows.reduce((s, r) => s + r.size, 0);
  const kindChoice = singleChoice(kinds);
  const agePreset = TRASHED_PRESETS.find((p) => sameSet(ages, p.bands))?.value ?? "custom";
  const clearFilters = () => {
    setKinds(new Set());
    setAges(new Set());
  };
  const chips: FilterChip[] = [
    ...[...kinds].map((k) => ({ key: `k:${k}`, label: kindGroupMeta(k).label, onRemove: () => setKinds(toggled(kinds, k)) })),
    ...[...ages].map((a) => ({
      key: `a:${a}`,
      label: `Trashed ${AGE_BANDS.find((b) => b.key === a)?.title.toLowerCase() ?? a}`,
      onRemove: () => setAges(toggled(ages, a)),
    })),
  ];
  const byPath = useMemo(() => new Map(result.items.map((i) => [i.path, i])), [result]);
  const selected = [...selection].map((p) => byPath.get(p)).filter((i): i is TrashItem => !!i);
  const selectedBytes = selected.reduce((s, i) => s + i.size, 0);
  const shownSelected = rows.filter((r) => selection.has(r.path)).length;
  const blocked = result.locations.filter((l) => !l.accessible);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 48,
    overscan: 10,
  });

  const deleteItems = (items: TrashItem[], all: boolean) =>
    begin(
      { source: "trash", items: items.map((i) => ({ path: i.path, action: "deletePermanently" })) },
      { title: all ? `Empty the Trash (${plural(items.length, "item")})?` : undefined },
    );

  const emptyAll = async () => {
    if (result.complete && result.items.length > 0) {
      void deleteItems(result.items, true);
    } else {
      setEmptying(true);
      const emptied = await emptyTrashViaFinder(result.complete ? result.totalSize : undefined);
      setEmptying(false);
      if (emptied) onRefresh();
    }
  };

  return (
    <>
      <div className="flex shrink-0 flex-col gap-3 px-6 pb-3 pt-5">
        <Card className="flex flex-wrap items-center gap-6 p-5">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-fg-2">{result.complete ? "In the Trash" : "In the Trash you can see"}</div>
            <AnimatedBytes value={result.totalSize} className="block text-[30px] font-semibold leading-tight" />
            <div className="text-[12.5px] text-fg-2">{plural(result.totalItems, "item")}</div>
          </div>
          <ul className="space-y-1 text-[12px]">
            {result.locations.map((l) => (
              <li key={l.path} className="flex items-center gap-2">
                <HardDrive size={13} className="text-fg-3" />
                <span className="font-medium">{l.volume}</span>
                <span className="text-fg-2">{l.accessible ? `${formatBytes(l.size)} · ${plural(l.itemCount, "item")}` : "Not readable"}</span>
              </li>
            ))}
          </ul>
          <Button variant="danger" size="lg" icon={Trash} loading={emptying} disabled={result.complete && result.items.length === 0} onClick={emptyAll}>
            Empty Trash…
          </Button>
        </Card>
        {stale && (
          <Banner
            tone="info"
            title="Items were moved to the Trash since this list was read"
            actions={
              <Button size="sm" onClick={onRefresh}>
                Refresh
              </Button>
            }
          />
        )}
        {blocked.length > 0 &&
          (!fullDiskAccess ? (
            <FullDiskAccessBanner context="macOS only lets apps with Full Disk Access look inside the Trash. You can still empty it with Finder." />
          ) : (
            <Banner tone="warning" icon={TriangleExclamationPoint} title="Some Trash folders couldn’t be read">
              {blocked.map((l) => `${l.volume}: ${l.error?.message ?? "not readable"}`).join(" ")}
            </Banner>
          ))}
      </div>

      {result.items.length === 0 ? (
        <div className="scroll-area min-h-0 flex-1">{result.complete && <EmptyState icon={CircleCheck} tone="success" title="The Trash is empty" />}</div>
      ) : (
        <>
          {result.items.length > 1 && (
            <InsightsPanel id="trash" className="border-t">
              <ChartCard title="By type" subtitle="Click to filter">
                <BarList dense rows={charts.kindRows.slice(0, 6)} caption="Space in the Trash, by type" selected={kinds} onToggle={(k) => setKinds(toggled(kinds, k))} />
              </ChartCard>
              <ChartCard title="By when it was trashed" subtitle="Items trashed long ago are rarely needed">
                <ColumnChart
                  data={charts.ageColumns}
                  format={formatBytes}
                  tickFormat={formatBytesTick}
                  caption="Space in the Trash, by when items were moved there"
                  selected={ages}
                  onToggle={(k) => setAges(toggled(ages, k))}
                  height={104}
                />
              </ChartCard>
            </InsightsPanel>
          )}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-6 py-2">
            <SearchField value={query} onChange={setQuery} placeholder="Filter by name" className="w-[180px]" />
            <Select
              label="Kind"
              value={kindChoice}
              onChange={(v) => v !== "multiple" && setKinds(v === "all" ? new Set() : new Set([v]))}
              options={[
                { value: "all", label: "All kinds" },
                ...[...KIND_GROUPS, kindGroupMeta("folders")]
                  .filter((g) => entries.some((e) => e.group === g.key))
                  .map((g) => ({ value: g.key, label: g.label })),
                ...(kindChoice === "multiple" ? [{ value: "multiple", label: `${kinds.size} kinds` }] : []),
              ]}
              className="w-[150px]"
            />
            <Select
              label="Trashed"
              value={agePreset}
              onChange={(v) => {
                const preset = TRASHED_PRESETS.find((p) => p.value === v);
                if (preset) setAges(new Set(preset.bands));
              }}
              options={[...TRASHED_PRESETS.map((p) => ({ value: p.value, label: p.label })), ...(agePreset === "custom" ? [{ value: "custom", label: "Chosen in chart" }] : [])]}
              className="w-[160px]"
            />
            <Select
              label="Sort"
              value={sort}
              onChange={setSort}
              options={[
                { value: "size", label: "Largest first" },
                { value: "name", label: "Name" },
                { value: "recent", label: "Recently trashed" },
                { value: "oldest", label: "Trashed longest ago" },
              ]}
              className="w-[170px]"
            />
            <span className="flex-1" />
            <span className="text-[12px] text-fg-2">
              {rows.length === result.items.length ? plural(rows.length, "item") : `${rows.length} of ${plural(result.items.length, "item")}`} · {formatBytes(shownBytes)}
            </span>
            {chips.length > 0 && <FilterChips chips={chips} onClear={clearFilters} className="w-full" />}
          </div>
          <div className="flex h-8 shrink-0 items-center gap-3 border-b border-line px-6 text-[11.5px] font-medium text-fg-3">
            <Checkbox
              checked={rows.length > 0 && shownSelected === rows.length}
              indeterminate={shownSelected > 0 && shownSelected < rows.length}
              onChange={(on) => {
                const next = new Set(selection);
                for (const r of rows) {
                  if (on) next.add(r.path);
                  else next.delete(r.path);
                }
                setSelection(next);
              }}
              label="Select all shown"
            />
            <span className="w-4" />
            <span className="flex-1">Name</span>
            <span className="w-[150px] text-right">Trashed</span>
            <span className="w-[76px] text-right">Size</span>
            <span className="w-[60px]" />
          </div>
          <div ref={scroller} className="scroll-area min-h-0 flex-1">
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {virtualizer.getVirtualItems().map((v) => {
                const item = rows[v.index];
                return (
                  <div
                    key={item.path}
                    className={cx(
                      "group absolute inset-x-0 flex h-[48px] items-center gap-3 border-b border-line px-6 transition-colors hover:bg-hover",
                      selection.has(item.path) && "bg-selected/50",
                    )}
                    style={{ transform: `translateY(${v.start}px)` }}
                    onClick={() => toggle(item.path)}
                  >
                    <div
                      className={cx("flex min-w-0 flex-1 items-center gap-3", fresh && "animate-rise-in")}
                      style={fresh ? { animationDelay: staggerDelay(v.index, 22, 400) } : undefined}
                    >
                    <Checkbox checked={selection.has(item.path)} onChange={(on) => toggle(item.path, on)} label={`Select ${item.name}`} />
                    <FileGlyph kind={item.kind} isDir={item.isDir} />
                    <NameAndPath name={item.name} path={item.path} />
                    <span className="w-[150px] shrink-0 text-right text-[12px] text-fg-2" title={item.trashedAt ? formatDate(item.trashedAt) : undefined}>
                      {item.trashedAt ? `Trashed ${formatRelative(item.trashedAt)}` : formatDate(item.modified)}
                    </span>
                    <span className="tabular w-[76px] shrink-0 text-right text-[12.5px]">{formatBytes(item.size)}</span>
                    <RowActions path={item.path} quickLook={!item.isDir} className="w-[60px] justify-end opacity-0 transition-opacity group-hover:opacity-100" />
                    </div>
                  </div>
                );
              })}
            </div>
            {rows.length === 0 && (
              <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px] text-fg-3 animate-fade-in">
                No items match these filters.
                <Button size="sm" onClick={() => { clearFilters(); setQuery(""); }}>
                  Clear Filters
                </Button>
              </div>
            )}
            <div className="px-6 py-3">
              <ScanIssues issues={result.issues} />
            </div>
          </div>
        </>
      )}
      {result.items.length > 0 && (
        <SelectionBar count={selected.length} bytes={selectedBytes} hint="Select items to delete them permanently. To restore an item, use Put Back in Finder.">
          <Button variant="danger" icon={Trash} disabled={selected.length === 0} onClick={() => deleteItems(selected, false)}>
            Delete Permanently…
          </Button>
        </SelectionBar>
      )}
    </>
  );
}
