import { AppWindowMac, CircleCheck, Lock, RotateCw, ShieldCheck, Trash, TriangleExclamationPoint, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppIcon } from "../components/AppIcon";
import { BarList } from "../components/charts/BarList";
import { ColumnChart } from "../components/charts/ColumnChart";
import { ScatterPlot } from "../components/charts/ScatterPlot";
import { StorageBar } from "../components/charts/StorageBar";
import { FullDiskAccessBanner, PageHeader, PathText, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { ChartCard, FilterChips, InsightsPanel, type FilterChip } from "../components/Insights";
import { Button, Checkbox, IconButton, SearchField, Select } from "../components/ui/controls";
import { Badge, Banner, EmptyState, Spinner } from "../components/ui/feedback";
import { api, toAppError } from "../lib/api";
import { requestIcons } from "../lib/appIcons";
import { AGE_BANDS, ageBandOf, tally } from "../lib/bins";
import { cx } from "../lib/cx";
import { onRemoved } from "../lib/events";
import { DAY_MS, formatBytes, formatBytesTick, formatDate, formatRelative, plural } from "../lib/format";
import { staggerDelay, useFresh } from "../lib/motion";
import { sameSet, toggled } from "../lib/sets";
import type { AppDetails, AppInfo, AppsResult, AssociatedItem, AssociatedKind } from "../lib/types";
import { useCleanup } from "../stores/cleanup";
import { useAppsScan } from "../stores/scans";

// ---------------------------------------------------------------- page

type SortKey = "size" | "name" | "lastUsed" | "recentlyUsed" | "updated";

const SOURCES: { key: string; label: string }[] = [
  { key: "appStore", label: "App Store" },
  { key: "other", label: "Other developers" },
  { key: "ios", label: "iPhone & iPad apps" },
  { key: "apple", label: "Apple" },
];

function sourceOf(app: AppInfo): string {
  if (app.apple) return "apple";
  if (app.iosApp) return "ios";
  if (app.appStore) return "appStore";
  return "other";
}

const UNKNOWN = "unknown";

/** Presets for the "last opened" filter; they select bands of its chart. */
const USAGE_PRESETS: { value: string; label: string; bands: string[] }[] = [
  { value: "any", label: "Opened any time", bands: [] },
  { value: "1m", label: "Not opened in a month", bands: ["half", "year", "two", "five", "older", UNKNOWN] },
  { value: "6m", label: "Not opened in 6 months", bands: ["year", "two", "five", "older", UNKNOWN] },
  { value: "1y", label: "Not opened in a year", bands: ["two", "five", "older", UNKNOWN] },
  { value: "never", label: "Never opened or unknown", bands: [UNKNOWN] },
];

export function Applications() {
  const scan = useAppsScan();

  // Listing apps is quick and read-only, so it starts on first visit.
  useEffect(() => {
    if (useAppsScan.getState().status === "idle") void useAppsScan.getState().start();
  }, []);

  return (
    <>
      <PageHeader
        title="Applications"
        subtitle="Uninstall apps together with the files they leave behind"
        actions={
          scan.status === "done" ? (
            <Button icon={RotateCw} onClick={() => scan.start()}>
              Refresh
            </Button>
          ) : null
        }
      />
      {scan.status === "scanning" ? (
        <div className="scroll-area flex-1">
          <ScanProgress title="Measuring applications" progress={scan.progress} elapsedMs={scan.elapsedMs} onCancel={() => scan.cancel()} />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <AppList result={scan.result} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={AppWindowMac}
            title={scan.status === "error" ? "Couldn’t list applications" : "Applications"}
            description={scan.status === "error" && scan.error ? <span className="text-danger">{scan.error.message}</span> : "List the apps installed on this Mac."}
          >
            <Button variant="primary" onClick={() => scan.start()}>
              List Applications
            </Button>
          </EmptyState>
        </div>
      )}
    </>
  );
}

function AppList({ result }: { result: AppsResult }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("size");
  const [selected, setSelected] = useState<string | null>(null);
  const [sources, setSources] = useState<Set<string>>(() => new Set());
  const [usage, setUsage] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    requestIcons(result.apps.map((a) => a.path));
  }, [result]);

  const entries = useMemo(() => {
    const now = Date.now();
    return result.apps.map((app) => ({ app, source: sourceOf(app), usage: app.lastUsed ? ageBandOf(app.lastUsed, now) : UNKNOWN }));
  }, [result]);

  const q = query.trim().toLowerCase();
  const passes = (e: (typeof entries)[number], except?: "source" | "usage") =>
    (!q || e.app.name.toLowerCase().includes(q) || (e.app.bundleId ?? "").toLowerCase().includes(q)) &&
    (except === "source" || sources.size === 0 || sources.has(e.source)) &&
    (except === "usage" || usage.size === 0 || usage.has(e.usage));

  const apps = useMemo(() => {
    const list = entries.filter((e) => passes(e)).map((e) => e.app);
    return list.sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
      if (sort === "lastUsed") return (a.lastUsed ?? 0) - (b.lastUsed ?? 0) || b.size - a.size;
      if (sort === "recentlyUsed") return (b.lastUsed ?? 0) - (a.lastUsed ?? 0);
      if (sort === "updated") return b.modified - a.modified;
      return b.size - a.size;
    });
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, sources, usage, sort]);

  const charts = useMemo(() => {
    const shownPaths = new Set(entries.filter((e) => passes(e)).map((e) => e.app.path));
    const now = Date.now();
    const dates = entries.map((e) => e.app.lastUsed).filter((t): t is number => !!t);
    // Fit the time axis to the data, but show at least a month.
    const oldest = Math.min(now - 30 * DAY_MS, ...dates);
    const pad = (now - oldest) * 0.04;
    const points = entries
      .filter((e) => e.app.size > 0)
      .map((e) => ({
        key: e.app.path,
        label: e.app.name,
        x: e.app.lastUsed ?? null,
        y: e.app.size,
        muted: !shownPaths.has(e.app.path),
        detail: e.app.lastUsed ? `Opened ${formatRelative(e.app.lastUsed)}` : "No record of being opened",
      }));
    const byUsage = tally(entries.filter((e) => passes(e, "usage")), (e) => e.usage, (e) => e.app.size);
    const usageColumns = [...AGE_BANDS.map((b) => ({ key: b.key, label: b.label, title: `Opened ${b.title.toLowerCase()}` })), { key: UNKNOWN, label: "Never", title: "Never opened, or no record" }].map(
      (b) => {
        const t = byUsage.get(b.key);
        return { ...b, value: t?.value ?? 0, detail: plural(t?.count ?? 0, "app") };
      },
    );
    const bySource = tally(entries.filter((e) => passes(e, "source")), (e) => e.source, (e) => e.app.size);
    const sourceRows = SOURCES.filter((s) => bySource.has(s.key) || sources.has(s.key))
      .map((s) => ({ key: s.key, label: s.label, value: bySource.get(s.key)?.value ?? 0, detail: plural(bySource.get(s.key)?.count ?? 0, "app") }))
      .sort((a, b) => b.value - a.value);
    return { points, domain: [oldest - pad, now] as [number, number], usageColumns, sourceRows };
    // passes() reads the filter state listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q, sources, usage]);

  const current = selected ? result.apps.find((a) => a.path === selected) ?? null : null;
  const max = result.apps.reduce((m, a) => Math.max(m, a.size), 0);
  const shownBytes = apps.reduce((s, a) => s + a.size, 0);
  const fresh = useFresh(`${q}|${[...sources]}|${[...usage]}|${sort}`);
  const usagePreset = USAGE_PRESETS.find((p) => sameSet(usage, p.bands))?.value ?? "custom";
  const sourceChoice = sources.size === 0 ? "all" : sources.size === 1 ? [...sources][0] : "multiple";

  const clearFilters = () => {
    setSources(new Set());
    setUsage(new Set());
  };
  const chips: FilterChip[] = [
    ...[...sources].map((k) => ({ key: `s:${k}`, label: SOURCES.find((s) => s.key === k)?.label ?? k, onRemove: () => setSources(toggled(sources, k)) })),
    ...[...usage].map((k) => ({
      key: `u:${k}`,
      label: charts.usageColumns.find((c) => c.key === k)?.title ?? k,
      onRemove: () => setUsage(toggled(usage, k)),
    })),
  ];

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <InsightsPanel
          id="apps"
          summary={`${plural(result.apps.length, "app")} · ${formatBytes(result.totalSize)}`}
          gridClassName="grid-cols-1 @2xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]"
        >
          <ChartCard
            title="Size and last opened"
            subtitle="Large apps you haven’t opened lately are the best candidates · click a point to see the app"
          >
            <ScatterPlot
              points={charts.points}
              caption="Applications by size and when they were last opened"
              xDomain={charts.domain}
              reference={{ x: Date.now() - 90 * DAY_MS, label: "90 days ago" }}
              selectedKey={selected}
              onSelect={setSelected}
              height={170}
            />
          </ChartCard>
          <ChartCard title="By last opened" subtitle="Click to filter">
            <ColumnChart
              data={charts.usageColumns}
              format={formatBytes}
              tickFormat={formatBytesTick}
              caption="Space used by applications, by when they were last opened"
              selected={usage}
              onToggle={(k) => setUsage(toggled(usage, k))}
              height={110}
            />
            <div className="mt-3 border-t border-line pt-2">
              <BarList dense rows={charts.sourceRows} caption="Space used by applications, by where they came from" selected={sources} onToggle={(k) => setSources(toggled(sources, k))} />
            </div>
          </ChartCard>
        </InsightsPanel>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-6 py-2">
          <SearchField value={query} onChange={setQuery} placeholder="Search apps" className="w-[200px]" />
          <Select
            label="Source"
            value={sourceChoice}
            onChange={(v) => v !== "multiple" && setSources(v === "all" ? new Set() : new Set([v]))}
            options={[
              { value: "all", label: "All sources" },
              ...SOURCES.map((s) => ({ value: s.key, label: s.label })),
              ...(sourceChoice === "multiple" ? [{ value: "multiple", label: `${sources.size} sources` }] : []),
            ]}
            className="w-[160px]"
          />
          <Select
            label="Last opened"
            value={usagePreset}
            onChange={(v) => {
              const preset = USAGE_PRESETS.find((p) => p.value === v);
              if (preset) setUsage(new Set(preset.bands));
            }}
            options={[...USAGE_PRESETS.map((p) => ({ value: p.value, label: p.label })), ...(usagePreset === "custom" ? [{ value: "custom", label: "Chosen in chart" }] : [])]}
            className="w-[190px]"
          />
          <Select
            label="Sort"
            value={sort}
            onChange={setSort}
            options={[
              { value: "size", label: "Largest first" },
              { value: "name", label: "Name" },
              { value: "lastUsed", label: "Least recently opened" },
              { value: "recentlyUsed", label: "Recently opened" },
              { value: "updated", label: "Recently updated" },
            ]}
            className="w-[180px]"
          />
          <span className="flex-1" />
          <span className="text-[12px] text-fg-2">
            {apps.length === result.apps.length
              ? `${plural(result.apps.length, "app")} · ${formatBytes(result.totalSize)}`
              : `${apps.length} of ${plural(result.apps.length, "app")} · ${formatBytes(shownBytes)}`}
          </span>
          {chips.length > 0 && <FilterChips chips={chips} onClear={clearFilters} className="w-full" />}
        </div>
        <div className="scroll-area min-h-0 flex-1">
          <ul>
            {apps.map((app, i) => (
              <li
                key={app.path}
                className={cx(fresh && i < 30 && "animate-rise-in")}
                style={fresh && i < 30 ? { animationDelay: staggerDelay(i, 20) } : undefined}
              >
                <button
                  type="button"
                  onClick={() => setSelected(app.path)}
                  className={cx(
                    "group flex w-full items-center gap-3 border-b border-line px-6 py-2 text-left transition-colors",
                    selected === app.path ? "bg-selected" : "hover:bg-hover",
                  )}
                >
                  <AppIcon path={app.path} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium">{app.name}</span>
                      {app.version && <span className="shrink-0 text-[11.5px] text-fg-3">{app.version}</span>}
                      {app.running && <Badge tone="accent">Running</Badge>}
                      {app.appStore && <Badge>App Store</Badge>}
                      {app.iosApp && <Badge>iPhone & iPad</Badge>}
                      {app.protectedReason && (
                        <Badge icon={Lock} title={app.protectedReason}>
                          Protected
                        </Badge>
                      )}
                    </div>
                    <div className="truncate text-[11.5px] text-fg-3">
                      {app.location}
                      {" · "}
                      {app.lastUsed ? `Opened ${formatRelative(app.lastUsed)}` : "Never opened, or unknown"}
                    </div>
                  </div>
                  <div className="h-1 w-[120px] shrink-0 overflow-hidden rounded-full" style={{ background: "var(--meter-track)" }} aria-hidden>
                    <div
                      className="h-full origin-left rounded-full animate-grow-x"
                      style={{ width: `${max ? Math.max(1.5, (app.size / max) * 100) : 0}%`, background: "var(--meter)", animationDelay: staggerDelay(i, 20) }}
                    />
                  </div>
                  <span className="tabular w-[76px] shrink-0 text-right text-[12.5px]">{formatBytes(app.size)}</span>
                </button>
              </li>
            ))}
          </ul>
          {apps.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px] text-fg-3 animate-fade-in">
              No apps match these filters.
              <Button size="sm" onClick={() => { clearFilters(); setQuery(""); }}>
                Clear Filters
              </Button>
            </div>
          )}
          <div className="px-6 py-3">
            <ScanIssues issues={result.issues} />
          </div>
        </div>
      </div>
      {current && <AppPanel key={current.path} app={current} onClose={() => setSelected(null)} />}
    </div>
  );
}

// ------------------------------------------------------------ details

const KIND_LABEL: Record<AssociatedKind, string> = {
  applicationSupport: "Application Support",
  caches: "Caches",
  preferences: "Preferences",
  containers: "Containers",
  groupContainers: "Shared containers",
  savedState: "Saved window state",
  logs: "Logs",
  webData: "Web data",
  launchAgents: "Launch agents",
  applicationScripts: "Scripts",
};

function AppPanel({ app, onClose }: { app: AppInfo; onClose: () => void }) {
  const begin = useCleanup((s) => s.begin);
  const [details, setDetails] = useState<AppDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [includeApp, setIncludeApp] = useState(true);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setError(null);
    api.appDetails(app.path).then(
      (d) => {
        if (!alive) return;
        setDetails(d);
        // Items matched by the app's identifier are preselected; looser matches are left for you to decide.
        setChosen(new Set(d.associated.filter((i) => i.confidence === "high" && !i.protectedReason).map((i) => i.path)));
      },
      (e) => alive && setError(toAppError(e).message),
    );
    return () => {
      alive = false;
    };
  }, [app.path, reload]);

  // Refresh after support files are removed.
  useEffect(() => onRemoved(() => setReload((n) => n + 1)), []);

  const associated = details?.associated ?? [];
  const chosenItems = associated.filter((i) => chosen.has(i.path));
  const canRemoveApp = !app.protectedReason;
  const total = (includeApp && canRemoveApp ? app.size : 0) + chosenItems.reduce((s, i) => s + i.size, 0);
  const nothing = !(includeApp && canRemoveApp) && chosenItems.length === 0;

  const uninstall = () => {
    const items = [
      ...(includeApp && canRemoveApp ? [{ path: app.path, action: "moveToTrash" as const }] : []),
      ...chosenItems.map((i) => ({ path: i.path, action: "moveToTrash" as const })),
    ];
    void begin(
      { source: "apps", items },
      {
        title: includeApp && canRemoveApp ? `Uninstall ${app.name}?` : `Remove ${app.name}’s files?`,
        groups: [
          { title: "Application", description: "The app itself.", match: (p) => p === app.path },
          {
            title: "Support files and user data",
            description: "Settings, caches and data the app created — including anything you saved inside the app.",
            match: (p) => p !== app.path,
          },
        ],
      },
    );
  };

  const grouped = useMemo(() => {
    const m = new Map<AssociatedKind, AssociatedItem[]>();
    for (const i of associated) m.set(i.kind, [...(m.get(i.kind) ?? []), i]);
    return [...m.entries()];
  }, [associated]);

  return (
    <aside className="flex w-[420px] shrink-0 flex-col border-l border-line bg-card animate-slide-in" aria-label={`${app.name} details`}>
      <div className="flex items-start gap-3 border-b border-line p-4">
        <AppIcon path={app.path} size={48} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold">{app.name}</div>
          <div className="truncate text-[12px] text-fg-2">
            {[app.version && `Version ${app.version}`, app.bundleId].filter(Boolean).join(" · ")}
          </div>
          <div className="text-[12px] text-fg-3">{app.lastUsed ? `Last opened ${formatDate(app.lastUsed)}` : "No record of being opened"}</div>
        </div>
        <IconButton icon={X} label="Close" onClick={onClose} />
      </div>

      <div className="scroll-area min-h-0 flex-1 p-4">
        {app.running && (
          <Banner tone="warning" title={`${app.name} is open`} className="mb-3">
            Quit it before uninstalling, or it may recreate files right away.
          </Banner>
        )}
        {app.protectedReason && (
          <Banner tone="info" icon={Lock} title="This app can’t be removed" className="mb-3">
            {app.protectedReason}
          </Banner>
        )}
        {app.needsAdmin && !app.protectedReason && (
          <Banner tone="info" title="Installed by another user" className="mb-3">
            Moving it to the Trash may need an administrator password. If Kleener can’t move it, you can retry with Finder.
          </Banner>
        )}

        {details && details.associatedSize > 0 && (
          <div className="mb-4 animate-fade-in">
            <div className="mb-1.5 flex items-baseline justify-between text-[12px]">
              <span className="font-semibold text-fg-2">Total footprint</span>
              <span className="tabular font-semibold text-fg">{formatBytes(app.size + details.associatedSize)}</span>
            </div>
            <StorageBar
              className="animate-sweep"
              height={8}
              total={app.size + details.associatedSize}
              segments={[
                { key: "app", label: "Application", color: "var(--series-1)", bytes: app.size },
                { key: "data", label: "Support files and user data", color: "var(--series-2)", bytes: details.associatedSize },
              ]}
            />
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-[11.5px] text-fg-2">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2px]" style={{ background: "var(--series-1)" }} aria-hidden />
                Application {formatBytes(app.size)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-[2px]" style={{ background: "var(--series-2)" }} aria-hidden />
                Support files {formatBytes(details.associatedSize)}
              </span>
            </div>
          </div>
        )}
        <div className="mb-1.5 text-[12px] font-semibold text-fg-2">Application</div>
        <label className={cx("flex items-center gap-3 rounded-lg border border-line px-3 py-2.5", canRemoveApp && "cursor-pointer")}>
          <Checkbox checked={includeApp && canRemoveApp} disabled={!canRemoveApp} onChange={setIncludeApp} label="Remove the app" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px]">{app.name}.app</div>
            <PathText path={app.path} className="text-[11.5px] text-fg-3" full />
          </div>
          <span className="tabular text-[12.5px] text-fg-2">{formatBytes(app.size)}</span>
        </label>

        <div className="mb-1.5 mt-5 flex items-baseline justify-between">
          <span className="text-[12px] font-semibold text-fg-2">Support files and user data</span>
          {details && <span className="text-[11.5px] text-fg-3">{formatBytes(details.associatedSize)} found</span>}
        </div>
        {error ? (
          <div className="text-[12.5px] text-danger">{error}</div>
        ) : !details ? (
          <div className="flex justify-center py-6 text-fg-3">
            <Spinner />
          </div>
        ) : associated.length === 0 ? (
          <div className="flex items-center gap-2 rounded-lg bg-bg px-3 py-3 text-[12.5px] text-fg-2">
            <CircleCheck size={15} className="text-success" /> No related files found.
          </div>
        ) : (
          <div className="space-y-3">
            {grouped.map(([kind, items]) => (
              <div key={kind}>
                <div className="mb-1 text-[11.5px] text-fg-3">{KIND_LABEL[kind]}</div>
                <ul className="divide-y divide-line rounded-lg border border-line">
                  {items.map((item) => (
                    <li key={item.path} className="group flex items-center gap-3 px-3 py-2">
                      <Checkbox
                        checked={chosen.has(item.path)}
                        disabled={!!item.protectedReason}
                        onChange={(on) => {
                          const next = new Set(chosen);
                          if (on) next.add(item.path);
                          else next.delete(item.path);
                          setChosen(next);
                        }}
                        label={`Remove ${item.name}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-[12.5px]">{item.name}</span>
                          {item.confidence === "high" ? (
                            <Badge tone="success" icon={ShieldCheck} title={item.reason}>
                              Match
                            </Badge>
                          ) : (
                            <Badge tone="warning" icon={TriangleExclamationPoint} title={item.reason}>
                              Likely
                            </Badge>
                          )}
                          {item.protectedReason && (
                            <Badge icon={Lock} title={item.protectedReason}>
                              Protected
                            </Badge>
                          )}
                        </div>
                        <PathText path={item.path} className="text-[11px] text-fg-3" />
                        <div className="truncate text-[11px] text-fg-2" title={item.reason}>
                          {item.reason}
                        </div>
                      </div>
                      <RowActions path={item.path} quickLook={false} className="opacity-0 transition-opacity group-hover:opacity-100" />
                      <span className="tabular shrink-0 text-[12px] text-fg-2">{formatBytes(item.size)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
        {details && !details.fullDiskAccess && (
          <div className="mt-4">
            <FullDiskAccessBanner context="The app’s sandbox container can only be found with Full Disk Access." />
          </div>
        )}
      </div>

      <div className="flex items-center gap-3 border-t border-line px-4 py-3">
        <div className="min-w-0 flex-1 text-[12px] text-fg-2">
          {nothing ? "Nothing selected" : <>Removes <span className="tabular font-semibold text-fg">{formatBytes(total)}</span></>}
        </div>
        <Button variant="primary" icon={Trash} disabled={nothing} onClick={uninstall}>
          {includeApp && canRemoveApp ? "Uninstall…" : "Remove Files…"}
        </Button>
      </div>
    </aside>
  );
}
