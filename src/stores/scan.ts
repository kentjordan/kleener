// Generic store for a backend scan: start, stream progress, cancel, keep the
// result and the user's selection, and drop removed items from the result.

import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { api, toAppError } from "../lib/api";
import { onRemoved } from "../lib/events";
import { removalMatcher } from "../lib/paths";
import type { AppError, ProgressSnapshot, ScanEvent } from "../lib/types";

export type ScanStatus = "idle" | "scanning" | "done" | "error" | "cancelled";

export interface ScanState<T, A> {
  status: ScanStatus;
  scanId: number | null;
  progress: ProgressSnapshot | null;
  elapsedMs: number;
  result: T | null;
  error: AppError | null;
  finishedAt: number | null;
  args: A | null;
  /** Selected item paths. */
  selection: Set<string>;
  /** Set when something changed on disk that this result doesn't reflect. */
  stale: boolean;

  start: (args: A) => Promise<void>;
  cancel: () => Promise<void>;
  update: (fn: (result: T) => T) => void;
  setSelection: (selection: Set<string>) => void;
  toggle: (path: string, on?: boolean) => void;
  selectPaths: (paths: Iterable<string>, on: boolean) => void;
  markStale: () => void;
}

export interface ScanOptions<T> {
  /** Remove deleted paths (and anything inside them) from a result. */
  prune?: (result: T, isRemoved: (path: string) => boolean) => T;
  /** Paths selected when a result arrives. */
  defaultSelection?: (result: T) => Iterable<string>;
  onComplete?: (result: T) => void;
  /** Restore state after a cancelled scan, e.g. a previous result that is still valid. */
  onCancelled?: () => Promise<T | null>;
}

type Starter<T, A> = (args: A, channel: Channel<ScanEvent<T>>) => Promise<number>;

let tokens = 0;

export function createScanStore<T, A = void>(starter: Starter<T, A>, options: ScanOptions<T> = {}) {
  // Events from superseded scans are ignored.
  let currentToken = 0;

  const store = create<ScanState<T, A>>((set, get) => ({
    status: "idle",
    scanId: null,
    progress: null,
    elapsedMs: 0,
    result: null,
    error: null,
    finishedAt: null,
    args: null,
    selection: new Set(),
    stale: false,

    start: async (args) => {
      const previous = get();
      if (previous.status === "scanning" && previous.scanId != null) {
        // The backend also cancels a running scan of the same kind.
        api.cancelScan(previous.scanId).catch(() => {});
      }
      const myToken = ++tokens;
      currentToken = myToken;
      set({
        status: "scanning",
        scanId: null,
        progress: null,
        elapsedMs: 0,
        // Starting a scan invalidates the previous result on the backend, so
        // it can't be acted on any more.
        result: null,
        error: null,
        args,
        selection: new Set(),
        stale: false,
      });

      const channel = new Channel<ScanEvent<T>>();
      channel.onmessage = (event) => {
        if (currentToken !== myToken) return;
        switch (event.type) {
          case "started":
            set({ scanId: event.scanId });
            break;
          case "progress":
            set({ scanId: event.scanId, progress: event.progress, elapsedMs: event.elapsedMs });
            break;
          case "completed": {
            const selection = new Set(options.defaultSelection ? options.defaultSelection(event.result) : []);
            set({
              status: "done",
              result: event.result,
              elapsedMs: event.elapsedMs,
              finishedAt: Date.now(),
              selection,
            });
            options.onComplete?.(event.result);
            break;
          }
          case "failed":
            set({ status: "error", error: event.error, finishedAt: Date.now() });
            break;
          case "cancelled":
            set({ status: "cancelled", finishedAt: Date.now() });
            if (options.onCancelled) {
              options.onCancelled().then(
                (restored) => {
                  if (restored && currentToken === myToken) set({ status: "done", result: restored });
                },
                () => {},
              );
            }
            break;
        }
      };

      try {
        const scanId = await starter(args, channel);
        if (currentToken === myToken && get().scanId == null) set({ scanId });
      } catch (error) {
        if (currentToken === myToken) set({ status: "error", error: toAppError(error), finishedAt: Date.now() });
      }
    },

    cancel: async () => {
      const { scanId, status } = get();
      if (status !== "scanning") return;
      if (scanId != null) {
        await api.cancelScan(scanId).catch(() => {});
      } else {
        // Not started yet on the backend: forget it locally.
        currentToken = -1;
        set({ status: "cancelled" });
      }
    },

    update: (fn) => {
      const { result } = get();
      if (result) set({ result: fn(result) });
    },

    setSelection: (selection) => set({ selection }),

    toggle: (path, on) => {
      const selection = new Set(get().selection);
      const want = on ?? !selection.has(path);
      if (want) selection.add(path);
      else selection.delete(path);
      set({ selection });
    },

    selectPaths: (paths, on) => {
      const selection = new Set(get().selection);
      for (const path of paths) {
        if (on) selection.add(path);
        else selection.delete(path);
      }
      set({ selection });
    },

    markStale: () => set({ stale: true }),
  }));

  onRemoved((paths) => {
    const state = store.getState();
    const isRemoved = removalMatcher(paths);
    const selection = new Set([...state.selection].filter((p) => !isRemoved(p)));
    if (state.result && options.prune) {
      store.setState({ result: options.prune(state.result, isRemoved), selection });
    } else {
      store.setState({ selection });
    }
  });

  return store;
}
