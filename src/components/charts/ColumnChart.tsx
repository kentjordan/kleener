// Columns for ordered bands (size ranges, ages). One hue; when a filter is
// active the chosen bands keep the hue and the rest step back. Each band is a
// button, so the whole band (not only the painted column) is the hit target,
// and a hidden table carries every value for assistive tech.

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { niceTicks } from "../../lib/bins";
import { cx } from "../../lib/cx";
import { staggerDelay } from "../../lib/motion";
import { ChartTooltip } from "./ChartTooltip";

export interface Column {
  key: string;
  /** Short axis label. */
  label: string;
  /** Full description (tooltip and table). */
  title: string;
  value: number;
  detail?: string;
}

interface ColumnChartProps {
  data: Column[];
  /** Value in the tooltip and table. */
  format: (value: number) => string;
  /** Axis tick label (defaults to `format`). */
  tickFormat?: (value: number) => string;
  caption: string;
  selected?: ReadonlySet<string>;
  onToggle?: (key: string) => void;
  height?: number;
  className?: string;
}

const GUTTER = 44;

export function ColumnChart({ data, format, tickFormat = format, caption, selected, onToggle, height = 116, className }: ColumnChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const max = Math.max(0, ...data.map((d) => d.value));
  const ticks = niceTicks(max, 2);
  const top = ticks[ticks.length - 1] || 1;
  const filtering = !!selected && selected.size > 0;
  const plotWidth = Math.max(0, width - GUTTER);
  const band = data.length ? plotWidth / data.length : 0;
  const columnWidth = Math.min(24, Math.max(6, band * 0.62));
  const shownLabels = useMemo(() => pickLabels(data, band), [data, band]);
  const hovered = hover != null ? data[hover] : null;

  return (
    <figure className={cx("relative m-0", className)} ref={box} onMouseLeave={() => setHover(null)}>
      <div className="relative" style={{ height }}>
        {ticks.map((t) => {
          const y = height - (t / top) * height;
          return (
            <div key={t} aria-hidden className="pointer-events-none absolute inset-x-0" style={{ top: y }}>
              <div className={cx("absolute right-0 h-px", t === 0 ? "bg-line-strong" : "bg-line")} style={{ left: GUTTER }} />
              <span className="tabular absolute -translate-y-1/2 pr-2 text-right text-[10.5px] text-fg-3" style={{ width: GUTTER }}>
                {tickFormat(t)}
              </span>
            </div>
          );
        })}
        <div className="absolute inset-y-0 right-0 flex" style={{ left: GUTTER }}>
          {data.map((d, i) => {
            const active = !filtering || selected!.has(d.key);
            const pct = d.value > 0 ? Math.max(1.5, (d.value / top) * 100) : 0;
            const content = (
              <div
                className="rounded-t-[4px] transition-[height,background-color,filter] duration-500 ease-out"
                style={{
                  width: columnWidth,
                  height: `${pct}%`,
                  background: active ? "var(--series-1)" : "var(--seq-frame)",
                  filter: hover === i ? "brightness(1.12)" : undefined,
                  transformOrigin: "bottom",
                  animation: `grow-y 760ms cubic-bezier(0.22, 1, 0.36, 1) ${staggerDelay(i, 45)} both`,
                }}
              />
            );
            const common = {
              className: cx("flex h-full flex-1 items-end justify-center rounded-md outline-offset-[-2px]", onToggle && "cursor-pointer"),
              onMouseEnter: () => setHover(i),
              onFocus: () => setHover(i),
              onBlur: () => setHover(null),
            };
            return onToggle ? (
              <button
                key={d.key}
                type="button"
                aria-pressed={selected?.has(d.key) ?? false}
                aria-label={`${d.title}: ${format(d.value)}${d.detail ? `, ${d.detail}` : ""}`}
                onClick={() => onToggle(d.key)}
                {...common}
              >
                {content}
              </button>
            ) : (
              <div key={d.key} aria-hidden {...common}>
                {content}
              </div>
            );
          })}
        </div>
      </div>
      <div aria-hidden className="mt-1.5 flex" style={{ paddingLeft: GUTTER }}>
        {data.map((d, i) => (
          <span
            key={d.key}
            className={cx(
              "min-w-0 flex-1 truncate text-center text-[10.5px] transition-colors",
              filtering && selected!.has(d.key) ? "font-medium text-fg" : "text-fg-3",
              !shownLabels.has(i) && "invisible",
            )}
          >
            {d.label}
          </span>
        ))}
      </div>
      {hovered && hover != null && (
        <ChartTooltip
          x={GUTTER + band * (hover + 0.5)}
          y={height - (hovered.value / top) * height}
          width={width}
          value={format(hovered.value)}
          label={hovered.title}
          detail={hovered.detail}
        />
      )}
      <table className="sr-only">
        <caption>{caption}</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.key}>
              <th scope="row">{d.title}</th>
              <td>{format(d.value)}</td>
              {d.detail && <td>{d.detail}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/**
 * Which axis labels to draw when they can't all fit: columns that have data
 * first (so a bar never borrows its neighbor's label), then the empty ones
 * where room is left.
 */
function pickLabels(data: Column[], band: number): Set<number> {
  const all = new Set(data.map((_, i) => i));
  if (band <= 0 || band >= 46) return all;
  const span = Math.ceil(46 / band);
  const taken: number[] = [];
  const fits = (i: number) => taken.every((j) => Math.abs(i - j) >= span);
  for (const pass of [true, false]) {
    data.forEach((d, i) => {
      if ((d.value > 0) === pass && fits(i)) taken.push(i);
    });
  }
  return new Set(taken);
}
