/**
 * Versioned, repeatable migration from a local DurableStore snapshot (and its
 * run-event journals) into any PersistenceStore.
 *
 * Properties:
 *   - never deletes or modifies the source directory
 *   - idempotent: deterministic ids; an identical existing record is skipped
 *   - resumable: re-running after interruption continues safely
 *   - dry-run and verify modes
 *   - reports migrated, skipped, failed and conflicting items
 *   - preserves tenant ownership: records carrying a userId/ownerId stay in
 *     that tenant; encrypted credentials are copied verbatim, not re-encrypted
 *   - never runs automatically on server start
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PersistenceConflictError, type PersistenceStore } from './types';

export interface MigrationCollectionReport {
  read: number;
  migrated: number;
  skipped: number;
  failed: number;
}

export interface MigrationEventReport {
  runs: number;
  read: number;
  migrated: number;
  skipped: number;
  failed: number;
}

export interface MigrationReport {
  readonly schemaVersion: number;
  readonly dryRun: boolean;
  readonly source: string;
  readonly sourceVersion: number | null;
  readonly collections: Record<string, MigrationCollectionReport>;
  readonly events: MigrationEventReport;
  readonly conflicts: readonly string[];
  readonly failures: readonly { readonly item: string; readonly error: string }[];
  readonly verified: boolean;
}

export interface MigrationOptions {
  readonly dataDir: string;
  readonly target: PersistenceStore;
  readonly dryRun?: boolean;
  readonly verify?: boolean;
  readonly defaultTenant?: string;
  readonly now?: () => number;
}

const SUPPORTED_SOURCE_VERSION = 1;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function tenantFor(record: Record<string, unknown>, fallback: string): string {
  for (const key of ['userId', 'ownerId', 'scope']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return fallback;
}

interface RunEventShape {
  sequence?: unknown;
  runId?: unknown;
  [key: string]: unknown;
}

function parseJournal(raw: string, runId: string): RunEventShape[] {
  const events: RunEventShape[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as RunEventShape;
      if (parsed && typeof parsed === 'object' && parsed.runId === runId && Number.isFinite(Number(parsed.sequence))) {
        events.push(parsed);
      }
    } catch {
      // A torn tail from a crash is skipped; it is not evidence of data loss
      // and the snapshot copy of the same sequence is still migrated.
    }
  }
  return events;
}

export async function migrateLocalSnapshotToStore(options: MigrationOptions): Promise<MigrationReport> {
  const dryRun = Boolean(options.dryRun);
  const fallbackTenant = options.defaultTenant ?? 'default';
  const now = options.now ?? (() => Date.now());
  const snapshotPath = path.join(options.dataDir, 'durable-store.json');
  const journalsDir = path.join(options.dataDir, 'events');

  let snapshotRaw: string;
  try {
    snapshotRaw = await fs.readFile(snapshotPath, 'utf8');
  } catch (error) {
    throw new Error(`No local snapshot found at ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const snapshot = asRecord(JSON.parse(snapshotRaw));
  const sourceVersion = typeof snapshot.version === 'number' ? snapshot.version : null;
  if (sourceVersion !== null && sourceVersion > SUPPORTED_SOURCE_VERSION) {
    throw new Error(`Snapshot schema version ${sourceVersion} is newer than the supported version ${SUPPORTED_SOURCE_VERSION}.`);
  }
  const sourceVersionNumber = sourceVersion ?? SUPPORTED_SOURCE_VERSION;

  const collections: Record<string, MigrationCollectionReport> = {};
  const conflicts: string[] = [];
  const failures: Array<{ item: string; error: string }> = [];

  const existingRunIds = new Set<string>();
  const expected: Array<{ kind: 'run' | 'record'; collection?: string; id: string; tenant: string }> = [];

  const migrateRecord = async (
    collection: string,
    id: string,
    record: Record<string, unknown>,
    tenant: string,
  ): Promise<void> => {
    const report = collections[collection] ?? { read: 0, migrated: 0, skipped: 0, failed: 0 };
    collections[collection] = report;
    report.read += 1;
    if (dryRun) {
      report.migrated += 1;
      return;
    }
    try {
      const existing = await options.target.get(collection, id, tenant);
      if (existing && stableStringify(existing.value) === stableStringify(record)) {
        report.skipped += 1;
        expected.push({ kind: 'record', collection, id, tenant });
        return;
      }
      await options.target.put(collection, id, record, tenant, {
        ...(existing ? { expectedVersion: existing.version } : {}),
        now: now(),
      });
      report.migrated += 1;
      expected.push({ kind: 'record', collection, id, tenant });
    } catch (error) {
      if (error instanceof PersistenceConflictError) {
        report.failed += 1;
        conflicts.push(`${collection}/${tenant}/${id}`);
      } else {
        report.failed += 1;
        failures.push({ item: `${collection}/${tenant}/${id}`, error: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  /* 1. Runs first, so run events satisfy their ownership/foreign key. */
  const runs = asRecord(snapshot.runs);
  for (const [id, raw] of Object.entries(runs)) {
    const run = asRecord(raw);
    const tenant = tenantFor(run, fallbackTenant);
    const report = collections.runs ?? { read: 0, migrated: 0, skipped: 0, failed: 0 };
    collections.runs = report;
    report.read += 1;
    existingRunIds.add(`${tenant}\u0000${id}`);
    if (dryRun) {
      report.migrated += 1;
      continue;
    }
    try {
      const existing = await options.target.getRun(id, tenant);
      if (existing && stableStringify(existing.value) === stableStringify(run)) {
        report.skipped += 1;
        expected.push({ kind: 'run', id, tenant });
        continue;
      }
      await options.target.putRun(id, run, tenant, {
        ...(existing ? { expectedVersion: existing.version } : {}),
        now: now(),
      });
      report.migrated += 1;
      expected.push({ kind: 'run', id, tenant });
    } catch (error) {
      if (error instanceof PersistenceConflictError) {
        report.failed += 1;
        conflicts.push(`runs/${tenant}/${id}`);
      } else {
        report.failed += 1;
        failures.push({ item: `runs/${tenant}/${id}`, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /* 2. Remaining snapshot collections, including nested intelligence buckets. */
  // These maps are keyed by user id, and the entry itself does not repeat the
  // owner. Keeping the map key as the tenant preserves the ownership boundary.
  const USER_KEYED_COLLECTIONS = new Set(['credentials', 'memoryCapabilities', 'builtinPluginStates', 'newsPreferences']);
  for (const [key, value] of Object.entries(snapshot)) {
    if (key === 'version' || key === 'runs' || key === 'events' || key === 'intelligence') continue;
    const bucket = asRecord(value);
    for (const [id, raw] of Object.entries(bucket)) {
      const record = asRecord(raw);
      const ownerFallback = USER_KEYED_COLLECTIONS.has(key) ? id : fallbackTenant;
      await migrateRecord(key, id, record, tenantFor(record, ownerFallback));
    }
  }
  const intelligence = asRecord(snapshot.intelligence);
  for (const [bucketName, rawBucket] of Object.entries(intelligence)) {
    const bucket = asRecord(rawBucket);
    for (const [id, raw] of Object.entries(bucket)) {
      const record = asRecord(raw);
      await migrateRecord(`intelligence:${bucketName}`, id, record, tenantFor(record, fallbackTenant));
    }
  }

  /* 3. Run events: snapshot copy merged with the newer journal, in sequence order. */
  const eventsReport: MigrationEventReport = { runs: 0, read: 0, migrated: 0, skipped: 0, failed: 0 };
  const snapshotEvents = asRecord(snapshot.events);
  const runIds = new Set<string>([...Object.keys(snapshotEvents), ...Object.keys(runs)]);
  try {
    for (const entry of await fs.readdir(journalsDir)) {
      if (entry.endsWith('.ndjson')) runIds.add(decodeURIComponent(entry.slice(0, -'.ndjson'.length)));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  for (const runId of runIds) {
    const merged = new Map<number, RunEventShape>();
    for (const event of Array.isArray(snapshotEvents[runId]) ? snapshotEvents[runId] as RunEventShape[] : []) {
      const seq = Number(event.sequence);
      if (Number.isFinite(seq)) merged.set(seq, event);
    }
    try {
      const raw = await fs.readFile(path.join(journalsDir, `${encodeURIComponent(runId)}.ndjson`), 'utf8');
      // Journal wins on a sequence collision: it is the newer write path.
      for (const event of parseJournal(raw, runId)) merged.set(Number(event.sequence), event);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (merged.size === 0) continue;
    eventsReport.runs += 1;
    const ordered = [...merged.values()].sort((left, right) => Number(left.sequence) - Number(right.sequence));
    const run = asRecord(runs[runId]);
    const tenant = tenantFor(run, fallbackTenant);
    for (const event of ordered) {
      eventsReport.read += 1;
      if (!existingRunIds.has(`${tenant}\u0000${runId}`)) {
        eventsReport.failed += 1;
        failures.push({ item: `events/${runId}/${String(event.sequence)}`, error: 'run record missing; event not migrated' });
        continue;
      }
      if (dryRun) {
        eventsReport.migrated += 1;
        continue;
      }
      try {
        const eventId = `legacy:${runId}:${String(event.sequence)}`;
        const existing = await options.target.listRunEvents(runId, tenant);
        if (existing.some((item) => item.eventId === eventId)) {
          eventsReport.skipped += 1;
          continue;
        }
        await options.target.appendRunEvent({
          runId,
          tenantId: tenant,
          eventId,
          value: { ...event, legacySequence: event.sequence },
          now: now(),
        });
        eventsReport.migrated += 1;
      } catch (error) {
        eventsReport.failed += 1;
        failures.push({ item: `events/${runId}/${String(event.sequence)}`, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  let verified = !dryRun;
  if (!dryRun && options.verify !== false) {
    if (failures.length > 0 || conflicts.length > 0) verified = false;
    for (const item of expected) {
      const present = item.kind === 'run'
        ? await options.target.getRun(item.id, item.tenant)
        : await options.target.get(item.collection as string, item.id, item.tenant);
      if (!present) {
        verified = false;
        failures.push({ item: `${item.kind === 'run' ? 'runs' : item.collection}/${item.tenant}/${item.id}`, error: 'missing after migration' });
      }
    }
  }

  return {
    schemaVersion: sourceVersionNumber,
    dryRun,
    source: snapshotPath,
    sourceVersion,
    collections,
    events: eventsReport,
    conflicts,
    failures,
    verified,
  };
}
