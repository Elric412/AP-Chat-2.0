import { afterEach, describe, expect, it, vi } from 'vitest';
import { shouldExposeTools, textWantsTools } from '../lib/tool-router';
import { LatencyTrace, CHAT_LOCAL_BUDGET } from '../lib/latency-budget';

const base = {
  agentMode: false,
  webSearchEnabled: false,
  sandboxEnabled: false,
  memoryEnabled: false,
  userText: 'Explain lexical scope.',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('lazy tool exposure', () => {
  it('omits the catalog for a conversational chat turn', () => {
    expect(shouldExposeTools(base)).toBe(false);
    expect(shouldExposeTools({ ...base, webSearchEnabled: true })).toBe(false);
  });

  it('offers tools when the text signals a lookup or a file', () => {
    expect(shouldExposeTools({ ...base, webSearchEnabled: true, userText: "what's the latest Node LTS?" })).toBe(true);
    expect(shouldExposeTools({ ...base, webSearchEnabled: true, userText: 'open https://example.com' })).toBe(true);
    expect(shouldExposeTools({ ...base, sandboxEnabled: true, userText: 'fix src/app.ts' })).toBe(true);
  });

  it('always carries tools in Agent mode', () => {
    expect(shouldExposeTools({ ...base, agentMode: true, userText: 'hi' })).toBe(true);
  });

  it('recognises code fences and file paths', () => {
    expect(textWantsTools('```python\nprint(1)\n```')).toBe(true);
    expect(textWantsTools('look at lib/tool-router.ts')).toBe(true);
    expect(textWantsTools('write me a poem about rain')).toBe(false);
  });
});

describe('local latency budget', () => {
  it('reports the total for a mark and stays under budget on a fast turn', () => {
    let now = 0;
    const trace = new LatencyTrace(CHAT_LOCAL_BUDGET, () => now);
    now = 20;
    trace.mark('memory');
    now = 45;
    trace.mark('prompt');

    expect(trace.span('memory', 'prompt')).toBe(25);
    expect(trace.total()).toBe(45);
    expect(trace.overBudget()).toBe(false);
  });

  it('flags a turn that exceeds the p95 local budget', () => {
    let now = 0;
    const trace = new LatencyTrace(CHAT_LOCAL_BUDGET, () => now);
    now = CHAT_LOCAL_BUDGET.p95Ms + 1;
    trace.mark('prompt');

    expect(trace.overBudget()).toBe(true);
  });

  it('reports without throwing when there are no marks', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const trace = new LatencyTrace();

    expect(() => trace.report('empty')).not.toThrow();
    warn.mockRestore();
  });
});
