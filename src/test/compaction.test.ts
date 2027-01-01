// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { compactHistory } from '../engine/compaction';
import { MemoryEngine } from '../memory/engine';
import type { MemoryRecord } from '../types/swarm/memory';
import type { MessageNode } from '../types/messages';

function node(id: string, role: 'user' | 'assistant', text: string, timestamp: number): MessageNode {
  return {
    id,
    conversationId: 'c1',
    parentId: null,
    branchId: id,
    childIds: [],
    activeChildIndex: 0,
    role,
    content: [{ type: 'text', text }],
    model: null,
    provider: null,
    parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp,
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: timestamp,
    _deleted: false,
  };
}

function memoryEngine() {
  const records = new Map<string, MemoryRecord>();
  const backend = {
    list: async () => [...records.values()],
    put: async (record: MemoryRecord) => { records.set(record.id, record); },
    patch: async (id: string, patch: Partial<MemoryRecord>) => {
      const current = records.get(id);
      if (current) records.set(id, { ...current, ...patch });
    },
    remove: async (id: string) => { records.delete(id); },
  };
  return { engine: new MemoryEngine(backend), records };
}

const history = Array.from({ length: 6 }, (_, index) =>
  node(`m${index}`, index % 2 === 0 ? 'user' : 'assistant', `turn ${index} `.repeat(20), index),
);

describe('history compaction', () => {
  it('summarises the turns that do not fit and files the summary as memory', async () => {
    const { engine, records } = memoryEngine();

    const result = await compactHistory(history, {
      model: { contextWindow: 400, maxOutputTokens: 50 },
      memory: engine,
      tag: 'user:42',
      query: 'what did we decide',
    });

    expect(result.summary).toBeTruthy();
    expect(result.summary).toContain('Earlier conversation summary');
    expect(result.droppedIds.length).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(history.length);

    const stored = [...records.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'summary', scope: 'episodic' });
    expect(stored[0].tags).toContain('user:42');
  });

  it('keeps everything and writes nothing when the window is large enough', async () => {
    const { engine, records } = memoryEngine();

    const result = await compactHistory(history, {
      model: { contextWindow: 200_000, maxOutputTokens: 4_000 },
      memory: engine,
    });

    expect(result.summary).toBeNull();
    expect(result.messages).toHaveLength(history.length);
    expect(records.size).toBe(0);
  });

  it('still compacts when no memory engine is supplied', async () => {
    const result = await compactHistory(history, {
      model: { contextWindow: 400, maxOutputTokens: 50 },
    });
    expect(result.summary).toBeTruthy();
  });
});
