// Capacity bar: a thin segmented bar (2px surface gaps, free space as the
// track) plus a list that is both its legend and its table view.

import { useState } from "react";
import { cx } from "../../lib/cx";
import { formatBytes, formatPercent } from "../../lib/format";

export interface Segment {
  key: string;
  label: string;
  color: string;
  bytes: number;
}

interface StorageBarProps {
  segments: Segment[];
  /** Capacity; whatever the segments don't fill is shown as the track. */
  total: number;
  height?: number;
  className?: string;
  /** Label of the unfilled remainder in the tooltip. */
  restLabel?: string;
}

export function StorageBar({ segments, total, height = 10, className, restLabel = "Available" }: StorageBarProps) {
  const [hover, setHover] = useState<{ index: number; x: number } | null>(null);
  const used = segments.reduce((s, x) => s + Math.max(0, x.bytes), 0);
  const rest = Math.max(0, total - used);
  const visible = segments.filter((s) => s.bytes > 0);
  const hovered = hover == null ? null : hover.index < visible.length ? visible[hover.index] : null;
  const tooltip =
    hover == null ? null : hovered ? { label: hovered.label, bytes: hovered.bytes } : { label: restLabel, bytes: rest };

  return (
    <div className={cx("relative", className)} onMouseLeave={() => setHover(null)}>
      <div aria-hidden className="flex w-full gap-[2px] overflow-hidden rounded-full" style={{ height }}>
        {visible.map((s, i) => (
          <div
            key={s.key}
            className="h-full transition-[flex-grow,opacity] duration-500 ease-out first:rounded-l-full"
            style={{
              flexGrow: s.bytes,
              flexBasis: 0,
              minWidth: 3,
              background: s.color,
              opacity: hover && hover.index !== i ? 0.55 : 1,
            }}
            onMouseMove={(e) => setHover({ index: i, x: relX(e) })}
          />
        ))}
        {rest > 0 && (
          <div
            className="h-full rounded-r-full bg-track transition-[flex-grow] duration-500 ease-out"
            style={{ flexGrow: rest, flexBasis: 0, minWidth: 3 }}
            onMouseMove={(e) => setHover({ index: visible.length, x: relX(e) })}
          />
        )}
      </div>
      {tooltip && hover && (
        <div
          className="pointer-events-none absolute bottom-full z-10 mb-2 -translate-x-1/2 whitespace-nowrap rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[12px] shadow-lg shadow-black/15 animate-fade-in"
          style={{ left: hover.x }}
        >
          <div className="font-medium text-fg">{tooltip.label}</div>
          <div className="text-fg-2">
            {formatBytes(tooltip.bytes)} · {formatPercent(tooltip.bytes, total)}
          </div>
        </div>
      )}
    </div>
  );
}

function relX(e: React.MouseEvent<HTMLDivElement>) {
  const parent = e.currentTarget.parentElement?.getBoundingClientRect();
  return parent ? e.clientX - parent.left : 0;
}

interface LegendListProps {
  segments: Segment[];
  total: number;
  className?: string;
  onSelect?: (key: string) => void;
}

/** Swatch, name, size and share for each segment — the bar's legend and table. */
export function LegendList({ segments, total, className, onSelect }: LegendListProps) {
  return (
    <ul className={cx("grid gap-x-8 gap-y-0.5", className)}>
      {segments.map((s) => {
        const content = (
          <>
            <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: s.color }} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-left text-fg">{s.label}</span>
            <span className="tabular text-fg">{formatBytes(s.bytes)}</span>
            <span className="tabular w-10 text-right text-fg-3">{formatPercent(s.bytes, total)}</span>
          </>
        );
        return (
          <li key={s.key}>
            {onSelect ? (
              <button
                type="button"
                onClick={() => onSelect(s.key)}
                className="flex h-7 w-full items-center gap-2.5 rounded-md px-1.5 text-[13px] hover:bg-hover"
              >
                {content}
              </button>
            ) : (
              <div className="flex h-7 items-center gap-2.5 px-1.5 text-[13px]">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Single-hue meter for a value relative to the largest in a list. */
export function SizeMeter({ value, max, className, grow }: { value: number; max: number; className?: string; grow?: string | false }) {
  const pct = max > 0 ? Math.max(value > 0 ? 1.5 : 0, (value / max) * 100) : 0;
  return (
    <div className={cx("h-1 overflow-hidden rounded-full", className)} style={{ background: "var(--meter-track)" }} aria-hidden>
      <div
        className={cx("h-full origin-left rounded-full transition-[width] duration-500 ease-out", grow != null && grow !== false && "animate-grow-x")}
        style={{ width: `${Math.min(100, pct)}%`, background: "var(--meter)", animationDelay: grow || undefined }}
      />
    </div>
  );
}

/** Disk usage meter with status colors for nearly full disks. */
export function DiskMeter({ used, total, className }: { used: number; total: number; className?: string }) {
  const ratio = total > 0 ? used / total : 0;
  const color = ratio >= 0.95 ? "var(--k-danger)" : ratio >= 0.85 ? "var(--k-warning)" : "var(--meter)";
  return (
    <div className={cx("h-1.5 overflow-hidden rounded-full bg-track", className)} aria-hidden>
      <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${Math.min(100, ratio * 100)}%`, background: color }} />
    </div>
  );
}
