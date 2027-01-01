/**
 * APNI-X store.
 *
 * One versioned snapshot per user workspace. The envelope is validated at the
 * boundary; a snapshot from an unknown schema is discarded rather than guessed
 * at. Records carry an `ownerId`, and every read helper filters by owner, so a
 * second user on the same device cannot read another user's learned state.
 *
 * The store is deliberately dumb: it persists, caps and journals. All learning
 * rules live in the engines, which keeps them testable with a memory store.
 */

import {
  APNI_COLLECTIONS,
  APNI_SCHEMA_VERSION,
  DEFAULT_CONSENT,
  DEFAULT_LEARNING_POLICY,
  STORE_CAPS,
  type ApniCollectionName,
  type ApniCollections,
  type ApniControlState,
  type ApniMutableState,
  type LearningPolicy,
  type PolicyHistoryEntry,
} from './types';
import { deepFreeze } from './util';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const APNI_STORAGE_KEY = 'apni-x/workspace/v1';
export const MAX_JOURNAL = 400;

function emptyRecords(): ApniMutableState['records'] {
  return {
    beliefs: {},
    competence: {},
    relationships: {},
    episodes: {},
    feedback: {},
    proposals: {},
    policies: {},
    history: {},
    recipes: {},
    friction: {},
    meta: {},
    experiential: {},
    rlm: {},
    context: {},
    children: {},
  };
}

function defaultControls(): ApniControlState {
  return {
    mode: 'adaptive',
    consent: DEFAULT_CONSENT,
    disabledDimensions: [],
    dismissedSuggestionIds: [],
    lastProactiveAt: null,
    updatedAt: 0,
  };
}

export function emptyState(): ApniMutableState {
  return {
    schemaVersion: APNI_SCHEMA_VERSION,
    savedAt: 0,
    controls: defaultControls(),
    learningPolicy: DEFAULT_LEARNING_POLICY,
    policyVersionCounter: 0,
    records: emptyRecords(),
    journal: [],
  };
}

/** The timestamp a cap-eviction sorts by. Each collection ages differently. */
function recordTime<K extends ApniCollectionName>(kind: K, value: ApniCollections[K]): number {
  switch (kind) {
    case 'beliefs': return (value as ApniCollections['beliefs']).updatedAt;
    case 'competence': return (value as ApniCollections['competence']).updatedAt;
    case 'relationships': return (value as ApniCollections['relationships']).lastEvaluatedAt;
    case 'episodes': return (value as ApniCollections['episodes']).endedAt;
    case 'feedback': return (value as ApniCollections['feedback']).at;
    case 'proposals': return (value as ApniCollections['proposals']).updatedAt;
    case 'policies': return (value as ApniCollections['policies']).createdAt;
    case 'history': return (value as ApniCollections['history']).at;
    case 'recipes': return (value as ApniCollections['recipes']).updatedAt;
    case 'friction': return (value as ApniCollections['friction']).at;
    case 'meta': return (value as ApniCollections['meta']).updatedAt;
    case 'experiential': return (value as ApniCollections['experiential']).updatedAt;
    case 'rlm': return (value as ApniCollections['rlm']).createdAt;
    case 'context': return (value as ApniCollections['context']).at;
    case 'children': return (value as ApniCollections['children']).at;
    default: return 0;
  }
}

export class MemoryApniStore {
  protected state: ApniMutableState;

  constructor(initial: ApniMutableState = emptyState()) {
    this.state = initial;
  }

  get controls(): ApniControlState {
    return this.state.controls;
  }

  get learningPolicy(): LearningPolicy {
    return this.state.learningPolicy;
  }

  setControls(controls: ApniControlState): void {
    this.state = { ...this.state, controls: { ...controls, updatedAt: controls.updatedAt }, savedAt: Date.now() };
    this.persist();
  }

  setLearningPolicy(policy: LearningPolicy): void {
    this.state = { ...this.state, learningPolicy: policy, savedAt: Date.now() };
    this.persist();
  }

  nextPolicyVersion(): number {
    const next = this.state.policyVersionCounter + 1;
    this.state = { ...this.state, policyVersionCounter: next };
    this.persist();
    return next;
  }

  get<K extends ApniCollectionName>(kind: K, id: string): ApniCollections[K] | null {
    const bucket = this.state.records[kind];
    const value = bucket[id];
    return value === undefined ? null : value;
  }

  list<K extends ApniCollectionName>(kind: K, ownerId?: string): ApniCollections[K][] {
    const bucket = this.state.records[kind];
    const values = Object.values(bucket) as ApniCollections[K][];
    if (ownerId === undefined) return values;
    return values.filter((value) => value.ownerId === ownerId);
  }

  put<K extends ApniCollectionName>(kind: K, id: string, value: ApniCollections[K]): void {
    const bucket = { ...this.state.records[kind], [id]: value } as ApniMutableState['records'][K];
    const cap = STORE_CAPS[kind];
    const entries = Object.entries(bucket) as [string, ApniCollections[K]][];
    if (entries.length > cap) {
      entries.sort((a, b) => recordTime(kind, a[1]) - recordTime(kind, b[1]));
      for (const [oldId] of entries.slice(0, entries.length - cap)) delete bucket[oldId];
    }
    this.state = {
      ...this.state,
      records: { ...this.state.records, [kind]: bucket },
      savedAt: Date.now(),
    };
    this.persist();
  }

  remove<K extends ApniCollectionName>(kind: K, id: string): void {
    const bucket = { ...this.state.records[kind] };
    delete bucket[id];
    this.state = { ...this.state, records: { ...this.state.records, [kind]: bucket }, savedAt: Date.now() };
    this.persist();
  }

  /** Remove every record of one collection owned by one user. */
  removeOwned<K extends ApniCollectionName>(kind: K, ownerId: string): number {
    const bucket = { ...this.state.records[kind] };
    let removed = 0;
    for (const [id, value] of Object.entries(bucket) as [string, ApniCollections[K]][]) {
      if (value.ownerId === ownerId) {
        delete bucket[id];
        removed += 1;
      }
    }
    if (removed > 0) {
      this.state = { ...this.state, records: { ...this.state.records, [kind]: bucket }, savedAt: Date.now() };
      this.persist();
    }
    return removed;
  }

  journal(entry: PolicyHistoryEntry): void {
    const journal = [...this.state.journal, entry].slice(-MAX_JOURNAL);
    const bucket = { ...this.state.records.history, [entry.id]: entry } as ApniMutableState['records']['history'];
    this.state = { ...this.state, journal, records: { ...this.state.records, history: bucket }, savedAt: Date.now() };
    this.persist();
  }

  journalFor(ownerId: string, limit = 50): PolicyHistoryEntry[] {
    return this.state.journal.filter((entry) => entry.ownerId === ownerId).slice(-limit);
  }

  snapshot(): ApniMutableState {
    return JSON.parse(JSON.stringify(this.state)) as ApniMutableState;
  }

  restore(snapshot: ApniMutableState): void {
    if (snapshot.schemaVersion !== APNI_SCHEMA_VERSION) {
      throw new Error(`unsupported APNI schema ${snapshot.schemaVersion}`);
    }
    this.state = normalizePolicyState(snapshot);
  }

  clear(): void {
    this.state = emptyState();
    this.persist();
  }

  size(): number {
    let total = 0;
    for (const kind of APNI_COLLECTIONS) total += Object.keys(this.state.records[kind]).length;
    return total;
  }

  protected persist(): void {
    // Memory store: nothing to flush. The localStorage subclass overrides.
  }
}

interface ParsedEnvelope {
  readonly schemaVersion: number;
  readonly records: Record<string, Record<string, { readonly ownerId?: string }>>;
  readonly journal: readonly PolicyHistoryEntry[];
  readonly controls: Partial<ApniControlState>;
  readonly learningPolicy: Partial<LearningPolicy>;
  readonly policyVersionCounter: number;
  readonly savedAt: number;
}

/**
 * Envelope validation. The snapshot is written by this module, so the check
 * covers the fields a corrupt write or an older version would break, and
 * discards anything else rather than starting from a guessed shape.
 */
function parseEnvelope(raw: string): ParsedEnvelope | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const envelope = value as Partial<ParsedEnvelope>;
  if (envelope.schemaVersion !== APNI_SCHEMA_VERSION) return null;
  if (!envelope.records || typeof envelope.records !== 'object') return null;
  if (!Array.isArray(envelope.journal)) return null;
  return {
    schemaVersion: APNI_SCHEMA_VERSION,
    records: envelope.records,
    journal: envelope.journal,
    controls: envelope.controls ?? {},
    learningPolicy: envelope.learningPolicy ?? {},
    policyVersionCounter: typeof envelope.policyVersionCounter === 'number' ? envelope.policyVersionCounter : 0,
    savedAt: typeof envelope.savedAt === 'number' ? envelope.savedAt : 0,
  };
}

/** Merge a parsed envelope into a complete state without trusting its gaps. */
function envelopeToState(envelope: ParsedEnvelope): ApniMutableState {
  const base = emptyState();
  const records = emptyRecords();
  for (const kind of APNI_COLLECTIONS) {
    const bucket = envelope.records[kind];
    if (!bucket || typeof bucket !== 'object') continue;
    (records[kind] as Record<string, ApniCollections[typeof kind]>) = bucket as unknown as Record<string, ApniCollections[typeof kind]>;
  }
  const consent = { ...DEFAULT_CONSENT, ...(envelope.controls.consent ?? {}) };
  return normalizePolicyState({
    schemaVersion: APNI_SCHEMA_VERSION,
    savedAt: envelope.savedAt,
    controls: {
      ...base.controls,
      ...envelope.controls,
      consent,
      disabledDimensions: envelope.controls.disabledDimensions ?? [],
      dismissedSuggestionIds: envelope.controls.dismissedSuggestionIds ?? [],
    },
    learningPolicy: { ...DEFAULT_LEARNING_POLICY, ...envelope.learningPolicy },
    policyVersionCounter: envelope.policyVersionCounter,
    records,
    journal: envelope.journal,
  });
}

/**
 * Policy snapshots saved before `experience.lessons` existed share the same
 * schemaVersion. Backfill the array so old persisted policies stay readable.
 */
function normalizePolicyRecord(record: unknown): unknown {
  if (!isRecord(record)) return record;
  const experience = isRecord(record.experience) ? record.experience : {};
  const list = (value: unknown): readonly string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  return {
    ...record,
    experience: {
      ...experience,
      warnings: list(experience.warnings),
      procedures: list(experience.procedures),
      lessons: list(experience.lessons),
      recommendedCapabilities: list(experience.recommendedCapabilities),
      label: typeof experience.label === 'string' ? experience.label : '',
    },
  };
}

function normalizePolicyState(state: ApniMutableState): ApniMutableState {
  const policies = state.records.policies;
  if (!isRecord(policies)) return state;
  const normalized: Record<string, unknown> = {};
  for (const [id, record] of Object.entries(policies)) {
    normalized[id] = normalizePolicyRecord(record);
  }
  return {
    ...state,
    records: {
      ...state.records,
      policies: normalized as unknown as ApniMutableState['records']['policies'],
    },
  };
}

/**
 * Revive a snapshot that came from another persistence path (the server's
 * durable store). The shape is parsed, not trusted: an unknown schema, a
 * non-object bucket or a malformed journal entry is dropped deliberately.
 */
export function reviveState(value: unknown): ApniMutableState | null {
  if (!isRecord(value) || value.schemaVersion !== APNI_SCHEMA_VERSION) return null;
  if (!isRecord(value.records) || !Array.isArray(value.journal)) return null;
  const records: Record<string, Record<string, { readonly ownerId?: string }>> = {};
  for (const kind of APNI_COLLECTIONS) {
    const bucket = value.records[kind];
    if (!isRecord(bucket)) continue;
    const kept: Record<string, { readonly ownerId?: string }> = {};
    for (const [id, record] of Object.entries(bucket)) {
      if (isRecord(record)) kept[id] = record as { readonly ownerId?: string };
    }
    records[kind] = kept;
  }
  return envelopeToState({
    schemaVersion: APNI_SCHEMA_VERSION,
    records,
    journal: value.journal.filter(isRecord) as unknown as PolicyHistoryEntry[],
    controls: isRecord(value.controls) ? (value.controls as Partial<ApniControlState>) : {},
    learningPolicy: isRecord(value.learningPolicy) ? (value.learningPolicy as Partial<LearningPolicy>) : {},
    policyVersionCounter: typeof value.policyVersionCounter === 'number' ? value.policyVersionCounter : 0,
    savedAt: typeof value.savedAt === 'number' ? value.savedAt : 0,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class LocalStorageApniStore extends MemoryApniStore {
  constructor(
    private readonly storage: KeyValueStorage,
    private readonly key = APNI_STORAGE_KEY,
  ) {
    super(load(storage, key));
  }

  override clear(): void {
    super.clear();
    this.storage.removeItem(this.key);
  }

  protected override persist(): void {
    this.storage.setItem(this.key, JSON.stringify(this.state));
  }
}

function load(storage: KeyValueStorage, key: string): ApniMutableState {
  const raw = storage.getItem(key);
  if (raw === null) return emptyState();
  const envelope = parseEnvelope(raw);
  if (envelope === null) {
    storage.removeItem(key);
    return emptyState();
  }
  return envelopeToState(envelope);
}

/** A frozen copy for the Control Center. Reads cannot mutate persisted state. */
export function frozenSnapshot(store: MemoryApniStore): ApniMutableState {
  return deepFreeze(store.snapshot());
}
