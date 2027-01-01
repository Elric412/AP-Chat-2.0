/**
 * Evidence store.
 *
 * Search results and fetched documents are kept here, not in the transcript.
 * The model gets a handle and a bounded window; the full text stays addressable
 * through `web_find` and further `web_open` calls. That is what keeps a long
 * research turn from blowing up the context window.
 */

import type { Chunk, DocVersion, FindMatch, OpenWindow, SearchHit, SourcedHit } from './types';
import { domainOf, normalizeUrl, trustTierFor } from './url-policy';

const MAX_DOCS = 40;
const MAX_HITS = 200;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'has', 'have',
  'had', 'not', 'but', 'you', 'your', 'its', 'our', 'their', 'they', 'them', 'what', 'when',
  'where', 'which', 'who', 'how', 'why', 'into', 'about', 'than', 'then', 'also', 'been',
  'does', 'did', 'can', 'could', 'would', 'should', 'will', 'may', 'might', 'all', 'any',
  'more', 'most', 'some', 'such', 'only', 'own', 'same', 'too', 'very', 'just', 'over',
]);

export function terms(input: string): string[] {
  return [...new Set(
    input
      .toLowerCase()
      .split(/[^a-z0-9\u00c0-\u024f]+/i)
      .filter((term) => term.length >= 2 && !STOP_WORDS.has(term)),
  )];
}

export class EvidenceStore {
  private hitMap = new Map<string, SourcedHit>();
  private handleByUrl = new Map<string, string>();
  private docs = new Map<string, DocVersion>();
  private docIdByUrl = new Map<string, string>();
  private nextHandle = 1;
  private nextSource = 1;

  get hitCount(): number {
    return this.hitMap.size;
  }

  get docCount(): number {
    return this.docs.size;
  }

  /** Store a hit, reusing the handle when the same URL was seen before. */
  addHit(hit: SearchHit): SourcedHit | null {
    const url = normalizeUrl(hit.url);
    if (!url) return null;
    const existingHandle = this.handleByUrl.get(url);
    if (existingHandle) {
      const existing = this.hitMap.get(existingHandle);
      if (existing) return existing;
    }
    if (this.hitMap.size >= MAX_HITS) {
      const oldest = this.hitMap.keys().next();
      if (!oldest.done) {
        const evicted = this.hitMap.get(oldest.value);
        this.hitMap.delete(oldest.value);
        if (evicted) this.handleByUrl.delete(normalizeUrl(evicted.url) ?? evicted.url);
      }
    }
    const handle = `r_${this.nextHandle++}`;
    const sourced: SourcedHit = {
      ...hit,
      url,
      source: hit.source || domainOf(url),
      trust: hit.trust || trustTierFor(url),
      handle,
    };
    this.hitMap.set(handle, sourced);
    this.handleByUrl.set(url, handle);
    return sourced;
  }

  /** Resolve a handle (`r_N`) or a URL to the page it points at. */
  resolveHandle(handleOrUrl: string): { url: string; hit?: SourcedHit } | null {
    const key = handleOrUrl.trim();
    const hit = this.hitMap.get(key);
    if (hit) return { url: hit.url, hit };
    const url = normalizeUrl(key);
    if (!url) return null;
    const existing = this.handleByUrl.get(url);
    return { url, hit: existing ? this.hitMap.get(existing) : undefined };
  }

  putDoc(doc: DocVersion): DocVersion {
    if (this.docs.size >= MAX_DOCS && !this.docs.has(doc.id)) {
      const oldest = this.docs.keys().next();
      if (!oldest.done) {
        const evicted = this.docs.get(oldest.value);
        this.docs.delete(oldest.value);
        if (evicted) this.docIdByUrl.delete(normalizeUrl(evicted.finalUrl) ?? evicted.finalUrl);
      }
    }
    this.docs.set(doc.id, doc);
    this.docIdByUrl.set(normalizeUrl(doc.finalUrl) ?? doc.finalUrl, doc.id);
    this.docIdByUrl.set(normalizeUrl(doc.url) ?? doc.url, doc.id);
    return doc;
  }

  getDoc(id: string): DocVersion | undefined {
    return this.docs.get(id);
  }

  getDocByUrl(url: string): DocVersion | undefined {
    const normalized = normalizeUrl(url);
    if (!normalized) return undefined;
    const id = this.docIdByUrl.get(normalized);
    return id ? this.docs.get(id) : undefined;
  }

  getDocByHandle(handle: string): DocVersion | undefined {
    const hit = this.hitMap.get(handle);
    if (!hit) return undefined;
    return this.getDocByUrl(hit.url);
  }

  get(handleOrId: string): DocVersion | undefined {
    return this.getDocByHandle(handleOrId) ?? this.docs.get(handleOrId);
  }

  /** Handle the UI/model can use to reopen a stored page. */
  handleForDoc(doc: DocVersion): string {
    const normalized = normalizeUrl(doc.finalUrl) ?? doc.finalUrl;
    const existing = this.handleByUrl.get(normalized);
    if (existing) return existing;
    const handle = `r_${this.nextHandle++}`;
    const hit: SourcedHit = {
      handle,
      title: doc.title,
      url: normalized,
      snippet: doc.description,
      source: doc.domain,
      provider: 'cache',
      trust: doc.trust,
      score: 0,
      ...(doc.publishedAt ? { published: doc.publishedAt } : {}),
    };
    this.hitMap.set(handle, hit);
    this.handleByUrl.set(normalized, handle);
    return handle;
  }

  nextSourceId(): string {
    return `s_${this.nextSource++}`;
  }

  listDocs(): DocVersion[] {
    return [...this.docs.values()];
  }

  openWindow(doc: DocVersion, offset = 0, limit = 4_000): OpenWindow {
    const max = 8_000;
    const size = Math.min(max, Math.max(200, limit));
    const start = Math.max(0, Math.min(doc.markdown.length, Math.floor(offset)));
    const end = Math.min(doc.markdown.length, start + size);
    return {
      doc,
      start,
      end,
      text: doc.markdown.slice(start, end),
      nextOffset: end < doc.markdown.length ? end : null,
      cached: false,
    };
  }

  /**
   * Keyword search over stored chunks. Semantic search is deliberately absent
   * until a real evaluation shows keyword recall is the bottleneck.
   */
  find(pattern: string, options: { doc?: string; maxResults?: number } = {}): FindMatch[] {
    const query = pattern.trim();
    if (!query) return [];
    const phrase = query.replace(/^["']|["']$/g, '').trim().toLowerCase();
    const wanted = terms(phrase);
    const limit = Math.max(1, Math.min(20, options.maxResults ?? 6));

    let docs = this.listDocs();
    if (options.doc) {
      const resolved = this.resolveHandle(options.doc);
      const byHandleDoc = this.docs.get(options.doc) ?? (resolved ? this.getDocByUrl(resolved.url) : undefined);
      if (byHandleDoc) docs = [byHandleDoc];
    }

    const matches: FindMatch[] = [];
    for (const doc of docs) {
      const handle = this.handleForDoc(doc);
      for (const chunk of doc.chunks) {
        const haystack = chunk.text.toLowerCase();
        const phraseIndex = phrase.length > 2 ? haystack.indexOf(phrase) : -1;
        const matched = wanted.filter((term) => haystack.includes(term));
        const occurrences = wanted.reduce((total, term) => total + countOccurrences(haystack, term), 0);
        if (phraseIndex < 0 && matched.length === 0) continue;
        if (phrase.length > 2 && phrase.includes(' ') && phraseIndex < 0) continue;
        const score = (phraseIndex >= 0 ? 12 : 0) + matched.length * 3 + Math.min(occurrences, 10);
        const anchor = phraseIndex >= 0 ? phraseIndex : firstOccurrence(haystack, wanted);
        const localStart = Math.max(0, anchor - 140);
        const localEnd = Math.min(chunk.text.length, anchor + Math.max(phrase.length, 40) + 240);
        matches.push({
          docId: doc.id,
          handle,
          url: doc.finalUrl,
          chunkId: chunk.id,
          charRange: [chunk.charRange[0] + localStart, chunk.charRange[0] + localEnd],
          text: chunk.text.slice(localStart, localEnd).replace(/\s+/g, ' ').trim(),
          score,
        });
      }
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** All chunks across all docs whose text mentions every term in `query`. */
  chunksMatching(query: string, docIds?: Set<string>): Array<{ doc: DocVersion; chunk: Chunk; score: number }> {
    const wanted = terms(query);
    if (wanted.length === 0) return [];
    const hits: Array<{ doc: DocVersion; chunk: Chunk; score: number }> = [];
    for (const doc of this.listDocs()) {
      if (docIds && !docIds.has(doc.id)) continue;
      for (const chunk of doc.chunks) {
        const haystack = chunk.text.toLowerCase();
        const matched = wanted.filter((term) => haystack.includes(term)).length;
        if (matched === 0) continue;
        hits.push({ doc, chunk, score: matched / wanted.length });
      }
    }
    return hits.sort((a, b) => b.score - a.score);
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1 && count < 50) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function firstOccurrence(haystack: string, wanted: string[]): number {
  let best = 0;
  for (const term of wanted) {
    const index = haystack.indexOf(term);
    if (index >= 0 && (best === 0 || index < best)) best = index;
  }
  return best;
}
