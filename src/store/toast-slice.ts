import type { StateCreator } from 'zustand';
import type { Toast } from '../types/ui';
import { uuidv7 } from '../lib/uuid';

export interface ToastSlice {
  toasts: Toast[];
  addToast: (toast: Omit<Toast, 'id'>) => string;
  removeToast: (id: string) => void;
  clearToasts: () => void;
}

interface ActiveTimer {
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  remaining: number;
  dismiss: () => void;
}

const activeTimers = new Map<string, ActiveTimer>();
let stackHovered = false;
let visibilityBound = false;

function isPaused(): boolean {
  return stackHovered || (typeof document !== 'undefined' && document.hidden);
}

function pauseAllTimers(): void {
  const now = Date.now();
  activeTimers.forEach((entry) => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.remaining = Math.max(0, entry.remaining - (now - entry.startedAt));
    }
  });
}

function resumeAllTimers(): void {
  if (isPaused()) return;
  const now = Date.now();
  activeTimers.forEach((entry, id) => {
    if (entry.timer === null) {
      entry.startedAt = now;
      entry.timer = setTimeout(() => {
        activeTimers.delete(id);
        entry.dismiss();
      }, entry.remaining);
    }
  });
}

function syncToastTimers(): void {
  if (isPaused()) pauseAllTimers();
  else resumeAllTimers();
}

export function setToastStackHovered(hovered: boolean): void {
  stackHovered = hovered;
  syncToastTimers();
}

export const createToastSlice: StateCreator<ToastSlice, [['zustand/immer', never]], [], ToastSlice> = (set) => {
  if (typeof document !== 'undefined' && !visibilityBound) {
    visibilityBound = true;
    document.addEventListener('visibilitychange', syncToastTimers);
  }

  return {
    toasts: [],

    addToast: (toast) => {
      const id = uuidv7();
      const newToast: Toast = { ...toast, id };
      set((state) => {
        state.toasts.push(newToast);
      });

      // Auto-dismiss (pauses while hovered or tab hidden)
      const duration = toast.duration ?? 5000;
      if (duration > 0) {
        const dismiss = () => {
          set((state) => {
            state.toasts = state.toasts.filter((t) => t.id !== id);
          });
        };
        const entry: ActiveTimer = {
          timer: null,
          startedAt: Date.now(),
          remaining: duration,
          dismiss,
        };
        activeTimers.set(id, entry);
        if (!isPaused()) {
          entry.timer = setTimeout(() => {
            activeTimers.delete(id);
            dismiss();
          }, duration);
        }
      }

      return id;
    },

    removeToast: (id) => {
      const entry = activeTimers.get(id);
      if (entry?.timer) clearTimeout(entry.timer);
      activeTimers.delete(id);
      set((state) => {
        state.toasts = state.toasts.filter((t) => t.id !== id);
      });
    },

    clearToasts: () => {
      activeTimers.forEach((entry) => {
        if (entry.timer) clearTimeout(entry.timer);
      });
      activeTimers.clear();
      set((state) => { state.toasts = []; });
    },
  };
};
