// A single series over time: 2px line on a zero baseline with a light wash,
// the latest value labeled at the end, and a crosshair that snaps to the
// nearest reading (pointer or arrow keys). A hidden table lists the readings.

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { niceTicks } from "../../lib/bins";
import { cx } from "../../lib/cx";
import { DAY_MS, formatDateTime, formatShortDate, formatTime } from "../../lib/format";
import { ChartTooltip } from "./ChartTooltip";

export interface TrendPoint {
  t: number;
  value: number;
}

interface TrendChartProps {
  /** Readings in ascending time order. */
  points: TrendPoint[];
  caption: string;
  format: (value: number) => string;
  tickFormat?: (value: number) => string;
  /** Visible time range; defaults to the data's extent. */
  domain?: [number, number];
  height?: number;
  className?: string;
}

const GUTTER = 52;
const PAD_RIGHT = 10;
const PAD_TOP = 22;

export function TrendChart({ points, caption, format, tickFormat = format, domain, height = 150, className }: TrendChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const t0 = domain?.[0] ?? points[0]?.t ?? 0;
  const t1 = Math.max(domain?.[1] ?? points[points.length - 1]?.t ?? 1, t0 + 1);
  const max = Math.max(0, ...points.map((p) => p.value));
  const ticks = niceTicks(max * 1.05, 3);
  const top = ticks[ticks.length - 1] || 1;
  const plotW = Math.max(1, width - GUTTER - PAD_RIGHT);
  const plotH = height - PAD_TOP;
  const x = (t: number) => GUTTER + ((t - t0) / (t1 - t0)) * plotW;
  const y = (v: number) => PAD_TOP + plotH - (v / top) * plotH;

  const { line, area } = useMemo(() => {
    if (points.length === 0 || width === 0) return { line: "", area: "" };
    const coords = points.map((p) => `${x(p.t).toFixed(1)},${y(p.value).toFixed(1)}`);
    const line = `M${coords.join("L")}`;
    const baseline = (PAD_TOP + plotH).toFixed(1);
    const area = `${line}L${x(points[points.length - 1].t).toFixed(1)},${baseline}L${x(points[0].t).toFixed(1)},${baseline}Z`;
    return { line, area };
    // x and y depend only on the values below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, width, t0, t1, top, plotH]);

  const xTicks = useMemo(() => {
    const span = t1 - t0;
    const count = Math.max(2, Math.min(5, Math.floor(plotW / 110)));
    const out: { t: number; label: string }[] = [];
    for (let i = 0; i <= count; i++) {
      const t = t0 + (span * i) / count;
      out.push({ t, label: span < 2 * DAY_MS ? formatTime(t) : formatShortDate(t) });
    }
    return out;
  }, [t0, t1, plotW]);

  const nearest = (clientX: number) => {
    const bounds = box.current?.getBoundingClientRect();
    if (!bounds || points.length === 0) return null;
    const t = t0 + ((clientX - bounds.left - GUTTER) / plotW) * (t1 - t0);
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(points[lo - 1].t - t) < Math.abs(points[lo].t - t)) lo -= 1;
    return lo;
  };

  const last = points[points.length - 1];
  const current = active != null ? points[active] : null;
  const showMarkers = points.length <= 16;
  const daily = useMemo(() => {
    const byDay = new Map<string, TrendPoint>();
    for (const p of points) byDay.set(new Date(p.t).toDateString(), p);
    return [...byDay.values()].slice(-60);
  }, [points]);

  return (
    <figure className={cx("relative m-0", className)}>
      <div
        ref={box}
        role="img"
        aria-label={`${caption}. Latest: ${last ? format(last.value) : "no readings"}. Use the arrow keys to step through readings.`}
        tabIndex={points.length > 0 ? 0 : -1}
        className="relative rounded-md outline-offset-2"
        style={{ height: height + 20 }}
        onMouseMove={(e) => setActive(nearest(e.clientX))}
        onMouseLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
        onKeyDown={(e) => {
          if (points.length === 0) return;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            const step = e.key === "ArrowLeft" ? -1 : 1;
            setActive((a) => Math.min(points.length - 1, Math.max(0, (a ?? points.length - 1) + (a == null ? 0 : step))));
          }
        }}
      >
        {width > 0 && (
          <svg width={width} height={height + 20} className="absolute inset-0 overflow-visible" aria-hidden>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={GUTTER} x2={width - PAD_RIGHT} y1={y(t)} y2={y(t)} strokeWidth={1} shapeRendering="crispEdges" style={{ stroke: t === 0 ? "var(--k-line-strong)" : "var(--k-line)" }} />
                <text x={GUTTER - 8} y={y(t)} dy="0.32em" textAnchor="end" className="tabular fill-fg-3 text-[10.5px]">
                  {tickFormat(t)}
                </text>
              </g>
            ))}
            {xTicks.map((tick, i) => (
              <text
                key={i}
                x={x(tick.t)}
                y={height + 14}
                textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}
                className="tabular fill-fg-3 text-[10.5px]"
              >
                {tick.label}
              </text>
            ))}
            {points.length > 1 && (
              <>
                <path d={area} opacity={0.1} className="animate-fade-in" style={{ fill: "var(--series-1)" }} />
                <path
                  key={`${t0}-${t1}`}
                  d={line}
                  fill="none"
                  style={{ stroke: "var(--series-1)" }}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  pathLength={1}
                  strokeDasharray={1}
                  className="animate-draw"
                />
              </>
            )}
            {showMarkers &&
              points.map((p, i) => (
                <circle key={p.t} cx={x(p.t)} cy={y(p.value)} r={4} strokeWidth={2} className="animate-pop" style={{ fill: "var(--series-1)", stroke: "var(--k-card)", transformBox: "fill-box", transformOrigin: "center", animationDelay: `${200 + i * 40}ms` }} />
              ))}
            {current && (
              <>
                <line x1={x(current.t)} x2={x(current.t)} y1={PAD_TOP} y2={PAD_TOP + plotH} strokeWidth={1} shapeRendering="crispEdges" style={{ stroke: "var(--k-line-strong)" }} />
                <circle cx={x(current.t)} cy={y(current.value)} r={5} strokeWidth={2} style={{ fill: "var(--series-1)", stroke: "var(--k-card)" }} />
              </>
            )}
            {last && !current && (
              <>
                {!showMarkers && <circle cx={x(last.t)} cy={y(last.value)} r={4} strokeWidth={2} style={{ fill: "var(--series-1)", stroke: "var(--k-card)" }} />}
                <text
                  x={x(last.t)}
                  y={y(last.value) - 10}
                  textAnchor={x(last.t) > width - 70 ? "end" : "middle"}
                  className="tabular fill-fg text-[11.5px] font-semibold"
                >
                  {format(last.value)}
                </text>
              </>
            )}
          </svg>
        )}
        {current && active != null && (
          <ChartTooltip x={x(current.t)} y={y(current.value)} width={width} value={format(current.value)} label={formatDateTime(current.t)} />
        )}
      </div>
      <table className="sr-only">
        <caption>{caption}</caption>
        <tbody>
          {daily.map((p) => (
            <tr key={p.t}>
              <th scope="row">{formatDateTime(p.t)}</th>
              <td>{format(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
