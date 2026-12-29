import { ChevronDown, ChevronLeft, CircleCheck, Copy, RotateCw, ShieldCheck, Trash, TriangleExclamationPoint, WandSparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { AppIcon } from "../components/AppIcon";
import { BarList } from "../components/charts/BarList";
import { FileGlyph, FullDiskAccessBanner, PageHeader, PathText, RowActions, ScanIssues, ScanProgress } from "../components/common";
import { SelectionBar } from "../components/SelectionBar";
import { AnimatedBytes } from "../components/ui/AnimatedNumber";
import { Button, Card, Checkbox, SearchField, SegmentedControl, Select } from "../components/ui/controls";
import { Badge, Banner, EmptyState } from "../components/ui/feedback";
import { cx } from "../lib/cx";
import { formatBytes, formatDuration, formatRelative, plural } from "../lib/format";
import { staggerDelay, usePresence } from "../lib/motion";
import { SMART_SECTION_PAGE } from "../lib/meta";
import type { SmartItem, SmartResult, SmartSection } from "../lib/types";
import { useApp } from "../stores/app";
import { useCleanup } from "../stores/cleanup";
import { smartSelectable, useSmartScan } from "../stores/scans";

export function SmartCleanup() {
  const scan = useSmartScan();
  const navigate = useApp((s) => s.navigate);
  const back = (
    <button
      type="button"
      onClick={() => navigate("overview")}
      className="-ml-2 inline-flex h-7 items-center gap-0.5 rounded-md pl-1 pr-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg"
    >
      <ChevronLeft size={16} /> Overview
    </button>
  );

  const subtitle =
    scan.status === "done" && scan.result
      ? `Scanned ${formatRelative(scan.result.summary.scannedAt)} · took ${formatDuration(scan.result.summary.durationMs)}`
      : "Caches, logs, temporary files, duplicates, installers, old downloads and the Trash";

  return (
    <>
      <PageHeader
        leading={back}
        title="Smart Cleanup"
        subtitle={subtitle}
        actions={
          scan.status !== "scanning" && scan.status !== "idle" ? (
            <Button icon={RotateCw} onClick={() => scan.start()}>
              Scan Again
            </Button>
          ) : null
        }
      />
      {scan.status === "scanning" ? (
        <div className="scroll-area flex-1">
          <ScanProgress
            title="Running Smart Cleanup"
            progress={scan.progress}
            elapsedMs={scan.elapsedMs}
            onCancel={() => scan.cancel()}
            hint="Kleener reads your files to find what can be removed. Nothing is changed until you approve it."
          />
        </div>
      ) : scan.status === "done" && scan.result ? (
        <Results result={scan.result} />
      ) : (
        <div className="scroll-area flex-1">
          <EmptyState
            icon={WandSparkles}
            title={scan.status === "cancelled" ? "Smart Cleanup was stopped" : scan.status === "error" ? "Smart Cleanup couldn’t finish" : "Find space you can safely recover"}
            description={
              scan.status === "error" && scan.error ? (
                <span className="text-danger">{scan.error.message}</span>
              ) : (
                "One scan checks the Trash, app and browser caches, developer caches, logs, temporary files, duplicates, installers, old downloads, app leftovers and large files. You review and approve every item."
              )
            }
          >
            <Button variant="primary" size="lg" icon={WandSparkles} onClick={() => scan.start()}>
              {scan.status === "idle" ? "Start Smart Cleanup" : "Try Again"}
            </Button>
          </EmptyState>
        </div>
      )}
    </>
  );
}

type SafetyFilter = "all" | "safe" | "review";
type SectionSort = "size" | "recommended" | "name";

function Results({ result }: { result: SmartResult }) {
  const { selection, setSelection, selectPaths, toggle } = useSmartScan();
  const begin = useCleanup((s) => s.begin);
  const navigate = useApp((s) => s.navigate);

  const allItems = useMemo(() => result.sections.flatMap((s) => s.items), [result]);
  const byPath = useMemo(() => new Map(allItems.map((i) => [i.path, i])), [allItems]);
  const selectedItems = useMemo(() => [...selection].map((p) => byPath.get(p)).filter((i): i is SmartItem => !!i), [selection, byPath]);
  const selectedBytes = selectedItems.reduce((s, i) => s + i.size, 0);
  const recommended = allItems.filter((i) => i.recommended && smartSelectable(i));
  const [safety, setSafety] = useState<SafetyFilter>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SectionSort>("size");
  const [open, setOpen] = useState<Set<string>>(() => new Set());

  const q = query.trim().toLowerCase();
  const sections = useMemo(() => {
    const list = result.sections
      .filter((s) => safety === "all" || s.safety === safety)
      .map((s) => (q ? { ...s, items: s.items.filter((i) => i.name.toLowerCase().includes(q) || i.path.toLowerCase().includes(q)) } : s))
      .filter((s) => !q || s.items.length > 0);
    return list.sort((a, b) => {
      if (sort === "name") return a.title.localeCompare(b.title);
      if (sort === "recommended") return b.recommendedSize - a.recommendedSize || b.size - a.size;
      return b.size - a.size;
    });
  }, [result, safety, q, sort]);

  const selectedBySection = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of result.sections) m.set(s.kind, s.items.reduce((sum, i) => sum + (selection.has(i.path) ? i.size : 0), 0));
    return m;
  }, [result, selection]);

  const reveal = (kind: string) => {
    setOpen((o) => new Set(o).add(kind));
    requestAnimationFrame(() => document.getElementById(`smart-${kind}`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const clean = () => {
    const sectionOf = new Map<string, SmartSection>();
    for (const s of result.sections) for (const i of s.items) sectionOf.set(i.path, s);
    void begin(
      {
        source: "smart",
        items: selectedItems.map((i) => ({ path: i.path, action: i.inTrash ? "deletePermanently" : "moveToTrash" })),
      },
      {
        groups: result.sections.map((s) => ({
          title: s.title,
          description: s.kind === "trash" ? "Already in the Trash — deleted permanently." : undefined,
          match: (path: string) => sectionOf.get(path) === s,
        })),
      },
    );
  };

  if (result.sections.length === 0) {
    return (
      <div className="scroll-area flex-1">
        <EmptyState
          icon={CircleCheck}
          tone="success"
          title="Nothing to clean up"
          description="Smart Cleanup didn’t find caches, leftovers, duplicates or other items that are safe to suggest."
        />
        <div className="mx-auto max-w-[720px] px-6">
          <ScanIssues issues={result.issues} />
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="scroll-area flex-1">
        <div className="mx-auto flex max-w-[1040px] flex-col gap-4 p-6">
          <Card className="grid grid-cols-1 gap-6 p-6 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
            <div className="flex flex-col">
              <div className="text-[13px] font-medium text-fg-2">Space you can recover</div>
              <AnimatedBytes
                value={result.summary.totalRecoverable}
                duration={1100}
                className="mt-1 inline-flex items-baseline"
                split={{ valueClass: "text-[52px] font-semibold leading-none tracking-tight", unitClass: "ml-2 text-[22px] font-semibold text-fg-2" }}
              />
              <div className="mt-2 text-[13px] text-fg-2">
                {formatBytes(result.summary.recommendedTotal)} recommended · {plural(result.sections.length, "category", "categories")}
              </div>
              <div className="mt-4">
                <div className="flex items-baseline justify-between text-[12px]">
                  <span className="text-fg-2">Selected</span>
                  <span className="tabular font-medium text-fg">
                    {formatBytes(selectedBytes)} of {formatBytes(result.summary.totalRecoverable)}
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full" style={{ background: "var(--meter-track)" }} aria-hidden>
                  <div
                    className="h-full rounded-full transition-[width] duration-500 ease-out"
                    style={{
                      width: `${result.summary.totalRecoverable > 0 ? Math.min(100, (selectedBytes / result.summary.totalRecoverable) * 100) : 0}%`,
                      background: "var(--meter)",
                    }}
                  />
                </div>
              </div>
              <div className="mt-auto flex flex-wrap gap-2 pt-4">
                <Button onClick={() => setSelection(new Set(recommended.map((i) => i.path)))}>Select Recommended</Button>
                <Button variant="ghost" disabled={selection.size === 0} onClick={() => setSelection(new Set())}>
                  Deselect All
                </Button>
              </div>
            </div>
            <BarList
              dense
              rows={result.sections.map((s) => ({ key: s.kind, label: s.title, value: s.size, part: selectedBySection.get(s.kind) ?? 0 }))}
              caption="Space found in each category, and how much of it is selected"
              legend={{ part: "Selected", rest: "Not selected" }}
              onOpen={reveal}
            />
          </Card>

          <div className="flex flex-wrap items-center gap-2">
            <SearchField value={query} onChange={setQuery} placeholder="Find an item" className="w-[220px]" />
            <SegmentedControl
              label="Safety"
              value={safety}
              onChange={setSafety}
              options={[
                { value: "all", label: "All" },
                { value: "safe", label: "Safe to remove" },
                { value: "review", label: "Review" },
              ]}
            />
            <span className="flex-1" />
            <Select
              label="Sort categories"
              value={sort}
              onChange={setSort}
              options={[
                { value: "size", label: "Largest first" },
                { value: "recommended", label: "Most recommended" },
                { value: "name", label: "Name" },
              ]}
              className="w-[170px]"
            />
          </div>

          {!result.fullDiskAccess && (
            <FullDiskAccessBanner context="Without it, Kleener can’t look inside the Trash or app containers, so some items may be missing from this report." />
          )}
          {!result.trashComplete && result.fullDiskAccess && (
            <Banner tone="warning" title="Some Trash folders couldn’t be read">
              Items in those folders aren’t included.
            </Banner>
          )}

          {sections.map((section, i) => (
            <SectionCard
              key={section.kind}
              index={i}
              section={section}
              selection={selection}
              open={open.has(section.kind) || q !== ""}
              onOpenChange={(on) =>
                setOpen((o) => {
                  const next = new Set(o);
                  if (on) next.add(section.kind);
                  else next.delete(section.kind);
                  return next;
                })
              }
              onToggle={toggle}
              onSelectAll={(paths, on) => selectPaths(paths, on)}
              onOpenPage={() => navigate(SMART_SECTION_PAGE[section.kind])}
            />
          ))}
          {sections.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-8 text-center text-[12.5px] text-fg-3 animate-fade-in">
              Nothing matches these filters.
              <Button
                size="sm"
                onClick={() => {
                  setQuery("");
                  setSafety("all");
                }}
              >
                Clear Filters
              </Button>
            </div>
          )}
          <ScanIssues issues={result.issues} />
        </div>
      </div>
      <SelectionBar count={selectedItems.length} bytes={selectedBytes} hint="Select the items you want to remove.">
        <Button variant="primary" icon={Trash} disabled={selectedItems.length === 0} onClick={clean}>
          Review & Clean…
        </Button>
      </SelectionBar>
    </>
  );
}

const PAGE_LIMIT = 100;

interface SectionCardProps {
  index: number;
  section: SmartSection;
  selection: Set<string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (path: string, on?: boolean) => void;
  onSelectAll: (paths: string[], on: boolean) => void;
  onOpenPage: () => void;
}

function SectionCard({ index, section, selection, open, onOpenChange, onToggle, onSelectAll, onOpenPage }: SectionCardProps) {
  const [showAll, setShowAll] = useState(false);
  // Keep the rows while the section collapses, so it can animate closed.
  const { mounted } = usePresence(open, 360);
  const selectable = section.items.filter(smartSelectable);
  const selectedHere = selectable.filter((i) => selection.has(i.path));
  const selectedBytes = selectedHere.reduce((s, i) => s + i.size, 0);
  const all = selectable.length > 0 && selectedHere.length === selectable.length;
  const some = selectedHere.length > 0 && !all;
  const items = showAll ? section.items : section.items.slice(0, PAGE_LIMIT);

  return (
    <div id={`smart-${section.kind}`} className="scroll-mt-4 animate-rise-in" style={{ animationDelay: staggerDelay(index, 45) }}>
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-3">
        <Checkbox
          checked={all}
          indeterminate={some}
          disabled={selectable.length === 0}
          onChange={(on) => onSelectAll(selectable.map((i) => i.path), on)}
          label={`Select all in ${section.title}`}
        />
        <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => onOpenChange(!open)} aria-expanded={open}>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-[14px] font-semibold">{section.title}</span>
              {section.safety === "safe" ? (
                <Badge tone="success" icon={ShieldCheck} title="Every item here is regenerated automatically or was already discarded.">
                  Safe to remove
                </Badge>
              ) : (
                <Badge tone="warning" icon={TriangleExclamationPoint} title="Only you can tell whether you still need these.">
                  Review
                </Badge>
              )}
            </div>
            <div className="truncate text-[12px] text-fg-2">{section.description}</div>
          </div>
          <div className="w-[120px] shrink-0 text-right">
            <div className="tabular text-[14px] font-semibold">{formatBytes(section.size)}</div>
            <div className="text-[11.5px] text-fg-3">
              {selectedHere.length > 0 ? `${formatBytes(selectedBytes)} selected` : plural(section.count, "item")}
            </div>
            <div className="ml-auto mt-1 h-1 w-full overflow-hidden rounded-full" style={{ background: "var(--meter-track)" }} aria-hidden>
              <div
                className="h-full rounded-full transition-[width] duration-500 ease-out"
                style={{ width: `${section.size > 0 ? Math.min(100, (selectedBytes / section.size) * 100) : 0}%`, background: "var(--meter)" }}
              />
            </div>
          </div>
          <ChevronDown size={16} className={cx("shrink-0 text-fg-3 transition-transform duration-300", open && "rotate-180")} />
        </button>
      </div>
      <div className="collapsible" data-open={open}>
        <div>
        {mounted && (
        <div className="border-t border-line">
          {section.kind === "duplicates" && (
            <div className="flex items-center gap-2 bg-bg/60 px-4 py-2 text-[12px] text-fg-2">
              <Copy size={13} />
              One copy of each file is always kept. To choose which copy, use Duplicates.
              <button type="button" className="text-accent hover:underline" onClick={onOpenPage}>
                Open Duplicates
              </button>
            </div>
          )}
          <ul className="divide-y divide-line">
            {items.map((item, index) => {
              const groupStart =
                section.kind === "duplicates" && item.dupGroup != null && (index === 0 || items[index - 1].dupGroup !== item.dupGroup);
              return (
                <SmartRow
                  key={item.path}
                  item={item}
                  checked={selection.has(item.path)}
                  onToggle={onToggle}
                  separated={groupStart && index > 0}
                  enter={index < 20 ? index : null}
                />
              );
            })}
          </ul>
          {section.items.length > PAGE_LIMIT && !showAll && (
            <div className="border-t border-line px-4 py-2">
              <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
                Show all {section.items.length} items
              </Button>
            </div>
          )}
          {section.more > 0 && (
            <div className="border-t border-line px-4 py-2 text-[12px] text-fg-2">
              {plural(section.more, "more item")} not shown.{" "}
              <button type="button" className="text-accent hover:underline" onClick={onOpenPage}>
                See all in {section.kind === "largeFiles" ? "Large Files" : "the full view"}
              </button>
            </div>
          )}
        </div>
        )}
        </div>
      </div>
    </Card>
    </div>
  );
}

function SmartRow({
  item,
  checked,
  onToggle,
  separated,
  enter,
}: {
  item: SmartItem;
  checked: boolean;
  onToggle: (path: string, on?: boolean) => void;
  separated: boolean;
  enter: number | null;
}) {
  const selectable = smartSelectable(item);
  return (
    <li
      className={cx(
        "group flex items-center gap-3 px-4 py-2 transition-colors hover:bg-hover",
        separated && "border-t-2 border-t-line-strong",
        checked && "bg-selected/50",
        enter != null && "animate-rise-in",
      )}
      style={enter != null ? { animationDelay: staggerDelay(enter, 18) } : undefined}
      onClick={() => selectable && onToggle(item.path)}
    >
      <Checkbox checked={checked} disabled={!selectable} onChange={(on) => onToggle(item.path, on)} label={`Select ${item.name}`} />
      {item.appPath ? (
        <AppIcon path={item.appPath} size={20} />
      ) : (
        <span className="flex size-5 shrink-0 items-center justify-center">
          <FileGlyph kind={item.kind} isDir={item.isDir} />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px]">{item.name}</span>
          {item.group && <span className="shrink-0 truncate text-[11.5px] text-fg-3">{item.group}</span>}
          {item.keep && <Badge tone="accent">Keep</Badge>}
          {item.inUse && (
            <Badge tone="warning" title={item.inUse}>
              In use
            </Badge>
          )}
          {item.protectedReason && <Badge title={item.protectedReason}>Protected</Badge>}
        </div>
        <PathText path={item.path} parent className="text-[11.5px] text-fg-3" />
        <div className="truncate text-[11.5px] text-fg-2" title={[item.reason, ...item.warnings].join("\n")}>
          {item.inUse ?? item.reason}
          {item.warnings.length > 0 && <span className="text-warning"> · {item.warnings.join(" ")}</span>}
        </div>
      </div>
      <RowActions path={item.path} quickLook={!item.isDir} className="opacity-0 transition-opacity group-hover:opacity-100" />
      <span className="tabular w-[76px] shrink-0 text-right text-[12.5px] text-fg-2">{formatBytes(item.size)}</span>
    </li>
  );
}
