import { create } from "zustand";

export type ToastTone = "info" | "success" | "warning" | "error";

export interface Toast {
  id: number;
  tone: ToastTone;
  title: string;
  message?: string;
  /** Animating out; removed shortly after. */
  leaving?: boolean;
}

interface ToastState {
  toasts: Toast[];
  push: (toast: Omit<Toast, "id">, durationMs?: number) => void;
  dismiss: (id: number) => void;
}

let nextId = 1;

export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  push: (toast, durationMs) => {
    const id = nextId++;
    set({ toasts: [...get().toasts.slice(-3), { ...toast, id }] });
    const ms = durationMs ?? (toast.tone === "error" ? 8000 : 4500);
    window.setTimeout(() => get().dismiss(id), ms);
  },
  dismiss: (id) => {
    const toast = get().toasts.find((t) => t.id === id);
    if (!toast || toast.leaving) return;
    set({ toasts: get().toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) });
    window.setTimeout(() => set({ toasts: get().toasts.filter((t) => t.id !== id) }), 200);
  },
}));

export const toast = {
  info: (title: string, message?: string) => useToasts.getState().push({ tone: "info", title, message }),
  success: (title: string, message?: string) => useToasts.getState().push({ tone: "success", title, message }),
  warning: (title: string, message?: string) => useToasts.getState().push({ tone: "warning", title, message }),
  error: (title: string, message?: string) => useToasts.getState().push({ tone: "error", title, message }),
};
