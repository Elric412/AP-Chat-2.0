/**
 * Durable server store for design implementation outcomes.
 *
 * Outcomes are kept beside the library, never inside it. The store is bounded,
 * tolerant of corrupt files, and atomic on write (temp file + rename).
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from './storage/paths';
import type { DesignOutcomeAggregate, DesignOutcomeRecord } from '../types/design-systems';
import {
  MAX_DESIGN_OUTCOME_RECORDS,
  sanitizeDesignOutcomeRecord,
  summarizeDesignOutcomes,
} from '../design-systems/outcomes';

export class FileDesignOutcomeStore {
  private readonly filePath: string;
  private cache: { mtimeMs: number; records: DesignOutcomeRecord[] } | null = null;

  constructor(filePath = path.join(resolveDataDir(), 'design-outcomes.json')) {
    this.filePath = filePath;
  }

  load(): DesignOutcomeRecord[] {
    try {
      const stat = fs.statSync(this.filePath);
      if (this.cache && this.cache.mtimeMs === stat.mtimeMs) return this.cache.records;
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      const records: DesignOutcomeRecord[] = [];
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const record = sanitizeDesignOutcomeRecord(entry);
          if (record) records.push(record);
        }
      }
      const bounded = records.slice(-MAX_DESIGN_OUTCOME_RECORDS);
      this.cache = { mtimeMs: stat.mtimeMs, records: bounded };
      return bounded;
    } catch {
      return [];
    }
  }

  append(record: DesignOutcomeRecord): void {
    const safe = sanitizeDesignOutcomeRecord(record);
    if (!safe) return;
    const records = [...this.load(), safe].slice(-MAX_DESIGN_OUTCOME_RECORDS);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(records, null, 2), 'utf-8');
    fs.renameSync(temp, this.filePath);
    this.cache = null;
  }

  summary(): DesignOutcomeAggregate[] {
    return summarizeDesignOutcomes(this.load());
  }
}

let defaultStore: FileDesignOutcomeStore | null = null;

export function getServerDesignOutcomeStore(): FileDesignOutcomeStore {
  if (!defaultStore) defaultStore = new FileDesignOutcomeStore();
  return defaultStore;
}

export function resetServerDesignOutcomeStoreForTests(): void {
  defaultStore = null;
}
