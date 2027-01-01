// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../store';
import { BROWSER_MEMORY_KEYS, readBrowserMemorySettings } from '../memory/palimpsest/browser-service';

describe('dreamModelSynthesis setting', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.getState().setMemoryDreamModelSynthesis(false);
    localStorage.clear();
  });

  it('uses the same localStorage key as the browser memory adapter', () => {
    expect(BROWSER_MEMORY_KEYS.dreamModelSynthesis).toBe('byok-memory-dream-model-synthesis');
  });

  it('persists the toggle and exposes it to the memory adapter', () => {
    useAppStore.getState().setMemoryDreamModelSynthesis(true);
    expect(useAppStore.getState().memoryDreamModelSynthesis).toBe(true);
    expect(localStorage.getItem('byok-memory-dream-model-synthesis')).toBe('true');
    expect(readBrowserMemorySettings().dreamModelSynthesis).toBe(true);

    useAppStore.getState().setMemoryDreamModelSynthesis(false);
    expect(localStorage.getItem('byok-memory-dream-model-synthesis')).toBe('false');
    expect(readBrowserMemorySettings().dreamModelSynthesis).toBe(false);
  });

  it('defaults to off', () => {
    expect(useAppStore.getState().memoryDreamModelSynthesis).toBe(false);
  });
});
