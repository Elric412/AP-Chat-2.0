import { useCallback, useSyncExternalStore } from "react";
import type { ComposerModel, ThinkingLevel } from "./models";
import { useAppStore } from "../store";
import {
  COMPOSER_GATES_EVENT,
  DEFAULT_THINKING_LEVEL,
  THINKING_STORAGE_KEY,
  invalidateThinkingCache,
  readStoredThinkingLevel,
  thinkingLevelToInference,
  writeStoredThinkingLevel,
} from "./thinking-pref";

export { thinkingLevelToInference };

export type ComposerGates = { search: boolean; thinking: ThinkingLevel };

const DEFAULT_GATES: ComposerGates = { search: true, thinking: DEFAULT_THINKING_LEVEL };

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== THINKING_STORAGE_KEY) return;
    invalidateThinkingCache();
    onChange();
  };
  window.addEventListener(COMPOSER_GATES_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(COMPOSER_GATES_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Search is one switch across the app: the header, settings and the composer's
 * own pill all read and write the store's pref, and `useStream` builds the
 * request from the same value — so the pill can't disagree with the wire.
 */
export function useSearchPref() {
  const search = useAppStore((state) => state.webSearchEnabled);
  const setSearch = useAppStore((state) => state.setWebSearchEnabled);
  return [search, setSearch] as const;
}

export function useThinkingPref() {
  const thinking = useSyncExternalStore(
    subscribe,
    readStoredThinkingLevel,
    () => DEFAULT_THINKING_LEVEL,
  );
  const setThinking = useCallback((next: ThinkingLevel) => {
    writeStoredThinkingLevel(next);
    useAppStore.setState((state) => {
      state.inferenceParams = {
        ...state.inferenceParams,
        ...thinkingLevelToInference(next),
      };
    });
  }, []);
  return [thinking, setThinking] as const;
}

export function clampThinking(
  model: ComposerModel | undefined,
  thinking: ThinkingLevel,
): ThinkingLevel {
  const levels = model?.thinkingLevels ?? ["none"];
  return levels.includes(thinking) ? thinking : levels[0];
}

export function effectiveGates(
  model: ComposerModel | undefined,
  gates: ComposerGates,
  isPaid?: boolean | null,
): ComposerGates {
  if (isPaid === false) return { search: false, thinking: "none" };
  if (model?.imageOutput) return { search: false, thinking: "none" };
  if (model?.autoGates) return gates;
  return { search: gates.search, thinking: clampThinking(model, gates.thinking) };
}
