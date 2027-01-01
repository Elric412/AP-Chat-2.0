import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertPersistenceConfiguration,
  persistenceDiagnostic,
} from '../server/storage/persistence';
import { LocalFilePersistenceStore } from '../server/storage/persistence/local-backend';
import { migrateLocalSnapshotToStore } from '../server/storage/persistence/migrate';
import { PersistenceConflictError } from '../server/storage/persistence/types';

let root = '';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ap-chat-persistence-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function emptyEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...overrides } as NodeJS.ProcessEnv;
}

describe('P1 deployment persistence policy', () => {
  it('selects local file storage by default in local development', () => {
    const env = emptyEnv({ DATA_DIR: path.join(root, 'data') });
    const config = assertPersistenceConfiguration(env);
    expect(config.backend).toBe('local_file');
    expect(config.ephemeral).toBe(false);
    const diagnostic = persistenceDiagnostic(env);
    expect(diagnostic).toMatchObject({
      ok: true,
      backend: 'local_file',
      durable: true,
      crossInstance: false,
      transactional: false,
    });
  });

  it('fails closed on a serverless deployment with no shared persistence', () => {
    const env = emptyEnv({ VERCEL: '1' });
    expect(() => assertPersistenceConfiguration(env)).toThrow(/shared persistence/i);
    const diagnostic = persistenceDiagnostic(env);
    expect(diagnostic.ok).toBe(false);
    expect(diagnostic.error).toMatch(/DATABASE_URL/);
    // It must never silently claim durable storage in this configuration.
    expect(diagnostic.durable).toBe(false);
  });

  it('reports a temporary serverless directory as ephemeral instead of durable', () => {
    const env = emptyEnv({ VERCEL: '1', DATA_DIR: '/tmp/byok-data' });
    const diagnostic = persistenceDiagnostic(env);
    expect(diagnostic.ok).toBe(true);
    expect(diagnostic.backend).toBe('local_file');
    expect(diagnostic.ephemeral).toBe(true);
    expect(diagnostic.durable).toBe(false);
    expect(diagnostic.crossInstance).toBe(false);
    expect(diagnostic.warnings.join(' ')).toMatch(/ephemeral/i);
  });

  it('allows explicit ephemeral opt-in for throwaway environments', () => {
    const env = emptyEnv({ VERCEL: '1', ALLOW_EPHEMERAL_STORAGE: '1' });
    const config = assertPersistenceConfiguration(env);
    expect(config.ephemeral).toBe(true);
    expect(persistenceDiagnostic(env).durable).toBe(false);
  });

  it('selects the shared backend when a database URL is configured and never leaks it', () => {
    const secretUrl = 'postgres://user:super-secret-password@db.example.com:5432/apchat';
    const env = emptyEnv({ VERCEL: '1', DATABASE_URL: secretUrl });
    const config = assertPersistenceConfiguration(env);
    expect(config.backend).toBe('postgres');
    expect(config.ephemeral).toBe(false);
    const diagnostic = persistenceDiagnostic(env);
    expect(diagnostic).toMatchObject({ ok: true, backend: 'postgres', durable: true, crossInstance: true, transactional: true });
    expect(JSON.stringify(diagnostic)).not.toContain('super-secret-password');
    expect(JSON.stringify(config)).not.toContain('super-secret-password');
  });

  it('rejects an explicit postgres request without a database URL', () => {
    const env = emptyEnv({ PERSISTENCE_BACKEND: 'postgres' });
    expect(() => assertPersistenceConfiguration(env)).toThrow(/DATABASE_URL/);
  });
});

describe('P1 local persistence backend contract', () => {
  it('survives reopening the store and rejects stale versions', async () => {
    const dir = path.join(root, 'store');
    const store = new LocalFilePersistenceStore(dir);
    await store.init();
    const first = await store.put('conversations', 'c1', { title: 'first' }, 'u1');
    expect(first.version).toBe(1);
    await expect(store.put('conversations', 'c1', { title: 'stale' }, 'u1', { expectedVersion: 0 }))
      .rejects.toBeInstanceOf(PersistenceConflictError);
    await store.close();

    const reopened = new LocalFilePersistenceStore(dir);
    await reopened.init();
    const loaded = await reopened.get('conversations', 'c1', 'u1');
    expect(loaded?.value.title).toBe('first');
    expect(loaded?.version).toBe(1);
    await reopened.close();
    expect(reopened.capabilities().crossInstance).toBe(false);
  });

  it('ignores an interrupted temporary write and recovers the committed snapshot', async () => {
    const dir = path.join(root, 'store');
    const store = new LocalFilePersistenceStore(dir);
    await store.init();
    await store.put('conversations', 'c1', { title: 'committed' }, 'u1');
    await store.close();
    // A crash mid-write leaves a partial temp file next to the snapshot.
    await fs.writeFile(path.join(dir, `authoritative-state.json.${process.pid}.123.tmp`), '{"records": {"broken');
    const reopened = new LocalFilePersistenceStore(dir);
    await reopened.init();
    expect((await reopened.get('conversations', 'c1', 'u1'))?.value.title).toBe('committed');
    await reopened.close();
  });

  it('enforces tenant isolation on every operation', async () => {
    const store = new LocalFilePersistenceStore(path.join(root, 'store'));
    await store.init();
    await store.put('conversations', 'c1', { title: 'mine' }, 'tenant-a');
    expect(await store.get('conversations', 'c1', 'tenant-b')).toBeNull();
    expect(await store.list('conversations', 'tenant-b')).toHaveLength(0);
    expect(await store.delete('conversations', 'c1', 'tenant-b')).toBe(false);
    expect(await store.get('conversations', 'c1', 'tenant-a')).not.toBeNull();

    await store.putRun('r1', { status: 'running' }, 'tenant-a');
    expect(await store.getRun('r1', 'tenant-b')).toBeNull();
    await expect(store.updateRun('r1', 'tenant-b', { status: 'done' }, 1)).rejects.toBeInstanceOf(PersistenceConflictError);
    await expect(store.appendRunEvent({ runId: 'r1', tenantId: 'tenant-b', eventId: 'e1', value: {} }))
      .rejects.toBeInstanceOf(PersistenceConflictError);
    await store.close();
  });

  it('keeps per-run event sequences unique, monotonic and idempotent', async () => {
    const store = new LocalFilePersistenceStore(path.join(root, 'store'));
    await store.init();
    await store.putRun('r1', { status: 'running' }, 'u1');
    const first = await store.appendRunEvent({ runId: 'r1', tenantId: 'u1', eventId: 'evt-1', value: { type: 'run_started' } });
    const duplicate = await store.appendRunEvent({ runId: 'r1', tenantId: 'u1', eventId: 'evt-1', value: { type: 'run_started' } });
    const second = await store.appendRunEvent({ runId: 'r1', tenantId: 'u1', eventId: 'evt-2', value: { type: 'run_completed' } });
    expect(first.sequence).toBe(1);
    expect(duplicate.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    const events = await store.listRunEvents('r1', 'u1', 1);
    expect(events.map((event) => event.sequence)).toEqual([2]);
    await store.close();
  });

  it('claims a job exclusively and reclaims an expired lease only while attempts remain', async () => {
    const store = new LocalFilePersistenceStore(path.join(root, 'store'));
    await store.init();
    await store.putJob({
      id: 'job-1',
      tenantId: 'u1',
      status: 'queued',
      workerId: null,
      leaseExpiresAt: null,
      attempts: 0,
      maxAttempts: 2,
      value: { kind: 'maintenance' },
      version: 1,
      updatedAt: 1,
    });
    const claimed = await store.claimJob({ tenantId: 'u1', workerId: 'worker-a', leaseMs: 100, now: 1_000 });
    expect(claimed?.workerId).toBe('worker-a');
    expect(claimed?.attempts).toBe(1);
    // While the lease is live no other worker can claim it.
    expect(await store.claimJob({ tenantId: 'u1', workerId: 'worker-b', leaseMs: 100, now: 1_050 })).toBeNull();
    // Renewal must come from the owning worker.
    expect(await store.renewLease('job-1', 'worker-b', 100, 1_050)).toBe(false);
    expect(await store.renewLease('job-1', 'worker-a', 100, 1_050)).toBe(true);
    // After expiry another worker may reclaim it (attempt 2 of 2).
    const reclaimed = await store.claimJob({ tenantId: 'u1', workerId: 'worker-b', leaseMs: 100, now: 1_200 });
    expect(reclaimed?.workerId).toBe('worker-b');
    expect(reclaimed?.attempts).toBe(2);
    // Attempts exhausted: an expired lease can no longer be claimed.
    expect(await store.claimJob({ tenantId: 'u1', workerId: 'worker-c', leaseMs: 100, now: 1_400 })).toBeNull();
    // Another tenant never sees the job.
    expect(await store.claimJob({ tenantId: 'u2', workerId: 'worker-a', leaseMs: 100, now: 1_000 })).toBeNull();
    await store.close();
  });
});

describe('P1 legacy migration', () => {
  async function writeLegacyFixture(): Promise<string> {
    const source = path.join(root, 'legacy');
    await fs.mkdir(path.join(source, 'events'), { recursive: true });
    await fs.writeFile(path.join(source, 'durable-store.json'), JSON.stringify({
      version: 1,
      runs: {
        r1: { id: 'r1', userId: 'u1', status: 'completed', createdAt: 10 },
      },
      conversations: {
        c1: { id: 'c1', userId: 'u1', title: 'billing' },
      },
      credentials: {
        u1: { openai: 'encrypted-blob-value' },
      },
      intelligence: {
        experiences: { e1: { id: 'e1', scope: 'u1', outcome: 'completed' } },
      },
      events: {
        r1: [
          { runId: 'r1', sequence: 1, type: 'run_started' },
          { runId: 'r1', sequence: 2, type: 'run_progress' },
        ],
      },
    }, null, 2));
    // The journal is newer than the snapshot and carries an extra event.
    await fs.writeFile(path.join(source, 'events', 'r1.ndjson'), [
      JSON.stringify({ runId: 'r1', sequence: 2, type: 'run_progress', fromJournal: true }),
      JSON.stringify({ runId: 'r1', sequence: 3, type: 'run_completed' }),
    ].join('\n'));
    return source;
  }

  it('supports dry-run without writing anything', async () => {
    const source = await writeLegacyFixture();
    const target = new LocalFilePersistenceStore(path.join(root, 'target'));
    await target.init();
    const report = await migrateLocalSnapshotToStore({ dataDir: source, target, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.collections.runs.migrated).toBe(1);
    expect(report.events.migrated).toBe(3);
    expect(await target.getRun('r1', 'u1')).toBeNull();
    await target.close();
  });

  it('migrates runs, records, events and encrypted credentials, then repeats without duplicates', async () => {
    const source = await writeLegacyFixture();
    const target = new LocalFilePersistenceStore(path.join(root, 'target'));
    await target.init();

    const first = await migrateLocalSnapshotToStore({ dataDir: source, target });
    expect(first.verified).toBe(true);
    expect(first.failures).toHaveLength(0);
    expect(first.conflicts).toHaveLength(0);
    expect(first.collections.runs.migrated).toBe(1);
    expect(first.events.migrated).toBe(3);

    const run = await target.getRun('r1', 'u1');
    expect(run?.value.status).toBe('completed');
    const credentials = await target.get('credentials', 'u1', 'u1');
    expect(credentials?.value).toEqual({ openai: 'encrypted-blob-value' });
    expect(await target.get('intelligence:experiences', 'e1', 'u1')).not.toBeNull();

    const events = await target.listRunEvents('r1', 'u1');
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(events[1].value.fromJournal).toBe(true);

    const second = await migrateLocalSnapshotToStore({ dataDir: source, target });
    expect(second.verified).toBe(true);
    expect(second.collections.runs.migrated).toBe(0);
    expect(second.collections.runs.skipped).toBe(1);
    expect(second.events.migrated).toBe(0);
    expect(second.events.skipped).toBe(3);
    expect(await target.listRunEvents('r1', 'u1')).toHaveLength(3);
    // The source files are preserved intact.
    const original = JSON.parse(await fs.readFile(path.join(source, 'durable-store.json'), 'utf8')) as { runs: Record<string, unknown> };
    expect(original.runs.r1).toBeDefined();
    await target.close();
  });
});
