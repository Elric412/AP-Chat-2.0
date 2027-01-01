/**
 * Embedding channel contract.
 *
 * The engine is provider-agnostic, so it never imports an embeddings SDK. A
 * caller supplies an `Embedder`; the engine stores vectors with the model id and
 * dimensions that produced them and refuses to compare vectors from different
 * models or sizes. That single rule prevents the classic silent failure of
 * mixing 1536- and 768-dimension vectors and getting plausible nonsense back.
 *
 * `createLexicalHashEmbedder` is the offline default: feature hashing over
 * tokens and character trigrams, L2-normalised. It is a real vector index (cosine
 * over a fixed-dimension space) but it only captures lexical closeness, so it is
 * named for what it does. A provider-backed embedder can be injected later
 * without changing storage or retrieval code.
 */

/** Cache identity is `model` + `dimensions`; vectors are never mixed across models. */
export interface Embedder {
  /** Stable id used in telemetry and diagnostics. */
  readonly id: string;
  /** Model identity stored beside each vector. */
  readonly model: string;
  readonly dimensions: number;
  /**
   * True when embedding is a pure in-process computation. Only local embedders
   * run on the interactive read path; a remote one is used for background
   * indexing and for non-interactive latency classes.
   */
  readonly local: boolean;
  embed(texts: string[]): Promise<number[][]>;
}

export interface StoredEmbedding {
  claimId: string;
  userId: string;
  model: string;
  dimensions: number;
  vector: number[];
  createdAt: string;
}

export function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    const a = left[index] as number;
    const b = right[index] as number;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

const TOKEN_WEIGHT = 1;
const BIGRAM_WEIGHT = 0.6;
const TRIGRAM_WEIGHT = 0.35;

/** FNV-1a; stable across runtime and platform, unlike any built-in hash. */
function hash(value: string): number {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 0x01000193);
  }
  return result >>> 0;
}

function features(text: string): Array<[string, number]> {
  const tokens = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((token) => token.length > 1);
  const output: Array<[string, number]> = [];
  for (const token of tokens) output.push([`w:${token}`, TOKEN_WEIGHT]);
  for (let index = 0; index + 1 < tokens.length; index++) {
    output.push([`b:${tokens[index]} ${tokens[index + 1]}`, BIGRAM_WEIGHT]);
  }
  // Character trigrams give 'diet'/'dietary' and 'prefer'/'prefers' a shared
  // signal without a stemmer dictionary.
  for (const token of tokens) {
    if (token.length < 4) continue;
    for (let index = 0; index + 3 <= token.length; index++) {
      output.push([`t:${token.slice(index, index + 3)}`, TRIGRAM_WEIGHT]);
    }
  }
  return output;
}

/**
 * Deterministic, dependency-free vectoriser.
 *
 * Same text always produces the same vector, which is what makes it usable in
 * tests and in a browser with no provider key.
 */
export function createLexicalHashEmbedder(options: { dimensions?: number; model?: string } = {}): Embedder {
  const dimensions = Math.max(32, Math.trunc(options.dimensions ?? 256));
  const model = options.model ?? 'palimpsest-lexhash-256';

  const embedOne = (text: string): number[] => {
    const vector = new Array<number>(dimensions).fill(0);
    for (const [feature, weight] of features(text)) {
      const index = hash(feature) % dimensions;
      vector[index] += weight;
    }
    let norm = 0;
    for (const value of vector) norm += value * value;
    if (norm === 0) return vector;
    const scale = 1 / Math.sqrt(norm);
    return vector.map((value) => value * scale);
  };

  return {
    id: 'lexhash',
    model,
    dimensions,
    local: true,
    embed: async (texts) => texts.map(embedOne),
  };
}

/**
 * Bounded query cache. Recall repeats the same short question in tests and in
 * practice (a follow-up re-plans the same text), and re-embedding it is pure
 * waste.
 */
export class EmbeddingCache {
  private readonly values = new Map<string, number[]>();

  constructor(private readonly limit = 256) {}

  get(key: string): number[] | undefined {
    const hit = this.values.get(key);
    if (!hit) return undefined;
    // Refresh recency: Map preserves insertion order.
    this.values.delete(key);
    this.values.set(key, hit);
    return hit;
  }

  set(key: string, vector: number[]): void {
    if (this.values.size >= this.limit) {
      const oldest = this.values.keys().next().value;
      if (oldest !== undefined) this.values.delete(oldest);
    }
    this.values.set(key, vector);
  }
}

export function vectorFor(
  embeddings: readonly StoredEmbedding[],
  claimId: string,
  model: string,
  dimensions: number,
): number[] | undefined {
  const record = embeddings.find((candidate) => candidate.claimId === claimId);
  if (!record) return undefined;
  if (record.model !== model || record.dimensions !== dimensions) return undefined;
  if (record.vector.length !== dimensions) return undefined;
  return record.vector;
}

/** Reject a provider response that does not match the declared shape. */
export function assertVectors(vectors: unknown, expected: number, dimensions: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedder returned ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for ${expected} texts`);
  }
  return vectors.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== dimensions) {
      throw new Error(`Embedder vector ${index} has ${Array.isArray(vector) ? vector.length : 0} dimensions, expected ${dimensions}`);
    }
    if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error(`Embedder vector ${index} contains a non-finite value`);
    }
    return vector as number[];
  });
}
