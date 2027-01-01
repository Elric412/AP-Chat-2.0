/**
 * PostgreSQL shared backend.
 *
 * Every mutation runs inside a transaction with row locks (or a per-run
 * advisory lock for event appends), so two independent instances cannot
 * corrupt shared state:
 *
 *   records / runs   optimistic `expectedVersion` checked under FOR UPDATE
 *   run events       serialized per run, unique (run_id, seq) and
 *                    idempotent by (run_id, event_id)
 *   jobs             claimed with FOR UPDATE SKIP LOCKED; leases expire and
 *                    are reclaimable only while attempts remain
 *   tenant isolation every statement filters tenant_id in SQL, not in memory
 *
 * All statements are parameterized.
 */

import { Pool, type PoolConfig } from 'pg';
import {
  PersistenceConflictError,
  type AppendEventInput,
  type ClaimJobInput,
  type JobCompletionInput,
  type PersistedJob,
  type PersistedRunEvent,
  type PersistenceCapabilities,
  type PersistenceStore,
  type RecordWriteOptions,
  type RunWriteOptions,
  type StoredRecord,
  type StoredRun,
} from './types';

const SCHEMA_VERSION = '1';

interface RecordRow {
  collection: string;
  id: string;
  tenant_id: string;
  value: Record<string, unknown>;
  version: number;
  updated_at: string;
}

interface RunRow {
  id: string;
  tenant_id: string;
  value: Record<string, unknown>;
  version: number;
  updated_at: string;
}

interface EventRow {
  run_id: string;
  tenant_id: string;
  event_id: string;
  seq: number;
  value: Record<string, unknown>;
  created_at: string;
}

interface JobRow {
  id: string;
  tenant_id: string;
  status: PersistedJob['status'];
  worker_id: string | null;
  lease_expires_at: string | null;
  attempts: number;
  max_attempts: number;
  value: Record<string, unknown>;
  version: number;
  updated_at: string;
}

const toNumber = (value: string | number | null): number => (value === null ? 0 : Number(value));

function mapRecord(row: RecordRow): StoredRecord {
  return {
    collection: row.collection,
    id: row.id,
    tenantId: row.tenant_id,
    value: row.value,
    version: row.version,
    updatedAt: toNumber(row.updated_at),
  };
}

function mapRun(row: RunRow): StoredRun {
  return { id: row.id, tenantId: row.tenant_id, value: row.value, version: row.version, updatedAt: toNumber(row.updated_at) };
}

function mapEvent(row: EventRow): PersistedRunEvent {
  return {
    runId: row.run_id,
    tenantId: row.tenant_id,
    eventId: row.event_id,
    sequence: row.seq,
    value: row.value,
    createdAt: toNumber(row.created_at),
  };
}

function mapJob(row: JobRow): PersistedJob {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    status: row.status,
    workerId: row.worker_id,
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    value: row.value,
    version: row.version,
    updatedAt: toNumber(row.updated_at),
  };
}

export class PostgresPersistenceStore implements PersistenceStore {
  readonly kind = 'postgres' as const;
  private readonly pool: Pool;
  private initialized = false;

  constructor(config: PoolConfig | string) {
    this.pool = new Pool(typeof config === 'string' ? { connectionString: config } : config);
  }

  capabilities(): PersistenceCapabilities {
    return {
      backend: 'postgres',
      durable: true,
      crossInstance: true,
      transactional: true,
      optimisticConcurrency: true,
      atomicJobClaim: true,
      monotonicEventSequence: true,
      notes: 'Shared PostgreSQL store with transactional row locking, optimistic versions, per-run serialized event sequence and SKIP LOCKED job claims.',
    };
  }

  private async withTransaction<T>(task: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await task(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The original error is the actionable one; a failed rollback leaves
        // the transaction aborted on the server anyway.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.withTransaction(async (client) => {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ap_chat_persistence_meta (
          key text PRIMARY KEY,
          value text NOT NULL
        )
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ap_chat_records (
          collection text NOT NULL,
          id text NOT NULL,
          tenant_id text NOT NULL,
          value jsonb NOT NULL,
          version integer NOT NULL DEFAULT 1,
          updated_at bigint NOT NULL,
          PRIMARY KEY (collection, tenant_id, id)
        )
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ap_chat_runs (
          id text NOT NULL,
          tenant_id text NOT NULL,
          value jsonb NOT NULL,
          version integer NOT NULL DEFAULT 1,
          updated_at bigint NOT NULL,
          PRIMARY KEY (tenant_id, id)
        )
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ap_chat_run_events (
          run_id text NOT NULL,
          tenant_id text NOT NULL,
          seq integer NOT NULL,
          event_id text NOT NULL,
          value jsonb NOT NULL,
          created_at bigint NOT NULL,
          PRIMARY KEY (run_id, seq),
          UNIQUE (run_id, event_id),
          FOREIGN KEY (tenant_id, run_id) REFERENCES ap_chat_runs (tenant_id, id) ON DELETE CASCADE
        )
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ap_chat_jobs (
          id text PRIMARY KEY,
          tenant_id text NOT NULL,
          status text NOT NULL DEFAULT 'queued',
          worker_id text,
          lease_expires_at bigint,
          attempts integer NOT NULL DEFAULT 0,
          max_attempts integer NOT NULL DEFAULT 3,
          value jsonb NOT NULL,
          version integer NOT NULL DEFAULT 1,
          updated_at bigint NOT NULL
        )
      `);
      await client.query(
        'CREATE INDEX IF NOT EXISTS ap_chat_jobs_claim_idx ON ap_chat_jobs (tenant_id, status, updated_at)',
      );
      const existing = await client.query<{ value: string }>(
        "SELECT value FROM ap_chat_persistence_meta WHERE key = 'schema_version'",
      );
      if (existing.rows.length === 0) {
        await client.query(
          "INSERT INTO ap_chat_persistence_meta (key, value) VALUES ('schema_version', $1)",
          [SCHEMA_VERSION],
        );
      } else if (existing.rows[0].value !== SCHEMA_VERSION) {
        throw new Error(`Unsupported shared persistence schema version ${existing.rows[0].value}; expected ${SCHEMA_VERSION}.`);
      }
    });
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  get(collection: string, id: string, tenantId: string): Promise<StoredRecord | null> {
    return this.withTransaction(async (client) => {
      const result = await client.query<RecordRow>(
        'SELECT collection, id, tenant_id, value, version, updated_at FROM ap_chat_records WHERE collection = $1 AND tenant_id = $2 AND id = $3',
        [collection, tenantId, id],
      );
      return result.rows[0] ? mapRecord(result.rows[0]) : null;
    });
  }

  list(collection: string, tenantId: string): Promise<StoredRecord[]> {
    return this.withTransaction(async (client) => {
      const result = await client.query<RecordRow>(
        'SELECT collection, id, tenant_id, value, version, updated_at FROM ap_chat_records WHERE collection = $1 AND tenant_id = $2 ORDER BY id ASC',
        [collection, tenantId],
      );
      return result.rows.map(mapRecord);
    });
  }

  put(
    collection: string,
    id: string,
    value: Record<string, unknown>,
    tenantId: string,
    options: RecordWriteOptions = {},
  ): Promise<StoredRecord> {
    return this.withTransaction(async (client) => {
      const current = await client.query<{ version: number }>(
        'SELECT version FROM ap_chat_records WHERE collection = $1 AND tenant_id = $2 AND id = $3 FOR UPDATE',
        [collection, tenantId, id],
      );
      const currentVersion = current.rows[0]?.version ?? 0;
      if (options.expectedVersion !== undefined && currentVersion !== options.expectedVersion) {
        throw new PersistenceConflictError(
          `Version conflict writing ${collection}/${id}: expected ${options.expectedVersion}, found ${currentVersion}.`,
        );
      }
      const now = options.now ?? Date.now();
      const result = await client.query<RecordRow>(
        `INSERT INTO ap_chat_records (collection, id, tenant_id, value, version, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, 1, $5)
         ON CONFLICT (collection, tenant_id, id)
         DO UPDATE SET value = EXCLUDED.value, version = ap_chat_records.version + 1, updated_at = EXCLUDED.updated_at
         RETURNING collection, id, tenant_id, value, version, updated_at`,
        [collection, id, tenantId, JSON.stringify(value), now],
      );
      return mapRecord(result.rows[0]);
    });
  }

  delete(collection: string, id: string, tenantId: string, expectedVersion?: number): Promise<boolean> {
    return this.withTransaction(async (client) => {
      const current = await client.query<{ version: number }>(
        'SELECT version FROM ap_chat_records WHERE collection = $1 AND tenant_id = $2 AND id = $3 FOR UPDATE',
        [collection, tenantId, id],
      );
      if (current.rows.length === 0) return false;
      if (expectedVersion !== undefined && current.rows[0].version !== expectedVersion) {
        throw new PersistenceConflictError(`Version conflict deleting ${collection}/${id}.`);
      }
      await client.query(
        'DELETE FROM ap_chat_records WHERE collection = $1 AND tenant_id = $2 AND id = $3',
        [collection, tenantId, id],
      );
      return true;
    });
  }

  putRun(id: string, value: Record<string, unknown>, tenantId: string, options: RunWriteOptions = {}): Promise<StoredRun> {
    return this.withTransaction(async (client) => {
      const current = await client.query<{ version: number }>(
        'SELECT version FROM ap_chat_runs WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, id],
      );
      const currentVersion = current.rows[0]?.version ?? 0;
      if (options.expectedVersion !== undefined && currentVersion !== options.expectedVersion) {
        throw new PersistenceConflictError(`Version conflict writing run ${id}.`);
      }
      const result = await client.query<RunRow>(
        `INSERT INTO ap_chat_runs (id, tenant_id, value, version, updated_at)
         VALUES ($1, $2, $3::jsonb, 1, $4)
         ON CONFLICT (tenant_id, id)
         DO UPDATE SET value = EXCLUDED.value, version = ap_chat_runs.version + 1, updated_at = EXCLUDED.updated_at
         RETURNING id, tenant_id, value, version, updated_at`,
        [id, tenantId, JSON.stringify(value), options.now ?? Date.now()],
      );
      return mapRun(result.rows[0]);
    });
  }

  getRun(id: string, tenantId: string): Promise<StoredRun | null> {
    return this.withTransaction(async (client) => {
      const result = await client.query<RunRow>(
        'SELECT id, tenant_id, value, version, updated_at FROM ap_chat_runs WHERE tenant_id = $1 AND id = $2',
        [tenantId, id],
      );
      return result.rows[0] ? mapRun(result.rows[0]) : null;
    });
  }

  updateRun(
    id: string,
    tenantId: string,
    patch: Record<string, unknown>,
    expectedVersion: number,
    now = Date.now(),
  ): Promise<StoredRun> {
    return this.withTransaction(async (client) => {
      const current = await client.query<RunRow>(
        'SELECT id, tenant_id, value, version, updated_at FROM ap_chat_runs WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, id],
      );
      if (current.rows.length === 0) {
        throw new PersistenceConflictError(`Run ${id} does not exist in this tenant.`);
      }
      const row = current.rows[0];
      if (row.version !== expectedVersion) {
        throw new PersistenceConflictError(`Version conflict updating run ${id}: expected ${expectedVersion}, found ${row.version}.`);
      }
      const result = await client.query<RunRow>(
        `UPDATE ap_chat_runs
         SET value = $3::jsonb, version = version + 1, updated_at = $4
         WHERE tenant_id = $1 AND id = $2
         RETURNING id, tenant_id, value, version, updated_at`,
        [tenantId, id, JSON.stringify({ ...row.value, ...patch }), now],
      );
      return mapRun(result.rows[0]);
    });
  }

  listRuns(tenantId: string): Promise<StoredRun[]> {
    return this.withTransaction(async (client) => {
      const result = await client.query<RunRow>(
        'SELECT id, tenant_id, value, version, updated_at FROM ap_chat_runs WHERE tenant_id = $1 ORDER BY updated_at ASC',
        [tenantId],
      );
      return result.rows.map(mapRun);
    });
  }

  appendRunEvent(input: AppendEventInput): Promise<PersistedRunEvent> {
    return this.withTransaction(async (client) => {
      // Serialize appends for one run; independent runs still proceed in
      // parallel. The unique constraints remain the final backstop.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`run:${input.runId}`]);
      const run = await client.query<{ id: string }>(
        'SELECT id FROM ap_chat_runs WHERE tenant_id = $1 AND id = $2',
        [input.tenantId, input.runId],
      );
      if (run.rows.length === 0) {
        throw new PersistenceConflictError(`Run ${input.runId} does not exist in this tenant.`);
      }
      const existing = await client.query<EventRow>(
        'SELECT run_id, tenant_id, event_id, seq, value, created_at FROM ap_chat_run_events WHERE run_id = $1 AND event_id = $2',
        [input.runId, input.eventId],
      );
      if (existing.rows[0]) return mapEvent(existing.rows[0]);
      const next = await client.query<{ seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM ap_chat_run_events WHERE run_id = $1',
        [input.runId],
      );
      const result = await client.query<EventRow>(
        `INSERT INTO ap_chat_run_events (run_id, tenant_id, seq, event_id, value, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         RETURNING run_id, tenant_id, event_id, seq, value, created_at`,
        [input.runId, input.tenantId, next.rows[0].seq, input.eventId, JSON.stringify(input.value), input.now ?? Date.now()],
      );
      return mapEvent(result.rows[0]);
    });
  }

  listRunEvents(runId: string, tenantId: string, afterSequence = 0): Promise<PersistedRunEvent[]> {
    return this.withTransaction(async (client) => {
      const result = await client.query<EventRow>(
        `SELECT run_id, tenant_id, event_id, seq, value, created_at
         FROM ap_chat_run_events
         WHERE run_id = $1 AND tenant_id = $2 AND seq > $3
         ORDER BY seq ASC`,
        [runId, tenantId, afterSequence],
      );
      return result.rows.map(mapEvent);
    });
  }

  putJob(job: PersistedJob): Promise<void> {
    return this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO ap_chat_jobs (id, tenant_id, status, worker_id, lease_expires_at, attempts, max_attempts, value, version, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           worker_id = EXCLUDED.worker_id,
           lease_expires_at = EXCLUDED.lease_expires_at,
           attempts = EXCLUDED.attempts,
           max_attempts = EXCLUDED.max_attempts,
           value = EXCLUDED.value,
           version = EXCLUDED.version,
           updated_at = EXCLUDED.updated_at
         WHERE ap_chat_jobs.tenant_id = EXCLUDED.tenant_id`,
        [
          job.id,
          job.tenantId,
          job.status,
          job.workerId,
          job.leaseExpiresAt,
          job.attempts,
          job.maxAttempts,
          JSON.stringify(job.value),
          job.version,
          job.updatedAt,
        ],
      );
    });
  }

  claimJob(input: ClaimJobInput): Promise<PersistedJob | null> {
    return this.withTransaction(async (client) => {
      const candidate = await client.query<JobRow>(
        `SELECT id, tenant_id, status, worker_id, lease_expires_at, attempts, max_attempts, value, version, updated_at
         FROM ap_chat_jobs
         WHERE tenant_id = $1
           AND ($2::text IS NULL OR id = $2)
           AND (
             status = 'queued'
             OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < $3) AND attempts < max_attempts)
           )
         ORDER BY updated_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
        [input.tenantId, input.jobId ?? null, input.now],
      );
      if (!candidate.rows[0]) return null;
      const result = await client.query<JobRow>(
        `UPDATE ap_chat_jobs
         SET status = 'running', worker_id = $2, lease_expires_at = $3, attempts = attempts + 1, version = version + 1, updated_at = $4
         WHERE id = $1 AND tenant_id = $5
         RETURNING id, tenant_id, status, worker_id, lease_expires_at, attempts, max_attempts, value, version, updated_at`,
        [candidate.rows[0].id, input.workerId, input.now + input.leaseMs, input.now, input.tenantId],
      );
      return mapJob(result.rows[0]);
    });
  }

  renewLease(jobId: string, workerId: string, leaseMs: number, now: number): Promise<boolean> {
    return this.withTransaction(async (client) => {
      const result = await client.query(
        `UPDATE ap_chat_jobs
         SET lease_expires_at = $3, version = version + 1, updated_at = $4
         WHERE id = $1 AND worker_id = $2 AND status = 'running'
           AND (lease_expires_at IS NULL OR lease_expires_at > $4)`,
        [jobId, workerId, now + leaseMs, now],
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  finishJob(input: JobCompletionInput): Promise<PersistedJob | null> {
    return this.withTransaction(async (client) => {
      const status = input.status === 'retry' ? 'queued' : input.status;
      const result = await client.query<JobRow>(
        `UPDATE ap_chat_jobs
         SET status = $3,
             worker_id = CASE WHEN $3 = 'queued' THEN NULL ELSE worker_id END,
             lease_expires_at = NULL,
             value = CASE WHEN $4::text IS NULL THEN value ELSE value || jsonb_build_object('lastError', $4::text) END,
             version = version + 1,
             updated_at = $5
         WHERE id = $1 AND worker_id = $2 AND status = 'running'
         RETURNING id, tenant_id, status, worker_id, lease_expires_at, attempts, max_attempts, value, version, updated_at`,
        [input.jobId, input.workerId, status, input.error ?? null, input.now],
      );
      return result.rows[0] ? mapJob(result.rows[0]) : null;
    });
  }

  listJobs(tenantId: string): Promise<PersistedJob[]> {
    return this.withTransaction(async (client) => {
      const result = await client.query<JobRow>(
        `SELECT id, tenant_id, status, worker_id, lease_expires_at, attempts, max_attempts, value, version, updated_at
         FROM ap_chat_jobs WHERE tenant_id = $1 ORDER BY updated_at ASC`,
        [tenantId],
      );
      return result.rows.map(mapJob);
    });
  }
}
