import { describe, expect, it } from "vitest";
import { ageBandOf, locationOf, niceRange, niceTicks, sizeBandOf, sizeBands, tally } from "./bins";
import { DAY_MS, formatBytes, formatBytesLike, formatPercent, splitBytes } from "./format";
import { breadcrumbs, isWithin, removalMatcher, setHome, tilde } from "./paths";
import { squarify } from "./squarify";

describe("formatBytes", () => {
  it("uses decimal units like Finder", () => {
    expect(formatBytes(0)).toBe("Zero KB");
    expect(formatBytes(999)).toBe("999 bytes");
    expect(formatBytes(1000)).toBe("1 KB");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
    expect(formatBytes(15_700_000_000)).toBe("15.7 GB");
    expect(formatBytes(245_000_000_000)).toBe("245 GB");
    expect(formatBytes(2_000_000_000_000)).toBe("2 TB");
  });
  it("splits value and unit", () => {
    expect(splitBytes(11_700_000_000)).toEqual({ value: "11.7", unit: "GB" });
  });
  it("formats small shares", () => {
    expect(formatPercent(1, 1000)).toBe("<1%");
    expect(formatPercent(0, 1000)).toBe("0%");
    expect(formatPercent(500, 1000)).toBe("50%");
  });
});

describe("paths", () => {
  it("shortens the home folder", () => {
    setHome("/Users/alex");
    expect(tilde("/Users/alex")).toBe("~");
    expect(tilde("/Users/alex/Documents")).toBe("~/Documents");
    expect(tilde("/Users/alexandra/Documents")).toBe("/Users/alexandra/Documents");
  });
  it("matches removed paths and their contents only", () => {
    const removed = removalMatcher(["/a/b", "/c"]);
    expect(removed("/a/b")).toBe(true);
    expect(removed("/a/b/c/d")).toBe(true);
    expect(removed("/c/x")).toBe(true);
    expect(removed("/a/bc")).toBe(false);
    expect(removed("/a")).toBe(false);
  });
  it("checks containment on component boundaries", () => {
    expect(isWithin("/a/b", "/a")).toBe(true);
    expect(isWithin("/ab", "/a")).toBe(false);
    expect(isWithin("/x", "/")).toBe(true);
  });
  it("builds breadcrumbs from the root", () => {
    expect(breadcrumbs("/", "/Users/alex").map((c) => c.path)).toEqual(["/", "/Users", "/Users/alex"]);
    expect(breadcrumbs("/Users/alex", "/Users/alex/Music/x").map((c) => c.name)).toEqual(["alex", "Music", "x"]);
    expect(breadcrumbs("/Users/alex", "/elsewhere")).toHaveLength(1);
  });
});

describe("squarify", () => {
  const rect = { x: 0, y: 0, w: 600, h: 400 };
  const values = [500, 300, 120, 60, 10, 6, 3, 1];
  const out = squarify(
    values.map((value, i) => ({ value, data: i })),
    rect,
  );

  it("gives every positive value an area proportional to it", () => {
    const total = values.reduce((a, b) => a + b, 0);
    expect(out).toHaveLength(values.length);
    for (const { rect: r, data } of out) {
      expect(r.w * r.h).toBeCloseTo((values[data] / total) * rect.w * rect.h, 3);
    }
  });

  it("stays inside the bounds without overlaps", () => {
    for (const { rect: r } of out) {
      expect(r.x).toBeGreaterThanOrEqual(-1e-6);
      expect(r.y).toBeGreaterThanOrEqual(-1e-6);
      expect(r.x + r.w).toBeLessThanOrEqual(rect.w + 1e-6);
      expect(r.y + r.h).toBeLessThanOrEqual(rect.h + 1e-6);
    }
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i].rect;
        const b = out[j].rect;
        const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(overlapX > 1e-6 && overlapY > 1e-6).toBe(false);
      }
    }
  });

  it("ignores empty values and empty areas", () => {
    expect(squarify([{ value: 0, data: 0 }], rect)).toEqual([]);
    expect(squarify([{ value: 5, data: 0 }], { x: 0, y: 0, w: 0, h: 10 })).toEqual([]);
  });
});

describe("bins", () => {
  it("builds size bands on a 1-2.5-5 progression from the minimum", () => {
    const bands = sizeBands(100_000_000);
    expect(bands.map((b) => b.min)).toEqual([1e8, 2.5e8, 5e8, 1e9, 2.5e9, 5e9, 1e10]);
    expect(bands[0].label).toBe("100 MB");
    expect(bands[6].label).toBe("10 GB+");
    expect(bands[6].max).toBe(Number.POSITIVE_INFINITY);
    expect(sizeBandOf(bands, 99e6)).toBe("s0");
    expect(sizeBandOf(bands, 2.5e8)).toBe("s1");
    expect(sizeBandOf(bands, 7e9)).toBe("s5");
    expect(sizeBandOf(bands, 5e12)).toBe("s6");
    // A custom minimum starts the first band exactly at it.
    expect(sizeBands(150_000_000)[0].min).toBe(1.5e8);
    expect(sizeBands(150_000_000)[1].min).toBe(2.5e8);
  });
  it("assigns age bands", () => {
    const now = Date.UTC(2026, 0, 1);
    expect(ageBandOf(now - 2 * DAY_MS, now)).toBe("week");
    expect(ageBandOf(now - 20 * DAY_MS, now)).toBe("month");
    expect(ageBandOf(now - 400 * DAY_MS, now)).toBe("two");
    expect(ageBandOf(now - 4000 * DAY_MS, now)).toBe("older");
    expect(ageBandOf(now + DAY_MS, now)).toBe("week");
  });
  it("produces clean ticks", () => {
    expect(niceTicks(0)).toEqual([0]);
    expect(niceTicks(95)).toEqual([0, 50, 100]);
    expect(niceTicks(240e9)).toEqual([0, 100e9, 200e9, 300e9]);
    const r = niceRange(11.2e9, 14.9e9);
    expect(r[0]).toBeLessThanOrEqual(11.2e9);
    expect(r[r.length - 1]).toBeGreaterThanOrEqual(14.9e9);
    expect(niceRange(5, 5).length).toBeGreaterThan(1);
  });
  it("tallies values and counts per key", () => {
    const t = tally([{ k: "a", v: 2 }, { k: "b", v: 3 }, { k: "a", v: 5 }, { k: null, v: 9 }], (x) => x.k, (x) => x.v);
    expect(t.get("a")).toEqual({ value: 7, count: 2 });
    expect(t.get("b")).toEqual({ value: 3, count: 1 });
    expect(t.size).toBe(2);
  });
  it("groups paths by top-level location", () => {
    const home = "/Users/alex";
    expect(locationOf("/Users/alex/Downloads/a.dmg", home)).toEqual({ key: "/Users/alex/Downloads", label: "Downloads" });
    expect(locationOf("/Users/alex/Library/Caches/x/y", home)).toEqual({ key: "/Users/alex/Library/Caches", label: "Library › Caches" });
    expect(locationOf("/Users/alex/notes.txt", home)).toEqual({ key: "/Users/alex", label: "Home folder" });
    expect(locationOf("/Volumes/Ext/a.mov", home)).toEqual({ key: "/Volumes/Ext", label: "Ext" });
    expect(locationOf("/Applications/X.app", home)).toEqual({ key: "/Applications", label: "Applications" });
  });
  it("formats animated figures in the target's unit", () => {
    expect(formatBytesLike(5_000_000_000, 11_700_000_000)).toBe("5.0 GB");
    expect(formatBytesLike(11_700_000_000, 11_700_000_000)).toBe("11.7 GB");
    expect(formatBytesLike(0, 245_000_000_000)).toBe("0 GB");
  });
});
