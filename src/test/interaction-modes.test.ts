// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_INTERACTION_MODE,
  INTERACTION_MODES,
  INTERACTION_MODE_STORAGE_KEY,
  effectiveWebSearch,
  isInteractionMode,
  readInteractionMode,
  requiresWebSearch,
  resolveModePolicy,
  supportsSearchCapability,
  writeInteractionMode,
} from '../lib/interaction-modes';

function stubStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    get length() {
      return map.size;
    },
  });
  return map;
}

describe('interaction modes', () => {
  beforeEach(() => {
    stubStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defines exactly the four user-facing modes', () => {
    expect(INTERACTION_MODES.map((mode) => mode.id)).toEqual([
      'chat',
      'research',
      'agent',
      'swarm',
    ]);
    for (const mode of INTERACTION_MODES) {
      expect(mode.label.length).toBeGreaterThan(0);
      expect(mode.description.length).toBeGreaterThan(0);
      expect(mode.shortcut).toMatch(/^Alt\+[1-4]$/);
    }
  });

  it('defaults to Chat and round-trips a valid mode', () => {
    expect(readInteractionMode()).toBe(DEFAULT_INTERACTION_MODE);
    writeInteractionMode('research');
    expect(localStorage.getItem(INTERACTION_MODE_STORAGE_KEY)).toBe('research');
    expect(readInteractionMode()).toBe('research');
  });

  it('ignores an unknown or corrupted stored value', () => {
    localStorage.setItem(INTERACTION_MODE_STORAGE_KEY, 'turbo');
    expect(readInteractionMode()).toBe('chat');
    expect(isInteractionMode('turbo')).toBe(false);
    expect(isInteractionMode('agent')).toBe(true);
  });

  it('keeps Chat behaviour driven by the existing settings toggles', () => {
    const policy = resolveModePolicy({
      mode: 'chat',
      supportsWebSearch: true,
      supportsToolUse: true,
      legacyAgentMode: true,
      legacyWebSearch: true,
    });
    expect(policy.agentMode).toBe(true);
    expect(policy.webSearchEnabled).toBe(true);
    expect(policy.runType).toBe('agent');
    expect(policy.directive).toBe('');
    expect(policy.degraded).toBeNull();
  });

  it('offers harness search on a model with tools but no native grounding', () => {
    const chat = resolveModePolicy({
      mode: 'chat',
      supportsWebSearch: false,
      supportsToolUse: true,
      legacyWebSearch: true,
    });
    expect(chat.webSearchEnabled).toBe(true);

    const agent = resolveModePolicy({
      mode: 'agent',
      supportsWebSearch: false,
      supportsToolUse: true,
      legacyWebSearch: true,
    });
    expect(agent.webSearchEnabled).toBe(true);
  });

  it('does not offer search when the model can neither use tools nor ground', () => {
    const policy = resolveModePolicy({
      mode: 'agent',
      supportsWebSearch: false,
      supportsToolUse: false,
      legacyWebSearch: true,
    });
    expect(policy.webSearchEnabled).toBe(false);
  });

  it('treats either capability as a reason the search toggle can work', () => {
    expect(supportsSearchCapability({ supportsWebSearch: true, supportsToolUse: false })).toBe(true);
    expect(supportsSearchCapability({ supportsWebSearch: false, supportsToolUse: true })).toBe(true);
    expect(supportsSearchCapability({})).toBe(false);
  });

  it('routes Research to its own runtime, never the chat agent loop', () => {
    const policy = resolveModePolicy({
      mode: 'research',
      supportsWebSearch: true,
      supportsToolUse: true,
      researchDepth: 'deep',
    });
    expect(policy.runType).toBe('research');
    expect(policy.agentMode).toBe(false);
    expect(policy.webSearchEnabled).toBe(true);
    expect(policy.researchProfile).toBe('deep');
    expect(policy.degraded).toBeNull();
  });

  it('keeps research search mandatory even for a model without model-level grounding', () => {
    const policy = resolveModePolicy({
      mode: 'research',
      supportsWebSearch: false,
      supportsToolUse: false,
    });
    expect(policy.runType).toBe('research');
    expect(policy.webSearchEnabled).toBe(true);
    expect(policy.agentMode).toBe(false);
  });

  it('computes effective search so a stale preference cannot disable research', () => {
    expect(requiresWebSearch('research')).toBe(true);
    expect(requiresWebSearch('chat')).toBe(false);
    expect(effectiveWebSearch('research', false)).toBe(true);
    expect(effectiveWebSearch('chat', false)).toBe(false);
    expect(effectiveWebSearch('chat', true)).toBe(true);
  });

  it('degrades Agent mode when the model has no tools', () => {
    const policy = resolveModePolicy({
      mode: 'agent',
      supportsWebSearch: false,
      supportsToolUse: false,
    });
    expect(policy.agentMode).toBe(false);
    expect(policy.degraded).toBe('no-tool-use');
    expect(policy.directive).toBe('');
  });

  it('keeps image generation out of tool loops', () => {
    const research = resolveModePolicy({
      mode: 'research',
      supportsWebSearch: true,
      supportsToolUse: true,
      imageOutput: true,
    });
    expect(research.runType).toBe('research');
    expect(research.webSearchEnabled).toBe(true);
    expect(research.agentMode).toBe(false);
    expect(research.degraded).toBe('image-output');

    const chat = resolveModePolicy({
      mode: 'chat',
      supportsWebSearch: true,
      supportsToolUse: true,
      imageOutput: true,
    });
    expect(chat.degraded).toBeNull();
    expect(chat.agentMode).toBe(false);
  });

  it('routes swarm separately from the single-turn policy', () => {
    const policy = resolveModePolicy({
      mode: 'swarm',
      supportsWebSearch: true,
      supportsToolUse: true,
      legacyAgentMode: true,
    });
    expect(policy.agentMode).toBe(false);
    expect(policy.runType).toBe('chat');
  });
});
