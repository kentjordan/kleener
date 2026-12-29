// Points on a time axis (x) and a log size axis (y). Points without a time
// sit in a separate "No record" band at the left. One hue; points outside the
// current filter step back to gray. The pointer only has to be near a point
// (nearest within 24px), and the list beside the chart is its table.

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/cx";
import { DAY_MS, formatBytes, formatMonthYear, formatShortDate } from "../../lib/format";
import { ChartTooltip } from "./ChartTooltip";

export interface ScatterPoint {
  key: string;
  label: string;
  /** Time (ms), or null when unknown. */
  x: number | null;
  /** Size in bytes (> 0). */
  y: number;
  muted?: boolean;
  detail?: string;
}

interface ScatterPlotProps {
  points: ScatterPoint[];
  caption: string;
  xDomain: [number, number];
  /** Label of the band for points without a time. */
  unknownLabel?: string;
  /** Optional vertical reference line (dashed), labeled with its name. */
  reference?: { x: number; label: string };
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
  height?: number;
  className?: string;
}

const GUTTER = 54;
const PAD_RIGHT = 14;
const PAD_TOP = 18;
const HIT = 24;
const BAND = 64;
const BAND_GAP = 12;

/** Stable horizontal offset in [-1, 1] so points in the band don't stack. */
function jitter(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return ((h >>> 0) / 4294967295) * 2 - 1;
}

export function ScatterPlot({ points, caption, xDomain, unknownLabel = "No record", reference, selectedKey, onSelect, height = 200, className }: ScatterPlotProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<string | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const [x0, x1raw] = xDomain;
  const x1 = Math.max(x1raw, x0 + DAY_MS);
  const hasUnknown = points.some((p) => p.x == null);
  const timeLeft = GUTTER + (hasUnknown ? BAND + BAND_GAP : 0);
  const plotW = Math.max(1, width - timeLeft - PAD_RIGHT);
  const plotH = height - PAD_TOP;
  const sizes = points.map((p) => p.y).filter((v) => v > 0);
  const lo = Math.floor(Math.log10(Math.max(1, Math.min(...(sizes.length ? sizes : [1e6])))));
  const hi = Math.max(lo + 1, Math.ceil(Math.log10(Math.max(...(sizes.length ? sizes : [1e9])))));
  const sx = (t: number) => timeLeft + ((t - x0) / (x1 - x0)) * plotW;
  const sy = (v: number) => PAD_TOP + plotH - ((Math.log10(Math.max(1, v)) - lo) / (hi - lo)) * plotH;

  // Screen position of every point, muted ones first so highlighted ones sit on top.
  const placed = useMemo(
    () =>
      [...points]
        .sort((a, b) => Number(!a.muted) - Number(!b.muted))
        .map((p) => ({ p, x: p.x == null ? GUTTER + BAND / 2 + jitter(p.key) * (BAND / 2 - 9) : sx(p.x), y: sy(p.y) })),
    // sx/sy depend only on the values listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, width, x0, x1, lo, hi, plotH, hasUnknown],
  );

  const yTicks = useMemo(() => {
    const out: number[] = [];
    for (let e = lo; e <= hi; e++) out.push(Math.pow(10, e));
    return out;
  }, [lo, hi]);

  const xTicks = useMemo(() => {
    const span = x1 - x0;
    const count = Math.max(1, Math.min(5, Math.floor(plotW / 110)));
    return Array.from({ length: count + 1 }, (_, i) => {
      const t = x0 + (span * i) / count;
      return { t, label: span > 180 * DAY_MS ? formatMonthYear(t) : formatShortDate(t) };
    });
  }, [x0, x1, plotW]);

  const hovered = hover ? placed.find((q) => q.p.key === hover) ?? null : null;

  const nearest = (clientX: number, clientY: number) => {
    const bounds = box.current?.getBoundingClientRect();
    if (!bounds) return null;
    const px = clientX - bounds.left;
    const py = clientY - bounds.top;
    let best: string | null = null;
    let bestDist = HIT * HIT;
    for (const q of placed) {
      const d = (q.x - px) ** 2 + (q.y - py) ** 2;
      if (d <= bestDist) {
        bestDist = d;
        best = q.p.key;
      }
    }
    return best;
  };

  return (
    <figure className={cx("relative m-0", className)}>
      <figcaption className="sr-only">{caption}</figcaption>
      <div
        ref={box}
        className={cx("relative", hover && onSelect && "cursor-pointer")}
        style={{ height: height + 20 }}
        onMouseMove={(e) => setHover(nearest(e.clientX, e.clientY))}
        onMouseLeave={() => setHover(null)}
        onClick={(e) => {
          const key = nearest(e.clientX, e.clientY);
          if (key) onSelect?.(key);
        }}
        aria-hidden
      >
        {width > 0 && (
          <svg width={width} height={height + 20} className="absolute inset-0 overflow-visible">
            {hasUnknown && (
              <g>
                <rect x={GUTTER} y={PAD_TOP} width={BAND} height={plotH} rx={6} style={{ fill: "var(--k-hover)" }} />
                <text x={GUTTER + BAND / 2} y={height + 14} textAnchor="middle" className="fill-fg-3 text-[10.5px]">
                  {unknownLabel}
                </text>
              </g>
            )}
            {yTicks.map((t) => (
              <g key={t}>
                <line
                  x1={hasUnknown ? timeLeft : GUTTER}
                  x2={width - PAD_RIGHT}
                  y1={sy(t)}
                  y2={sy(t)}
                  strokeWidth={1}
                  shapeRendering="crispEdges"
                  style={{ stroke: t === yTicks[0] ? "var(--k-line-strong)" : "var(--k-line)" }}
                />
                <text x={GUTTER - 8} y={sy(t)} dy="0.32em" textAnchor="end" className="tabular fill-fg-3 text-[10.5px]">
                  {formatBytes(t)}
                </text>
              </g>
            ))}
            {xTicks.map((tick, i) => (
              <text
                key={i}
                x={sx(tick.t)}
                y={height + 14}
                textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}
                className="tabular fill-fg-3 text-[10.5px]"
              >
                {i === xTicks.length - 1 && x1raw >= Date.now() - DAY_MS ? "Today" : tick.label}
              </text>
            ))}
            {reference && reference.x > x0 && reference.x < x1 && (
              <g>
                <line
                  x1={sx(reference.x)}
                  x2={sx(reference.x)}
                  y1={PAD_TOP - 6}
                  y2={PAD_TOP + plotH}
                  strokeWidth={1.5}
                  strokeDasharray="6 4"
                  style={{ stroke: "var(--k-fg-2)" }}
                />
                <text x={sx(reference.x) - 6} y={PAD_TOP - 8} textAnchor="end" className="fill-fg-2 text-[10.5px]">
                  {reference.label}
                </text>
              </g>
            )}
            {placed.map(({ p, x, y }, i) => {
              const selected = p.key === selectedKey;
              const isHover = p.key === hover;
              return (
                <g key={p.key} transform={`translate(${x},${y})`}>
                  <circle
                    r={selected || isHover ? 6 : 4.5}
                    opacity={p.muted && !isHover ? 0.55 : 1}
                    strokeWidth={2}
                    className="animate-pop"
                    style={{
                      fill: p.muted ? "var(--series-rest)" : "var(--series-1)",
                      stroke: "var(--k-card)",
                      transformBox: "fill-box",
                      transformOrigin: "center",
                      animationDelay: `${Math.min(i * 14, 520)}ms`,
                    }}
                  />
                  {selected && <circle r={9} fill="none" strokeWidth={2} style={{ stroke: "var(--k-accent)" }} />}
                </g>
              );
            })}
          </svg>
        )}
        {hovered && (
          <ChartTooltip x={hovered.x} y={hovered.y - 4} width={width} value={formatBytes(hovered.p.y)} label={hovered.p.label} detail={hovered.p.detail} />
        )}
      </div>
    </figure>
  );
}
