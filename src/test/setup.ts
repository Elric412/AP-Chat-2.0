import "@testing-library/jest-dom";
import { enableMapSet } from "immer";

enableMapSet();

process.env.SERVER_ENCRYPTION_SECRET = process.env.SERVER_ENCRYPTION_SECRET || 'test-server-encryption-secret-32b';

// The suite runs in two environments (see vitest.config.ts): `node` for pure
// logic, `jsdom` for anything that renders. Everything DOM-shaped below must
// therefore be guarded rather than assumed.
if (typeof window !== "undefined") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
    }),
  });
}

// In-memory Storage mock for environments where JSDOM localStorage is partial/absent
function createStorageMock() {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    get length() {
      return Object.keys(store).length;
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
  };
}

if (typeof window !== "undefined") {
  if (!window.localStorage || typeof window.localStorage.clear !== "function") {
    const mock = createStorageMock();
    try {
      Object.defineProperty(window, "localStorage", { value: mock, writable: true, configurable: true });
      Object.defineProperty(globalThis, "localStorage", { value: mock, writable: true, configurable: true });
    } catch {
      (window as unknown as { localStorage: unknown }).localStorage = mock;
      (globalThis as unknown as { localStorage: unknown }).localStorage = mock;
    }
  }
  if (!window.sessionStorage || typeof window.sessionStorage.clear !== "function") {
    const mock = createStorageMock();
    try {
      Object.defineProperty(window, "sessionStorage", { value: mock, writable: true, configurable: true });
      Object.defineProperty(globalThis, "sessionStorage", { value: mock, writable: true, configurable: true });
    } catch {
      (window as unknown as { sessionStorage: unknown }).sessionStorage = mock;
      (globalThis as unknown as { sessionStorage: unknown }).sessionStorage = mock;
    }
  }

  // Ensure MODE_BASE_HEIGHT is always available globally
  (window as unknown as { MODE_BASE_HEIGHT: number }).MODE_BASE_HEIGHT = 28;
  (globalThis as unknown as { MODE_BASE_HEIGHT: number }).MODE_BASE_HEIGHT = 28;

  // Global Mock ResizeObserver if not defined
  if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === "undefined") {
    class GlobalMockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = GlobalMockResizeObserver;
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = GlobalMockResizeObserver;
  }
}

