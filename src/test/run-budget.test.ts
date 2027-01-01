import { describe, expect, it, vi } from 'vitest';
import { runAgent } from '../agent/runner';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter } from '../adapters/types';
import type { AgentEvent } from '../agent/types';

function scriptedAdapter(usagePerCall: number): ProviderAdapter & { calls: number } {
  const adapter = {
    providerId: 'openai' as const,
    calls: 0,
    async *stream() {
      adapter.calls += 1;
      yield { type: 'delta_text' as const, content: `answer ${adapter.calls}` };
      yield {
        type: 'usage' as const,
        usage: {
          inputTokens: usagePerCall,
          outputTokens: 0,
          thinkingTokens: 0,
          cachedTokens: 0,
          totalTokens: usagePerCall,
        },
      };
      yield { type: 'message_end' as const, finishReason: 'stop' as const };
    },
    async validateKey() {
      return true;
    },
  };
  return adapter;
}

async function run(adapter: ProviderAdapter, maxTotalTokens?: number) {
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  const result = await runAgent({
    signal: controller.signal,
    resolveApiKey: async () => 'test-key',
    provider: 'openai',
    model: 'gpt-5.2',
    parameters: { ...DEFAULT_PARAMETERS },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'do the thing' }] }],
    tools: [],
    context: { conversationId: 'budget-1', signal: controller.signal, emit: (event) => events.push(event) },
    maxIterations: 4,
    nativeTools: true,
    adapter,
    ...(maxTotalTokens ? { maxTotalTokens } : {}),
  });
  return { result, events };
}

describe('run token ceiling', () => {
  it('stops after the call that crosses the ceiling and names it', async () => {
    const adapter = scriptedAdapter(6_000);

    const { result } = await run(adapter, 5_000);

    expect(result.budgetStop).toEqual({ spent: 6_000, ceiling: 5_000 });
    expect(result.text).toContain('5,000-token ceiling');
    // One call only: the ceiling stopped the run before another model call.
    expect(adapter.calls).toBe(1);
  });

  it('runs normally when the ceiling is not reached', async () => {
    const adapter = scriptedAdapter(1_000);

    const { result } = await run(adapter, 50_000);

    expect(result.budgetStop).toBeUndefined();
    expect(result.text).not.toContain('ceiling');
    expect(adapter.calls).toBe(1);
  });

  it('has no ceiling when the turn declares none', async () => {
    const adapter = scriptedAdapter(9_000);

    const { result } = await run(adapter);

    expect(result.budgetStop).toBeUndefined();
  });
});
