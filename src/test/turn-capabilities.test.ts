import { describe, expect, it } from 'vitest';
import {
  compileTurnCapabilities,
  MODE_BUDGETS,
  type InteractionMode,
  type TurnCapabilityInput,
} from '../lib/interaction-modes';

const MODEL_SHAPES = {
  'tool-capable': { supportsWebSearch: true, supportsToolUse: true, imageOutput: false },
  'tool-less': { supportsWebSearch: false, supportsToolUse: false, imageOutput: false },
  image: { supportsWebSearch: false, supportsToolUse: false, imageOutput: true },
} as const;

function compile(mode: InteractionMode, shape: keyof typeof MODEL_SHAPES, extra: Partial<TurnCapabilityInput> = {}) {
  return compileTurnCapabilities({
    mode,
    ...MODEL_SHAPES[shape],
    legacyAgentMode: false,
    legacyWebSearch: false,
    legacySandbox: false,
    ...extra,
  });
}

describe('turn capabilities', () => {
  it('gives a Chat turn search tools when the model can use them, and no sandbox', () => {
    const caps = compile('chat', 'tool-capable', { legacyWebSearch: true });

    expect(caps.grants.search).toBe(true);
    expect(caps.grants.sandbox).toBe(false);
    expect(caps.policy.runType).toBe('chat');
    expect(caps.budgets).toEqual(MODE_BUDGETS.chat);
  });

  it('offers nothing on a tool-less model and says why', () => {
    const caps = compile('agent', 'tool-less', { legacyWebSearch: true });

    expect(caps.grants.tools).toBe(false);
    expect(caps.grants.search).toBe(false);
    expect(caps.grants.sandbox).toBe(false);
    expect(caps.notices.map((n) => n.kind)).toContain('no-tool-use');
    expect(caps.policy.runType).toBe('chat');
  });

  it('gives Agent mode the sandbox without needing the separate switch', () => {
    const caps = compile('agent', 'tool-capable');

    expect(caps.grants.sandbox).toBe(true);
    expect(caps.grants.tools).toBe(true);
    expect(caps.policy.runType).toBe('agent');
    expect(caps.budgets.maxToolCalls).toBeGreaterThan(MODE_BUDGETS.chat.maxToolCalls);
  });

  it('keeps Research on the research runtime and does not sandbox it', () => {
    const caps = compile('research', 'tool-capable');

    expect(caps.policy.runType).toBe('research');
    expect(caps.grants.search).toBe(true);
    expect(caps.grants.sandbox).toBe(false);
  });

  it('honours the search switch for Swarm instead of the policy default', () => {
    // The swarm path used to read the toggles on its own while the policy said
    // search was off, so a swarm could be told it had no tools.
    const withSearch = compile('swarm', 'tool-capable', { legacyWebSearch: true });
    const withoutSearch = compile('swarm', 'tool-capable', { legacyWebSearch: false });

    expect(withSearch.grants.search).toBe(true);
    expect(withSearch.grants.tools).toBe(true);
    expect(withoutSearch.grants.search).toBe(false);
  });

  it('flags an image model that selected Agent', () => {
    const caps = compile('agent', 'image');

    expect(caps.grants.tools).toBe(false);
    expect(caps.notices.map((n) => n.kind)).toContain('image-output');
  });

  it('keeps memory on unless the turn turned it off', () => {
    expect(compile('chat', 'tool-capable').grants.memory).toBe(true);
    expect(compile('chat', 'tool-capable', { memoryEnabled: false }).grants.memory).toBe(false);
  });
});
