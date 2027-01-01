import { describe, expect, it } from 'vitest';

import { resolveModePolicy } from '../lib/interaction-modes';
import { enforceResearchSearch } from '../research/policy';

describe('research execution policy', () => {
  it('accepts the Research mode as a first-class runtime, not a chat prompt', () => {
    const normal = resolveModePolicy({
      mode: 'research',
      supportsWebSearch: false,
      supportsToolUse: false,
      researchDepth: 'normal',
    });
    const deep = resolveModePolicy({
      mode: 'research',
      supportsWebSearch: true,
      supportsToolUse: true,
      researchDepth: 'deep',
    });

    expect(normal.runType).toBe('research');
    expect(normal.agentMode).toBe(false);
    expect(normal.webSearchEnabled).toBe(true);
    expect(normal.researchProfile).toBe('normal');
    expect(deep.runType).toBe('research');
    expect(deep.researchProfile).toBe('deep');
  });

  it('forces search on even when a manipulated request sends false', () => {
    expect(enforceResearchSearch(false)).toEqual({ enabled: true, forced: true });
    expect(enforceResearchSearch(undefined)).toEqual({ enabled: true, forced: true });
    expect(enforceResearchSearch(true)).toEqual({ enabled: true, forced: false });
  });
});
