/**
 * Server-side intelligence persistence.
 *
 * Records are stored in one JSON document with per-collection retention. The
 * runtime filters every read by scope (`user:<id>`), so one user's experiences,
 * lessons and facts can never enter another user's prompt. Kept in the server
 * directory so `node:fs` never reaches the browser bundle.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../storage/paths';
import { COLLECTION_LIMITS } from '../../intelligence/store';
import type { IntelligenceCollection, IntelligenceStore } from '../../intelligence/types';

type Buckets = Partial<Record<IntelligenceCollection, Array<{ id: string }>>>;

export class JsonFileIntelligenceStore implements IntelligenceStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly limits: Partial<Record<IntelligenceCollection, number>> = {},
  ) {}

  private read(): Buckets {
    try {
      if (!fs.existsSync(this.filePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed as Buckets;
    } catch (error) {
      console.warn('[intelligence] could not read store', error);
      return {};
    }
  }

  private persist(buckets: Buckets): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(temp, JSON.stringify(buckets), 'utf-8');
    fs.renameSync(temp, this.filePath);
  }

  async list<T>(collection: IntelligenceCollection): Promise<T[]> {
    const bucket = this.read()[collection];
    return Array.isArray(bucket) ? (bucket as T[]) : [];
  }

  async upsert<T extends { id: string }>(
    collection: IntelligenceCollection,
    record: T,
  ): Promise<void> {
    // Serialize writes per process: two runs finishing together must not
    // clobber each other's experience records.
    this.writeChain = this.writeChain.then(() => {
      const buckets = this.read();
      const bucket = (buckets[collection] ?? []) as Array<{ id: string }>;
      const index = bucket.findIndex((item) => item.id === record.id);
      if (index >= 0) bucket[index] = record;
      else bucket.push(record);
      const limit = this.limits[collection] ?? COLLECTION_LIMITS[collection];
      buckets[collection] = bucket.slice(-limit);
      this.persist(buckets);
    }).catch((error) => {
      console.warn('[intelligence] write failed', error);
    });
    return this.writeChain;
  }

  async remove(collection: IntelligenceCollection, id: string): Promise<void> {
    this.writeChain = this.writeChain.then(() => {
      const buckets = this.read();
      buckets[collection] = ((buckets[collection] ?? []) as Array<{ id: string }>)
        .filter((item) => item.id !== id);
      this.persist(buckets);
    }).catch((error) => {
      console.warn('[intelligence] delete failed', error);
    });
    return this.writeChain;
  }

  async clear(collection: IntelligenceCollection): Promise<void> {
    this.writeChain = this.writeChain.then(() => {
      const buckets = this.read();
      buckets[collection] = [];
      this.persist(buckets);
    }).catch((error) => {
      console.warn('[intelligence] clear failed', error);
    });
    return this.writeChain;
  }
}

export const serverIntelligenceStore = new JsonFileIntelligenceStore(
  path.join(resolveDataDir(), 'intelligence.json'),
);
