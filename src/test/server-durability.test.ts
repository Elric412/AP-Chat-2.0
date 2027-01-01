/**
 * Chaos tests for the durable store.
 *
 * These exercise the failure modes a snapshot file actually sees in
 * production: a torn write, a crash between the two renames, a disk that
 * rejects a write, and a synchronous flush competing with an in-flight async
 * snapshot. Every test reloads from disk through a fresh instance, so passing
 * means the data survived on disk rather than in memory.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DurableStore } from '../server/storage/durable-store';
import type { CustomSkill } from '../types/skills';
import type { RunEvent } from '../server/types';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'byok-durable-'));
}

function skill(id: string): CustomSkill {
  return {
    id,
    userId: 'user-1',
    name: id,
    description: '',
    instructions: 'Do the thing.',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
}

/** Hold the async snapshot writer at a known point so a sync flush can race it. */
class GatedStore extends DurableStore {
  public gate: Promise<void> = Promise.resolve();
  public entered!: () => void;
  public readonly enteredPromise = new Promise<void>((resolve) => {
    this.entered = resolve;
  });

  protected override async writeTemp(serialized: string): Promise<string> {
    this.entered();
    await this.gate;
    return super.writeTemp(serialized);
  }
}

/** Fail the first N snapshot writes, as a full disk or a revoked mount would. */
class FlakyStore extends DurableStore {
  public failuresRemaining: number;

  constructor(dir: string, failures: number) {
    super(dir);
    this.failuresRemaining = failures;
  }

  protected override async writeTemp(serialized: string): Promise<string> {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error('simulated disk failure');
    }
    return super.writeTemp(serialized);
  }
}

describe('DurableStore crash safety', () => {
  it('recovers the previous snapshot when the primary file is corrupt', () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    store.putCustomSkill(skill('first'));
    store.flushSync();
    store.putCustomSkill(skill('second'));
    store.flushSync();

    // A torn write: the primary file is unparseable, the rotated backup is not.
    fs.writeFileSync(path.join(dir, 'durable-store.json'), '{"runs":');

    const recovered = new DurableStore(dir);
    expect(recovered.getCustomSkill('first')?.id).toBe('first');
    expect(recovered.getCustomSkill('second')).toBeNull();
    // The unreadable file is preserved for inspection, never overwritten.
    expect(fs.readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true);
  });

  it('keeps the last published snapshot when the primary disappears', () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    store.putCustomSkill(skill('kept'));
    store.flushSync();
    store.putCustomSkill(skill('newer'));
    store.flushSync();

    // Crash after the old primary was rotated to .bak but before the new
    // primary landed: the newest write never published, the previous one did.
    fs.rmSync(path.join(dir, 'durable-store.json'));

    const recovered = new DurableStore(dir);
    expect(recovered.getCustomSkill('kept')?.id).toBe('kept');
    expect(recovered.getCustomSkill('newer')).toBeNull();
  });

  it('recovers a complete snapshot left in a temp file by a crash before rename', () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    store.putCustomSkill(skill('published'));
    store.flushSync();
    store.putCustomSkill(skill('published'));
    store.flushSync(); // now .bak and primary both exist

    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'durable-store.json'), 'utf-8'));
    snapshot.customSkills.staged = skill('staged');
    const tempPath = path.join(dir, 'durable-store.json.tmp.999.1.crash');
    fs.writeFileSync(tempPath, JSON.stringify(snapshot));
    // The temp write happened after the last published snapshot.
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(tempPath, future, future);
    fs.rmSync(path.join(dir, 'durable-store.json'));

    const recovered = new DurableStore(dir);
    expect(recovered.getCustomSkill('staged')?.id).toBe('staged');
  });

  it('starts empty but preserves the file when there is no usable backup', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'durable-store.json'), 'not json at all');

    const store = new DurableStore(dir);
    expect(store.listRuns()).toEqual([]);
    expect(fs.readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true);
  });

  it('does not publish a stale async snapshot over a newer synchronous flush', async () => {
    const dir = tempDir();
    const store = new GatedStore(dir);
    store.putCustomSkill(skill('older'));

    let release!: () => void;
    store.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const flushing = store.flush();
    await store.enteredPromise;

    store.putCustomSkill(skill('newer'));
    store.flushSync(); // must not write concurrently with the in-flight writer

    release();
    await flushing;

    const reloaded = new DurableStore(dir);
    expect(reloaded.getCustomSkill('newer')?.id).toBe('newer');
    expect(reloaded.getCustomSkill('older')?.id).toBe('older');
  });

  it('retries a failed write instead of losing the update', async () => {
    const dir = tempDir();
    const store = new FlakyStore(dir, 1);
    store.putCustomSkill(skill('survives'));

    await store.flush();
    expect(store.failuresRemaining).toBe(0);

    await store.flush();

    const reloaded = new DurableStore(dir);
    expect(reloaded.getCustomSkill('survives')?.id).toBe('survives');
    expect(fs.readdirSync(dir).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  it('replays events from an arbitrary sequence without scanning from zero', () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    for (let i = 0; i < 5; i += 1) {
      store.appendEvent({
        schemaVersion: 1,
        id: `event-${i}`,
        runId: 'run-1',
        sequence: 0,
        type: 'run_progress',
        payload: { runId: 'run-1', progress: i },
        createdAt: 1,
      } as RunEvent);
    }

    expect(store.getEvents('run-1', 2).map((event) => event.sequence)).toEqual([3, 4, 5]);
    expect(store.getEvents('run-1', 5)).toEqual([]);
    expect(store.getEvents('missing-run', 0)).toEqual([]);
  });
});

describe('event journal (RUN-8)', () => {
  function progressEvent(runId: string, index: number): RunEvent {
    return {
      schemaVersion: 1,
      id: `${runId}-event-${index}`,
      runId,
      // appendEvent assigns the real sequence; a hand-written legacy snapshot
      // needs distinct ones, or the journal merge would read them as a dup.
      sequence: index + 1,
      type: 'run_progress',
      payload: { runId, progress: index, message: `payload-marker-${index}` },
      createdAt: 1,
    } as RunEvent;
  }

  function journalPath(dir: string, runId: string): string {
    return path.join(dir, 'events', `${encodeURIComponent(runId)}.ndjson`);
  }

  it('keeps events out of the snapshot and replays them from the journal', () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    for (let i = 0; i < 3; i += 1) store.appendEvent(progressEvent('run-journal', i));
    store.flushSync();

    // The whole point of RUN-8: a save no longer grows with the event log.
    const snapshotRaw = fs.readFileSync(path.join(dir, 'durable-store.json'), 'utf-8');
    expect(snapshotRaw).not.toContain('payload-marker');
    expect((JSON.parse(snapshotRaw) as { events: Record<string, unknown[]> }).events).toEqual({});
    expect(fs.readFileSync(journalPath(dir, 'run-journal'), 'utf-8').trim().split('\n')).toHaveLength(3);

    const reloaded = new DurableStore(dir);
    expect(reloaded.getEvents('run-journal').map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(reloaded.getEvents('run-journal', 2).map((event) => event.sequence)).toEqual([3]);
  });

  it('buffers streaming deltas and appends them once per flush', async () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    for (let i = 0; i < 50; i += 1) store.appendEvent(progressEvent('run-buffered', i));

    // Streaming must not open the journal per delta; nothing is written until
    // the store's save cadence flushes.
    expect(fs.existsSync(journalPath(dir, 'run-buffered'))).toBe(false);

    await store.flush();

    const lines = fs.readFileSync(journalPath(dir, 'run-buffered'), 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(50);
    expect((lines.map((line) => JSON.parse(line) as RunEvent)).map((event) => event.sequence)).toEqual(
      Array.from({ length: 50 }, (_, index) => index + 1),
    );

    // A later delta is appended by the next flush rather than lost.
    store.appendEvent(progressEvent('run-buffered', 50));
    store.flushSync();
    expect(fs.readFileSync(journalPath(dir, 'run-buffered'), 'utf-8').trim().split('\n')).toHaveLength(51);

    const reloaded = new DurableStore(dir);
    expect(reloaded.getEvents('run-buffered')).toHaveLength(51);
  });

  it('migrates events out of a legacy snapshot exactly once', () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'durable-store.json'),
      JSON.stringify({
        version: 1,
        events: { 'run-legacy': [progressEvent('run-legacy', 0), progressEvent('run-legacy', 1)] },
      }),
      'utf-8',
    );

    const store = new DurableStore(dir);
    expect(store.getEvents('run-legacy')).toHaveLength(2);

    store.flushSync();
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'durable-store.json'), 'utf-8')) as {
      events: Record<string, unknown[]>;
    };
    expect(snapshot.events).toEqual({});
    expect(fs.existsSync(journalPath(dir, 'run-legacy'))).toBe(true);

    const reloaded = new DurableStore(dir);
    expect(reloaded.getEvents('run-legacy').map((event) => event.sequence)).toEqual([1, 2]);
  });

  it('ignores a torn journal tail instead of dropping the valid events', () => {
    const dir = tempDir();
    const store = new DurableStore(dir);
    store.appendEvent(progressEvent('run-torn', 0));
    store.appendEvent(progressEvent('run-torn', 1));
    store.flushSync();
    // A crash mid-append leaves an incomplete JSON line.
    fs.appendFileSync(journalPath(dir, 'run-torn'), '{"runId":"run-torn","sequence":3', 'utf-8');

    const reloaded = new DurableStore(dir);
    expect(reloaded.getEvents('run-torn').map((event) => event.sequence)).toEqual([1, 2]);
  });

  it('falls back to the snapshot when a journal cannot be written', () => {
    const dir = tempDir();
    // A file where the events directory should be makes every journal write fail.
    fs.writeFileSync(path.join(dir, 'events'), 'not a directory', 'utf-8');
    const store = new DurableStore(dir);
    store.appendEvent(progressEvent('run-fallback', 0));
    store.flushSync();

    const snapshotRaw = fs.readFileSync(path.join(dir, 'durable-store.json'), 'utf-8');
    expect(snapshotRaw).toContain('payload-marker');

    const reloaded = new DurableStore(dir);
    expect(reloaded.getEvents('run-fallback')).toHaveLength(1);
  });
});
