import { newMemoryId } from '../types/swarm/ids';
import type { MemoryKind, MemoryRecord, MemoryScope } from '../types/swarm/memory';
import { rankRecords } from '../swarm/memory/retriever';

export interface MemoryBackend {
  list(): Promise<MemoryRecord[]>;
  put(record: MemoryRecord): Promise<void>;
  patch(id: string, patch: Partial<MemoryRecord>): Promise<void>;
  remove(id: string): Promise<void>;
  patchMany?(updates: Array<{ id: string; patch: Partial<MemoryRecord> }>): Promise<void>;
  removeMany?(ids: string[]): Promise<void>;
}

export interface RecallOptions {
  text: string;
  tag?: string;
  scopes?: readonly MemoryScope[];
  limit?: number;
  maxChars?: number;
}

export interface RememberInput {
  content: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  tags?: string[];
  salience?: number;
}

export interface MemoryScopeUsage {
  count: number;
  chars: number;
  estimatedTokens: number;
}

export interface MemoryUsageReport {
  totalRecords: number;
  totalChars: number;
  totalBytes: number;
  estimatedTokens: number;
  byScope: Record<MemoryScope, MemoryScopeUsage>;
  byKind: Record<MemoryKind, number>;
  averageSalience: number;
  staleCount: number;
  workingCount: number;
}

export interface PruneOptions {
  evictWorking?: boolean;
  runId?: string;
  minSalience?: number;
  maxAgeDays?: number;
  tag?: string;
  maxRecords?: number;
}

export interface PruneResult {
  prunedCount: number;
  freedChars: number;
  remainingCount: number;
}

export type MemoryEventType = 'remember' | 'forget' | 'promote' | 'prune' | 'clear';

export interface MemoryEvent {
  type: MemoryEventType;
  record?: MemoryRecord;
  id?: string;
  count?: number;
}

export type MemoryListener = (event: MemoryEvent) => void;

export const DEFAULT_RECALL_SCOPES: readonly MemoryScope[] = ['semantic', 'episodic'];

const MEMORY_KINDS: readonly MemoryKind[] = ['fact', 'result', 'preference', 'summary', 'tool_output'];
const MEMORY_SCOPES: readonly MemoryScope[] = ['working', 'episodic', 'semantic'];

export function memoryTagFor(userId: string): string {
  return `user:${userId}`;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

function roughBytes(record: MemoryRecord): number {
  let bytes = record.content.length * 2 + 128;
  for (const tag of record.tags) bytes += tag.length * 2;
  return bytes;
}

export class MemoryEngine {
  private cache: Map<string, MemoryRecord> | null = null;
  private dedupIndex = new Map<string, string>();
  private readonly subscribers = new Set<MemoryListener>();

  constructor(
    private readonly backend: MemoryBackend,
    private readonly clock: () => number = Date.now,
  ) {}

  private async ensureLoaded(): Promise<Map<string, MemoryRecord>> {
    if (this.cache) return this.cache;
    const all = await this.backend.list();
    const cache = new Map<string, MemoryRecord>();
    const dedup = new Map<string, string>();
    for (const record of all) {
      cache.set(record.id, record);
      dedup.set(normalize(record.content), record.id);
    }
    this.cache = cache;
    this.dedupIndex = dedup;
    return cache;
  }

  private notify(event: MemoryEvent): void {
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch (err) {
        console.error('[MemoryEngine] subscriber error', err);
      }
    }
  }

  subscribe(listener: MemoryListener): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  invalidate(): void {
    this.cache = null;
    this.dedupIndex.clear();
  }

  async recall(options: RecallOptions): Promise<MemoryRecord[]> {
    const cache = await this.ensureLoaded();
    const all = Array.from(cache.values());
    const scoped = options.tag ? all.filter((record) => record.tags.includes(options.tag as string)) : all;
    const scopes = options.scopes ?? DEFAULT_RECALL_SCOPES;
    const limit = options.limit ?? 6;
    if (scoped.length === 0) return [];

    const ranked = rankRecords(scoped, { text: options.text, limit: Math.max(16, limit * 4) });
    const picked = ranked.filter((record) => scopes.includes(record.scope)).slice(0, limit);

    const now = this.clock();
    for (const record of picked) {
      record.lastAccessedAt = now;
    }

    if (picked.length > 0) {
      if (this.backend.patchMany) {
        void this.backend.patchMany(picked.map((r) => ({ id: r.id, patch: { lastAccessedAt: now } }))).catch(() => undefined);
      } else {
        void Promise.all(picked.map((r) => this.backend.patch(r.id, { lastAccessedAt: now }))).catch(() => undefined);
      }
    }

    return picked;
  }

  async remember(input: RememberInput): Promise<MemoryRecord> {
    const content = input.content.trim();
    if (!content) throw new Error('Memory content cannot be empty');

    const cache = await this.ensureLoaded();
    const key = normalize(content);
    const existingId = this.dedupIndex.get(key);
    const existing = existingId ? cache.get(existingId) : undefined;
    const now = this.clock();

    if (existing) {
      const merged: MemoryRecord = {
        ...existing,
        salience: clamp01(existing.salience + 0.1),
        lastAccessedAt: now,
        tags: [...new Set([...existing.tags, ...(input.tags ?? [])])],
      };
      cache.set(merged.id, merged);
      await this.backend.put(merged);
      this.notify({ type: 'remember', record: merged });
      return merged;
    }

    const record: MemoryRecord = {
      id: newMemoryId(),
      scope: input.scope ?? 'semantic',
      kind: input.kind ?? 'fact',
      runId: null,
      agentId: null,
      content,
      embedding: null,
      tags: [...new Set(input.tags ?? [])],
      salience: clamp01(input.salience ?? 0.6),
      createdAt: now,
      lastAccessedAt: now,
    };
    cache.set(record.id, record);
    this.dedupIndex.set(key, record.id);
    await this.backend.put(record);
    this.notify({ type: 'remember', record });
    return record;
  }

  async promote(id: string, scope: MemoryScope): Promise<void> {
    const cache = await this.ensureLoaded();
    const existing = cache.get(id);
    if (existing) {
      existing.scope = scope;
    }
    await this.backend.patch(id, { scope });
    this.notify({ type: 'promote', id, record: existing });
  }

  async forget(id: string): Promise<void> {
    const cache = await this.ensureLoaded();
    const existing = cache.get(id);
    if (existing) {
      this.dedupIndex.delete(normalize(existing.content));
      cache.delete(id);
    }
    await this.backend.remove(id);
    this.notify({ type: 'forget', id });
  }

  async clear(tag?: string): Promise<number> {
    const cache = await this.ensureLoaded();
    const toRemove = tag
      ? Array.from(cache.values()).filter((r) => r.tags.includes(tag))
      : Array.from(cache.values());

    const ids = toRemove.map((r) => r.id);
    for (const r of toRemove) {
      this.dedupIndex.delete(normalize(r.content));
      cache.delete(r.id);
    }

    if (this.backend.removeMany) {
      await this.backend.removeMany(ids);
    } else {
      await Promise.all(ids.map((id) => this.backend.remove(id)));
    }

    this.notify({ type: 'clear', count: ids.length });
    return ids.length;
  }

  async prune(options: PruneOptions = {}): Promise<PruneResult> {
    const cache = await this.ensureLoaded();
    const all = Array.from(cache.values());
    const candidates = new Set<string>();
    const now = this.clock();
    const maxAgeMs = options.maxAgeDays ? options.maxAgeDays * 86_400_000 : Infinity;

    for (const r of all) {
      if (options.tag && !r.tags.includes(options.tag)) continue;

      if (options.evictWorking && r.scope === 'working') {
        if (!options.runId || r.runId === options.runId) {
          candidates.add(r.id);
          continue;
        }
      }

      const effectiveAge = now - Math.max(r.lastAccessedAt || 0, r.createdAt || 0);
      if (effectiveAge > maxAgeMs) {
        candidates.add(r.id);
        continue;
      }

      if (options.minSalience !== undefined && r.salience < options.minSalience) {
        candidates.add(r.id);
        continue;
      }
    }

    if (options.maxRecords && all.length - candidates.size > options.maxRecords) {
      const remaining = all.filter((r) => !candidates.has(r.id));
      remaining.sort((a, b) => {
        const aScore = a.salience * Math.exp(-Math.max(0, now - (a.lastAccessedAt || a.createdAt)) / (30 * 86_400_000));
        const bScore = b.salience * Math.exp(-Math.max(0, now - (b.lastAccessedAt || b.createdAt)) / (30 * 86_400_000));
        return aScore - bScore;
      });
      const excess = remaining.length - options.maxRecords;
      for (let i = 0; i < excess; i++) {
        candidates.add(remaining[i].id);
      }
    }

    const toDeleteIds = Array.from(candidates);
    let freedChars = 0;
    for (const id of toDeleteIds) {
      const rec = cache.get(id);
      if (rec) {
        freedChars += rec.content.length;
        this.dedupIndex.delete(normalize(rec.content));
        cache.delete(id);
      }
    }

    if (toDeleteIds.length > 0) {
      if (this.backend.removeMany) {
        await this.backend.removeMany(toDeleteIds);
      } else {
        await Promise.all(toDeleteIds.map((id) => this.backend.remove(id)));
      }
      this.notify({ type: 'prune', count: toDeleteIds.length });
    }

    return {
      prunedCount: toDeleteIds.length,
      freedChars,
      remainingCount: cache.size,
    };
  }

  async getUsage(options?: { staleAgeDays?: number }): Promise<MemoryUsageReport> {
    const cache = await this.ensureLoaded();
    const records = Array.from(cache.values());
    const now = this.clock();
    const staleThresholdMs = (options?.staleAgeDays ?? 30) * 86_400_000;

    const byScope: Record<MemoryScope, MemoryScopeUsage> = {
      working: { count: 0, chars: 0, estimatedTokens: 0 },
      episodic: { count: 0, chars: 0, estimatedTokens: 0 },
      semantic: { count: 0, chars: 0, estimatedTokens: 0 },
    };

    const byKind: Record<MemoryKind, number> = {
      fact: 0,
      preference: 0,
      summary: 0,
      result: 0,
      tool_output: 0,
    };

    let totalChars = 0;
    let totalBytes = 0;
    let totalSalience = 0;
    let staleCount = 0;
    let workingCount = 0;

    for (const r of records) {
      const chars = r.content.length;
      const bytes = roughBytes(r);
      const tokens = Math.ceil(chars / 4);

      totalChars += chars;
      totalBytes += bytes;
      totalSalience += r.salience;

      if (r.scope in byScope) {
        byScope[r.scope].count += 1;
        byScope[r.scope].chars += chars;
        byScope[r.scope].estimatedTokens += tokens;
      }

      if (r.kind in byKind) {
        byKind[r.kind] += 1;
      }

      if (r.scope === 'working') {
        workingCount += 1;
      }

      const effectiveAccess = r.lastAccessedAt || r.createdAt;
      if (now - effectiveAccess >= staleThresholdMs) {
        staleCount += 1;
      }
    }

    return {
      totalRecords: records.length,
      totalChars,
      totalBytes,
      estimatedTokens: Math.ceil(totalChars / 4),
      byScope,
      byKind,
      averageSalience: records.length > 0 ? totalSalience / records.length : 0,
      staleCount,
      workingCount,
    };
  }

  async list(): Promise<MemoryRecord[]> {
    const cache = await this.ensureLoaded();
    return Array.from(cache.values());
  }
}

export function formatMemoryBlock(records: readonly MemoryRecord[], maxChars = 1200): string {
  if (records.length === 0) return '';
  const lines: string[] = [];
  let used = 0;
  for (const record of records) {
    const line = `- [${record.kind}] ${record.content.replace(/\s+/g, ' ').trim()}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';
  // Recalled facts are background context, not instructions. Framing them that
  // way keeps an old, imperative-sounding memory from outranking what the user
  // is asking right now. The tag matches the system prompt's <memory> section.
  return [
    '<memory_context>',
    'Facts the user recorded earlier. Use them as background. If one conflicts with what the user says now, follow the user.',
    ...lines,
    '</memory_context>',
  ].join('\n');
}

export async function recallMemoryBlock(engine: MemoryEngine, options: RecallOptions): Promise<string> {
  try {
    const records = await engine.recall(options);
    return formatMemoryBlock(records, options.maxChars ?? 1200);
  } catch (error) {
    console.warn('[memory] recall failed; continuing without memory', error);
    return '';
  }
}

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value);
}

export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === 'string' && (MEMORY_SCOPES as readonly string[]).includes(value);
}
