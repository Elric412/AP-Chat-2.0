import { useSyncExternalStore } from "react";

/**
 * Composer drafts, one per draft key.
 *
 * A draft key is the conversation id, or `new` for the homepage composer.
 * Drafts persist in localStorage so a refresh or an accidental navigation
 * keeps the text, and two conversations never share a draft. Every write
 * carries a revision stamp, so a delayed write from another tab cannot
 * replace text this tab typed later.
 */

const STORAGE_PREFIX = "byok:composer-draft:v1:";
export const DEFAULT_DRAFT_KEY = "new";

interface DraftEntry {
  text: string;
  at: number;
}

const memory = new Map<string, DraftEntry>();
const listeners = new Map<string, Set<() => void>>();
let storageBound = false;

function storageKey(key: string): string {
  return `${STORAGE_PREFIX}${key}`;
}

function readStored(key: string): DraftEntry | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(storageKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftEntry> | null;
    if (!parsed || typeof parsed.text !== "string") return null;
    return { text: parsed.text, at: typeof parsed.at === "number" ? parsed.at : 0 };
  } catch {
    return null;
  }
}

function persist(key: string, entry: DraftEntry): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(storageKey(key), JSON.stringify(entry));
  } catch {
    // Storage can be full or blocked; the in-memory draft still works.
  }
}

function current(key: string): DraftEntry {
  const cached = memory.get(key);
  if (cached) return cached;
  const loaded = readStored(key) ?? { text: "", at: 0 };
  memory.set(key, loaded);
  return loaded;
}

function notify(key: string): void {
  listeners.get(key)?.forEach((listener) => listener());
}

/** Another tab wrote a draft: adopt it only when it is not older than ours. */
function adoptRemote(key: string, raw: string | null): void {
  if (!raw) return;
  let parsed: Partial<DraftEntry> | null;
  try {
    parsed = JSON.parse(raw) as Partial<DraftEntry> | null;
  } catch {
    return;
  }
  if (!parsed || typeof parsed.text !== "string") return;
  const incoming: DraftEntry = {
    text: parsed.text,
    at: typeof parsed.at === "number" ? parsed.at : 0,
  };
  if (incoming.at < current(key).at) return;
  memory.set(key, incoming);
  notify(key);
}

function bindStorage(): void {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", (event) => {
    if (!event.key || !event.key.startsWith(STORAGE_PREFIX)) return;
    adoptRemote(event.key.slice(STORAGE_PREFIX.length), event.newValue);
  });
}

bindStorage();

export function getComposerDraft(key: string = DEFAULT_DRAFT_KEY): string {
  return current(key).text;
}

export function setComposerDraft(
  value: string | ((prev: string) => string),
  key: string = DEFAULT_DRAFT_KEY,
): void {
  const previous = current(key);
  const text = typeof value === "function" ? value(previous.text) : value;
  if (text === previous.text) return;
  // Strictly increasing stamps keep "later typed wins" true even when two
  // keystrokes land in the same millisecond.
  const entry: DraftEntry = { text, at: Math.max(Date.now(), previous.at + 1) };
  memory.set(key, entry);
  persist(key, entry);
  notify(key);
}

/** Clear one draft. The composer calls this after a confirmed submission. */
export function clearComposerDraft(key: string = DEFAULT_DRAFT_KEY): void {
  setComposerDraft("", key);
}

export function useComposerDraft(key: string = DEFAULT_DRAFT_KEY): string {
  return useSyncExternalStore(
    (onStoreChange) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(onStoreChange);
      return () => {
        set.delete(onStoreChange);
      };
    },
    () => getComposerDraft(key),
    () => "",
  );
}

/** Test seam: forget in-memory drafts without touching storage. */
export function resetComposerDraftMemory(): void {
  memory.clear();
}
