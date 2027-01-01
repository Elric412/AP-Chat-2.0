/**
 * Browser-persistent intelligence store (localStorage).
 *
 * Storage access is guarded: private windows, SSR and the Node test runner can
 * all expose an unusable `localStorage`. A failed write degrades to "nothing
 * learned this turn", never to a failed chat.
 */

import { COLLECTION_LIMITS, type IntelligenceSnapshot } from './store';
import type { IntelligenceCollection, IntelligenceStore } from './types';

interface StringStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PREFIX = 'ap-chat:intelligence';

export class LocalStorageIntelligenceStore implements IntelligenceStore {
  constructor(private readonly namespace = PREFIX) {}

  private storage(): StringStorage | null {
    try {
      const candidate = (globalThis as unknown as { localStorage?: StringStorage }).localStorage;
      return candidate ?? null;
    } catch {
      return null;
    }
  }

  private key(collection: IntelligenceCollection): string {
    return `${this.namespace}:${collection}`;
  }

  private read(collection: IntelligenceCollection): Array<{ id: string }> {
    const storage = this.storage();
    if (!storage) return [];
    try {
      const raw = storage.getItem(this.key(collection));
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as Array<{ id: string }>) : [];
    } catch {
      return [];
    }
  }

  private write(collection: IntelligenceCollection, records: Array<{ id: string }>): void {
    const storage = this.storage();
    if (!storage) return;
    try {
      storage.setItem(this.key(collection), JSON.stringify(records));
    } catch {
      // Quota/privacy failure: keep the turn alive and forget this write.
    }
  }

  async list<T>(collection: IntelligenceCollection): Promise<T[]> {
    return this.read(collection) as T[];
  }

  async upsert<T extends { id: string }>(
    collection: IntelligenceCollection,
    record: T,
  ): Promise<void> {
    const records = this.read(collection);
    const index = records.findIndex((item) => item.id === record.id);
    if (index >= 0) records[index] = record;
    else records.push(record);
    const limit = COLLECTION_LIMITS[collection];
    this.write(collection, records.slice(-limit));
  }

  async remove(collection: IntelligenceCollection, id: string): Promise<void> {
    this.write(collection, this.read(collection).filter((item) => item.id !== id));
  }

  async clear(collection: IntelligenceCollection): Promise<void> {
    const storage = this.storage();
    if (storage) storage.removeItem(this.key(collection));
    else this.write(collection, []);
  }

  /** Everything this store holds, for Settings export. */
  async snapshot(): Promise<IntelligenceSnapshot> {
    const collections: IntelligenceCollection[] = [
      'experiences', 'lessons', 'facts', 'procedures', 'candidates', 'versions',
    ];
    const snapshot: IntelligenceSnapshot = {};
    for (const collection of collections) snapshot[collection] = this.read(collection);
    return snapshot;
  }
}
