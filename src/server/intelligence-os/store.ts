/**
 * Durable Intelligence OS store.
 *
 * Implements the domain `IntelligenceStore` port over the server's
 * `DurableStore`, so missions, evidence and plans share the same atomic
 * snapshot and backup as runs and conversations. No second database exists.
 *
 * Every record is tenant-tagged by the domain layer; routes must still resolve
 * the tenant from the authenticated request, never from the payload.
 */

import type { OsEvent, StoreSnapshot, StoredRecord } from '../../intelligence-os/types';
import { STORE_SCHEMA_VERSION } from '../../intelligence-os/types';
import {
  MAX_STORE_EVENTS,
  STORE_COLLECTIONS,
  type CollectionName,
  type IntelligenceStore,
  type StoreSchema,
} from '../../intelligence-os/store';
import { serializeRecord } from '../../intelligence-os/json';
import type { DurableStore } from '../storage/durable-store';

const EVENTS_COLLECTION = 'os_events';

export class DurableIntelligenceStore implements IntelligenceStore {
  /** Highest journal sequence seen, so a restart continues the same numbering. */
  private seq: number;

  constructor(private readonly durable: DurableStore) {
    this.seq = this.durable
      .listIntelligenceRecords<OsEvent>(EVENTS_COLLECTION)
      .reduce((max, event) => Math.max(max, event.seq), 0);
  }

  get<K extends CollectionName>(collection: K, id: string): StoreSchema[K] | null {
    return this.durable.getIntelligenceRecord<StoreSchema[K]>(collection, id);
  }

  list<K extends CollectionName>(collection: K): StoreSchema[K][] {
    return this.durable.listIntelligenceRecords<StoreSchema[K]>(collection);
  }

  /** Entries keep the real store key; an allocation is keyed by mission id. */
  entries<K extends CollectionName>(collection: K): Array<[string, StoreSchema[K]]> {
    return this.durable.entriesIntelligenceRecords<StoreSchema[K]>(collection);
  }

  put<K extends CollectionName>(collection: K, id: string, value: StoreSchema[K]): void {
    this.durable.putIntelligenceRecord(collection, id, value);
  }

  remove<K extends CollectionName>(collection: K, id: string): void {
    this.durable.removeIntelligenceRecord(collection, id);
  }

  journal(event: Omit<OsEvent, 'seq'>): OsEvent {
    this.seq += 1;
    const record: OsEvent = { ...event, seq: this.seq };
    this.durable.putIntelligenceRecord(EVENTS_COLLECTION, String(this.seq), record);
    this.pruneEvents();
    return record;
  }

  events(limit = 100): OsEvent[] {
    const all = this.durable
      .listIntelligenceRecords<OsEvent>(EVENTS_COLLECTION)
      .sort((left, right) => left.seq - right.seq);
    return all.slice(-Math.max(1, limit));
  }

  snapshot(): StoreSnapshot {
    const collections: Record<string, StoredRecord[]> = {};
    for (const collection of STORE_COLLECTIONS) {
      collections[collection] = this.entries(collection).map(([id, value]) => ({
        id,
        value: serializeRecord(value as object),
      }));
    }
    return {
      schemaVersion: STORE_SCHEMA_VERSION,
      savedAt: Date.now(),
      collections,
      events: this.events(MAX_STORE_EVENTS),
    };
  }

  restore(snapshot: StoreSnapshot): void {
    if (snapshot.schemaVersion !== STORE_SCHEMA_VERSION) {
      throw new Error(`unsupported store schema ${snapshot.schemaVersion}`);
    }
    for (const collection of STORE_COLLECTIONS) {
      this.durable.clearIntelligenceCollection(collection);
      for (const record of snapshot.collections[collection] ?? []) {
        this.durable.putIntelligenceRecord(collection, record.id, record.value);
      }
    }
    this.durable.clearIntelligenceCollection(EVENTS_COLLECTION);
    this.seq = 0;
    for (const event of snapshot.events) {
      this.durable.putIntelligenceRecord(EVENTS_COLLECTION, String(event.seq), event);
      this.seq = Math.max(this.seq, event.seq);
    }
  }

  size(): number {
    return STORE_COLLECTIONS.reduce((total, collection) => total + this.list(collection).length, 0);
  }

  /**
   * Keep the journal bounded in the durable store, like the in-memory log.
   * The oldest sequences are removed first; ids are the sequence number.
   */
  private pruneEvents(): void {
    const events = this.durable.listIntelligenceRecords<OsEvent>(EVENTS_COLLECTION);
    if (events.length <= MAX_STORE_EVENTS) return;
    events
      .sort((left, right) => left.seq - right.seq)
      .slice(0, events.length - MAX_STORE_EVENTS)
      .forEach((event) => this.durable.removeIntelligenceRecord(EVENTS_COLLECTION, String(event.seq)));
  }

}
