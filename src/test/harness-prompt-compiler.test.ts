import { describe, expect, it } from 'vitest';
import { compilePrompt, makeComponent, providerProfile, validateCompiled } from '../harness/prompt-compiler';

const base = [
  makeComponent('policy', 'platform_policy', 'Policy: be accurate.', 'trusted', 'stable', 100, 'system'),
  makeComponent('inst', 'instruction', 'Project rules here.', 'untrusted_project', 'stable', 50, 'AGENTS.md'),
  makeComponent('fact', 'runtime_fact', 'Run 42 at noon.', 'trusted', 'volatile', 10, 'runtime'),
];

describe('prompt compiler', () => {
  it('renders identical stable prefixes for identical inputs', () => {
    const a = compilePrompt({ components: base, modelId: 'gpt-6-luna' });
    const b = compilePrompt({ components: [...base].reverse(), modelId: 'gpt-6-luna' });
    expect(a.stablePrefix).toBe(b.stablePrefix);
    expect(a.stableHash).toBe(b.stableHash);
    expect(a.stablePrefix).not.toContain('Run 42');
    expect(a.volatileBlock).toContain('Run 42');
  });

  it('omits over-budget components with a reason', () => {
    const big = makeComponent('big', 'memory', 'x'.repeat(5_000_000), 'untrusted_external', 'volatile', 1, 'memory');
    const compiled = compilePrompt({ components: [...base, big], modelId: 'gpt-6-luna' });
    expect(compiled.omitted.map((o) => o.id)).toContain('big');
    expect(compiled.totalTokens).toBeLessThanOrEqual(compiled.budgetTokens);
  });

  it('redacts credentials from untrusted components', () => {
    const leaky = makeComponent('obs', 'untrusted_observation', 'key sk-abcdefghijklmnop1234 here', 'untrusted_external', 'volatile', 5, 'web');
    const compiled = compilePrompt({ components: [leaky], modelId: 'gpt-6-luna' });
    expect(compiled.volatileBlock).not.toContain('sk-abcdefghijklmnop1234');
    expect(compiled.volatileBlock).toContain('[redacted credential]');
  });

  it('rejects guidance for unavailable tools', () => {
    const bad = makeComponent('guide', 'tool_guidance', 'Use tool ghost_tool now.', 'trusted', 'stable', 90, 'registry');
    const compiled = compilePrompt({ components: [bad], modelId: 'gpt-6-luna' });
    expect(() => validateCompiled({ compiled, toolNames: ['read_file'] })).toThrow(/ghost_tool/);
  });

  it('maps provider profiles conservatively', () => {
    expect(providerProfile('unknown-model-xyz').contextWindow).toBeGreaterThan(0);
    expect(providerProfile('unknown-model-xyz').cacheMode).toBe('none');
  });
});
