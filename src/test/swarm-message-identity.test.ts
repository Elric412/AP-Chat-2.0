/**
 * M-06 regression: a swarm run must write its final answer under the client's
 * placeholder message id, so the bubble the user is watching and the persisted
 * message are one node instead of a ghost duplicate.
 */
import { describe, it, expect, vi } from 'vitest';
import type { DurableRun } from '../server/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { uuidv7 } from '../lib/uuid';

const captured = vi.hoisted(() => ({
  events: [] as Array<{ type: string; payload: Record<string, unknown> }>,
}));

vi.mock('../server/runtime/run-manager', () => ({
  runManager: {
    appendEvent: (_runId: string, type: string, payload: Record<string, unknown>) => {
      captured.events.push({ type, payload });
    },
    // The executor asks the state machine to own the terminal transition; the
    // double accepts it and the stored result is asserted below.
    transitionRun: () => true,
  },
}));

vi.mock('../server/security/credentials', () => ({
  serverCredentials: { resolveApiKey: () => 'test-key' },
}));

vi.mock('../swarm/orchestrator', () => ({
  defaultSwarmConfig: () => ({ executionMode: 'oqr' }),
  Orchestrator: class {
    async *run() {
      yield {
        type: 'final',
        answer: 'Swarm final answer',
        cost: { costEstimate: { totalCost: 0 }, tokenCounts: { input: 10, output: 20 } },
      };
    }
    getRun() {
      return {
        status: 'completed',
        finalAnswer: 'Swarm final answer',
        cost: { costEstimate: { totalCost: 0 }, tokenCounts: { input: 10, output: 20 } },
      };
    }
  },
}));

describe('M-06: swarm runs reuse the client assistant node', () => {
  it('persists the final message under the placeholder id', async () => {
    const { executeSwarmRun } = await import('../server/executors/swarm-executor');
    const { durableStore } = await import('../server/storage/durable-store');

    // Unique per run: the durable store is file-backed and outlives the test.
    const conversationId = `conv-swarm-identity-${uuidv7()}`;
    const placeholderMessageId = `placeholder-swarm-${uuidv7()}`;

    const run: DurableRun = {
      id: 'run-swarm-identity',
      userId: 'user-swarm',
      conversationId,
      type: 'swarm',
      status: 'running',
      createdAt: 0,
      startedAt: 0,
      updatedAt: 0,
      finishedAt: null,
      leaseExpiresAt: null,
      workerId: null,
      version: 1,
      error: null,
      cancellationRequested: false,
      paused: false,
      config: {
        modelId: 'gemini-3.8-flash',
        providerId: 'google',
        parameters: DEFAULT_PARAMETERS,
      },
      input: { text: 'summarize this', parentId: 'user-node-1', rootNodeId: 'root', placeholderMessageId },
      output: {},
      tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
      cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    };

    await executeSwarmRun(run, new AbortController().signal);

    const messages = durableStore.getMessagesByConversation(conversationId);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe(placeholderMessageId);
    expect(messages[0].parentId).toBe('user-node-1');
    expect((messages[0].content[0] as { text: string }).text).toBe('Swarm final answer');

    const complete = captured.events.find((e) => e.type === 'message_complete');
    expect(complete?.payload.message).toMatchObject({ id: placeholderMessageId });
  });
});
