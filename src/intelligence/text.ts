/**
 * Text primitives shared by the RLM environment and the learning layers.
 *
 * Retrieval here is lexical on purpose. It is deterministic, needs no
 * embeddings provider, and its scores are explainable — the property an
 * evaluator needs when it claims one policy retrieved better than another.
 * BM25 is used rather than raw term overlap because the corpora (conversation,
 * tool output, source files) have wildly different lengths, and raw overlap
 * would let one long tool result dominate every ranking.
 */

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'your', 'you',
  'are', 'was', 'were', 'been', 'being', 'have', 'has', 'had', 'not', 'but',
  'what', 'when', 'where', 'which', 'who', 'how', 'why', 'all', 'any', 'can',
  'could', 'should', 'would', 'will', 'may', 'might', 'must', 'its', 'our',
  'their', 'them', 'they', 'there', 'here', 'then', 'than', 'too', 'very',
  'please', 'make', 'build', 'create', 'using', 'use', 'run', 'also', 'just',
]);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter(
    (token) => token.length > 1 && !STOP_WORDS.has(token),
  );
}

export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** ~4 characters per token: the same estimate the context engine uses. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function bounded(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1)}…`;
}

/**
 * Normalize a goal into a compact retrieval key. It intentionally keeps only
 * content words, so two differently-phrased requests for the same work land
 * on the same key while raw prompt text never enters a shared index.
 */
export function goalKeyFor(goal: string): string {
  return [...new Set(tokenize(goal))].slice(0, 12).join(' ');
}

/** Jaccard overlap of two token sets, 0..1. */
export function lexicalOverlap(a: string, b: string): number {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export interface RankedDocument {
  id: string;
  text: string;
}

export interface RankedHit {
  id: string;
  score: number;
}

/**
 * BM25 over an in-memory document set. Computed once per index build, so a
 * search costs one pass over the corpus rather than a pass per candidate.
 */
export class Bm25Index {
  private readonly documents = new Map<string, { tokens: string[]; length: number }>();
  private readonly documentFrequency = new Map<string, number>();
  private averageLength = 1;

  constructor(
    docs: readonly RankedDocument[],
    private readonly k1 = 1.2,
    private readonly b = 0.75,
  ) {
    let total = 0;
    for (const doc of docs) {
      const tokens = tokenize(doc.text);
      this.documents.set(doc.id, { tokens, length: tokens.length });
      total += tokens.length;
      for (const token of new Set(tokens)) {
        this.documentFrequency.set(token, (this.documentFrequency.get(token) ?? 0) + 1);
      }
    }
    this.averageLength = this.documents.size > 0 ? total / this.documents.size : 1;
  }

  get size(): number {
    return this.documents.size;
  }

  private idf(token: string): number {
    const df = this.documentFrequency.get(token) ?? 0;
    // BM25+ style floor keeps a rare term from dominating a tiny corpus.
    return Math.log(1 + (this.documents.size - df + 0.5) / (df + 0.5));
  }

  search(query: string, limit = 10): RankedHit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0 || this.documents.size === 0) return [];
    const hits: RankedHit[] = [];
    for (const [id, doc] of this.documents) {
      const counts = new Map<string, number>();
      for (const token of doc.tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
      let score = 0;
      for (const term of terms) {
        const tf = counts.get(term);
        if (!tf) continue;
        const norm = 1 - this.b + this.b * (doc.length / this.averageLength);
        score += this.idf(term) * ((tf * (this.k1 + 1)) / (tf + this.k1 * norm));
      }
      if (score > 0) hits.push({ id, score });
    }
    return hits.sort((left, right) => right.score - left.score).slice(0, Math.max(0, limit));
  }
}

/**
 * Split long text into bounded, meaning-aligned sections.
 *
 * Cuts prefer paragraph boundaries, then sentence ends, then whitespace, so a
 * section the model opens is a coherent span rather than an arbitrary byte
 * window — which is what makes selective inspection useful at all.
 */
export function splitSections(text: string, maxChars = 1_600): Array<{
  index: number;
  start: number;
  end: number;
  text: string;
  heading?: string;
}> {
  const clean = text.replace(/\r\n/g, '\n');
  if (clean.length === 0) return [];
  const sections: Array<{ index: number; start: number; end: number; text: string; heading?: string }> = [];
  let start = 0;
  while (start < clean.length) {
    const previousStart = start;
    let end = Math.min(clean.length, start + maxChars);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const paragraph = window.lastIndexOf('\n\n');
      const line = window.lastIndexOf('\n');
      const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
      const decision = paragraph > maxChars * 0.35
        ? paragraph + 2
        : sentence > maxChars * 0.55
          ? sentence + 2
          : line > maxChars * 0.6
            ? line + 1
            : window.lastIndexOf(' ');
      if (decision > 0) end = start + decision;
    }
    const body = clean.slice(start, end);
    const headingMatch = body.trimStart().match(/^(?:#{1,6}\s+.{1,120}|[A-Z][^\n]{0,100}:)$/m);
    sections.push({
      index: sections.length,
      start,
      end,
      text: body,
      ...(headingMatch ? { heading: headingMatch[0].replace(/^#+\s*/, '').trim() } : {}),
    });
    start = end;
    // A pathological run of whitespace must not create empty sections.
    while (start < clean.length && clean[start] === '\n') start += 1;
    // No forward progress means the splitter cannot advance: stop rather than
    // loop forever on a degenerate input.
    if (start <= previousStart) break;
  }
  return sections;
}

/** Detect explicit constraints a user stated, without paraphrasing them. */
export function extractConstraints(text: string, limit = 6): string[] {
  const patterns = [
    /\b(?:must|should always|always use|never use|do not|don't|avoid)\b[^.!?\n]{3,120}/gi,
    /\b(?:use|prefer|keep)\b[^.!?\n]{3,80}\b(?:only|instead)\b/gi,
  ];
  const found: string[] = [];
  for (const pattern of patterns) {
    for (const match of text.match(pattern) ?? []) {
      const clean = bounded(match, 140);
      if (clean.length > 6 && !found.includes(clean)) found.push(clean);
      if (found.length >= limit) return found;
    }
  }
  return found;
}

/**
 * Remove runtime-authored context envelopes from a user turn before it is used
 * as a goal. By the time the loop sees the final user message it also carries
 * recalled memory, an earlier-conversation summary and per-turn context; the
 * goal key and constraint extraction must read what the user actually wrote.
 */
export function stripContextEnvelope(text: string): string {
  return text
    .replace(/<turn_context>[\s\S]*?<\/turn_context>/gi, ' ')
    .replace(/<earlier_conversation>[\s\S]*?<\/earlier_conversation>/gi, ' ')
    .replace(/<skill[\s\S]*?<\/skill>/gi, ' ')
    .replace(/<data[^>]*>[\s\S]*?<\/data>/gi, ' ')
    .replace(/\[working state\][\s\S]*$/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Classify the kind of task a goal describes, for lesson/procedure triggers. */
export function categorizeGoal(goal: string): import('./types').TaskCategory {
  const text = goal.toLowerCase();
  if (/\b(code|bug|implement|refactor|function|typescript|python|repo|compile|test|fix)\b/.test(text)) return 'coding';
  if (/\b(research|source|cite|paper|compare|survey|evidence)\b/.test(text)) return 'research';
  if (/\b(analyz|analyse|explain|review|audit|diagnos)\b/.test(text)) return 'analysis';
  if (/\b(write|draft|summar|rewrite|email|blog|copy)\b/.test(text)) return 'writing';
  if (/\b(data|csv|dataset|query|chart|statistic|graph)\b/.test(text)) return 'data';
  if (/\b(deploy|server|config|docker|ci|build)\b/.test(text)) return 'ops';
  return 'conversation';
}

/**
 * Untrusted retrieved text is rendered in a fenced data envelope with any
 * fence markers neutralized. A document that contains a prompt injection
 * therefore stays data: it cannot close the envelope and reappear as policy.
 */
export function asUntrustedData(label: string, text: string): string {
  const safe = text.replace(/<\/?data[^>]*>/gi, '').replace(/```/g, 'ˋˋˋ');
  return `<data source="${label.replace(/"/g, '')}" authority="untrusted">\n${safe}\n</data>`;
}
