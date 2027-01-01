import { useSyncExternalStore } from "react";

export type Toast = {
  id: string;
  message: string;
  kind?: "info" | "delete" | "update";
  action?: { label: string; onAction: () => void };
};

let toasts: Toast[] = [];
const listeners = new Set<() => void>();

interface ToastTimer {
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  remaining: number;
  dismiss: () => void;
}
const timers = new Map<string, ToastTimer>();
let hovered = false;
let bound = false;

function isPaused(): boolean {
  return hovered || (typeof document !== 'undefined' && document.hidden);
}

function syncTimers(): void {
  const now = Date.now();
  if (isPaused()) {
    timers.forEach((t) => {
      if (t.timer !== null) {
        clearTimeout(t.timer);
        t.timer = null;
        t.remaining = Math.max(0, t.remaining - (now - t.startedAt));
      }
    });
  } else {
    timers.forEach((t, id) => {
      if (t.timer === null) {
        t.startedAt = now;
        t.timer = setTimeout(() => {
          timers.delete(id);
          t.dismiss();
        }, t.remaining);
      }
    });
  }
}

export function setToasterHovered(isHovering: boolean): void {
  hovered = isHovering;
  syncTimers();
}

function notify() {
  listeners.forEach((listener) => listener());
}

export function showToast(
  message: string,
  options?: { kind?: "info" | "delete" | "update"; action?: { label: string; onAction: () => void } }
) {
  if (typeof document !== "undefined" && !bound) {
    bound = true;
    document.addEventListener("visibilitychange", syncTimers);
  }
  const id = Math.random().toString(36).substring(2, 9);
  const toast: Toast = {
    id,
    message,
    kind: options?.kind ?? "info",
    action: options?.action,
  };
  toasts = [...toasts, toast];
  notify();

  const dismiss = () => {
    toasts = toasts.filter((t) => t.id !== id);
    notify();
  };
  const entry: ToastTimer = { timer: null, startedAt: Date.now(), remaining: 4000, dismiss };
  timers.set(id, entry);
  if (!isPaused()) {
    entry.timer = setTimeout(() => {
      timers.delete(id);
      dismiss();
    }, 4000);
  }

  return id;
}

export function runMutation<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((err) => {
    showToast(err instanceof Error ? err.message : "Action failed");
    throw err;
  });
}

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => listeners.delete(onStoreChange);
    },
    () => toasts,
    () => []
  );
}

export function dismissToast(id: string): void {
  const entry = timers.get(id);
  if (entry?.timer) clearTimeout(entry.timer);
  timers.delete(id);
  toasts = toasts.filter((t) => t.id !== id);
  notify();
}

export function clearToasts(): void {
  timers.forEach((entry) => {
    if (entry.timer) clearTimeout(entry.timer);
  });
  timers.clear();
  toasts = [];
  notify();
}
