import { afterEach, describe, expect, it } from 'vitest';
import { loopLimitsFor } from '../agent/limits';

const touched = ['AGENT_MAX_ITERATIONS', 'AGENT_MAX_TOOL_CALLS', 'SUBAGENT_MAX_ITERATIONS', 'SUBAGENT_MAX_TOOL_CALLS'];

afterEach(() => {
  for (const name of touched) delete process.env[name];
});

describe('agent loop limits', () => {
  it('gives agent mode enough room for a long task', () => {
    expect(loopLimitsFor('agent', 3)).toEqual({ maxIterations: 60, maxToolCalls: 200 });
  });

  it('keeps chat turns short and tool-less turns to one request', () => {
    expect(loopLimitsFor('chat', 2)).toEqual({ maxIterations: 6, maxToolCalls: 24 });
    expect(loopLimitsFor('chat', 0)).toEqual({ maxIterations: 1, maxToolCalls: 0 });
  });

  it('gives sub-agents a bounded but usable budget', () => {
    expect(loopLimitsFor('subagent', 4)).toEqual({ maxIterations: 25, maxToolCalls: 60 });
  });

  it('lets a deployment tune the caps without editing code', () => {
    process.env.AGENT_MAX_ITERATIONS = '90';
    process.env.AGENT_MAX_TOOL_CALLS = '400';
    expect(loopLimitsFor('agent', 1)).toEqual({ maxIterations: 90, maxToolCalls: 400 });
    process.env.AGENT_MAX_ITERATIONS = 'nonsense';
    expect(loopLimitsFor('agent', 1).maxIterations).toBe(60);
  });
});
