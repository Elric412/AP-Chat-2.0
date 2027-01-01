/**
 * Durable, typed record store.
 *
 * The port is generic over a schema map, so every read and write is checked
 * against its collection's type and no caller handles an untyped bag. Two
 * implementations exist: an in-memory store for tests and composition, and a
 * localStorage store for the browser workspace. The snapshot carries an
 * explicit schema version; an unknown version is refused, never guessed at.
 */

import type {
  ActionContract,
  ActionOutcome,
  BudgetReservation,
  CapabilityRecord,
  CausalHypothesis,
  CognitivePlan,
  EnvironmentGraph,
  Episode,
  EvaluationCase,
  EvidenceRecord,
  Experiment,
  JsonValue,
  Mission,
  MissionRunLink,
  OsEvent,
  OsEventKind,
  Procedure,
  RehearsalResult,
  StewardConfig,
  StewardFinding,
  StoreSnapshot,
  StoredRecord,
} from './types';
import { STORE_SCHEMA_VERSION } from './types';
import { parseJsonValue, serializeRecord } from './json';
import type { AllocationSnapshot } from './allocator';

export interface StoreSchema {
  readonly missions: Mission;
  readonly evidence: EvidenceRecord;
  readonly environments: EnvironmentGraph;
  readonly actions: ActionContract;
  readonly outcomes: ActionOutcome;
  readonly rehearsals: RehearsalResult;
  readonly plans: CognitivePlan;
  readonly capabilities: CapabilityRecord;
  readonly episodes: Episode;
  readonly procedures: Procedure;
  readonly causal: CausalHypothesis;
  readonly stewards: StewardConfig;
  readonly findings: StewardFinding;
  readonly experiments: Experiment;
  readonly evaluation_cases: EvaluationCase;
  readonly runs: MissionRunLink;
  readonly reservations: BudgetReservation;
  readonly allocations: AllocationSnapshot;
}

export type CollectionName = keyof StoreSchema;

export interface IntelligenceStore {
  get<K extends CollectionName>(collection: K, id: string): StoreSchema[K] | null;
  list<K extends CollectionName>(collection: K): StoreSchema[K][];
  put<K extends CollectionName>(collection: K, id: string, value: StoreSchema[K]): void;
  remove<K extends CollectionName>(collection: K, id: string): void;
  journal(event: Omit<OsEvent, 'seq'>): OsEvent;
  events(limit?: number): OsEvent[];
  snapshot(): StoreSnapshot;
  restore(snapshot: StoreSnapshot): void;
  size(): number;
}

export const STORE_COLLECTIONS: readonly CollectionName[] = [
  'missions',
  'evidence',
  'environments',
  'actions',
  'outcomes',
  'rehearsals',
  'plans',
  'capabilities',
  'episodes',
  'procedures',
  'causal',
  'stewards',
  'findings',
  'experiments',
  'evaluation_cases',
  'runs',
  'reservations',
  'allocations',
];

export const MAX_STORE_EVENTS = 2_000;
const MAX_EVENTS = MAX_STORE_EVENTS;

export class MemoryIntelligenceStore implements IntelligenceStore {
  private readonly data = new Map<CollectionName, Map<string, StoreSchema[CollectionName]>>();
  private readonly log: OsEvent[] = [];
  private seq = 0;

  constructor() {
    for (const collection of STORE_COLLECTIONS) this.data.set(collection, new Map());
  }

  get<K extends CollectionName>(collection: K, id: string): StoreSchema[K] | null {
    const bucket = this.data.get(collection);
    if (!bucket) return null;
    return (bucket.get(id) as StoreSchema[K] | undefined) ?? null;
  }

  list<K extends CollectionName>(collection: K): StoreSchema[K][] {
    const bucket = this.data.get(collection);
    return bucket ? (Array.from(bucket.values()) as StoreSchema[K][]) : [];
  }

  put<K extends CollectionName>(collection: K, id: string, value: StoreSchema[K]): void {
    const bucket = this.data.get(collection);
    if (!bucket) throw new Error(`unknown collection: ${collection}`);
    bucket.set(id, value);
  }

  remove<K extends CollectionName>(collection: K, id: string): void {
    this.data.get(collection)?.delete(id);
  }

  journal(event: Omit<OsEvent, 'seq'>): OsEvent {
    this.seq += 1;
    const record: OsEvent = { ...event, seq: this.seq };
    this.log.push(record);
    if (this.log.length > MAX_EVENTS) this.log.splice(0, this.log.length - MAX_EVENTS);
    return record;
  }

  events(limit = 100): OsEvent[] {
    return this.log.slice(-Math.max(1, limit));
  }

  snapshot(): StoreSnapshot {
    const collections: Record<string, StoredRecord[]> = {};
    for (const collection of STORE_COLLECTIONS) {
      const bucket = this.data.get(collection);
      if (!bucket) continue;
      collections[collection] = Array.from(bucket.entries()).map(([id, value]) => ({
        id,
        value: serializeRecord(value as object),
      }));
    }
    return {
      schemaVersion: STORE_SCHEMA_VERSION,
      savedAt: Date.now(),
      collections,
      events: [...this.log],
    };
  }

  restore(snapshot: StoreSnapshot): void {
    if (snapshot.schemaVersion !== STORE_SCHEMA_VERSION) {
      throw new Error(`unsupported store schema ${snapshot.schemaVersion}`);
    }
    for (const collection of STORE_COLLECTIONS) this.data.get(collection)?.clear();
    for (const collection of STORE_COLLECTIONS) {
      const records = snapshot.collections[collection] ?? [];
      const bucket = this.data.get(collection);
      if (!bucket) continue;
      for (const record of records) {
        // Safety: restore refuses a snapshot whose schema version differs, and
        // the snapshot is produced by `snapshot()` from typed records.
        bucket.set(record.id, record.value as unknown as StoreSchema[typeof collection]);
      }
    }
    this.log.length = 0;
    this.log.push(...snapshot.events);
    this.seq = this.log.reduce((max, event) => Math.max(max, event.seq), 0);
  }

  size(): number {
    let total = 0;
    for (const bucket of this.data.values()) total += bucket.size;
    return total;
  }
}

/** Storage surface the localStorage adapter depends on (jsdom-safe). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class LocalStorageIntelligenceStore extends MemoryIntelligenceStore {
  constructor(
    private readonly storage: KeyValueStorage,
    private readonly key = 'ap-intelligence-os/v1',
  ) {
    super();
    this.load();
  }

  override put<K extends CollectionName>(collection: K, id: string, value: StoreSchema[K]): void {
    super.put(collection, id, value);
    this.flush();
  }

  override remove<K extends CollectionName>(collection: K, id: string): void {
    super.remove(collection, id);
    this.flush();
  }

  override journal(event: Omit<OsEvent, 'seq'>): OsEvent {
    const record = super.journal(event);
    this.flush();
    return record;
  }

  private flush(): void {
    const snapshot = this.snapshot();
    this.storage.setItem(
      this.key,
      JSON.stringify({
        schemaVersion: snapshot.schemaVersion,
        savedAt: snapshot.savedAt,
        collections: snapshot.collections,
        events: snapshot.events,
      }),
    );
  }

  private load(): void {
    const raw = this.storage.getItem(this.key);
    if (!raw) return;
    try {
      const parsed = parseJsonValue(raw);
      if (!isSnapshotShape(parsed)) {
        this.storage.removeItem(this.key);
        return;
      }
      // Safety: `isSnapshotShape` checked the version and the three top-level
      // fields; `restore` validates the version again before writing.
      super.restore(parsed as unknown as StoreSnapshot);
    } catch {
      // A corrupt or older snapshot is discarded; refusing to start would make
      // one bad write permanent.
      this.storage.removeItem(this.key);
    }
  }
}

function isSnapshotShape(value: JsonValue): value is JsonValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, JsonValue>;
  if (record.schemaVersion !== STORE_SCHEMA_VERSION) return false;
  if (!record.collections || typeof record.collections !== 'object') return false;
  if (!Array.isArray(record.events)) return false;
  return true;
}

export function journalEvent(
  store: IntelligenceStore,
  at: number,
  kind: OsEventKind,
  summary: string,
  extra: {
    missionId?: string | null;
    correlationId?: string | null;
    payload?: Readonly<Record<string, string | number | boolean | null>>;
  } = {},
): OsEvent {
  return store.journal({
    at,
    kind,
    summary,
    missionId: extra.missionId ?? null,
    correlationId: extra.correlationId ?? null,
    payload: extra.payload ?? {},
  });
}
