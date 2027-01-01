import { describe, expect, it } from 'vitest';
import {
  MemoryEngine,
  formatMemoryBlock,
  memoryTagFor,
  recallMemoryBlock,
  type MemoryBackend,
} from '../memory/engine';
import { executeMemoryTool } from '../memory/tools';
import { newMemoryId } from '../types/swarm/ids';
import type { MemoryRecord } from '../types/swarm/memory';

function createBackend(seed: MemoryRecord[] = []): MemoryBackend & { records: MemoryRecord[] } {
  const records = [...seed];
  return {
    records,
    list: async () => records.map((record) => ({ ...record })),
    put: async (record) => {
      const index = records.findIndex((existing) => existing.id === record.id);
      if (index >= 0) records[index] = { ...record };
      else records.push({ ...record });
    },
    patch: async (id, patch) => {
      const index = records.findIndex((existing) => existing.id === id);
      if (index >= 0) records[index] = { ...records[index], ...patch };
    },
    remove: async (id) => {
      const index = records.findIndex((existing) => existing.id === id);
      if (index >= 0) records.splice(index, 1);
    },
  };
}

function record(content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const now = Date.now();
  return {
    id: newMemoryId(),
    scope: 'semantic',
    kind: 'fact',
    runId: null,
    agentId: null,
    content,
    embedding: null,
    tags: [],
    salience: 0.6,
    createdAt: now,
    lastAccessedAt: now,
    ...overrides,
  };
}

describe('memory recall', () => {
  it('ranks a matching record above an unrelated one', async () => {
    const backend = createBackend([
      record('The user deploys with Fly.io'),
      record('The user prefers pnpm workspaces'),
    ]);
    const engine = new MemoryEngine(backend);
    const hits = await engine.recall({ text: 'package manager pnpm' });
    expect(hits[0]?.content).toContain('pnpm');
  });

  it('does not recall run-scoped working memory', async () => {
    const backend = createBackend([
      record('scratch note about pnpm', { scope: 'working' }),
      record('prefers pnpm', { scope: 'semantic' }),
    ]);
    const engine = new MemoryEngine(backend);
    const hits = await engine.recall({ text: 'pnpm' });
    expect(hits.map((hit) => hit.scope)).toEqual(['semantic']);
  });

  it('isolates records by user tag', async () => {
    const backend = createBackend([
      record('alice prefers tabs', { tags: [memoryTagFor('alice')] }),
      record('bob prefers spaces', { tags: [memoryTagFor('bob')] }),
    ]);
    const engine = new MemoryEngine(backend);
    const hits = await engine.recall({ text: 'prefers', tag: memoryTagFor('alice') });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.content).toContain('tabs');
  });

  it('returns nothing for an empty store', async () => {
    const engine = new MemoryEngine(createBackend());
    await expect(engine.recall({ text: 'anything' })).resolves.toEqual([]);
  });
});

describe('memory writes', () => {
  it('reinforces an identical record instead of duplicating it', async () => {
    const backend = createBackend();
    const engine = new MemoryEngine(backend);
    await engine.remember({ content: 'Prefers pnpm' });
    await engine.remember({ content: '  prefers   PNPM ' });
    expect(backend.records).toHaveLength(1);
    expect(backend.records[0].salience).toBeGreaterThan(0.6);
  });

  it('rejects empty content', async () => {
    const engine = new MemoryEngine(createBackend());
    await expect(engine.remember({ content: '   ' })).rejects.toThrow(/empty/);
  });

  it('promotes and forgets', async () => {
    const backend = createBackend();
    const engine = new MemoryEngine(backend);
    const created = await engine.remember({ content: 'temporary fact', scope: 'working' });
    await engine.promote(created.id, 'semantic');
    expect(backend.records[0].scope).toBe('semantic');
    await engine.forget(created.id);
    expect(backend.records).toHaveLength(0);
  });
});

describe('prompt rendering', () => {
  it('renders nothing when no records matched', () => {
    expect(formatMemoryBlock([])).toBe('');
  });

  it('respects the character budget', () => {
    const records = [record('a'.repeat(80)), record('b'.repeat(80)), record('c'.repeat(80))];
    const block = formatMemoryBlock(records, 100);
    expect(block).toContain('a'.repeat(80));
    expect(block).not.toContain('c'.repeat(80));
  });

  it('degrades to an empty block when the store fails', async () => {
    const broken: MemoryBackend = {
      list: async () => {
        throw new Error('disk gone');
      },
      put: async () => {},
      patch: async () => {},
      remove: async () => {},
    };
    await expect(recallMemoryBlock(new MemoryEngine(broken), { text: 'x' })).resolves.toBe('');
  });
});

describe('memory tools', () => {
  it('writes then finds a record', async () => {
    const engine = new MemoryEngine(createBackend());
    const written = await executeMemoryTool(engine, 'memory_write', { content: 'Ships on Fridays' });
    expect(written?.isError).toBe(false);

    const found = await executeMemoryTool(engine, 'memory_search', { query: 'fridays' });
    expect(found?.output).toContain('Ships on Fridays');
  });

  it('scopes writes with the caller tag', async () => {
    const backend = createBackend();
    const engine = new MemoryEngine(backend);
    await executeMemoryTool(engine, 'memory_write', { content: 'alice fact' }, memoryTagFor('alice'));
    expect(backend.records[0].tags).toEqual([memoryTagFor('alice')]);

    const bob = await executeMemoryTool(engine, 'memory_search', { query: 'alice' }, memoryTagFor('bob'));
    expect(bob?.output).toBe('No matching memories.');
  });

  it('rejects empty arguments and passes unknown tools through', async () => {
    const engine = new MemoryEngine(createBackend());
    expect((await executeMemoryTool(engine, 'memory_write', { content: '' }))?.isError).toBe(true);
    expect((await executeMemoryTool(engine, 'memory_search', { query: '' }))?.isError).toBe(true);
    await expect(executeMemoryTool(engine, 'run_code', {})).resolves.toBeNull();
  });

  it('reports memory usage and runs pruning tool', async () => {
    const engine = new MemoryEngine(createBackend());
    await engine.remember({ content: 'Prefers dark mode', kind: 'preference', salience: 0.9 });
    await engine.remember({ content: 'Temporary scratch note', kind: 'fact', scope: 'working', salience: 0.1 });

    const usageTool = await executeMemoryTool(engine, 'memory_usage', {});
    expect(usageTool?.isError).toBe(false);
    expect(usageTool?.output).toContain('Total Records: 2');
    expect(usageTool?.output).toContain('Preference=1');

    const pruneTool = await executeMemoryTool(engine, 'memory_prune', { minSalience: 0.2, evictWorking: true });
    expect(pruneTool?.isError).toBe(false);
    expect(pruneTool?.output).toContain('Pruned 1 records');
    expect(await engine.list()).toHaveLength(1);
  });
});

describe('memory usage and pruning', () => {
  it('computes accurate memory usage statistics across scopes and kinds', async () => {
    const engine = new MemoryEngine(createBackend());
    await engine.remember({ content: 'Fact one', kind: 'fact', scope: 'semantic', salience: 0.8 });
    await engine.remember({ content: 'Summary two', kind: 'summary', scope: 'episodic', salience: 0.6 });
    await engine.remember({ content: 'Working scratchpad', kind: 'result', scope: 'working', salience: 0.4 });

    const usage = await engine.getUsage();
    expect(usage.totalRecords).toBe(3);
    expect(usage.byScope.semantic.count).toBe(1);
    expect(usage.byScope.episodic.count).toBe(1);
    expect(usage.byScope.working.count).toBe(1);
    expect(usage.byKind.fact).toBe(1);
    expect(usage.byKind.summary).toBe(1);
    expect(usage.byKind.result).toBe(1);
    expect(usage.workingCount).toBe(1);
    expect(usage.averageSalience).toBeCloseTo(0.6, 2);
    expect(usage.totalChars).toBe('Fact one'.length + 'Summary two'.length + 'Working scratchpad'.length);
    expect(usage.totalBytes).toBeGreaterThan(usage.totalChars);
  });

  it('prunes working memory records and low salience records', async () => {
    const engine = new MemoryEngine(createBackend());
    await engine.remember({ content: 'Important rule', kind: 'preference', scope: 'semantic', salience: 0.95 });
    await engine.remember({ content: 'Ephemeral task state', kind: 'fact', scope: 'working', salience: 0.1 });
    await engine.remember({ content: 'Vague transient thought', kind: 'fact', scope: 'episodic', salience: 0.05 });

    const pruneResult = await engine.prune({ evictWorking: true, minSalience: 0.15 });
    expect(pruneResult.prunedCount).toBe(2);
    expect(pruneResult.remainingCount).toBe(1);

    const remaining = await engine.list();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].content).toBe('Important rule');
  });

  it('enforces maxRecords capacity limits during pruning', async () => {
    const engine = new MemoryEngine(createBackend());
    await engine.remember({ content: 'Record A', salience: 0.2 });
    await engine.remember({ content: 'Record B', salience: 0.5 });
    await engine.remember({ content: 'Record C', salience: 0.9 });

    const pruneResult = await engine.prune({ maxRecords: 2 });
    expect(pruneResult.prunedCount).toBe(1);
    expect(pruneResult.remainingCount).toBe(2);

    const remaining = await engine.list();
    expect(remaining.map((r) => r.content)).not.toContain('Record A');
  });

  it('notifies subscribers on memory events', async () => {
    const engine = new MemoryEngine(createBackend());
    const events: string[] = [];
    const unsubscribe = engine.subscribe((e) => events.push(e.type));

    const rec = await engine.remember({ content: 'Subscriber test' });
    await engine.promote(rec.id, 'semantic');
    await engine.forget(rec.id);

    expect(events).toEqual(['remember', 'promote', 'forget']);
    unsubscribe();

    await engine.remember({ content: 'Another fact' });
    expect(events).toEqual(['remember', 'promote', 'forget']);
  });

  it('clears all records or clears by tag', async () => {
    const engine = new MemoryEngine(createBackend());
    await engine.remember({ content: 'Tagged A', tags: ['team:alpha'] });
    await engine.remember({ content: 'Tagged B', tags: ['team:beta'] });

    await engine.clear('team:alpha');
    let list = await engine.list();
    expect(list).toHaveLength(1);
    expect(list[0].content).toBe('Tagged B');

    await engine.clear();
    list = await engine.list();
    expect(list).toHaveLength(0);
  });
});
