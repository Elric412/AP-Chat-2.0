/**
 * Real database integration tests for the shared persistence backend.
 *
 * They run only when TEST_DATABASE_URL points at a disposable PostgreSQL
 * database. Without it the suite is skipped — two objects sharing an in-memory
 * map would not prove multi-instance correctness, so no fake substitute runs.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PostgresPersistenceStore } from '../server/storage/persistence/postgres-backend';
import { migrateLocalSnapshotToStore } from '../server/storage/persistence/migrate';
import { PersistenceConflictError } from '../server/storage/persistence/types';

const connectionString = process.env.TEST_DATABASE_URL;
const suite = connectionString ? describe : describe.skip;

suite('P1 PostgreSQL shared persistence (real database)', () => {
  let a: PostgresPersistenceStore;
  let b: PostgresPersistenceStore;
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const tenantA = `tenant-a-${suffix}`;
  const tenantB = `tenant-b-${suffix}`;

  beforeAll(async () => {
    a = new PostgresPersistenceStore(connectionString as string);
    b = new PostgresPersistenceStore(connectionString as string);
    await a.init();
    await b.init();
  });

  afterAll(async () => {
    await a.close();
    await b.close();
  });

  it('two independent instances observe shared updates', async () => {
    await a.put('conversations', 'shared-1', { title: 'from-a' }, tenantA);
    const seenByB = await b.get('conversations', 'shared-1', tenantA);
    expect(seenByB?.value.title).toBe('from-a');
    const updated = await b.put('conversations', 'shared-1', { title: 'from-b' }, tenantA, { expectedVersion: seenByB?.version });
    expect(updated.version).toBe(2);
    expect((await a.get('conversations', 'shared-1', tenantA))?.value.title).toBe('from-b');
  });

  it('rejects a stale optimistic version across instances', async () => {
    const created = await a.put('conversations', 'versioned', { title: 'v1' }, tenantA);
    await b.put('conversations', 'versioned', { title: 'v2' }, tenantA, { expectedVersion: created.version });
    await expect(a.put('conversations', 'versioned', { title: 'stale' }, tenantA, { expectedVersion: created.version }))
      .rejects.toBeInstanceOf(PersistenceConflictError);
  });

  it('enforces tenant isolation in SQL', async () => {
    await a.putRun('iso-run', { status: 'running' }, tenantA);
    expect(await b.getRun('iso-run', tenantB)).toBeNull();
    await expect(b.updateRun('iso-run', tenantB, { status: 'done' }, 1)).rejects.toBeInstanceOf(PersistenceConflictError);
    await expect(b.appendRunEvent({ runId: 'iso-run', tenantId: tenantB, eventId: 'x', value: {} }))
      .rejects.toBeInstanceOf(PersistenceConflictError);
  });

  it('concurrent job claims on two instances cannot both win the lease', async () => {
    await a.putJob({
      id: `job-${suffix}`,
      tenantId: tenantA,
      status: 'queued',
      workerId: null,
      leaseExpiresAt: null,
      attempts: 0,
      maxAttempts: 3,
      value: { kind: 'test' },
      version: 1,
      updatedAt: 1,
    });
    const [claimA, claimB] = await Promise.all([
      a.claimJob({ tenantId: tenantA, workerId: 'worker-a', leaseMs: 5_000, now: 10_000 }),
      b.claimJob({ tenantId: tenantA, workerId: 'worker-b', leaseMs: 5_000, now: 10_000 }),
    ]);
    const winners = [claimA, claimB].filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.attempts).toBe(1);

    // A lost lease can be reclaimed after expiry, but only by one worker.
    const [reA, reB] = await Promise.all([
      a.claimJob({ tenantId: tenantA, workerId: 'worker-a', leaseMs: 5_000, now: 20_000 }),
      b.claimJob({ tenantId: tenantA, workerId: 'worker-b', leaseMs: 5_000, now: 20_000 }),
    ]);
    expect([reA, reB].filter(Boolean)).toHaveLength(1);
  });

  it('concurrent event appends keep unique monotonic sequences and idempotent ids', async () => {
    await a.putRun('event-run', { status: 'running' }, tenantA);
    const appends = Array.from({ length: 20 }, (_, index) => {
      const store = index % 2 === 0 ? a : b;
      return store.appendRunEvent({
        runId: 'event-run',
        tenantId: tenantA,
        eventId: `evt-${index}`,
        value: { type: 'step', index },
      });
    });
    const results = await Promise.all(appends);
    const sequences = results.map((event) => event.sequence).sort((left, right) => left - right);
    expect(sequences).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));

    const duplicate = await Promise.all([
      a.appendRunEvent({ runId: 'event-run', tenantId: tenantA, eventId: 'evt-same', value: { type: 'dup' } }),
      b.appendRunEvent({ runId: 'event-run', tenantId: tenantA, eventId: 'evt-same', value: { type: 'dup' } }),
    ]);
    expect(duplicate[0].sequence).toBe(duplicate[1].sequence);
    const events = await b.listRunEvents('event-run', tenantA);
    expect(events).toHaveLength(21);
    expect(events.filter((event) => event.eventId === 'evt-same')).toHaveLength(1);
  });

  it('migrates a legacy snapshot repeatably into the shared database', async () => {
    const source = await fs.mkdtemp(path.join(os.tmpdir(), 'ap-chat-pg-migrate-'));
    try {
      await fs.writeFile(path.join(source, 'durable-store.json'), JSON.stringify({
        version: 1,
        runs: { [`migrate-run-${suffix}`]: { id: `migrate-run-${suffix}`, userId: tenantA, status: 'completed' } },
        conversations: { [`migrate-conv-${suffix}`]: { id: `migrate-conv-${suffix}`, userId: tenantA } },
        events: { [`migrate-run-${suffix}`]: [{ runId: `migrate-run-${suffix}`, sequence: 1, type: 'run_started' }] },
      }));
      const first = await migrateLocalSnapshotToStore({ dataDir: source, target: a });
      expect(first.verified).toBe(true);
      const second = await migrateLocalSnapshotToStore({ dataDir: source, target: b });
      expect(second.verified).toBe(true);
      expect(second.events.migrated).toBe(0);
      expect(second.events.skipped).toBe(1);
      expect(await b.listRunEvents(`migrate-run-${suffix}`, tenantA)).toHaveLength(1);
    } finally {
      await fs.rm(source, { recursive: true, force: true });
    }
  });
});
