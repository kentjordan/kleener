import { CircleCheck, Code, Database, Globe, Hourglass, PackageOpen, Puzzle, RotateCw, ScanSearch, ScrollText, ShieldCheck, Sparkles, Trash, TriangleExclamationPoint, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { AppIcon } from "../components/AppIcon";
import { BarList } from "../components/charts/BarList";
import { ColumnChart } from "../components/charts/ColumnChart";
import { StorageBar } from "../components/charts/StorageBar";
import { FullDiskAccessBanner, PageHeader, PathText, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { ChartCard, FilterChips, InsightsPanel, type FilterChip } from "../components/Insights";
import { SelectionBar } from "../components/SelectionBar";
import { AnimatedBytes } from "../components/ui/AnimatedNumber";
import { Button, Checkbox, SearchField, SegmentedControl, Select } from "../components/ui/controls";
import { Badge, EmptyState } from "../components/ui/feedback";
import { AGE_BANDS, ageBandOf, tally } from "../lib/bins";
import { cx } from "../lib/cx";
import { formatBytes, formatBytesTick, formatRelative, plural } from "../lib/format";
import { JUNK_COLOR, JUNK_ORDER } from "../lib/meta";
import { staggerDelay, useFresh } from "../lib/motion";
import { toggled } from "../lib/sets";
import type { JunkCategory, JunkCategorySummary, JunkItem, JunkResult } from "../lib/types";
import { useCleanup } from "../stores/cleanup";
import { junkSelectable, useJunkScan } from "../stores/scans";

const CATEGORY_ICON: Record<JunkCategory, LucideIcon> = {
  appCaches: Database,
  browserCaches: Globe,
  developerCaches: Code,
  logs: ScrollText,
  tempFiles: Hourglass,
  installers: PackageOpen,
  appLeftovers: Puzzle,
};

type SafetyFilter = "all" | "safe" | "review";
type StatusFilter = "all" | "idle" | "inUse";
type JunkSort = "size" | "name" | "recent" | "oldest";

function groupOf(item: JunkItem): string {
  return item.group ?? item.appName ?? item.name;
}

export function Junk() {
  const scan = useJunkScan();
  return (
    <>
      <PageHeader
        title="Junk Cleaner"
        subtitle="Caches, logs, temporary files, installers and app leftovers"
        actions={
          scan.status === "done" ? (
            <Button icon={RotateCw} onClick={() => scan.start()}>
              Scan Again
            </Button>
          ) : null
        }
      />
      {scan.status === "scanning" ? (
        <div className="scroll-area flex-1">
          <ScanProgress title="Looking for junk" progress={scan.progress} elapsedMs={scan.elapsedMs} onCancel={() => scan.cancel()} />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <Results result={scan.result} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={Sparkles}
            title={scan.status === "error" ? "The scan couldn’t finish" : scan.status === "cancelled" ? "Scan stopped" : "Clean up junk files"}
            description={
              scan.status === "error" && scan.error ? (
                <span className="text-danger">{scan.error.message}</span>
              ) : (
                "Kleener looks only in locations whose purpose it can identify: caches apps rebuild automatically, old logs, temporary files no app is using, installers you’ve already used and files left behind by deleted apps."
              )
            }
          >
            <Button variant="primary" icon={ScanSearch} onClick={() => scan.start()}>
              Scan for Junk
            </Button>
          </EmptyState>
        </div>
      )}
    </>
  );
}

function Results({ result }: { result: JunkResult }) {
  const { selection, setSelection, selectPaths, toggle } = useJunkScan();
  const begin = useCleanup((s) => s.begin);
  const categories = useMemo(
    () => JUNK_ORDER.map((c) => result.categories.find((x) => x.category === c)).filter((c): c is JunkCategorySummary => !!c && c.count > 0),
    [result],
  );
  const [active, setActive] = useState<JunkCategory | null>(categories[0]?.category ?? null);
  const [query, setQuery] = useState("");
  const [safety, setSafety] = useState<SafetyFilter>("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [apps, setApps] = useState<Set<string>>(() => new Set());
  const [ages, setAges] = useState<Set<string>>(() => new Set());
  const [sort, setSort] = useState<JunkSort>("size");
  const current = categories.find((c) => c.category === active) ?? categories[0];

  const byPath = useMemo(() => new Map(result.items.map((i) => [i.path, i])), [result]);
  const selected = [...selection].map((p) => byPath.get(p)).filter((i): i is JunkItem => !!i);
  const selectedBytes = selected.reduce((s, i) => s + i.size, 0);

  const segments = useMemo(
    () => categories.map((c) => ({ key: c.category, label: c.title, color: JUNK_COLOR[c.category], bytes: c.size })),
    [categories],
  );

  const inCategory = useMemo(() => {
    const now = Date.now();
    return result.items
      .filter((i) => i.category === current?.category)
      .map((item) => ({ item, app: groupOf(item), age: item.lastModified > 0 ? ageBandOf(item.lastModified, now) : null }));
  }, [result, current]);

  const q = query.trim().toLowerCase();
  const passes = (e: (typeof inCategory)[number], except?: "app" | "age") =>
    (!q || e.item.name.toLowerCase().includes(q) || e.item.path.toLowerCase().includes(q) || (e.item.appName ?? "").toLowerCase().includes(q)) &&
    (safety === "all" || e.item.safety === safety) &&
    (status === "all" || (status === "inUse") === !!e.item.inUse) &&
    (except === "app" || apps.size === 0 || apps.has(e.app)) &&
    (except === "age" || ages.size === 0 || (e.age != null && ages.has(e.age)));

  const items = useMemo(() => {
    const out = inCategory.filter((e) => passes(e)).map((e) => e.item);
    return out.sort((a, b) => {
      if (sort === "name") return (a.appName ?? a.name).localeCompare(b.appName ?? b.name, undefined, { numeric: true });
      if (sort === "recent") return b.lastModified - a.lastModified;
      if (sort === "oldest") return a.lastModified - b.lastModified;
      return b.size - a.size;
    });
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCategory, q, safety, status, apps, ages, sort]);

  const charts = useMemo(() => {
    const byApp = tally(inCategory.filter((e) => passes(e, "app")), (e) => e.app, (e) => e.item.size);
    const byAge = tally(inCategory.filter((e) => passes(e, "age")), (e) => e.age, (e) => e.item.size);
    // The app each source belongs to, for its icon.
    const appPaths = new Map<string, string>();
    for (const e of inCategory) if (e.item.appPath && !appPaths.has(e.app)) appPaths.set(e.app, e.item.appPath);
    const glyph = current ? CATEGORY_ICON[current.category] : undefined;
    const row = (key: string, value: number, count: number) => ({
      key,
      label: key,
      value,
      detail: plural(count, "item"),
      media: <AppIcon path={appPaths.get(key)} size={20} fallback={glyph} />,
    });
    const appRows = [...byApp.entries()]
      .sort((a, b) => b[1].value - a[1].value)
      .slice(0, 5)
      .map(([key, t]) => row(key, t.value, t.count));
    for (const key of apps) {
      if (!appRows.some((r) => r.key === key)) {
        const t = byApp.get(key);
        appRows.push(row(key, t?.value ?? 0, t?.count ?? 0));
      }
    }
    const ageColumns = AGE_BANDS.map((b) => {
      const t = byAge.get(b.key);
      return { key: b.key, label: b.label, title: `Changed ${b.title.toLowerCase()}`, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "item") };
    });
    return { appRows, ageColumns };
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCategory, q, safety, status, apps, ages, current]);

  const fresh = useFresh(`${current?.category}|${q}|${safety}|${status}|${[...apps]}|${[...ages]}|${sort}`);
  const shownBytes = items.reduce((s, i) => s + i.size, 0);

  const switchCategory = (category: JunkCategory) => {
    setActive(category);
    setApps(new Set());
    setAges(new Set());
  };

  const clearFilters = () => {
    setApps(new Set());
    setAges(new Set());
    setSafety("all");
    setStatus("all");
  };

  const chips: FilterChip[] = [
    ...[...apps].map((a) => ({ key: `a:${a}`, label: a, onRemove: () => setApps(toggled(apps, a)) })),
    ...[...ages].map((a) => ({
      key: `g:${a}`,
      label: `Changed ${AGE_BANDS.find((b) => b.key === a)?.title.toLowerCase() ?? a}`,
      onRemove: () => setAges(toggled(ages, a)),
    })),
  ];

  if (categories.length === 0) {
    return (
      <div className="scroll-area flex-1">
        <EmptyState icon={CircleCheck} tone="success" title="No junk found" description="There’s nothing Kleener can safely suggest removing right now." />
        <div className="mx-auto max-w-[720px] space-y-3 px-6">
          {!result.fullDiskAccess && <FullDiskAccessBanner context="App containers can only be checked with Full Disk Access." />}
          <ScanIssues issues={result.issues} />
        </div>
      </div>
    );
  }

  const clean = () =>
    begin(
      { source: "junk", items: selected.map((i) => ({ path: i.path, action: "moveToTrash" })) },
      {
        groups: categories.map((c) => ({
          title: c.title,
          match: (path: string) => byPath.get(path)?.category === c.category,
        })),
      },
    );

  const selectedShare = result.total > 0 ? Math.min(1, selectedBytes / result.total) : 0;

  return (
    <>
      <div className="flex min-h-0 flex-1">
        <aside className="scroll-area flex w-[300px] shrink-0 flex-col border-r border-line bg-card/40 p-3">
          <div className="px-2 pb-3 pt-1">
            <div className="text-[12px] text-fg-3">Found</div>
            <AnimatedBytes value={result.total} className="block text-[26px] font-semibold leading-tight" />
            <div className="text-[12px] text-fg-2">{formatBytes(result.recommendedTotal)} recommended</div>
            <StorageBar segments={segments} total={result.total} height={8} className="mt-3 animate-sweep" />
            <div className="mt-2 flex items-center gap-2 text-[11.5px] text-fg-2">
              <div className="h-1 flex-1 overflow-hidden rounded-full" style={{ background: "var(--meter-track)" }} aria-hidden>
                <div
                  className="h-full rounded-full transition-[width] duration-500 ease-out"
                  style={{ width: `${selectedShare * 100}%`, background: "var(--meter)" }}
                />
              </div>
              <span className="tabular shrink-0">{formatBytes(selectedBytes)} selected</span>
            </div>
            <div className="mt-2.5 flex gap-1.5">
              <Button
                size="sm"
                onClick={() => setSelection(new Set(result.items.filter((i) => i.recommended && junkSelectable(i)).map((i) => i.path)))}
              >
                Select Recommended
              </Button>
              <Button size="sm" variant="ghost" disabled={selection.size === 0} onClick={() => setSelection(new Set())}>
                None
              </Button>
            </div>
          </div>
          <ul className="stagger flex flex-col gap-0.5">
            {categories.map((c) => {
              const Icon = CATEGORY_ICON[c.category];
              const of = result.items.filter((i) => i.category === c.category && junkSelectable(i));
              const sel = of.filter((i) => selection.has(i.path)).length;
              return (
                <li key={c.category}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => switchCategory(c.category)}
                    onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && switchCategory(c.category)}
                    className={cx(
                      "pressable flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2",
                      current?.category === c.category ? "bg-selected" : "hover:bg-hover",
                    )}
                  >
                    <Checkbox
                      checked={of.length > 0 && sel === of.length}
                      indeterminate={sel > 0 && sel < of.length}
                      disabled={of.length === 0}
                      onChange={(on) => selectPaths(of.map((i) => i.path), on)}
                      label={`Select all ${c.title}`}
                    />
                    <Icon size={16} className="shrink-0 text-fg-2" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium">{c.title}</div>
                      <div className="truncate text-[11.5px] text-fg-3">
                        {plural(c.count, "item")}
                        {c.recommendedSize > 0 && ` · ${formatBytes(c.recommendedSize)} safe`}
                      </div>
                    </div>
                    <span className="flex items-center gap-1.5">
                      <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: JUNK_COLOR[c.category] }} aria-hidden />
                      <span className="tabular text-[12.5px] text-fg-2">{formatBytes(c.size)}</span>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </aside>
        <section className="flex min-w-0 flex-1 flex-col">
          {current && (
            <div key={current.category} className="shrink-0 animate-fade-in border-b border-line px-5 py-3">
              <div className="text-[14px] font-semibold">{current.title}</div>
              <div className="text-[12.5px] leading-relaxed text-fg-2">{current.description}</div>
            </div>
          )}
          {inCategory.length > 1 && (
            <InsightsPanel id="junk" summary={`${formatBytes(current?.size ?? 0)} in ${plural(inCategory.length, "item")}`} className="[&>button]:px-5 [&_.stagger]:px-5">
              <ChartCard title="Largest sources" subtitle="Click to filter">
                <BarList dense rows={charts.appRows} caption={`Space in ${current?.title ?? "this category"}, by app or source`} selected={apps} onToggle={(k) => setApps(toggled(apps, k))} />
              </ChartCard>
              <ChartCard title="By last change" subtitle="Older items are less likely to be needed">
                <ColumnChart
                  data={charts.ageColumns}
                  format={formatBytes}
                  tickFormat={formatBytesTick}
                  caption={`Space in ${current?.title ?? "this category"}, by when items last changed`}
                  selected={ages}
                  onToggle={(k) => setAges(toggled(ages, k))}
                  height={104}
                />
              </ChartCard>
            </InsightsPanel>
          )}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-5 py-2">
            <SearchField value={query} onChange={setQuery} placeholder="Filter by name or app" className="w-[180px]" />
            <SegmentedControl
              label="Safety"
              value={safety}
              onChange={setSafety}
              options={[
                { value: "all", label: "All" },
                { value: "safe", label: "Safe" },
                { value: "review", label: "Review" },
              ]}
            />
            <Select
              label="Status"
              value={status}
              onChange={setStatus}
              options={[
                { value: "all", label: "Any status" },
                { value: "idle", label: "Not in use" },
                { value: "inUse", label: "In use" },
              ]}
              className="w-[120px]"
            />
            <Select
              label="Sort"
              value={sort}
              onChange={setSort}
              options={[
                { value: "size", label: "Largest first" },
                { value: "name", label: "Name" },
                { value: "recent", label: "Recently changed" },
                { value: "oldest", label: "Least recently changed" },
              ]}
              className="w-[170px]"
            />
            <span className="flex-1" />
            <span className="text-[12px] text-fg-2">
              {plural(items.length, "item")} · {formatBytes(shownBytes)}
            </span>
            {chips.length > 0 && <FilterChips chips={chips} onClear={clearFilters} className="w-full" />}
          </div>
          <div className="scroll-area min-h-0 flex-1">
            {!result.fullDiskAccess && (
              <div className="px-5 pt-3">
                <FullDiskAccessBanner context="App containers and some caches can only be checked with Full Disk Access." />
              </div>
            )}
            <ul className="divide-y divide-line">
              {items.map((item, i) => (
                <JunkRow key={item.path} item={item} checked={selection.has(item.path)} onToggle={toggle} enter={fresh ? i : null} />
              ))}
            </ul>
            {items.length === 0 && (
              <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px] text-fg-3 animate-fade-in">
                No items match these filters.
                <Button size="sm" onClick={() => { clearFilters(); setQuery(""); }}>
                  Clear Filters
                </Button>
              </div>
            )}
            <div className="px-5 py-3">
              <ScanIssues issues={result.issues} />
            </div>
          </div>
        </section>
      </div>
      <SelectionBar count={selected.length} bytes={selectedBytes} hint="Select items to clean. Recommended items are safe to remove.">
        <Button variant="primary" icon={Trash} disabled={selected.length === 0} onClick={clean}>
          Clean…
        </Button>
      </SelectionBar>
    </>
  );
}

function JunkRow({ item, checked, onToggle, enter }: { item: JunkItem; checked: boolean; onToggle: (path: string, on?: boolean) => void; enter: number | null }) {
  const selectable = junkSelectable(item);
  return (
    <li
      className={cx("group flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-hover", checked && "bg-selected/50", enter != null && enter < 24 && "animate-rise-in")}
      style={enter != null && enter < 24 ? { animationDelay: staggerDelay(enter, 22) } : undefined}
      onClick={() => selectable && onToggle(item.path)}
    >
      <Checkbox checked={checked} disabled={!selectable} onChange={(on) => onToggle(item.path, on)} label={`Select ${item.name}`} />
      <AppIcon path={item.appPath} size={32} fallback={CATEGORY_ICON[item.category]} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px]">{item.appName ?? item.name}</span>
          {item.appName && item.appName !== item.name && <span className="truncate text-[11.5px] text-fg-3">{item.name}</span>}
          {item.safety === "safe" ? (
            <Badge tone="success" icon={ShieldCheck} title="Rebuilt automatically or no longer needed.">
              Safe
            </Badge>
          ) : (
            <Badge tone="warning" icon={TriangleExclamationPoint} title="Check that you no longer need this.">
              Review
            </Badge>
          )}
          {item.inUse && (
            <Badge tone="warning" title={item.inUse}>
              In use
            </Badge>
          )}
        </div>
        <PathText path={item.path} className="text-[11.5px] text-fg-3" />
        <div className="truncate text-[11.5px] text-fg-2" title={[item.inUse, item.reason, ...item.warnings].filter(Boolean).join("\n")}>
          {item.inUse ?? item.reason}
          {item.lastModified > 0 && <span className="text-fg-3"> · changed {formatRelative(item.lastModified)}</span>}
          {item.warnings.length > 0 && <span className="text-warning"> · {item.warnings.join(" ")}</span>}
        </div>
      </div>
      <RowActions path={item.path} quickLook={false} className="opacity-0 transition-opacity group-hover:opacity-100" />
      <span className="tabular w-[76px] shrink-0 text-right text-[12.5px] text-fg-2">{formatBytes(item.size)}</span>
    </li>
  );
}
