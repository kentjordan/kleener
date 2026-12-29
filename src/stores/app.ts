// Application-wide state: navigation, system facts, settings and disk usage.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { create } from "zustand";
import { api, toAppError } from "../lib/api";
import { setHome } from "../lib/paths";
import type { DiskInfo, HistoryEntry, OverviewSnapshot, Settings, SmartSummary, SystemInfo, Theme } from "../lib/types";
import { toast } from "./toasts";

export type Section =
  | "overview"
  | "smart"
  | "analyzer"
  | "large"
  | "duplicates"
  | "junk"
  | "apps"
  | "trash"
  | "settings";

const SECTIONS: Section[] = ["overview", "smart", "analyzer", "large", "duplicates", "junk", "apps", "trash", "settings"];
const SECTION_KEY = "kleener.section";

interface AppState {
  ready: boolean;
  initError: string | null;
  section: Section;
  system: SystemInfo | null;
  settings: Settings | null;
  disk: DiskInfo | null;
  fullDiskAccess: boolean;
  history: HistoryEntry[];
  overview: OverviewSnapshot | null;
  /** The saved overview (if any) has been loaded. */
  overviewChecked: boolean;
  smartSummary: SmartSummary | null;

  init: () => Promise<void>;
  navigate: (section: Section) => void;
  refreshDisk: () => Promise<void>;
  refreshHistory: () => Promise<void>;
  checkFullDiskAccess: () => Promise<boolean>;
  updateSettings: (patch: Partial<Settings>) => Promise<boolean>;
  setOverview: (overview: OverviewSnapshot) => void;
  setSmartSummary: (summary: SmartSummary) => void;
}

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  initError: null,
  section: "overview",
  system: null,
  settings: null,
  disk: null,
  fullDiskAccess: false,
  history: [],
  overview: null,
  overviewChecked: false,
  smartSummary: null,

  init: async () => {
    try {
      const [system, settings] = await Promise.all([api.systemInfo(), api.getSettings()]);
      setHome(system.home);
      applyTheme(settings.theme);
      let section: Section = "overview";
      if (settings.restoreLastSection) {
        const saved = localStorage.getItem(SECTION_KEY) as Section | null;
        if (saved && SECTIONS.includes(saved) && saved !== "smart") section = saved;
      }
      set({ system, settings, fullDiskAccess: system.fullDiskAccess, section, ready: true });
      // Secondary data loads in the background.
      void get().refreshDisk();
      void get().refreshHistory();
      api.cachedOverview().then(
        (overview) => set({ overviewChecked: true, ...(overview && !get().overview ? { overview } : {}) }),
        () => set({ overviewChecked: true }),
      );
      api.cachedSmartSummary().then((summary) => summary && !get().smartSummary && set({ smartSummary: summary }), () => {});
    } catch (error) {
      set({ initError: toAppError(error).message });
    }
  },

  navigate: (section) => {
    set({ section });
    try {
      localStorage.setItem(SECTION_KEY, section);
    } catch {
      // Storage may be unavailable; navigation still works.
    }
  },

  refreshDisk: async () => {
    try {
      set({ disk: await api.diskInfo() });
    } catch (error) {
      console.warn("disk_info failed", error);
    }
  },

  refreshHistory: async () => {
    try {
      set({ history: await api.getHistory() });
    } catch (error) {
      console.warn("get_history failed", error);
    }
  },

  checkFullDiskAccess: async () => {
    try {
      const granted = await api.checkFullDiskAccess();
      set({ fullDiskAccess: granted });
      return granted;
    } catch {
      return get().fullDiskAccess;
    }
  },

  updateSettings: async (patch) => {
    const current = get().settings;
    if (!current) return false;
    const next = { ...current, ...patch };
    set({ settings: next });
    if (patch.theme) applyTheme(patch.theme);
    try {
      const saved = await api.saveSettings(next);
      set({ settings: saved });
      return true;
    } catch (error) {
      set({ settings: current });
      if (patch.theme) applyTheme(current.theme);
      toast.error("Couldn’t save settings", toAppError(error).message);
      return false;
    }
  },

  setOverview: (overview) => set({ overview }),
  setSmartSummary: (smartSummary) => set({ smartSummary }),
}));

// ------------------------------------------------------------------ theme

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
let currentTheme: Theme = "system";

function paint() {
  const dark = currentTheme === "dark" || (currentTheme === "system" && darkQuery.matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function applyTheme(theme: Theme) {
  currentTheme = theme;
  paint();
  // The native window follows too, so the sidebar material and traffic
  // lights match. With "system" the web view tracks the OS again.
  getCurrentWindow()
    .setTheme(theme === "system" ? null : theme)
    .catch(() => {});
}

darkQuery.addEventListener("change", paint);
paint();
