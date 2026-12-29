// Review → confirm → progress → report. Every item is listed with its full
// path, the total to be recovered is shown up front, and nothing is removed
// until the user explicitly confirms.

import { useVirtualizer } from "@tanstack/react-virtual";
import {
  CircleCheck,
  CircleExclamationPoint,
  CircleStop,
  Trash,
  TriangleExclamationPoint,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../lib/cx";
import { formatBytes, formatCount, plural } from "../lib/format";
import { staggerDelay, useFresh } from "../lib/motion";
import type { CleanupAction, CleanupPlan, PlanItem } from "../lib/types";
import { useApp } from "../stores/app";
import { emptyTrashViaFinder, useCleanup, type ReviewGroup } from "../stores/cleanup";
import { FileGlyph } from "./common";
import { AnimatedBytes } from "./ui/AnimatedNumber";
import { Button, Checkbox } from "./ui/controls";
import { Badge, Banner, ProgressBar, Spinner } from "./ui/feedback";
import { Modal } from "./ui/Modal";

export function CleanupDialog() {
  const state = useCleanup();
  const { phase, close } = state;
  const open = phase !== "closed";
  const locked = phase === "running" || phase === "preparing";
  return (
    <Modal open={open} onClose={close} locked={locked} width={680} labelledBy="cleanup-title">
      {phase === "preparing" && <Preparing count={state.request?.items.length ?? 0} />}
      {phase === "review" && state.plan && <Review plan={state.plan} groups={state.options.groups} title={state.options.title} />}
      {phase === "running" && <Running />}
      {phase === "done" && <Report />}
      {phase === "error" && <Failure />}
    </Modal>
  );
}

function Preparing({ count }: { count: number }) {
  return (
    <div className="flex items-center gap-3 px-6 py-8">
      <Spinner size={18} className="text-accent" />
      <div>
        <div id="cleanup-title" className="text-[14px] font-semibold">
          Checking {plural(count, "item")}…
        </div>
        <div className="text-[12.5px] text-fg-2">Each item is verified again before anything can be removed.</div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ review

type Row =
  | { type: "header"; title: string; description?: string; count: number; bytes: number }
  | { type: "item"; item: PlanItem; showAction: boolean };

function buildRows(plan: CleanupPlan, groups?: ReviewGroup[]): Row[] {
  const buckets: { title: string; description?: string; items: PlanItem[] }[] = [];
  if (groups && groups.length) {
    for (const g of groups) buckets.push({ title: g.title, description: g.description, items: [] });
    const other = { title: "Other items", items: [] as PlanItem[] };
    for (const item of plan.items) {
      const i = groups.findIndex((g) => g.match(item.path));
      (i >= 0 ? buckets[i] : other).items.push(item);
    }
    if (other.items.length) buckets.push(other);
  } else {
    const byAction = (a: CleanupAction) => plan.items.filter((i) => i.action === a);
    buckets.push({
      title: "Move to the Trash",
      description: "You can put these back from the Trash until it is emptied.",
      items: byAction("moveToTrash"),
    });
    buckets.push({
      title: "Delete permanently",
      description: "These are already in the Trash. Deleting them can’t be undone.",
      items: byAction("deletePermanently"),
    });
  }
  const mixed = plan.trashCount > 0 && plan.deleteCount > 0;
  const rows: Row[] = [];
  const nonEmpty = buckets.filter((b) => b.items.length > 0);
  for (const b of nonEmpty) {
    if (nonEmpty.length > 1 || groups?.length) {
      rows.push({
        type: "header",
        title: b.title,
        description: b.description,
        count: b.items.length,
        bytes: b.items.reduce((s, i) => s + i.size, 0),
      });
    }
    for (const item of [...b.items].sort((x, y) => y.size - x.size)) rows.push({ type: "item", item, showAction: mixed && !!groups?.length });
  }
  return rows;
}

const ITEM_HEIGHT = 46;
const ITEM_WARN_HEIGHT = 64;

function rowHeight(row: Row) {
  if (row.type === "header") return row.description ? 50 : 34;
  return row.item.warnings.length ? ITEM_WARN_HEIGHT : ITEM_HEIGHT;
}

function Review({ plan, groups, title }: { plan: CleanupPlan; groups?: ReviewGroup[]; title?: string }) {
  const { execute, close } = useCleanup();
  const [acknowledged, setAcknowledged] = useState(false);
  const [typed, setTyped] = useState("");
  const [showRejected, setShowRejected] = useState(false);
  const rows = useMemo(() => buildRows(plan, groups), [plan, groups]);
  const fresh = useFresh(plan.id);
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => rowHeight(rows[i]),
    overscan: 8,
  });

  const permanent = plan.deleteCount > 0;
  const onlyPermanent = permanent && plan.trashCount === 0;
  const nothing = plan.items.length === 0;
  const typingOk = !plan.requiresTyping || typed.trim() === plan.confirmationWord;
  const ackOk = !plan.requiresAcknowledgement || acknowledged;
  const canConfirm = !nothing && typingOk && ackOk;
  const warnings = plan.items.filter((i) => i.warnings.length > 0).length;

  const heading =
    title ??
    (nothing
      ? "Nothing can be removed"
      : onlyPermanent
        ? `Permanently delete ${plural(plan.items.length, "item")}?`
        : `Move ${plural(plan.items.length, "item")} to the Trash?`);

  const confirmLabel = onlyPermanent ? "Delete Permanently" : permanent ? "Remove Items" : "Move to Trash";

  return (
    <>
      <div className="flex items-start gap-3.5 px-6 pb-4 pt-5">
        <div className={cx("flex size-10 shrink-0 items-center justify-center rounded-xl", permanent ? "bg-danger-soft text-danger" : "bg-accent-soft text-accent")}>
          {permanent ? <TriangleExclamationPoint size={20} /> : <Trash size={20} />}
        </div>
        <div className="min-w-0 flex-1">
          <h2 id="cleanup-title" className="text-[15px] font-semibold leading-snug">
            {heading}
          </h2>
          <p className="mt-0.5 text-[12.5px] leading-relaxed text-fg-2">
            {nothing
              ? "None of the selected items passed the safety checks. Nothing will be changed."
              : "Review the full list below. Nothing is changed until you confirm."}
          </p>
        </div>
        {!nothing && (
          <div className="shrink-0 text-right">
            <div className="text-[11px] text-fg-3">{permanent && !onlyPermanent ? "Total recovered" : onlyPermanent ? "Space recovered" : "Will be moved"}</div>
            <div className="text-[24px] font-semibold leading-tight">{formatBytes(plan.totalBytes)}</div>
          </div>
        )}
      </div>

      {!nothing && (
        <div className="flex flex-wrap gap-x-5 gap-y-1 border-y border-line bg-bg/50 px-6 py-2 text-[12px] text-fg-2">
          {plan.trashCount > 0 && (
            <span>
              <span className="font-medium text-fg">{plural(plan.trashCount, "item")}</span> to the Trash · {formatBytes(plan.trashBytes)}
            </span>
          )}
          {plan.deleteCount > 0 && (
            <span className="text-danger">
              <span className="font-medium">{plural(plan.deleteCount, "item")}</span> deleted permanently · {formatBytes(plan.deleteBytes)}
            </span>
          )}
          {plan.merged > 0 && <span>{plural(plan.merged, "selected item")} inside selected folders included with them</span>}
          {warnings > 0 && (
            <span className="text-warning">
              <TriangleExclamationPoint size={12} className="mr-1 inline -translate-y-px" />
              {plural(warnings, "item")} with warnings
            </span>
          )}
        </div>
      )}

      {plan.rejected.length > 0 && (
        <div className="px-6 pt-3">
          <Banner
            tone="warning"
            title={`${plural(plan.rejected.length, "item")} won’t be removed`}
            actions={
              <Button size="sm" variant="ghost" onClick={() => setShowRejected(!showRejected)}>
                {showRejected ? "Hide" : "Show"}
              </Button>
            }
          >
            They failed a safety check, changed since the scan, or must be kept.
            {showRejected && (
              <ul className="selectable mt-2 max-h-32 space-y-1.5 overflow-auto pr-1">
                {plan.rejected.map((r) => (
                  <li key={r.path}>
                    <div className="break-all font-medium text-fg">{r.path}</div>
                    <div>{r.reason}</div>
                  </li>
                ))}
              </ul>
            )}
          </Banner>
        </div>
      )}

      {!nothing && (
        <div ref={scroller} className="scroll-area mx-6 mt-3 max-h-[300px] min-h-[120px] rounded-lg border border-line" tabIndex={0} aria-label="Items to remove">
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((v) => {
              const row = rows[v.index];
              const enter = fresh && v.index < 12;
              return (
                <div key={v.key} style={{ position: "absolute", top: 0, left: 0, right: 0, height: v.size, transform: `translateY(${v.start}px)` }}>
                  <div className={cx("h-full", enter && "animate-rise-in")} style={enter ? { animationDelay: staggerDelay(v.index, 35) } : undefined}>
                    {row.type === "header" ? (
                      <div className="flex h-full flex-col justify-center border-b border-line bg-bg/70 px-3">
                        <div className="flex items-center gap-2 text-[12px] font-semibold text-fg">
                          <span className="flex-1">{row.title}</span>
                          <span className="tabular font-normal text-fg-2">
                            {formatCount(row.count)} · {formatBytes(row.bytes)}
                          </span>
                        </div>
                        {row.description && <div className="text-[11.5px] text-fg-2">{row.description}</div>}
                      </div>
                    ) : (
                      <PlanRow item={row.item} showAction={row.showAction} />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!nothing && (plan.requiresAcknowledgement || plan.requiresTyping) && (
        <div className="mx-6 mt-3 space-y-2.5 rounded-lg bg-bg/60 px-3.5 py-3">
          {plan.requiresAcknowledgement && (
            <label className="flex cursor-pointer items-start gap-2.5 text-[12.5px] leading-relaxed">
              <Checkbox checked={acknowledged} onChange={setAcknowledged} label="Acknowledge" className="mt-0.5" />
              <span>
                {permanent
                  ? `I understand that ${plural(plan.deleteCount, "item")} (${formatBytes(plan.deleteBytes)}) will be deleted permanently and can’t be recovered.`
                  : `I have reviewed these ${plural(plan.items.length, "item")} (${formatBytes(plan.totalBytes)}) and want to move them to the Trash.`}
              </span>
            </label>
          )}
          {plan.requiresTyping && (
            <label className="flex items-center gap-2.5 text-[12.5px]">
              <span className="text-fg-2">
                Type <span className="font-semibold text-fg">{plan.confirmationWord}</span> to confirm
              </span>
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                aria-label={`Type ${plan.confirmationWord} to confirm`}
                className="selectable h-7 w-36 rounded-md border border-line-strong bg-card px-2 text-[13px] outline-none focus-visible:border-danger focus-visible:outline-2 focus-visible:outline-danger/30 dark:bg-raised"
              />
            </label>
          )}
        </div>
      )}

      <div className="mt-4 flex items-center justify-end gap-2 border-t border-line px-6 py-3.5">
        <Button data-autofocus onClick={close}>
          {nothing ? "Close" : "Cancel"}
        </Button>
        {!nothing && (
          <Button
            variant={permanent ? "danger" : "primary"}
            icon={Trash}
            disabled={!canConfirm}
            onClick={() => execute(plan.requiresAcknowledgement ? acknowledged : true, plan.requiresTyping ? typed.trim() : null)}
          >
            {confirmLabel}
          </Button>
        )}
      </div>
    </>
  );
}

function PlanRow({ item, showAction }: { item: PlanItem; showAction: boolean }) {
  return (
    <div className="flex h-full items-center gap-2.5 border-b border-line px-3 last:border-0">
      <FileGlyph isDir={item.isDir} size={15} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12.5px] font-medium">{item.name}</span>
          {showAction && item.action === "deletePermanently" && <Badge tone="danger">Permanent</Badge>}
        </div>
        <div className="selectable truncate text-[11.5px] text-fg-2" title={item.path}>
          {item.path}
        </div>
        {item.warnings.length > 0 && (
          <div className="truncate text-[11.5px] text-warning" title={item.warnings.join("\n")}>
            <TriangleExclamationPoint size={11} className="mr-1 inline -translate-y-px" />
            {item.warnings.join(" ")}
          </div>
        )}
      </div>
      <span className="tabular shrink-0 text-[12.5px] text-fg-2">{formatBytes(item.size)}</span>
    </div>
  );
}

// ----------------------------------------------------------------- running

function Running() {
  const { progress, stop } = useCleanup();
  const [stopping, setStopping] = useState(false);
  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  return (
    <div className="px-6 py-6">
      <h2 id="cleanup-title" className="text-[15px] font-semibold">
        Removing items…
      </h2>
      <div className="mt-0.5 text-[12.5px] text-fg-2">
        {formatCount(done)} of {formatCount(total)} · {formatBytes(progress?.bytes ?? 0)}
      </div>
      <ProgressBar value={total > 0 ? done / total : null} className="mt-4" label="Removal progress" />
      <div className="selectable mt-2 h-4 truncate text-[11.5px] text-fg-3" title={progress?.currentPath}>
        {progress?.currentPath}
      </div>
      <div className="mt-5 flex justify-end">
        <Button
          icon={CircleStop}
          loading={stopping}
          onClick={() => {
            setStopping(true);
            stop();
          }}
        >
          {stopping ? "Stopping…" : "Stop"}
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ report

function Report() {
  const { report, close, finderRetries, retryWithFinder } = useCleanup();
  const navigate = useApp((s) => s.navigate);
  const [emptying, setEmptying] = useState(false);
  if (!report) return null;
  const removedBytes = report.trashedBytes + report.deletedBytes;
  const trashed = report.removed.filter((r) => r.action === "moveToTrash").length;
  const deleted = report.removed.length - trashed;
  const ok = report.failed.length === 0 && !report.cancelled;

  return (
    <>
      <div className="flex items-start gap-3.5 px-6 pb-4 pt-5">
        <div className={cx("flex size-10 shrink-0 items-center justify-center rounded-xl animate-pop", ok ? "bg-success-soft text-success" : "bg-warning-soft text-warning")}>
          {ok ? <SuccessMark /> : <TriangleExclamationPoint size={20} />}
        </div>
        <div className="min-w-0 flex-1">
          <h2 id="cleanup-title" className="text-[15px] font-semibold">
            {report.cancelled ? "Stopped" : ok ? "Done" : "Finished with some problems"}
          </h2>
          <div className="mt-0.5 space-y-0.5 text-[12.5px] text-fg-2">
            {trashed > 0 && <div>Moved {plural(trashed, "item")} to the Trash ({formatBytes(report.trashedBytes)}).</div>}
            {deleted > 0 && <div>Deleted {plural(deleted, "item")} permanently ({formatBytes(report.deletedBytes)}).</div>}
            {report.removed.length === 0 && <div>No items were removed.</div>}
            {report.cancelled && <div>Items that weren’t processed are unchanged.</div>}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[11px] text-fg-3">{report.deletedBytes > 0 && report.trashedBytes === 0 ? "Recovered" : "Removed"}</div>
          <AnimatedBytes value={removedBytes} duration={1000} className="block text-[24px] font-semibold leading-tight" />
        </div>
      </div>

      {report.trashedBytes > 0 && (
        <div className="px-6">
          <Banner
            tone="info"
            title="The space is freed when you empty the Trash"
            actions={
              <>
                <Button
                  size="sm"
                  onClick={() => {
                    close();
                    navigate("trash");
                  }}
                >
                  Open Trash
                </Button>
                <Button
                  size="sm"
                  loading={emptying}
                  onClick={async () => {
                    setEmptying(true);
                    await emptyTrashViaFinder();
                    setEmptying(false);
                  }}
                >
                  Empty Trash…
                </Button>
              </>
            }
          >
            Until then you can put items back from the Trash in Finder. Emptying asks Finder to confirm first.
          </Banner>
        </div>
      )}

      {report.failed.length > 0 && (
        <div className="px-6 pt-3">
          <div className="mb-1.5 text-[12.5px] font-semibold">{plural(report.failed.length, "item")} couldn’t be removed</div>
          <ul className="scroll-area max-h-[240px] divide-y divide-line rounded-lg border border-line">
            {report.failed.map((f) => {
              const retry = finderRetries[f.path];
              return (
                <li key={f.path} className="flex items-center gap-3 px-3 py-2">
                  <CircleExclamationPoint size={15} className="shrink-0 text-danger" />
                  <div className="min-w-0 flex-1">
                    <div className="selectable break-all text-[12px] font-medium">{f.path}</div>
                    <div className="text-[11.5px] text-fg-2">{f.error.message}</div>
                  </div>
                  {f.finderCanRetry &&
                    (retry === "done" ? (
                      <Badge tone="success" icon={CircleCheck}>
                        Moved
                      </Badge>
                    ) : (
                      <Button size="sm" loading={retry === "pending"} onClick={() => retryWithFinder(f.path)} title="Finder can ask for an administrator password when needed.">
                        Try with Finder
                      </Button>
                    ))}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="mt-4 flex justify-end border-t border-line px-6 py-3.5">
        <Button variant="primary" data-autofocus onClick={close}>
          Done
        </Button>
      </div>
    </>
  );
}

/** A check mark that draws itself: the circle first, then the tick. */
function SuccessMark() {
  return (
    <svg viewBox="0 0 24 24" width={22} height={22} fill="none" aria-hidden>
      <circle
        cx="12"
        cy="12"
        r="9.25"
        stroke="currentColor"
        strokeWidth="1.8"
        pathLength={1}
        strokeDasharray="1"
        className="animate-draw"
        style={{ transform: "rotate(-90deg)", transformOrigin: "center" }}
      />
      <path
        d="M7.6 12.4l3 3 5.8-6.3"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        strokeDasharray="1"
        className="animate-draw"
        style={{ animationDelay: "420ms", animationDuration: "520ms" }}
      />
    </svg>
  );
}

// ----------------------------------------------------------------- failure

function Failure() {
  const { error, request, options, begin, close } = useCleanup();
  useEffect(() => {
    // Errors here are rare; log them for diagnosis.
    if (error) console.warn("cleanup failed", error);
  }, [error]);
  return (
    <>
      <div className="flex items-start gap-3.5 px-6 pb-2 pt-5">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-danger-soft text-danger">
          <CircleExclamationPoint size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 id="cleanup-title" className="text-[15px] font-semibold">
            Nothing was removed
          </h2>
          <p className="selectable mt-0.5 text-[12.5px] leading-relaxed text-fg-2">{error?.message ?? "Something went wrong."}</p>
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2 border-t border-line px-6 py-3.5">
        <Button onClick={close}>Close</Button>
        {request && error?.code !== "protected" && (
          <Button variant="primary" data-autofocus onClick={() => begin(request, options)}>
            Review Again
          </Button>
        )}
      </div>
    </>
  );
}
