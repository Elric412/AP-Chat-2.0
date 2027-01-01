import { describe, expect, it } from 'vitest';
import { MemoryService } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';
import type { MemoryRecord } from '../types/swarm/memory';

function record(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: 'legacy_1' as MemoryRecord['id'],
    scope: 'semantic',
    kind: 'preference',
    runId: null,
    agentId: null,
    content: 'I prefer pnpm for package management.',
    embedding: null,
    tags: ['user:user_1'],
    salience: 0.8,
    createdAt: Date.parse('2026-05-01T09:00:00.000Z'),
    lastAccessedAt: Date.parse('2026-05-01T09:00:00.000Z'),
    ...overrides,
  };
}

function service(prepare?: () => Promise<void>) {
  return new MemoryService({
    engine: new Palimpsest({ clock: () => Date.parse('2026-06-01T09:00:00.000Z') }),
    userId: 'user_1',
    settings: { enabled: true, autoLearn: true, deepLearning: false, injectProfile: true },
    ...(prepare ? { prepare } : {}),
  });
}

describe('legacy migration', () => {
  it('imports old flat memories as evidence, not copies', async () => {
    const memory = service();
    const report = await memory.migrateLegacy([record()]);
    expect(report.migrated).toBeGreaterThan(0);

    const view = await memory.list();
    expect(view.claims.some((item) => item.object.includes('pnpm'))).toBe(true);
  });

  it('is idempotent across reloads', async () => {
    const memory = service();
    await memory.migrateLegacy([record()]);
    const again = await memory.migrateLegacy([record()]);
    expect(again.alreadyMigrated).toBe(true);
    expect(again.migrated).toBe(0);
  });

  it('waits for a pending prepare before the first recall', async () => {
    let prepared = false;
    const memory = service(async () => {
      await Promise.resolve();
      prepared = true;
    });
    const result = await memory.recall({ text: 'anything', mode: 'chat' });
    expect(prepared).toBe(true);
    expect(result.block).toBe('');
  });
});
