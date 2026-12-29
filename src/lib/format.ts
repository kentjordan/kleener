// Formatting helpers. Sizes use decimal units, like Finder (1 GB = 10⁹ bytes).

const UNITS = ["KB", "MB", "GB", "TB", "PB"];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "Zero KB";
  if (bytes < 1000) return `${bytes} bytes`;
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${trimZeros(value.toFixed(digits))} ${UNITS[unit]}`;
}

/**
 * Format `bytes` in the unit and precision that `reference` would use, so an
 * animated figure counts within one unit instead of jumping between them.
 */
export function formatBytesLike(bytes: number, reference: number): string {
  if (bytes === reference || !Number.isFinite(reference) || reference < 1000) return formatBytes(Math.round(bytes));
  let ref = reference / 1000;
  let unit = 0;
  while (ref >= 1000 && unit < UNITS.length - 1) {
    ref /= 1000;
    unit += 1;
  }
  const digits = ref >= 100 ? 0 : ref >= 10 ? 1 : 2;
  const value = Math.max(0, bytes) / Math.pow(1000, unit + 1);
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

/** Axis tick label: "0" at the baseline, otherwise like formatBytes. */
export function formatBytesTick(bytes: number): string {
  return bytes <= 0 ? "0" : formatBytes(bytes);
}

/** Number and unit separately, for large display figures. */
export function splitBytes(bytes: number): { value: string; unit: string } {
  const [value, unit] = formatBytes(bytes).split(" ");
  return { value, unit };
}

function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

const numberFormat = new Intl.NumberFormat(undefined);
const compactFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

export function formatCount(n: number): string {
  return numberFormat.format(n);
}

export function formatCompact(n: number): string {
  return compactFormat.format(n);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

export function formatPercent(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  const p = (part / whole) * 100;
  if (p > 0 && p < 1) return "<1%";
  return `${Math.round(p)}%`;
}

const shortDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const monthYearFormat = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** "Dec 12" */
export function formatShortDate(ms: number): string {
  return shortDateFormat.format(new Date(ms));
}

/** "Dec 2025" */
export function formatMonthYear(ms: number): string {
  return monthYearFormat.format(new Date(ms));
}

/** "3:40 PM" */
export function formatTime(ms: number): string {
  return timeFormat.format(new Date(ms));
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

export function formatDate(ms: number | null | undefined): string {
  if (!ms) return "—";
  return dateFormat.format(new Date(ms));
}

export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return dateTimeFormat.format(new Date(ms));
}

export function formatRelative(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "—";
  const seconds = Math.round((ms - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return "just now";
  if (abs < 3600) return relativeFormat.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return relativeFormat.format(Math.round(seconds / 3600), "hour");
  if (abs < 86_400 * 30) return relativeFormat.format(Math.round(seconds / 86_400), "day");
  if (abs < 86_400 * 365) return relativeFormat.format(Math.round(seconds / (86_400 * 30)), "month");
  return relativeFormat.format(Math.round(seconds / (86_400 * 365)), "year");
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return `${m} min${rest ? ` ${rest} s` : ""}`;
}

export const DAY_MS = 86_400_000;
