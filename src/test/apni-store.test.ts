import { describe, expect, it } from 'vitest';
import { APNI_STORAGE_KEY, LocalStorageApniStore, MemoryApniStore, emptyState, frozenSnapshot } from '../apni/store';
import { APNI_SCHEMA_VERSION, DEFAULT_CONSENT, type BeliefScope, type PreferenceBelief } from '../apni/types';

function storage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    keys: () => [...map.keys()],
  };
}

function belief(id: string, ownerId = 'u1', updatedAt = 1): PreferenceBelief {
  const scope: BeliefScope = { taskType: null, projectId: null, interactionMode: null, executionStage: null };
  return {
    id,
    ownerId,
    dimension: 'tone',
    value: 'formal',
    scope,
    origin: 'explicit',
    evidenceIds: ['e1'],
    alpha: 5,
    beta: 1,
    confidence: 0.8,
    sampleCount: 1,
    createdAt: 1,
    updatedAt,
    lastValidatedAt: 1,
    expiresAt: null,
    status: 'active',
    supersededBy: null,
    disputedBy: [],
    revision: 1,
    history: [{ at: 1, value: 'formal', confidence: 0.8, reason: 'created', evidenceIds: ['e1'], policyVersion: 1 }],
  };
}

describe('memory store', () => {
  it('starts with consent enabled but product adaptation off', () => {
    const store = new MemoryApniStore();
    expect(store.controls.consent).toEqual(DEFAULT_CONSENT);
    expect(store.controls.consent.productAdaptation).toBe(false);
  });

  it('keeps records per collection and filters by owner', () => {
    const store = new MemoryApniStore();
    store.put('beliefs', 'b1', belief('b1', 'u1'));
    store.put('beliefs', 'b2', belief('b2', 'u2'));
    expect(store.list('beliefs', 'u1')).toHaveLength(1);
    expect(store.list('beliefs')).toHaveLength(2);
  });

  it('evicts the oldest record when a collection is capped', () => {
    const store = new MemoryApniStore();
    for (let index = 0; index < 505; index += 1) {
      store.put('beliefs', `b${index}`, belief(`b${index}`, 'u1', index));
    }
    expect(store.list('beliefs')).toHaveLength(500);
    expect(store.get('beliefs', 'b0')).toBeNull();
    expect(store.get('beliefs', 'b504')).not.toBeNull();
  });

  it('increments the policy version monotonically', () => {
    const store = new MemoryApniStore();
    expect(store.nextPolicyVersion()).toBe(1);
    expect(store.nextPolicyVersion()).toBe(2);
  });

  it('rejects a snapshot from another schema version', () => {
    const store = new MemoryApniStore();
    const snapshot = { ...emptyState(), schemaVersion: 99 };
    expect(() => store.restore(snapshot as unknown as ReturnType<typeof emptyState>)).toThrow(/unsupported/);
  });

  it('removes only one owner\'s records', () => {
    const store = new MemoryApniStore();
    store.put('beliefs', 'b1', belief('b1', 'u1'));
    store.put('beliefs', 'b2', belief('b2', 'u2'));
    expect(store.removeOwned('beliefs', 'u1')).toBe(1);
    expect(store.list('beliefs', 'u2')).toHaveLength(1);
  });

  it('returns a frozen snapshot that cannot mutate the store', () => {
    const store = new MemoryApniStore();
    store.put('beliefs', 'b1', belief('b1', 'u1'));
    const frozen = frozenSnapshot(store);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.records.beliefs.b1)).toBe(true);
  });
});

describe('local storage store', () => {
  it('round-trips through storage', () => {
    const kv = storage();
    const first = new LocalStorageApniStore(kv);
    first.put('beliefs', 'b1', belief('b1', 'u1'));
    first.setControls({ ...first.controls, mode: 'advisory' });
    expect(kv.keys()).toContain(APNI_STORAGE_KEY);

    const second = new LocalStorageApniStore(kv);
    expect(second.get('beliefs', 'b1')?.value).toBe('formal');
    expect(second.controls.mode).toBe('advisory');
  });

  it('discards a corrupt snapshot instead of starting from a guess', () => {
    const kv = storage();
    kv.setItem(APNI_STORAGE_KEY, '{not json');
    const store = new LocalStorageApniStore(kv);
    expect(store.size()).toBe(0);
    expect(kv.getItem(APNI_STORAGE_KEY)).toBeNull();
  });

  it('refuses an old schema snapshot', () => {
    const kv = storage();
    kv.setItem(APNI_STORAGE_KEY, JSON.stringify({ schemaVersion: APNI_SCHEMA_VERSION + 1, records: {}, journal: [] }));
    const store = new LocalStorageApniStore(kv);
    expect(store.size()).toBe(0);
  });

  it('fills gaps from a partial snapshot with safe defaults', () => {
    const kv = storage();
    kv.setItem(APNI_STORAGE_KEY, JSON.stringify({ schemaVersion: APNI_SCHEMA_VERSION, records: { beliefs: { b1: belief('b1') } }, journal: [] }));
    const store = new LocalStorageApniStore(kv);
    expect(store.get('beliefs', 'b1')?.ownerId).toBe('u1');
    expect(store.controls.consent.preferenceLearning).toBe(DEFAULT_CONSENT.preferenceLearning);
  });

  it('clears storage on an explicit reset', () => {
    const kv = storage();
    const store = new LocalStorageApniStore(kv);
    store.put('beliefs', 'b1', belief('b1'));
    store.clear();
    expect(kv.getItem(APNI_STORAGE_KEY)).toBeNull();
    expect(store.size()).toBe(0);
  });
});
