// One store per scan type, with the rules for keeping each result consistent
// after items are removed.

import { create } from "zustand";
import { api } from "../lib/api";
import { onRemoved } from "../lib/events";
import type {
  AnalyzerSummary,
  AppsResult,
  DuplicateGroup,
  DuplicatesRequest,
  DuplicatesResult,
  JunkItem,
  JunkResult,
  LargeFilesRequest,
  LargeFilesResult,
  OverviewSnapshot,
  SmartItem,
  SmartResult,
  SmartSection,
  TrashResult,
  TreeEntry,
} from "../lib/types";
import { useApp } from "./app";
import { createScanStore } from "./scan";

const sum = <T>(items: T[], size: (item: T) => number) => items.reduce((total, item) => total + size(item), 0);

// --------------------------------------------------------------- overview

export const useOverviewScan = createScanStore<OverviewSnapshot>(api.startOverviewScan, {
  onComplete: (result) => {
    useApp.getState().setOverview(result);
    void useApp.getState().refreshDisk();
    void useApp.getState().refreshHistory();
  },
});

// --------------------------------------------------------------- analyzer

export const useAnalyzerScan = createScanStore<AnalyzerSummary, string>(api.startAnalyzerScan, {
  onComplete: () => void useApp.getState().refreshHistory(),
  // A cancelled scan leaves the previous tree in place on the backend.
  onCancelled: () => api.analyzerSummary(),
});

/**
 * Sizes of analyzer entries that have been listed, so a selection spanning
 * several folders can be totalled while only one folder is shown.
 */
export const useAnalyzerSizes = create<{ sizes: ReadonlyMap<string, number>; remember: (entries: TreeEntry[]) => void }>((set, get) => ({
  sizes: new Map(),
  remember: (entries) => {
    const sizes = new Map(get().sizes);
    for (const entry of entries) sizes.set(entry.path, entry.size);
    set({ sizes });
  },
}));

// After the web view reloads, the backend may still hold the last tree.
api.analyzerSummary().then(
  (summary) => {
    if (summary && useAnalyzerScan.getState().status === "idle") {
      useAnalyzerScan.setState({ status: "done", result: summary, finishedAt: Date.now() });
    }
  },
  () => {},
);

// The backend updates its tree when items are removed; fetch the new totals.
onRemoved(() => {
  if (useAnalyzerScan.getState().result) {
    api.analyzerSummary().then(
      (summary) => summary && useAnalyzerScan.setState({ result: summary }),
      () => {},
    );
  }
});

// ------------------------------------------------------------ large files

export const useLargeFilesScan = createScanStore<LargeFilesResult, LargeFilesRequest>(api.startLargeFilesScan, {
  onComplete: () => void useApp.getState().refreshHistory(),
  prune: (result, isRemoved) => {
    const removed = result.items.filter((i) => isRemoved(i.path));
    if (removed.length === 0) return result;
    return {
      ...result,
      items: result.items.filter((i) => !isRemoved(i.path)),
      qualifying: Math.max(0, result.qualifying - removed.length),
      qualifyingBytes: Math.max(0, result.qualifyingBytes - sum(removed, (i) => i.size)),
    };
  },
});

// ------------------------------------------------------------- duplicates

export function pruneDuplicateGroups(groups: DuplicateGroup[], isRemoved: (path: string) => boolean): DuplicateGroup[] {
  const out: DuplicateGroup[] = [];
  for (const group of groups) {
    const files = group.files.filter((f) => !isRemoved(f.path));
    if (files.length === group.files.length) {
      out.push(group);
      continue;
    }
    if (files.length < 2) continue;
    const fixed = files.some((f) => f.keep) ? files : files.map((f, i) => ({ ...f, keep: i === 0 }));
    out.push({ ...group, files: fixed, reclaimable: group.size * (fixed.length - 1) });
  }
  return out;
}

export const useDuplicatesScan = createScanStore<DuplicatesResult, DuplicatesRequest>(api.startDuplicatesScan, {
  onComplete: () => void useApp.getState().refreshHistory(),
  prune: (result, isRemoved) => {
    const groups = pruneDuplicateGroups(result.groups, isRemoved);
    return {
      ...result,
      groups,
      totalReclaimable: sum(groups, (g) => g.reclaimable),
      duplicateFiles: sum(groups, (g) => g.files.length - 1),
    };
  },
});

// ------------------------------------------------------------------- junk

export function junkSelectable(item: JunkItem): boolean {
  return !item.inUse;
}

export const useJunkScan = createScanStore<JunkResult>(api.startJunkScan, {
  onComplete: () => void useApp.getState().refreshHistory(),
  defaultSelection: (result) =>
    useApp.getState().settings?.preselectSafeJunk === false
      ? []
      : result.items.filter((i) => i.recommended && junkSelectable(i)).map((i) => i.path),
  prune: (result, isRemoved) => {
    const items = result.items.filter((i) => !isRemoved(i.path));
    if (items.length === result.items.length) return result;
    const categories = result.categories.map((c) => {
      const of = items.filter((i) => i.category === c.category);
      return {
        ...c,
        size: sum(of, (i) => i.size),
        recommendedSize: sum(
          of.filter((i) => i.recommended),
          (i) => i.size,
        ),
        count: of.length,
      };
    });
    return {
      ...result,
      items,
      categories,
      total: sum(items, (i) => i.size),
      recommendedTotal: sum(
        items.filter((i) => i.recommended),
        (i) => i.size,
      ),
    };
  },
});

// ------------------------------------------------------------------- apps

export const useAppsScan = createScanStore<AppsResult>(api.startAppsScan, {
  prune: (result, isRemoved) => {
    const apps = result.apps.filter((a) => !isRemoved(a.path));
    if (apps.length === result.apps.length) return result;
    return { ...result, apps, totalSize: sum(apps, (a) => a.size) };
  },
});

// ------------------------------------------------------------------ trash

export const useTrashScan = createScanStore<TrashResult>(api.startTrashScan, {
  prune: (result, isRemoved) => {
    const items = result.items.filter((i) => !isRemoved(i.path));
    if (items.length === result.items.length) return result;
    const locations = result.locations.map((l) => {
      const of = items.filter((i) => i.path.startsWith(`${l.path}/`));
      return l.accessible ? { ...l, size: sum(of, (i) => i.size), itemCount: of.length } : l;
    });
    return { ...result, items, locations, totalSize: sum(items, (i) => i.size), totalItems: items.length };
  },
});

// ------------------------------------------------------------------ smart

export function smartSelectable(item: SmartItem): boolean {
  return !item.keep && !item.protectedReason && !item.inUse;
}

function recomputeSection(section: SmartSection, items: SmartItem[]): SmartSection {
  const removable = items.filter((i) => !i.keep && !i.protectedReason);
  return {
    ...section,
    items,
    size: sum(removable, (i) => i.size),
    recommendedSize: sum(
      removable.filter((i) => i.recommended),
      (i) => i.size,
    ),
    count: removable.length,
  };
}

export const useSmartScan = createScanStore<SmartResult>(api.startSmartScan, {
  onComplete: (result) => {
    const app = useApp.getState();
    app.setSmartSummary(result.summary);
    app.setOverview(result.overview);
    void app.refreshDisk();
    void app.refreshHistory();
  },
  defaultSelection: (result) =>
    result.sections.flatMap((s) => s.items.filter((i) => i.recommended && smartSelectable(i)).map((i) => i.path)),
  prune: (result, isRemoved) => {
    let changed = false;
    const sections: SmartSection[] = [];
    for (const section of result.sections) {
      let items = section.items.filter((i) => !isRemoved(i.path));
      if (items.length === section.items.length) {
        sections.push(section);
        continue;
      }
      changed = true;
      if (section.kind === "duplicates") {
        // Drop groups that no longer have a second copy.
        const counts = new Map<number, number>();
        for (const i of items) if (i.dupGroup != null) counts.set(i.dupGroup, (counts.get(i.dupGroup) ?? 0) + 1);
        items = items.filter((i) => i.dupGroup == null || (counts.get(i.dupGroup) ?? 0) > 1);
      }
      const next = recomputeSection(section, items);
      if (next.count > 0) sections.push(next);
    }
    if (!changed) return result;
    const summarySections = sections.map((s) => ({
      kind: s.kind,
      title: s.title,
      action: s.action,
      size: s.size,
      recommendedSize: s.recommendedSize,
      count: s.count,
    }));
    const summary = {
      ...result.summary,
      sections: summarySections,
      totalRecoverable: sum(sections, (s) => s.size),
      recommendedTotal: sum(sections, (s) => s.recommendedSize),
    };
    useApp.getState().setSmartSummary(summary);
    return { ...result, sections, summary };
  },
});
