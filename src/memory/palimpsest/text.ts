/**
 * Text primitives shared by the ledger, retrieval and packing.
 *
 * Deliberately language-agnostic and dependency-free: the browser has no
 * Postgres FTS, so ranking uses IDF-weighted token overlap (a BM25-lite
 * cousin) over the candidate set the planner actually opened.
 */

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'it', 'that', 'this', 'be', 'been', 'as', 'at', 'by', 'from', 'i', 'me', 'my', 'we', 'you', 'your',
  'do', 'does', 'did', 'so', 'if', 'but', 'not', 'no', 'yes', 'can', 'could', 'would', 'should',
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

export function buildIdfFromTokens(tokenLists: readonly (readonly string[])[]): (token: string) => number {
  const documentFrequency = new Map<string, number>();
  for (const tokens of tokenLists) {
    const seen = new Set(tokens);
    for (const token of seen) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const total = Math.max(1, tokenLists.length);
  return (token) => {
    const frequency = documentFrequency.get(token) ?? 0;
    return Math.log(1 + (total - frequency + 0.5) / (frequency + 0.5));
  };
}

/** Inverse document frequency over the candidate set; rare tokens matter more. */
export function buildIdf(documents: readonly string[]): (token: string) => number {
  return buildIdfFromTokens(documents.map((document) => tokenize(document)));
}

export interface WeightedQueryTerm {
  token: string;
  weight: number;
}

export function buildWeightedQueryTerms(
  queryTokens: readonly string[],
  idf: (token: string) => number,
): { terms: WeightedQueryTerm[]; totalWeight: number } {
  const terms: WeightedQueryTerm[] = [];
  let totalWeight = 0;
  for (const token of new Set(queryTokens)) {
    const weight = idf(token);
    totalWeight += weight;
    terms.push({ token, weight });
  }
  return { terms, totalWeight };
}

export function lexicalScorePrecomputed(
  query: { terms: readonly WeightedQueryTerm[]; totalWeight: number },
  uniqueDocumentTokens: readonly string[],
): number {
  if (query.terms.length === 0 || query.totalWeight === 0 || uniqueDocumentTokens.length === 0) return 0;
  let matchedWeight = 0;
  for (let i = 0; i < query.terms.length; i++) {
    const term = query.terms[i]!;
    for (let j = 0; j < uniqueDocumentTokens.length; j++) {
      if (tokensRelate(uniqueDocumentTokens[j]!, term.token)) {
        matchedWeight += term.weight;
        break;
      }
    }
  }
  return matchedWeight / query.totalWeight;
}

/**
 * Fraction of the query's information the document covers, weighted by IDF.
 * Returns 0..1: comparable across candidates, unlike raw hit counts.
 */
/**
 * Whether two tokens refer to the same term for retrieval purposes.
 *
 * A four-character prefix is the cheapest morphological bridge that covers the
 * cases this app actually sees ("diet"/"dietary", "prefer"/"prefers",
 * "cook"/"cooking") without turning "use" into "user". It is a retrieval
 * signal only: it never changes what a claim says or how it is trusted.
 */
export function tokensRelate(left: string, right: string): boolean {
  if (left === right) return true;
  if (left.length < 4 || right.length < 4) return false;
  return left.startsWith(right) || right.startsWith(left);
}

export function lexicalScore(
  queryTokens: readonly string[],
  documentText: string,
  idf: (token: string) => number,
): number {
  if (queryTokens.length === 0) return 0;
  const documentTokens = [...new Set(tokenize(documentText))];
  let matchedWeight = 0;
  let totalWeight = 0;
  for (const token of new Set(queryTokens)) {
    const weight = idf(token);
    totalWeight += weight;
    if (documentTokens.some((candidate) => tokensRelate(candidate, token))) matchedWeight += weight;
  }
  return totalWeight === 0 ? 0 : matchedWeight / totalWeight;
}

export function jaccardSimilaritySets(leftTokens: ReadonlySet<string>, rightTokens: ReadonlySet<string>): number {
  if (leftTokens.size === 0 && rightTokens.size === 0) return 1;
  const smaller = leftTokens.size <= rightTokens.size ? leftTokens : rightTokens;
  const larger = leftTokens.size <= rightTokens.size ? rightTokens : leftTokens;
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection++;
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Set similarity used by MMR to keep a pack from repeating one fact. */
export function jaccardSimilarity(left: string, right: string): number {
  return jaccardSimilaritySets(new Set(tokenize(left)), new Set(tokenize(right)));
}

/** Token overlap with morphological tolerance, for gates and filters. */
export function overlapsTokens(left: Iterable<string>, right: Iterable<string>): boolean {
  const rightTokens = [...right];
  for (const token of left) {
    if (rightTokens.some((candidate) => tokensRelate(candidate, token))) return true;
  }
  return false;
}

/** Cheap, model-independent budget unit. Four characters ≈ one token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Remove credential-shaped spans from text that is shown back to the model.
 *
 * Evidence keeps its original bytes (audit needs them); summaries and titles do
 * not need to repeat a pasted key, and quoting one back is how a secret escapes
 * into a prompt.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, '[redacted]')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, '[redacted email]')
    .replace(/(?:\b(?:password|passcode|api[_ -]?key|secret|access token|private key|cvv|iban)\b\s*(?:is|:)?\s*)\S+/gi, '$1[redacted]')
    .replace(/\b\d{12,}\b/g, '[redacted]');
}

export function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Matches "remember X" / "don't forget X": high-salience windows extract now. */
export function hasExplicitSalience(text: string): boolean {
  return /\b(remember|don'?t forget|note that|keep in mind|important:)\b/i.test(text);
}

const FIRST_PERSON = /\b(i|i'm|i've|i'd|my|me|mine|we|our)\b/i;

/** Admission gate: skip small talk, keep anything with extractable content. */
export function looksInformative(text: string): boolean {
  return (
    FIRST_PERSON.test(text) ||
    /\d/.test(text) ||
    /\b(prefer|like|love|hate|dislike|always|never|use|work|live|moved|changed|decided|remember)\b/i.test(text) ||
    /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(text) ||
    /\b(today|tomorrow|yesterday|next week|last week|next month|last month)\b/i.test(text)
  );
}
