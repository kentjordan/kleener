// Ranked horizontal bars with the name and figure on each row: the list is
// its own table view. One hue; when rows act as filters, the chosen rows keep
// the hue and the others step back. Optionally a second, darker part inside
// each bar (e.g. "selected" within "found"), explained by a small legend.

import { Check, ChevronRight, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx";
import { formatBytes } from "../../lib/format";
import { staggerDelay } from "../../lib/motion";

export interface BarRow {
  key: string;
  label: string;
  value: number;
  /** Portion of `value` drawn in the stronger color. */
  part?: number;
  detail?: string;
  icon?: LucideIcon;
  /** A larger leading picture (such as an app icon) beside the label and bar. */
  media?: ReactNode;
  disabled?: boolean;
}

interface BarListProps {
  rows: BarRow[];
  caption: string;
  format?: (value: number) => string;
  /** Scale maximum; defaults to the largest value. */
  max?: number;
  selected?: ReadonlySet<string>;
  /** Rows act as filters (pressed state, check mark). */
  onToggle?: (key: string) => void;
  /** Rows lead somewhere else (chevron); use instead of onToggle. */
  onOpen?: (key: string) => void;
  /** Names for the two bar parts, shown as a legend when `part` is used. */
  legend?: { part: string; rest: string };
  className?: string;
  /** Tighter rows for side panels. */
  dense?: boolean;
}

export function BarList({ rows, caption, format = formatBytes, max, selected, onToggle, onOpen, legend, className, dense }: BarListProps) {
  const top = max ?? Math.max(0, ...rows.map((r) => r.value));
  const filtering = !!selected && selected.size > 0;
  const twoPart = rows.some((r) => r.part != null);

  return (
    <figure className={cx("m-0", className)}>
      <figcaption className="sr-only">{caption}</figcaption>
      {twoPart && legend && (
        <div aria-hidden className="mb-1.5 flex items-center gap-3 px-2 text-[11px] text-fg-2">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2.5 rounded-[2px]" style={{ background: "var(--series-1)" }} />
            {legend.part}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2.5 rounded-[2px]" style={{ background: "var(--seq-frame)" }} />
            {legend.rest}
          </span>
        </div>
      )}
      {/* One column that may be narrower than the rows' content, so long labels truncate instead of widening the list. */}
      <ul className="grid grid-cols-1 gap-0.5">
        {rows.map((row, i) => {
          const on = filtering && selected!.has(row.key);
          const muted = filtering && !on;
          const pct = top > 0 && row.value > 0 ? Math.max(1, (row.value / top) * 100) : 0;
          const partPct = row.part != null && row.value > 0 ? Math.min(100, (row.part / row.value) * 100) : 100;
          const Icon = row.icon;
          const content = (
            <>
              <div className="flex items-center gap-2">
                {Icon && <Icon size={13} strokeWidth={1.9} className="shrink-0 text-fg-3" aria-hidden />}
                <span className={cx("min-w-0 flex-1 truncate text-left", on ? "font-medium text-fg" : "text-fg")}>{row.label}</span>
                {row.detail && <span className="tabular shrink-0 text-[11.5px] text-fg-3">{row.detail}</span>}
                <span className="tabular shrink-0 font-medium text-fg">{format(row.value)}</span>
                {onToggle && (
                  <span
                    aria-hidden
                    className={cx(
                      "inline-flex size-3.5 shrink-0 items-center justify-center rounded-full transition-all duration-200",
                      on ? "scale-100 bg-accent text-white opacity-100" : "scale-50 opacity-0",
                    )}
                  >
                    <Check size={9} strokeWidth={3.5} />
                  </span>
                )}
                {onOpen && <ChevronRight size={13} aria-hidden className="shrink-0 text-fg-3 transition-transform group-hover:translate-x-0.5" />}
              </div>
              <div aria-hidden className={cx("w-full", dense ? "mt-1 h-[5px]" : "mt-1.5 h-[6px]")}>
                <div
                  className="flex h-full gap-[2px] overflow-hidden rounded-r-[3px] transition-[width] duration-500 ease-out"
                  style={{
                    width: `${pct}%`,
                    transformOrigin: "left",
                    animation: `grow-x 760ms cubic-bezier(0.22, 1, 0.36, 1) ${staggerDelay(i, 40)} both`,
                  }}
                >
                  {partPct > 0 && (
                    <div
                      className="h-full shrink-0 transition-[width,background-color] duration-500 ease-out"
                      style={{ width: `${partPct}%`, background: muted ? "var(--seq-frame)" : "var(--series-1)" }}
                    />
                  )}
                  {partPct < 100 && <div className="h-full min-w-[2px] flex-1" style={{ background: "var(--seq-frame)" }} />}
                </div>
              </div>
            </>
          );
          const body = row.media ? (
            <div className="flex items-center gap-2.5">
              {row.media}
              <div className="min-w-0 flex-1">{content}</div>
            </div>
          ) : (
            content
          );
          const rowClass = cx("w-full rounded-md px-2 text-[12.5px]", dense ? "py-1" : "py-1.5");
          return (
            <li key={row.key}>
              {onToggle ? (
                <button
                  type="button"
                  aria-pressed={on}
                  disabled={row.disabled}
                  onClick={() => onToggle(row.key)}
                  className={cx(rowClass, "pressable block text-left hover:bg-hover disabled:opacity-50", on && "bg-selected hover:bg-selected")}
                >
                  {body}
                </button>
              ) : onOpen ? (
                <button type="button" disabled={row.disabled} onClick={() => onOpen(row.key)} className={cx(rowClass, "pressable group block text-left hover:bg-hover disabled:opacity-50")}>
                  {body}
                </button>
              ) : (
                <div className={rowClass}>{body}</div>
              )}
            </li>
          );
        })}
      </ul>
    </figure>
  );
}
