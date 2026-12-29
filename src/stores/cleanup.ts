// The removal flow: prepare a plan on the backend (which validates every
// item), show it for review, execute it only after explicit confirmation,
// then report what happened.

import { Channel } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { create } from "zustand";
import { api, toAppError } from "../lib/api";
import { emitRemoved } from "../lib/events";
import { formatBytes } from "../lib/format";
import type { AppError, CleanupPlan, CleanupProgress, CleanupReport, CleanupRequest } from "../lib/types";
import { useApp } from "./app";
import { useTrashScan } from "./scans";
import { toast } from "./toasts";

export interface ReviewGroup {
  title: string;
  description?: string;
  /** Whether a plan item belongs to this group; the first matching group wins. */
  match: (path: string) => boolean;
}

export interface CleanupOptions {
  /** Dialog title, e.g. “Uninstall Docker”. */
  title?: string;
  /** Optional grouping of items in the review list. */
  groups?: ReviewGroup[];
  onFinished?: (report: CleanupReport) => void;
}

export type CleanupPhase = "closed" | "preparing" | "review" | "running" | "done" | "error";

interface CleanupState {
  phase: CleanupPhase;
  request: CleanupRequest | null;
  options: CleanupOptions;
  plan: CleanupPlan | null;
  progress: CleanupProgress | null;
  report: CleanupReport | null;
  error: AppError | null;
  /** Paths whose Finder retry is in flight or done. */
  finderRetries: Record<string, "pending" | "done" | "failed">;

  begin: (request: CleanupRequest, options?: CleanupOptions) => Promise<void>;
  execute: (acknowledged: boolean, typed: string | null) => Promise<void>;
  stop: () => void;
  close: () => void;
  retryWithFinder: (path: string) => Promise<void>;
}

export const useCleanup = create<CleanupState>((set, get) => ({
  phase: "closed",
  request: null,
  options: {},
  plan: null,
  progress: null,
  report: null,
  error: null,
  finderRetries: {},

  begin: async (request, options = {}) => {
    if (get().phase === "running") return;
    if (request.items.length === 0) return;
    set({
      phase: "preparing",
      request,
      options,
      plan: null,
      progress: null,
      report: null,
      error: null,
      finderRetries: {},
    });
    try {
      const plan = await api.prepareCleanup(request);
      if (get().request !== request) {
        api.discardCleanup(plan.id).catch(() => {});
        return;
      }
      set({ phase: "review", plan });
    } catch (error) {
      if (get().request === request) set({ phase: "error", error: toAppError(error) });
    }
  },

  execute: async (acknowledged, typed) => {
    const { plan, phase } = get();
    if (!plan || phase !== "review") return;
    set({ phase: "running", progress: { done: 0, total: plan.items.length, bytes: 0, currentPath: "" } });
    const channel = new Channel<CleanupProgress>();
    channel.onmessage = (progress) => {
      if (get().phase === "running") set({ progress });
    };
    try {
      const report = await api.executeCleanup(plan.id, acknowledged, typed, channel);
      set({ phase: "done", report, plan: null });
      finish(report);
      get().options.onFinished?.(report);
    } catch (error) {
      // The plan is consumed even when execution fails to start.
      set({ phase: "error", error: toAppError(error), plan: null });
    }
  },

  stop: () => {
    if (get().phase === "running") api.cancelCleanup().catch(() => {});
  },

  close: () => {
    const { phase, plan } = get();
    if (phase === "running") return;
    if (plan && phase === "review") api.discardCleanup(plan.id).catch(() => {});
    set({ phase: "closed", plan: null, request: null, progress: null });
  },

  retryWithFinder: async (path) => {
    const { report, request } = get();
    if (!report || !request) return;
    set({ finderRetries: { ...get().finderRetries, [path]: "pending" } });
    try {
      await api.trashWithFinder(request.source, path);
      set({ finderRetries: { ...get().finderRetries, [path]: "done" } });
      emitRemoved([path]);
      useTrashScan.getState().markStale();
      void useApp.getState().refreshDisk();
    } catch (error) {
      set({ finderRetries: { ...get().finderRetries, [path]: "failed" } });
      toast.error("Finder couldn’t move the item to the Trash", toAppError(error).message);
    }
  },
}));

function finish(report: CleanupReport) {
  const removedPaths = report.removed.map((r) => r.path);
  emitRemoved(removedPaths);
  if (report.removed.some((r) => r.action === "moveToTrash")) useTrashScan.getState().markStale();
  const app = useApp.getState();
  void app.refreshDisk();
  void app.refreshHistory();
}

/**
 * Empty the Trash through Finder (used when Kleener can't read the Trash
 * itself). Always asks for confirmation first; returns whether it emptied.
 */
export async function emptyTrashViaFinder(knownBytes?: number): Promise<boolean> {
  const size = knownBytes && knownBytes > 0 ? ` (${formatBytes(knownBytes)})` : "";
  const confirmed = await ask(
    `Everything in the Trash${size} will be erased permanently. This can’t be undone.\n\nKleener asks Finder to do this, so macOS may ask you to allow Kleener to control Finder.`,
    { title: "Empty the Trash?", kind: "warning", okLabel: "Empty Trash", cancelLabel: "Cancel" },
  );
  if (!confirmed) return false;
  try {
    await api.emptyTrashWithFinder();
    toast.success("Trash emptied");
    useTrashScan.getState().markStale();
    void useApp.getState().refreshDisk();
    void useApp.getState().refreshHistory();
    return true;
  } catch (error) {
    const e = toAppError(error);
    if (e.code !== "cancelled") toast.error("Couldn’t empty the Trash", e.message);
    return false;
  }
}
