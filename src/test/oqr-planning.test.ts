// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OracleCompiler } from '../swarm/oqr/oracle-compiler';
import { OQRExplorer } from '../swarm/oqr/explorer';
import { Ok } from '../types/swarm/ids';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const usage = { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, cachedTokens: 0, totalTokens: 2 };
const args = {
  task: 'Add OAuth login',
  provider: 'google' as const,
  model: 'gemini-3-flash-preview',
  signal: new AbortController().signal,
};

describe('OQR planning adapters', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('compiles structured oracles from schema-valid model output', async () => {
    runAgentLLMMock.mockResolvedValueOnce(Ok({
      text: JSON.stringify({
        specDigest: 'OAuth login with state validation',
        oracles: [{ kind: 'invariant', description: 'Invalid state is rejected', weight: 1, required: true, deterministic: true, runnable: true, expectedBaseline: 'fail' }],
      }),
      tokenUsage: usage,
    }));

    const result = await new OracleCompiler().compile(args, 8);
    expect(result.oracles).toHaveLength(1);
    expect(result.oracles[0].description).toContain('Invalid state');
  });

  it('falls back to a required criterion when oracle output is malformed', async () => {
    runAgentLLMMock.mockResolvedValueOnce(Ok({ text: 'not-json', tokenUsage: usage }));
    const result = await new OracleCompiler().compile(args, 8);
    expect(result.oracles).toHaveLength(1);
    expect(result.oracles[0].required).toBe(true);
  });

  it('falls back to one region when exploration output is malformed', async () => {
    runAgentLLMMock.mockResolvedValueOnce(Ok({ text: 'not-json', tokenUsage: usage }));
    const result = await new OQRExplorer().explore(args, { specDigest: 'OAuth', oracles: [], createdAt: 0 });
    expect(result.regions).toHaveLength(1);
    expect(result.boundaries).toHaveLength(0);
  });
});
