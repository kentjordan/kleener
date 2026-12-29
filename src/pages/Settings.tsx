import { ask, open as openDialog } from "@tauri-apps/plugin-dialog";
import { CircleCheck, FolderPlus, Monitor, Moon, ScanSearch, ShieldCheck, Sun, Trash, X } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import appIcon from "../../src-tauri/icons/icon.svg";
import { ColumnChart } from "../components/charts/ColumnChart";
import { FullDiskAccessHelp, PageHeader } from "../components/common";
import { AnimatedBytes } from "../components/ui/AnimatedNumber";
import { Button, Card, SearchField, SegmentedControl, Select, Switch } from "../components/ui/controls";
import { Badge } from "../components/ui/feedback";
import { api, toAppError } from "../lib/api";
import { formatBytes, formatBytesTick, formatCount, formatDateTime, formatShortDate, plural } from "../lib/format";
import { staggerDelay } from "../lib/motion";
import { getHome, tilde } from "../lib/paths";
import type { Settings } from "../lib/types";
import { useApp } from "../stores/app";
import { toast } from "../stores/toasts";

const MB = 1_000_000;
const GB = 1_000_000_000;

const LARGE_SIZES = [10 * MB, 50 * MB, 100 * MB, 250 * MB, 500 * MB, GB, 5 * GB].map((v) => ({ value: v, label: formatBytes(v) }));
const DUP_SIZES = [10_000, 100_000, MB, 10 * MB, 100 * MB].map((v) => ({ value: v, label: formatBytes(v) }));
const ACK_SIZES = [100 * MB, GB, 5 * GB, 10 * GB, 50 * GB, 100 * GB].map((v) => ({ value: v, label: formatBytes(v) }));
const DAYS = [30, 60, 90, 180, 365].map((d) => ({ value: d, label: d === 365 ? "1 year" : `${d} days` }));

function withCurrent<T extends number>(options: { value: T; label: string }[], value: T, label: (v: T) => string) {
  return options.some((o) => o.value === value) ? options : [...options, { value, label: label(value) }].sort((a, b) => a.value - b.value);
}

export function SettingsPage() {
  const settings = useApp((s) => s.settings);
  const update = useApp((s) => s.updateSettings);
  if (!settings) return null;
  const set = (patch: Partial<Settings>) => void update(patch);

  return (
    <>
      <PageHeader title="Settings" />
      <div className="scroll-area flex-1">
        <div className="mx-auto flex max-w-[760px] flex-col gap-5 p-6">
          <Section title="Appearance">
            <Row label="Theme">
              <SegmentedControl
                label="Theme"
                value={settings.theme}
                onChange={(theme) => set({ theme })}
                options={[
                  { value: "system", label: <><Monitor size={13} /> System</> },
                  { value: "light", label: <><Sun size={13} /> Light</> },
                  { value: "dark", label: <><Moon size={13} /> Dark</> },
                ]}
              />
            </Row>
          </Section>

          <Section title="Scanning">
            <Row label="Default locations" description="Where Large Files and Duplicates look unless you choose other folders. With none, your home folder is used." stacked>
              <PathList paths={settings.scanLocations} empty="Home folder" onChange={(scanLocations) => set({ scanLocations })} addLabel="Add Location…" />
            </Row>
            <Row label="Excluded folders" description="Never scanned, measured or suggested for removal." stacked>
              <PathList paths={settings.excludedPaths} empty="None" onChange={(excludedPaths) => set({ excludedPaths })} addLabel="Exclude Folder…" />
            </Row>
            <Row label="Large file size" description="Files at least this big are listed in Large Files and Smart Cleanup.">
              <Select
                label="Large file size"
                value={settings.largeFileMinBytes}
                options={withCurrent(LARGE_SIZES, settings.largeFileMinBytes, formatBytes)}
                onChange={(largeFileMinBytes) => set({ largeFileMinBytes })}
                className="w-[120px]"
              />
            </Row>
            <Row label="Smallest duplicate" description="Smaller files are not compared.">
              <Select
                label="Smallest duplicate"
                value={settings.duplicateMinBytes}
                options={withCurrent(DUP_SIZES, settings.duplicateMinBytes, formatBytes)}
                onChange={(duplicateMinBytes) => set({ duplicateMinBytes })}
                className="w-[120px]"
              />
            </Row>
            <Row label="Old downloads" description="Smart Cleanup suggests downloads untouched for this long.">
              <Select
                label="Old downloads"
                value={settings.oldDownloadDays}
                options={withCurrent(DAYS, settings.oldDownloadDays, (d) => `${d} days`)}
                onChange={(oldDownloadDays) => set({ oldDownloadDays })}
                className="w-[120px]"
              />
            </Row>
            <Row label="Look for duplicates in Library" description="Includes app data in ~/Library. Usually best left off: apps manage those files.">
              <Switch label="Look for duplicates in Library" checked={settings.duplicatesIncludeLibrary} onChange={(duplicatesIncludeLibrary) => set({ duplicatesIncludeLibrary })} />
            </Row>
            <Row label="Skip hidden files" description="Ignore files and folders whose names start with a dot.">
              <Switch label="Skip hidden files" checked={settings.skipHiddenFiles} onChange={(skipHiddenFiles) => set({ skipHiddenFiles })} />
            </Row>
          </Section>

          <Section title="Cleanup">
            <Row label="Type “Delete” to delete permanently" description="Asks you to type a word before anything is deleted without going to the Trash.">
              <Switch label="Type Delete to confirm" checked={settings.confirmPermanentByTyping} onChange={(confirmPermanentByTyping) => set({ confirmPermanentByTyping })} />
            </Row>
            <Row label="Extra confirmation above" description="Cleanups larger than this ask you to tick a confirmation box.">
              <Select
                label="Extra confirmation above"
                value={settings.acknowledgeAboveBytes}
                options={withCurrent(ACK_SIZES, settings.acknowledgeAboveBytes, formatBytes)}
                onChange={(acknowledgeAboveBytes) => set({ acknowledgeAboveBytes })}
                className="w-[120px]"
              />
            </Row>
            <Row label="Preselect safe junk" description="After a junk scan, select the items marked Safe and recommended.">
              <Switch label="Preselect safe junk" checked={settings.preselectSafeJunk} onChange={(preselectSafeJunk) => set({ preselectSafeJunk })} />
            </Row>
            <div className="px-4 py-3 text-[12px] leading-relaxed text-fg-3">
              Kleener always shows every item and the total before removing anything, moves items to the Trash instead of deleting them, and never touches system folders.
            </div>
          </Section>

          <Section title="App">
            <Row label="Reopen last section" description="Start where you left off.">
              <Switch label="Reopen last section" checked={settings.restoreLastSection} onChange={(restoreLastSection) => set({ restoreLastSection })} />
            </Row>
            <Row label="Keep history" description="Remember scans and cleanups on this Mac.">
              <Switch label="Keep history" checked={settings.keepHistory} onChange={(keepHistory) => set({ keepHistory })} />
            </Row>
          </Section>

          <PrivacySection />
          <HistorySection />
          <AboutSection />
        </div>
      </div>
    </>
  );
}

function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between px-1">
        <h2 className="text-[13px] font-semibold text-fg-2">{title}</h2>
        {actions}
      </div>
      <Card className="divide-y divide-line">{children}</Card>
    </section>
  );
}

function Row({ label, description, children, stacked }: { label: string; description?: string; children: ReactNode; stacked?: boolean }) {
  return (
    <div className={stacked ? "px-4 py-3" : "flex items-center gap-4 px-4 py-3"}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">{label}</div>
        {description && <div className="text-[12px] leading-relaxed text-fg-3">{description}</div>}
      </div>
      <div className={stacked ? "mt-2" : "shrink-0"}>{children}</div>
    </div>
  );
}

function PathList({ paths, empty, onChange, addLabel }: { paths: string[]; empty: string; onChange: (paths: string[]) => void; addLabel: string }) {
  const add = async () => {
    const picked = await openDialog({ directory: true, multiple: true, defaultPath: getHome() });
    const list = picked == null ? [] : Array.isArray(picked) ? picked : [picked];
    const next = [...paths];
    for (const p of list) {
      try {
        const resolved = await api.resolveFolder(p);
        if (!next.includes(resolved)) next.push(resolved);
      } catch (e) {
        toast.error("Can’t use that folder", toAppError(e).message);
      }
    }
    if (next.length !== paths.length) onChange(next);
  };
  return (
    <div>
      {paths.length === 0 ? (
        <div className="text-[12.5px] text-fg-3">{empty}</div>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {paths.map((p) => (
            <li key={p} className="flex items-center gap-2 px-3 py-1.5">
              <span className="selectable min-w-0 flex-1 truncate text-[12.5px]" title={p}>
                {tilde(p)}
              </span>
              <button type="button" aria-label={`Remove ${p}`} onClick={() => onChange(paths.filter((x) => x !== p))} className="inline-flex size-5 items-center justify-center rounded text-fg-3 hover:bg-hover hover:text-fg">
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button size="sm" variant="ghost" icon={FolderPlus} className="mt-1.5 -ml-2" onClick={add}>
        {addLabel}
      </Button>
    </div>
  );
}

function PrivacySection() {
  const { fullDiskAccess, checkFullDiskAccess } = useApp();
  const [checking, setChecking] = useState(false);
  return (
    <Section title="Privacy">
      <div className="flex items-center gap-4 px-4 py-3">
        <ShieldCheck size={18} className={fullDiskAccess ? "text-success" : "text-fg-3"} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[13px]">
            Full Disk Access
            {fullDiskAccess ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}
          </div>
          <div className="text-[12px] leading-relaxed text-fg-3">
            Lets Kleener measure Mail, Messages, Safari, app containers and the Trash. Kleener never reads file contents except to compare possible duplicates, and nothing leaves your Mac.
          </div>
          {!fullDiskAccess && <FullDiskAccessHelp className="mt-1.5 text-[12px] leading-relaxed text-fg-2" />}
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            size="sm"
            loading={checking}
            onClick={async () => {
              setChecking(true);
              await checkFullDiskAccess();
              setChecking(false);
            }}
          >
            Check
          </Button>
          <Button size="sm" onClick={() => api.openFullDiskAccessSettings().catch((e) => toast.error("Couldn’t open System Settings", toAppError(e).message))}>
            Open Settings
          </Button>
        </div>
      </div>
    </Section>
  );
}

type HistoryFilter = "all" | "scan" | "cleanup";
type HistorySort = "newest" | "oldest" | "largest";
const WEEKS = 12;

function HistorySection() {
  const history = useApp((s) => s.history);
  const refreshHistory = useApp((s) => s.refreshHistory);
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [sort, setSort] = useState<HistorySort>("newest");
  const [query, setQuery] = useState("");

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = history.filter(
      (h) => (filter === "all" || h.kind === filter) && (!q || h.title.toLowerCase().includes(q) || h.detail.toLowerCase().includes(q)),
    );
    return list.sort((a, b) => (sort === "oldest" ? a.timestamp - b.timestamp : sort === "largest" ? b.bytes - a.bytes : b.timestamp - a.timestamp));
  }, [history, filter, sort, query]);

  const stats = useMemo(() => {
    const today = new Date();
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
    const starts = Array.from({ length: WEEKS }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1 - (WEEKS - i) * 7).getTime());
    const values = new Array(WEEKS).fill(0);
    const counts = new Array(WEEKS).fill(0);
    let total = 0;
    let cleanups = 0;
    let scans = 0;
    for (const h of history) {
      if (h.kind === "scan") {
        scans += 1;
        continue;
      }
      cleanups += 1;
      total += h.bytes;
      if (h.timestamp < starts[0] || h.timestamp >= end) continue;
      const i = Math.min(WEEKS - 1, Math.floor((h.timestamp - starts[0]) / (7 * 86_400_000)));
      values[i] += h.bytes;
      counts[i] += 1;
    }
    const columns = values.map((value, i) => ({
      key: String(starts[i]),
      label: i === WEEKS - 1 ? "This week" : formatShortDate(starts[i]),
      title: i === WEEKS - 1 ? "The last 7 days" : `Week of ${formatShortDate(starts[i])}`,
      value,
      detail: plural(counts[i], "cleanup"),
    }));
    return { columns, total, cleanups, scans };
  }, [history]);
  const clear = async () => {
    const ok = await ask("Remove all scan and cleanup history from this Mac?", { title: "Clear History?", kind: "warning", okLabel: "Clear History" });
    if (!ok) return;
    try {
      await api.clearHistory();
      await refreshHistory();
    } catch (e) {
      toast.error("Couldn’t clear history", toAppError(e).message);
    }
  };
  return (
    <Section
      title="History"
      actions={
        history.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={clear}>
            Clear History…
          </Button>
        ) : null
      }
    >
      {history.length === 0 ? (
        <div className="px-4 py-6 text-center text-[12.5px] text-fg-3">No scans or cleanups yet.</div>
      ) : (
        <>
        <div className="grid grid-cols-1 items-end gap-6 px-4 py-4 sm:grid-cols-[170px_minmax(0,1fr)]">
          <div>
            <div className="text-[11.5px] text-fg-3">Cleaned up in total</div>
            <AnimatedBytes value={stats.total} className="block text-[24px] font-semibold leading-tight" />
            <div className="text-[11.5px] text-fg-2">
              {plural(stats.cleanups, "cleanup")} · {plural(stats.scans, "scan")}
            </div>
          </div>
          <ColumnChart data={stats.columns} format={formatBytes} tickFormat={formatBytesTick} caption="Space cleaned up per week, last 12 weeks" height={72} />
        </div>
        <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          <SegmentedControl
            size="sm"
            label="Show"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "All" },
              { value: "cleanup", label: "Cleanups" },
              { value: "scan", label: "Scans" },
            ]}
          />
          <SearchField value={query} onChange={setQuery} placeholder="Search history" className="w-[180px]" />
          <span className="flex-1" />
          <Select
            label="Sort history"
            value={sort}
            onChange={setSort}
            options={[
              { value: "newest", label: "Newest first" },
              { value: "oldest", label: "Oldest first" },
              { value: "largest", label: "Largest first" },
            ]}
            className="w-[140px]"
          />
        </div>
        {shown.length === 0 && <div className="px-4 py-6 text-center text-[12.5px] text-fg-3">Nothing matches.</div>}
        <ul className="scroll-area max-h-[320px] divide-y divide-line">
          {shown.map((h, i) => (
            <li key={h.id} className="flex animate-rise-in items-center gap-3 px-4 py-2" style={{ animationDelay: staggerDelay(Math.min(i, 12), 25) }}>
              {h.kind === "cleanup" ? <Trash size={14} className="shrink-0 text-success" /> : <ScanSearch size={14} className="shrink-0 text-accent" />}
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px]">{h.title}</div>
                <div className="truncate text-[11.5px] text-fg-3">
                  {formatDateTime(h.timestamp)} · {h.detail}
                  {h.failures > 0 && ` · ${formatCount(h.failures)} failed`}
                </div>
              </div>
              {h.bytes > 0 && <span className="tabular shrink-0 text-[12px] text-fg-2">{formatBytes(h.bytes)}</span>}
            </li>
          ))}
        </ul>
        </>
      )}
    </Section>
  );
}

function AboutSection() {
  const system = useApp((s) => s.system);
  const [cleared, setCleared] = useState(false);
  return (
    <Section title="About">
      <div className="flex items-center gap-3 px-4 py-3">
        <img src={appIcon} alt="" width={44} height={44} draggable={false} className="-my-1 shrink-0" />
        <div className="min-w-0 flex-1 text-[12.5px]">
          <div>Kleener {system?.appVersion}</div>
          <div className="text-fg-3">Free and open source under the MIT License · macOS {system?.osVersion}</div>
        </div>
      </div>
      <div className="flex items-center gap-4 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px]">Duplicate hash cache</div>
          <div className="text-[12px] text-fg-3">Kleener remembers file fingerprints so repeat duplicate scans are faster.</div>
        </div>
        {cleared ? (
          <Badge tone="success" icon={CircleCheck}>
            Cleared
          </Badge>
        ) : (
          <Button
            size="sm"
            onClick={() =>
              api.clearHashCache().then(
                () => setCleared(true),
                (e) => toast.error("Couldn’t clear the cache", toAppError(e).message),
              )
            }
          >
            Clear Cache
          </Button>
        )}
      </div>
      {system && (
        <div className="flex items-center gap-4 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px]">Kleener’s data</div>
            <div className="selectable truncate text-[12px] text-fg-3" title={system.dataDir}>
              {system.dataDir}
            </div>
          </div>
          <Button size="sm" onClick={() => api.revealInFinder([system.dataDir]).catch((e) => toast.error("Couldn’t show in Finder", toAppError(e).message))}>
            Show in Finder
          </Button>
        </div>
      )}
    </Section>
  );
}
