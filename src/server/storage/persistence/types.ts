/**
 * Explicit persistence contract.
 *
 * AP-Chat has two kinds of storage with different guarantees:
 *
 *   local_file  — the existing file-backed store. Crash-safe for one process
 *                 and one machine. Its guarantees end there: another instance
 *                 does not observe its writes.
 *   postgres    — a shared backend with transactions, row locking and durable
 *                 sequences. This is the only mode that supports more than
 *                 one instance writing the same authoritative state.
 *
 * Nothing in the contract pretends the two are equivalent: capabilities are
 * reported by the backend itself and surfaced by diagnostics.
 */

export type PersistenceBackendKind = 'local_file' | 'postgres';

export interface PersistenceCapabilities {
  readonly backend: PersistenceBackendKind;
  /** Survives process restart. */
  readonly durable: boolean;
  /** Two independent processes observe each other's committed writes. */
  readonly crossInstance: boolean;
  /** Multi-row mutations commit or roll back atomically. */
  readonly transactional: boolean;
  /** Writes reject a stale expectedVersion instead of overwriting. */
  readonly optimisticConcurrency: boolean;
  /** A job can be claimed by at most one worker at a time. */
  readonly atomicJobClaim: boolean;
  /** Per-run event sequence numbers are unique and monotonic. */
  readonly monotonicEventSequence: boolean;
  readonly notes: string;
}

export class PersistenceConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersistenceConfigurationError';
  }
}

export class PersistenceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersistenceConflictError';
  }
}

export interface StoredRecord {
  readonly collection: string;
  readonly id: string;
  readonly tenantId: string;
  readonly value: Record<string, unknown>;
  readonly version: number;
  readonly updatedAt: number;
}

export interface StoredRun {
  readonly id: string;
  readonly tenantId: string;
  readonly value: Record<string, unknown>;
  readonly version: number;
  readonly updatedAt: number;
}

export interface PersistedRunEvent {
  readonly runId: string;
  readonly tenantId: string;
  readonly eventId: string;
  readonly sequence: number;
  readonly value: Record<string, unknown>;
  readonly createdAt: number;
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';

export interface PersistedJob {
  readonly id: string;
  readonly tenantId: string;
  readonly status: JobStatus;
  readonly workerId: string | null;
  readonly leaseExpiresAt: number | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly value: Record<string, unknown>;
  readonly version: number;
  readonly updatedAt: number;
}

export interface RecordWriteOptions {
  readonly expectedVersion?: number;
  readonly now?: number;
}

export interface RunWriteOptions {
  readonly expectedVersion?: number;
  readonly now?: number;
}

export interface AppendEventInput {
  readonly runId: string;
  readonly tenantId: string;
  readonly eventId: string;
  readonly value: Record<string, unknown>;
  readonly now?: number;
}

export interface ClaimJobInput {
  readonly tenantId: string;
  readonly workerId: string;
  readonly leaseMs: number;
  readonly now: number;
  readonly jobId?: string;
}

export interface JobCompletionInput {
  readonly jobId: string;
  readonly workerId: string;
  readonly status: 'done' | 'failed' | 'retry';
  readonly now: number;
  readonly error?: string;
}

export interface PersistenceStore {
  readonly kind: PersistenceBackendKind;
  capabilities(): PersistenceCapabilities;
  init(): Promise<void>;
  close(): Promise<void>;

  get(collection: string, id: string, tenantId: string): Promise<StoredRecord | null>;
  list(collection: string, tenantId: string): Promise<StoredRecord[]>;
  put(
    collection: string,
    id: string,
    value: Record<string, unknown>,
    tenantId: string,
    options?: RecordWriteOptions,
  ): Promise<StoredRecord>;
  delete(collection: string, id: string, tenantId: string, expectedVersion?: number): Promise<boolean>;

  putRun(id: string, value: Record<string, unknown>, tenantId: string, options?: RunWriteOptions): Promise<StoredRun>;
  getRun(id: string, tenantId: string): Promise<StoredRun | null>;
  updateRun(
    id: string,
    tenantId: string,
    patch: Record<string, unknown>,
    expectedVersion: number,
    now?: number,
  ): Promise<StoredRun>;
  listRuns(tenantId: string): Promise<StoredRun[]>;

  appendRunEvent(input: AppendEventInput): Promise<PersistedRunEvent>;
  listRunEvents(runId: string, tenantId: string, afterSequence?: number): Promise<PersistedRunEvent[]>;

  putJob(job: PersistedJob): Promise<void>;
  claimJob(input: ClaimJobInput): Promise<PersistedJob | null>;
  renewLease(jobId: string, workerId: string, leaseMs: number, now: number): Promise<boolean>;
  finishJob(input: JobCompletionInput): Promise<PersistedJob | null>;
  listJobs(tenantId: string): Promise<PersistedJob[]>;
}
