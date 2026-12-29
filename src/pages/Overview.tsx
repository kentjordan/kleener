import {
  ArrowDownRight,
  ArrowUpRight,
  ChartLine,
  CircleStop,
  ClockArrowLeft,
  HardDrive,
  Info,
  RotateCw,
  ScanSearch,
  Trash,
  TriangleExclamationPoint,
  WandSparkles,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { BarList } from "../components/charts/BarList";
import { ColumnChart } from "../components/charts/ColumnChart";
import { DiskMeter, LegendList, StorageBar, type Segment } from "../components/charts/StorageBar";
import { TrendChart } from "../components/charts/TrendChart";
import { FullDiskAccessBanner, PageHeader, ScanIssues } from "../components/common";
import { AnimatedBytes } from "../components/ui/AnimatedNumber";
import { Button, Card, SegmentedControl } from "../components/ui/controls";
import { Badge, ProgressBar } from "../components/ui/feedback";
import { api } from "../lib/api";
import { cx } from "../lib/cx";
import { DAY_MS, formatBytes, formatBytesTick, formatCount, formatRelative, formatShortDate, plural } from "../lib/format";
import { CATEGORY_META, CATEGORY_ORDER, SMART_SECTION_PAGE, SYSTEM_META } from "../lib/meta";
import { staggerDelay } from "../lib/motion";
import type { DiskSample, StorageCategory, VolumeInfo } from "../lib/types";
import { useApp, type Section } from "../stores/app";
import { useAnalyzerScan, useOverviewScan, useSmartScan } from "../stores/scans";

const CATEGORY_PAGE: Partial<Record<StorageCategory | "system", Section>> = {
  applications: "apps",
  caches: "junk",
  downloads: "large",
  documents: "analyzer",
  photos: "analyzer",
  videos: "large",
  other: "analyzer",
};

export function Overview() {
  const overviewScan = useOverviewScan();
  const scanning = overviewScan.status === "scanning";
  const disk = useApp((s) => s.disk);
  const overview = useApp((s) => s.overview);
  const overviewChecked = useApp((s) => s.overviewChecked);

  // Measure once automatically when nothing has been measured before.
  useEffect(() => {
    if (overviewChecked && !overview && useOverviewScan.getState().status === "idle") {
      void useOverviewScan.getState().start();
    }
  }, [overviewChecked, overview]);

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={disk ? `${disk.startup.name} · ${disk.startup.fileSystem.toUpperCase()}` : undefined}
        actions={
          scanning ? (
            <Button icon={CircleStop} onClick={() => overviewScan.cancel()}>
              Stop
            </Button>
          ) : (
            <Button icon={RotateCw} onClick={() => overviewScan.start()}>
              Measure Storage
            </Button>
          )
        }
      />
      <div className="scroll-area flex-1">
        <div className="stagger mx-auto flex max-w-[1040px] flex-col gap-5 p-6">
          <CapacityCard />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.15fr_1fr]">
            <FreeSpaceCard />
            <SmartCleanupCard />
          </div>
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_1fr]">
            <RecentActivity />
            <CleanedUpCard />
          </div>
          <OtherVolumes />
          <FullDiskAccessBanner context="Without it, macOS hides Mail, Messages, Safari data, app containers and the Trash from every app, so results are incomplete." />
        </div>
      </div>
    </>
  );
}

// --------------------------------------------------------------- capacity

function CapacityCard() {
  const disk = useApp((s) => s.disk);
  const overview = useApp((s) => s.overview);
  const navigate = useApp((s) => s.navigate);
  const scan = useOverviewScan();
  const volume = disk?.startup;

  const { segments, listed } = useMemo(() => {
    if (!volume) return { segments: [] as Segment[], listed: [] as Segment[] };
    const used = Math.max(0, volume.totalBytes - volume.availableBytes);
    if (!overview) {
      const s: Segment[] = [{ key: "used", label: "Used", color: "var(--series-rest)", bytes: used }];
      return { segments: s, listed: s };
    }
    const measured = CATEGORY_ORDER.map((category) => {
      const total = overview.categories.find((c) => c.category === category);
      return { key: category, label: CATEGORY_META[category].label, color: CATEGORY_META[category].color, bytes: total?.bytes ?? 0 };
    });
    const measuredTotal = measured.reduce((s, x) => s + x.bytes, 0);
    const system = Math.max(0, used - measuredTotal);
    const listed: Segment[] = [...measured, { key: "system", label: SYSTEM_META.label, color: SYSTEM_META.color, bytes: system }];
    // Clones and hard links can make measured files exceed the space in use;
    // scale the bar (not the numbers) so it never overflows the capacity.
    const scale = measuredTotal > used && measuredTotal > 0 ? used / measuredTotal : 1;
    const segments = listed.map((s) => ({ ...s, bytes: Math.round(s.bytes * scale) }));
    return { segments, listed };
  }, [volume, overview]);

  if (!volume) {
    return (
      <Card className="h-[260px] p-6">
        <div className="h-4 w-40 animate-pulse rounded bg-track" />
        <div className="mt-4 h-12 w-64 animate-pulse rounded bg-track" />
        <div className="mt-8 h-2.5 animate-pulse rounded-full bg-track" />
      </Card>
    );
  }

  const used = Math.max(0, volume.totalBytes - volume.availableBytes);
  const ratio = volume.totalBytes > 0 ? used / volume.totalBytes : 0;
  const scanning = scan.status === "scanning";

  return (
    <Card className="p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-[13px] font-medium text-fg-2">
            <HardDrive size={15} />
            {volume.name}
            {ratio >= 0.95 ? (
              <Badge tone="danger" icon={TriangleExclamationPoint}>
                Almost full
              </Badge>
            ) : ratio >= 0.85 ? (
              <Badge tone="warning" icon={TriangleExclamationPoint}>
                Getting full
              </Badge>
            ) : null}
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <AnimatedBytes
              value={volume.availableBytes}
              duration={1100}
              className="inline-flex items-baseline"
              split={{ valueClass: "text-[52px] font-semibold leading-none tracking-tight", unitClass: "ml-2 text-[22px] font-semibold text-fg-2" }}
            />
            <span className="ml-1 text-[15px] text-fg-2">available</span>
          </div>
          <div className="mt-2 text-[13px] text-fg-2">
            {formatBytes(used)} used of {formatBytes(volume.totalBytes)}
            {volume.purgeableBytes > 0 && <> · includes {formatBytes(volume.purgeableBytes)} macOS can free automatically</>}
          </div>
        </div>
        <div className="text-right text-[12px] text-fg-3">
          {overview ? (
            <>
              <div>Measured {formatRelative(overview.scannedAt)}</div>
              <div>{formatCount(overview.scannedFiles)} files</div>
            </>
          ) : (
            !scanning && <div>Not measured yet</div>
          )}
        </div>
      </div>

      <StorageBar segments={segments} total={volume.totalBytes} className="mt-6 animate-sweep" />

      {scanning ? (
        <div className="mt-5 animate-fade-in">
          <div className="flex items-center justify-between text-[12.5px]">
            <span className="text-fg-2">{scan.progress?.phase ?? "Measuring storage"}…</span>
            <span className="tabular text-fg-3">
              {formatCount(scan.progress?.files ?? 0)} files · {formatBytes(scan.progress?.bytes ?? 0)}
            </span>
          </div>
          <ProgressBar value={null} className="mt-2" label="Measuring storage" />
        </div>
      ) : overview ? (
        <>
          <LegendList
            segments={[...listed, { key: "available", label: "Available", color: "var(--k-track)", bytes: volume.availableBytes }]}
            total={volume.totalBytes}
            className="stagger mt-5 grid-cols-1 md:grid-cols-2"
            onSelect={(key) => {
              const page = CATEGORY_PAGE[key as StorageCategory];
              if (page) navigate(page);
            }}
          />
          <ScanIssues issues={overview.issues} className="mt-3" />
        </>
      ) : (
        <div className="mt-5 flex items-center justify-between gap-4 rounded-lg bg-bg/70 px-4 py-3">
          <div className="text-[12.5px] text-fg-2">
            Measure storage to see how much space applications, documents, photos, videos, downloads and caches use. It only reads file sizes.
          </div>
          <Button variant="primary" icon={ScanSearch} onClick={() => scan.start()}>
            Measure Storage
          </Button>
        </div>
      )}
      {scan.status === "error" && scan.error && <div className="mt-3 text-[12.5px] text-danger">{scan.error.message}</div>}
    </Card>
  );
}

// ------------------------------------------------------------ free space

type Range = "day" | "week" | "month" | "all";

const RANGE_MS: Record<Range, number> = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS, all: Number.POSITIVE_INFINITY };

function FreeSpaceCard() {
  const disk = useApp((s) => s.disk);
  const [samples, setSamples] = useState<DiskSample[] | null>(null);
  const [range, setRange] = useState<Range>("week");

  // Readings are recorded whenever disk usage is read, so refetch after that.
  useEffect(() => {
    let alive = true;
    api.diskHistory().then(
      (s) => alive && setSamples(s),
      () => alive && setSamples([]),
    );
    return () => {
      alive = false;
    };
  }, [disk]);

  const { points, domain } = useMemo(() => {
    const now = Date.now();
    const from = now - RANGE_MS[range];
    const points = (samples ?? []).filter((s) => s.timestamp >= from).map((s) => ({ t: s.timestamp, value: s.availableBytes }));
    const start = points.length ? Math.max(Number.isFinite(from) ? from : 0, points[0].t) : now;
    return { points, domain: [Math.min(start, now - 60 * 60 * 1000), now] as [number, number] };
  }, [samples, range]);

  const first = points[0];
  const last = points[points.length - 1];
  const delta = first && last && points.length > 1 ? last.value - first.value : 0;
  const enough = points.length > 1;

  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[14px] font-semibold">Available space over time</div>
          <div className="text-[12px] text-fg-2">
            {enough ? (
              <span className="inline-flex items-center gap-1">
                {Math.abs(delta) < 50_000_000 ? (
                  "No real change"
                ) : delta > 0 ? (
                  <>
                    <ArrowUpRight size={13} className="text-success" aria-hidden />
                    <span className="font-medium text-success">{formatBytes(delta)} more</span>
                  </>
                ) : (
                  <>
                    <ArrowDownRight size={13} className="text-warning" aria-hidden />
                    <span className="font-medium text-warning">{formatBytes(-delta)} less</span>
                  </>
                )}
                <span>since {formatShortDate(first.t)}</span>
              </span>
            ) : (
              "Recorded each hour Kleener is open"
            )}
          </div>
        </div>
        <SegmentedControl
          size="sm"
          label="Time range"
          value={range}
          onChange={setRange}
          options={[
            { value: "day", label: "24H" },
            { value: "week", label: "7D" },
            { value: "month", label: "30D" },
            { value: "all", label: "All" },
          ]}
        />
      </div>
      {samples == null ? (
        <div className="mt-4 h-[170px] animate-pulse rounded-lg bg-track/60" />
      ) : enough ? (
        <TrendChart
          key={range}
          className="mt-3"
          points={points}
          domain={domain}
          caption="Available space on the startup disk over time"
          format={formatBytes}
          tickFormat={formatBytesTick}
          height={150}
        />
      ) : (
        <div className="mt-4 flex flex-1 flex-col items-center justify-center gap-2 rounded-lg bg-bg/70 px-6 py-8 text-center text-[12.5px] text-fg-2">
          <ChartLine size={22} className="text-fg-3 animate-float" />
          {last ? (
            <span>
              {formatBytes(disk?.startup.availableBytes ?? last.value)} available now. Kleener notes free space each hour it’s open, so the trend appears after the next reading.
            </span>
          ) : (
            <span>Kleener notes free space each hour it’s open. The trend appears after a few readings.</span>
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------- smart cleanup

function SmartCleanupCard() {
  const summary = useApp((s) => s.smartSummary);
  const history = useApp((s) => s.history);
  const navigate = useApp((s) => s.navigate);
  const smart = useSmartScan();
  const scanning = smart.status === "scanning";
  const hasResult = smart.status === "done" && smart.result;

  const sections = useMemo(
    () => (summary ? [...summary.sections].filter((s) => s.size > 0).sort((a, b) => b.recommendedSize - a.recommendedSize || b.size - a.size) : []),
    [summary],
  );
  // A saved summary can't know about files removed after it was made.
  const stale = !hasResult && !!summary && history.some((h) => h.kind === "cleanup" && h.timestamp > summary.scannedAt);

  const run = () => {
    if (!scanning && !hasResult) void smart.start();
    navigate("smart");
  };

  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <WandSparkles size={18} className={cx(scanning && "animate-pulse")} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold">Smart Cleanup</div>
          <div className="text-[12.5px] leading-relaxed text-fg-2">
            Finds the Trash, caches, logs, temporary files, duplicates, installers and old downloads in one scan. You approve every item.
          </div>
        </div>
      </div>

      {summary ? (
        <div className={cx("mt-4 transition-opacity", stale && "opacity-60")}>
          <div className="text-[11.5px] text-fg-3">Recommended to remove</div>
          <AnimatedBytes value={summary.recommendedTotal} className="block text-[26px] font-semibold leading-tight" />
          <div className="text-[12px] text-fg-2">
            {formatBytes(summary.totalRecoverable)} found in total · {formatRelative(summary.scannedAt)}
          </div>
        </div>
      ) : null}
      {stale && (
        <div className="mt-2 flex items-start gap-1.5 text-[12px] text-fg-2">
          <Info size={13} className="mt-px shrink-0 text-fg-3" />
          Files were removed since this scan, so these numbers may be out of date.
        </div>
      )}

      {sections.length > 0 && (
        <BarList
          dense
          className={cx("mt-3 -mx-2 transition-opacity", stale && "opacity-60")}
          rows={sections.slice(0, 5).map((s) => ({ key: s.kind, label: s.title, value: s.size, part: s.recommendedSize }))}
          caption="Space Smart Cleanup found, by category"
          legend={{ part: "Recommended", rest: "Review first" }}
          onOpen={(kind) => navigate(hasResult ? "smart" : SMART_SECTION_PAGE[kind as keyof typeof SMART_SECTION_PAGE])}
        />
      )}

      <div className="mt-auto pt-4">
        <Button variant="primary" size="lg" icon={WandSparkles} className="w-full" onClick={run}>
          {scanning ? "View Progress" : hasResult ? "Review Results" : summary ? "Run Smart Cleanup Again" : "Run Smart Cleanup"}
        </Button>
      </div>
    </Card>
  );
}

// -------------------------------------------------------- recent activity

function RecentActivity() {
  const history = useApp((s) => s.history);
  const navigate = useApp((s) => s.navigate);
  const recent = history.slice(0, 6);
  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-center justify-between">
        <div className="text-[14px] font-semibold">Recent activity</div>
        {history.length > 0 && (
          <button type="button" className="text-[12px] text-accent hover:underline" onClick={() => navigate("settings")}>
            History
          </button>
        )}
      </div>
      {recent.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center py-8 text-center text-[12.5px] text-fg-3">
          <ClockArrowLeft size={22} className="mb-2 animate-float" />
          Scans and cleanups appear here.
        </div>
      ) : (
        <ul className="mt-2 divide-y divide-line">
          {recent.map((h, i) => (
            <li key={h.id} className="flex animate-rise-in items-center gap-3 py-2" style={{ animationDelay: staggerDelay(i, 50) }}>
              <div
                className={cx(
                  "flex size-7 shrink-0 animate-pop items-center justify-center rounded-lg",
                  h.kind === "cleanup" ? "bg-success-soft text-success" : "bg-accent-soft text-accent",
                )}
                style={{ animationDelay: staggerDelay(i, 50) }}
              >
                {h.kind === "cleanup" ? <Trash size={14} /> : <ScanSearch size={14} />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px]">{h.title}</div>
                <div className="truncate text-[11.5px] text-fg-3">
                  {formatRelative(h.timestamp)}
                  {h.failures > 0 && ` · ${formatCount(h.failures)} failed`}
                </div>
              </div>
              {h.bytes > 0 && <span className="tabular shrink-0 text-[12px] text-fg-2">{formatBytes(h.bytes)}</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ------------------------------------------------------------ cleaned up

const CLEANUP_DAYS = 14;

function CleanedUpCard() {
  const history = useApp((s) => s.history);
  const { columns, total, count } = useMemo(() => {
    const today = new Date();
    const starts = Array.from({ length: CLEANUP_DAYS + 1 }, (_, i) =>
      new Date(today.getFullYear(), today.getMonth(), today.getDate() - (CLEANUP_DAYS - 1) + i).getTime(),
    );
    const values = new Array(CLEANUP_DAYS).fill(0);
    const counts = new Array(CLEANUP_DAYS).fill(0);
    for (const h of history) {
      if (h.kind !== "cleanup" || h.timestamp < starts[0]) continue;
      const i = starts.findIndex((s, j) => j < CLEANUP_DAYS && h.timestamp >= s && h.timestamp < starts[j + 1]);
      if (i >= 0) {
        values[i] += h.bytes;
        counts[i] += 1;
      }
    }
    const columns = values.map((value, i) => ({
      key: String(starts[i]),
      label: i === CLEANUP_DAYS - 1 ? "Today" : formatShortDate(starts[i]),
      title: i === CLEANUP_DAYS - 1 ? "Today" : formatShortDate(starts[i]),
      value,
      detail: plural(counts[i], "cleanup"),
    }));
    return { columns, total: values.reduce((a, b) => a + b, 0), count: counts.reduce((a, b) => a + b, 0) };
  }, [history]);

  return (
    <Card className="flex flex-col p-5">
      <div className="text-[14px] font-semibold">Cleaned up</div>
      <div className="text-[12px] text-fg-2">Moved to the Trash or deleted, last two weeks</div>
      <div className="mt-3 flex items-baseline gap-2">
        <AnimatedBytes value={total} className="text-[26px] font-semibold leading-tight" />
        <span className="text-[12px] text-fg-2">{count > 0 ? `in ${plural(count, "cleanup")}` : "nothing yet"}</span>
      </div>
      <ColumnChart
        className="mt-3"
        data={columns}
        format={formatBytes}
        tickFormat={formatBytesTick}
        caption="Space cleaned up per day over the last two weeks"
        height={96}
      />
    </Card>
  );
}

// ---------------------------------------------------------- other volumes

function OtherVolumes() {
  const disk = useApp((s) => s.disk);
  const navigate = useApp((s) => s.navigate);
  const startAnalyzer = useAnalyzerScan((s) => s.start);
  const others = disk?.others ?? [];
  if (others.length === 0) return null;
  return (
    <Card className="p-5">
      <div className="text-[14px] font-semibold">Other volumes</div>
      <ul className="mt-2 divide-y divide-line">
        {others.map((v) => (
          <VolumeRow
            key={v.mountPoint}
            volume={v}
            onAnalyze={() => {
              void startAnalyzer(v.mountPoint);
              navigate("analyzer");
            }}
          />
        ))}
      </ul>
    </Card>
  );
}

function VolumeRow({ volume, onAnalyze }: { volume: VolumeInfo; onAnalyze: () => void }) {
  const used = Math.max(0, volume.totalBytes - volume.availableBytes);
  return (
    <li className="flex items-center gap-4 py-2.5">
      <HardDrive size={18} className="shrink-0 text-fg-2" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[13px]">
          <span className="truncate font-medium">{volume.name}</span>
          <span className="text-[11.5px] text-fg-3">{volume.fileSystem.toUpperCase()}</span>
          {volume.isReadOnly && <Badge>Read-only</Badge>}
        </div>
        <DiskMeter used={used} total={volume.totalBytes} className="mt-1.5 max-w-[360px]" />
      </div>
      <div className="tabular w-[170px] text-right text-[12px] text-fg-2">
        {formatBytes(volume.availableBytes)} of {formatBytes(volume.totalBytes)} free
      </div>
      <Button size="sm" onClick={onAnalyze}>
        Analyze
      </Button>
    </li>
  );
}
