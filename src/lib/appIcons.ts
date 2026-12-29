// App icons drawn by macOS, fetched in batches and cached for the session.
// Components read them through useAppIcon; lists can prefetch with
// requestIcons so icons are ready before rows scroll into view.

import { useEffect, useSyncExternalStore } from "react";
import { api } from "./api";

/** Pixels to request for an icon shown at `size` points (2× for Retina). */
export function iconPixels(size: number): number {
  return size <= 16 ? 32 : size <= 32 ? 64 : 128;
}

/** Data URL per icon, or null when macOS had none. */
const cache = new Map<string, string | null>();
const queued = new Map<number, Set<string>>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
let flushTimer: number | null = null;

const keyOf = (path: string, pixels: number) => `${pixels}:${path}`;

/** Fetch icons for app bundles, deduplicated and batched with other requests. */
export function requestIcons(paths: string[], pixels = 64) {
  for (const path of paths) {
    const key = keyOf(path, pixels);
    if (cache.has(key) || inFlight.has(key)) continue;
    let set = queued.get(pixels);
    if (!set) queued.set(pixels, (set = new Set()));
    set.add(path);
  }
  if (queued.size > 0 && flushTimer == null) flushTimer = window.setTimeout(flush, 16);
}

function flush() {
  flushTimer = null;
  const batches = [...queued];
  queued.clear();
  for (const [pixels, set] of batches) {
    const paths = [...set];
    for (const p of paths) inFlight.add(keyOf(p, pixels));
    void fetchIcons(paths, pixels);
  }
}

async function fetchIcons(paths: string[], pixels: number) {
  for (let i = 0; i < paths.length; i += 40) {
    const chunk = paths.slice(i, i + 40);
    try {
      const icons = await api.appIcons(chunk, pixels);
      for (const p of chunk) cache.set(keyOf(p, pixels), icons[p] ?? null);
    } catch {
      // Icons are decorative: fall back to a glyph.
      for (const p of chunk) cache.set(keyOf(p, pixels), null);
    }
    for (const p of chunk) inFlight.delete(keyOf(p, pixels));
    listeners.forEach((l) => l());
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The icon of the app bundle at `path` as a data URL: undefined while it
 * loads, null when there is no app or no icon.
 */
export function useAppIcon(path: string | null | undefined, size: number): string | null | undefined {
  const pixels = iconPixels(size);
  const key = path ? keyOf(path, pixels) : null;
  const url = useSyncExternalStore(subscribe, () => (key ? cache.get(key) : null));
  useEffect(() => {
    if (path) requestIcons([path], pixels);
  }, [path, pixels]);
  return url;
}
