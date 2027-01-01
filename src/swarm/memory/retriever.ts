/**
 * S11 — In-memory record store with naïve keyword scoring (BM25-lite).
 * Persistence happens via memory-repo.ts; this is a per-process cache used by
 * the MemoryStore facade.
 */
import type { MemoryRecord, MemoryQuery } from '../../types/swarm/memory';

const STOP = new Set(['the','a','an','of','to','and','or','in','on','for','with','is','it','that','this']);

const TOKEN_CACHE = new WeakMap<MemoryRecord, Set<string>>();

function tokenize(s: string): string[] {
  return s.toLowerCase().split(/[\s,.\-_/:;()[\]{}!?"'`]+/).filter((t) => t.length > 2 && !STOP.has(t));
}

function getRecordTokens(rec: MemoryRecord): Set<string> {
  const cached = TOKEN_CACHE.get(rec);
  if (cached) return cached;
  const tokens = new Set(tokenize(rec.content));
  TOKEN_CACHE.set(rec, tokens);
  return tokens;
}

function recencyDecay(timestamp: number): number {
  const ageDays = Math.max(0, Date.now() - timestamp) / (1000 * 60 * 60 * 24);
  return Math.exp(-ageDays / 30);
}

export function scoreRecord(rec: MemoryRecord, queryTokens: string[]): number {
  const recencyTime = Math.max(rec.lastAccessedAt || 0, rec.createdAt || 0);
  const decay = recencyDecay(recencyTime);
  if (queryTokens.length === 0) return rec.salience * decay;
  const contentTokens = getRecordTokens(rec);
  let hits = 0;
  for (const t of queryTokens) if (contentTokens.has(t)) hits++;
  const tf = hits / Math.max(1, queryTokens.length);
  return tf * rec.salience * decay;
}

export function rankRecords(records: MemoryRecord[], q: MemoryQuery): MemoryRecord[] {
  const queryTokens = q.text ? tokenize(q.text) : [];
  return records
    .filter((r) => !q.scope || r.scope === q.scope)
    .filter((r) => !q.runId || r.runId === q.runId)
    .filter((r) => {
      if (!q.tags || q.tags.length === 0) return true;
      return q.tags.some((t) => r.tags.includes(t));
    })
    .map((r) => ({ rec: r, score: scoreRecord(r, queryTokens) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, q.limit ?? 8)
    .map((x) => x.rec);
}
