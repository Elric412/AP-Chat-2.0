/**
 * BM25 lexical ranking.
 *
 * Adapted from Mem0's TypeScript OSS implementation
 * (`mem0-ts/src/oss/src/utils/bm25.ts` and `utils/scoring.ts`, Apache-2.0).
 * Changes for ap-chat: documents are `{ id, text }` instead of raw token
 * arrays, the score map is keyed by id so it can be fused with the other recall
 * channels, empty corpora return no scores instead of NaN, and tokenisation is
 * the engine's own (stop-worded, unicode-aware) tokenizer.
 *
 * BM25 is the right lexical channel here because a browser has no Postgres FTS:
 * it rewards rare terms and short documents, which is exactly the shape of a
 * memory line ("prefers language TypeScript") against a user question.
 */

import { tokenize } from './text';

export interface Bm25Document {
  id: string;
  text: string;
}

export interface Bm25Options {
  /** Term-frequency saturation. */
  k1?: number;
  /** Length normalisation, 0 = none, 1 = full. */
  b?: number;
}

interface IndexedDocument {
  id: string;
  tokens: string[];
}

const DEFAULTS = { k1: 1.5, b: 0.75 } as const;

/**
 * Raw BM25 scores for every document, in descending order.
 *
 * Documents that match nothing are omitted rather than returned as zero, so a
 * caller can distinguish "not a candidate" from "a weak candidate".
 */
export function bm25Rank(
  documents: readonly Bm25Document[],
  queryTokens: readonly string[],
  options: Bm25Options = {},
): Map<string, number> {
  if (queryTokens.length === 0 || documents.length === 0) return new Map();
  const indexed: IndexedDocument[] = new Array(documents.length);
  for (let i = 0; i < documents.length; i++) {
    const document = documents[i]!;
    indexed[i] = { id: document.id, tokens: tokenize(document.text) };
  }
  return bm25RankIndexed(indexed, queryTokens, options);
}

export function bm25RankIndexed(
  indexed: readonly { id: string; tokens: readonly string[] }[],
  queryTokens: readonly string[],
  options: Bm25Options = {},
): Map<string, number> {
  const query = [...new Set(queryTokens)].filter(Boolean);
  if (query.length === 0 || indexed.length === 0) return new Map();

  const k1 = options.k1 ?? DEFAULTS.k1;
  const b = options.b ?? DEFAULTS.b;
  const qLen = query.length;
  const queryIndex = new Map<string, number>();
  for (let i = 0; i < qLen; i++) queryIndex.set(query[i]!, i);

  const df = new Uint32Array(qLen);
  const scratchCounts = new Uint32Array(qLen);
  const matchingDocs: Array<{ id: string; length: number; hits: number[] }> = [];
  let totalLength = 0;

  for (let i = 0; i < indexed.length; i++) {
    const document = indexed[i]!;
    const tokens = document.tokens;
    const docLen = tokens.length;
    totalLength += docLen;

    let hitCount = 0;
    for (let j = 0; j < docLen; j++) {
      const qi = queryIndex.get(tokens[j]!);
      if (qi === undefined) continue;
      if (scratchCounts[qi] === 0) {
        df[qi]!++;
        hitCount++;
      }
      scratchCounts[qi]!++;
    }

    if (hitCount > 0) {
      const hits: number[] = [];
      for (let qi = 0; qi < qLen; qi++) {
        const count = scratchCounts[qi]!;
        if (count > 0) {
          hits.push(qi, count);
          scratchCounts[qi] = 0;
        }
      }
      matchingDocs.push({ id: document.id, length: docLen, hits });
    }
  }

  if (matchingDocs.length === 0) return new Map();

  const total = indexed.length;
  const averageLength = totalLength / Math.max(1, total);
  const avgDenom = Math.max(1, averageLength);
  const idfs = new Float64Array(qLen);
  for (let qi = 0; qi < qLen; qi++) {
    const freq = df[qi]!;
    idfs[qi] = Math.log(1 + (total - freq + 0.5) / (freq + 0.5));
  }

  const scored: Array<{ id: string; score: number }> = [];
  for (let i = 0; i < matchingDocs.length; i++) {
    const doc = matchingDocs[i]!;
    const lenFactor = k1 * (1 - b + (b * doc.length) / avgDenom);
    let score = 0;
    const hits = doc.hits;
    for (let h = 0; h < hits.length; h += 2) {
      const qi = hits[h]!;
      const frequency = hits[h + 1]!;
      score += (idfs[qi]! * frequency * (k1 + 1)) / (frequency + lenFactor);
    }
    if (score > 0) scored.push({ id: doc.id, score });
  }

  scored.sort((left, right) => right.score - left.score);
  return new Map(scored.map((entry) => [entry.id, entry.score]));
}

/**
 * Sigmoid midpoint and steepness for a query.
 *
 * Longer queries accumulate higher raw BM25 scores, so a fixed normalisation
 * would rank a long question above a short one purely because of its length.
 * Adapted from Mem0's `getBm25Params`.
 */
export function bm25Params(queryTokens: readonly string[]): { midpoint: number; steepness: number } {
  const count = queryTokens.length || 1;
  if (count <= 3) return { midpoint: 5, steepness: 0.7 };
  if (count <= 6) return { midpoint: 7, steepness: 0.6 };
  if (count <= 9) return { midpoint: 9, steepness: 0.5 };
  if (count <= 15) return { midpoint: 10, steepness: 0.5 };
  return { midpoint: 12, steepness: 0.5 };
}

/** Map an unbounded raw BM25 score into 0..1 for additive scoring. */
export function normalizeBm25(raw: number, params: { midpoint: number; steepness: number }): number {
  return 1 / (1 + Math.exp(-params.steepness * (raw - params.midpoint)));
}
