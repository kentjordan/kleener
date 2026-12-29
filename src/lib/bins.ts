// Grouping and binning used by the charts and their filters. Everything here
// works on scan results already in memory; nothing is estimated.

import { formatBytes } from "./format";
import { DAY_MS } from "./format";

// ------------------------------------------------------------------ tally

export interface Tally {
  value: number;
  count: number;
}

/** Sum `valueOf` and count items per key (items with a null key are skipped). */
export function tally<T>(items: Iterable<T>, keyOf: (item: T) => string | null, valueOf: (item: T) => number): Map<string, Tally> {
  const out = new Map<string, Tally>();
  for (const item of items) {
    const key = keyOf(item);
    if (key == null) continue;
    const entry = out.get(key);
    if (entry) {
      entry.value += valueOf(item);
      entry.count += 1;
    } else {
      out.set(key, { value: valueOf(item), count: 1 });
    }
  }
  return out;
}

// -------------------------------------------------------------- age bands

export interface Band {
  key: string;
  /** Short label for an axis. */
  label: string;
  /** Full description for tooltips and the table view. */
  title: string;
}

interface AgeBand extends Band {
  maxDays: number;
}

export const AGE_BANDS: AgeBand[] = [
  { key: "week", label: "< 1 wk", title: "Less than a week ago", maxDays: 7 },
  { key: "month", label: "1–4 wk", title: "1 to 4 weeks ago", maxDays: 30 },
  { key: "half", label: "1–6 mo", title: "1 to 6 months ago", maxDays: 182 },
  { key: "year", label: "6–12 mo", title: "6 to 12 months ago", maxDays: 365 },
  { key: "two", label: "1–2 yr", title: "1 to 2 years ago", maxDays: 730 },
  { key: "five", label: "2–5 yr", title: "2 to 5 years ago", maxDays: 1826 },
  { key: "older", label: "5+ yr", title: "More than 5 years ago", maxDays: Number.POSITIVE_INFINITY },
];

/** Age band of a timestamp (ms). Future timestamps count as the newest band. */
export function ageBandOf(ms: number, now = Date.now()): string {
  const days = Math.max(0, (now - ms) / DAY_MS);
  return (AGE_BANDS.find((b) => days < b.maxDays) ?? AGE_BANDS[AGE_BANDS.length - 1]).key;
}

// ------------------------------------------------------------- size bands

export interface SizeBand extends Band {
  min: number;
  /** Exclusive upper bound; Infinity for the last band. */
  max: number;
}

const STEPS = [1, 2.5, 5];

/** Edges on a 1 – 2.5 – 5 progression, starting at `min`. */
export function sizeBands(min: number, count = 7): SizeBand[] {
  const floor = Math.max(1, min);
  const edges = [floor];
  let exponent = Math.floor(Math.log10(floor));
  while (edges.length < count) {
    for (const step of STEPS) {
      const edge = step * Math.pow(10, exponent);
      if (edge > edges[edges.length - 1] * 1.0001 && edges.length < count) edges.push(edge);
    }
    exponent += 1;
  }
  return edges.map((lo, i) => {
    const hi = i + 1 < edges.length ? edges[i + 1] : Number.POSITIVE_INFINITY;
    const last = hi === Number.POSITIVE_INFINITY;
    return {
      key: `s${i}`,
      label: last ? `${formatBytes(lo)}+` : formatBytes(lo),
      title: last ? `${formatBytes(lo)} and larger` : `${formatBytes(lo)} to ${formatBytes(hi)}`,
      min: lo,
      max: hi,
    };
  });
}

export function sizeBandOf(bands: SizeBand[], size: number): string {
  for (let i = bands.length - 1; i >= 0; i--) {
    if (size >= bands[i].min) return bands[i].key;
  }
  return bands[0]?.key ?? "s0";
}

// ------------------------------------------------------------------ ticks

function niceStep(rough: number): number {
  if (!(rough > 0)) return 1;
  const exponent = Math.floor(Math.log10(rough));
  const base = Math.pow(10, exponent);
  const fraction = rough / base;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * base;
}

/** Clean ticks from zero up to at least `max`. */
export function niceTicks(max: number, target = 3): number[] {
  if (!(max > 0)) return [0];
  const step = niceStep(max / target);
  const ticks = [0];
  while (ticks[ticks.length - 1] < max - step * 1e-9) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

/** Clean ticks spanning [min, max] without forcing zero (for trends). */
export function niceRange(min: number, max: number, target = 3): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (max - min < Math.max(1, Math.abs(max)) * 1e-6) {
    const pad = Math.max(Math.abs(max) * 0.05, 1);
    min -= pad;
    max += pad;
  }
  const step = niceStep((max - min) / target);
  const lo = Math.max(0, Math.floor(min / step) * step);
  const ticks = [lo];
  while (ticks[ticks.length - 1] < max - step * 1e-9) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

// --------------------------------------------------------------- location

/**
 * The folder an item sits in, one level below the home folder (two inside
 * ~/Library), for "where is the space" breakdowns.
 */
export function locationOf(path: string, home: string): { key: string; label: string } {
  const homePrefix = home.endsWith("/") ? home : `${home}/`;
  if (home && path.startsWith(homePrefix)) {
    const parts = path.slice(homePrefix.length).split("/");
    if (parts.length === 1) return { key: home, label: "Home folder" };
    if (parts[0] === "Library" && parts.length > 2) {
      return { key: `${homePrefix}Library/${parts[1]}`, label: `Library › ${parts[1]}` };
    }
    return { key: `${homePrefix}${parts[0]}`, label: parts[0] };
  }
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "Volumes" && parts.length > 1) return { key: `/Volumes/${parts[1]}`, label: parts[1] };
  if (parts[0] === "Users" && parts[1] === "Shared") return { key: "/Users/Shared", label: "Shared" };
  if (parts.length <= 1) return { key: "/", label: "Macintosh HD" };
  return { key: `/${parts[0]}`, label: parts[0] };
}
