/**
 * Lexical index: code-aware tokenization, inverted postings, BM25 and path search.
 *
 * Documents store field-level term frequencies and postings store term → doc
 * frequency maps. The index can be serialized into an immutable generation
 * snapshot and reopened without rebuilding. Original identifier spellings are
 * stored separately so exact-name matching never depends on normalization.
 */

import { createHash } from 'node:crypto';
import picomatch from 'picomatch';
import type { FileKind, LanguageId } from './types';
import { fileKindOf, identifierTerms, QUERY_STOPWORDS, tokenizeCode, type TokenizedText } from './language';

export type LexicalField =
  | 'path'
  | 'filename'
  | 'symbol'
  | 'qualified'
  | 'identifier'
  | 'body'
  | 'comment'
  | 'doc'
  | 'imports'
  | 'exports'
  | 'config';

export const LEXICAL_FIELDS: readonly LexicalField[] = [
  'path',
  'filename',
  'symbol',
  'qualified',
  'identifier',
  'body',
  'comment',
  'doc',
  'imports',
  'exports',
  'config',
];

export interface LexicalDocument {
  fileId: string;
  path: string;
  filename: string;
  language: LanguageId;
  fileKind: FileKind;
  contentHash: string;
  sizeBytes: number;
  lineCount: number;
  fields: Partial<Record<LexicalField, Record<string, number>>>;
  exactIdentifiers: string[];
  symbolNames: string[];
  definedNames: string[];
}

export interface LexicalBuildInput {
  fileId: string;
  path: string;
  language: LanguageId;
  fileKind?: FileKind;
  contentHash: string;
  sizeBytes: number;
  content: string;
  symbolNames?: readonly string[];
  qualifiedNames?: readonly string[];
  imports?: readonly string[];
  exports?: readonly string[];
  /** Precomputed code tokens so build callers tokenize each file once. */
  tokenized?: TokenizedText;
  lineCount?: number;
}

export interface FieldWeights {
  path: number;
  filename: number;
  symbol: number;
  qualified: number;
  identifier: number;
  body: number;
  comment: number;
  doc: number;
  imports: number;
  exports: number;
  config: number;
}

export type RankingProfileId = 'source' | 'documentation' | 'config' | 'test' | 'logs' | 'general';

const PROFILE_WEIGHTS: Record<RankingProfileId, FieldWeights> = {
  source: {
    path: 1.2, filename: 2.0, symbol: 2.8, qualified: 2.3, identifier: 1.7,
    body: 1.0, comment: 0.7, doc: 0.9, imports: 0.4, exports: 0.7, config: 0.3,
  },
  documentation: {
    path: 1.2, filename: 1.6, symbol: 1.2, qualified: 1.0, identifier: 0.9,
    body: 1.0, comment: 0.4, doc: 2.2, imports: 0.2, exports: 0.2, config: 0.3,
  },
  config: {
    path: 1.0, filename: 1.5, symbol: 0.6, qualified: 0.4, identifier: 0.8,
    body: 0.8, comment: 0.3, doc: 0.4, imports: 0.2, exports: 0.2, config: 2.0,
  },
  test: {
    path: 1.3, filename: 2.0, symbol: 2.2, qualified: 1.8, identifier: 1.5,
    body: 1.0, comment: 0.6, doc: 0.7, imports: 0.4, exports: 0.5, config: 0.2,
  },
  logs: {
    path: 1.0, filename: 1.2, symbol: 0.4, qualified: 0.3, identifier: 0.8,
    body: 1.4, comment: 0.2, doc: 0.3, imports: 0.1, exports: 0.1, config: 0.2,
  },
  general: {
    path: 1.0, filename: 1.4, symbol: 1.2, qualified: 1.0, identifier: 1.0,
    body: 1.0, comment: 0.6, doc: 1.2, imports: 0.2, exports: 0.3, config: 0.4,
  },
};

export const BM25_DEFAULTS = { k1: 1.2, b: 0.75, coverageBoost: 1.5, exactIdentifierBoost: 3.0, exactSymbolBoost: 4.0 };

export interface LexicalSearchOptions {
  limit?: number;
  profile?: RankingProfileId;
  includePaths?: readonly string[];
  excludePaths?: readonly string[];
  extensions?: readonly string[];
  caseSensitiveExact?: boolean;
}

export interface LexicalHit {
  fileId: string;
  path: string;
  score: number;
  matchedTerms: string[];
  termCoverage: number;
  exactIdentifier: boolean;
  exactSymbol: boolean;
  reason: string;
  profile: RankingProfileId;
}

export function profileForFileKind(kind: FileKind): RankingProfileId {
  switch (kind) {
    case 'documentation':
      return 'documentation';
    case 'config':
    case 'manifest':
      return 'config';
    case 'test':
      return 'test';
    case 'source':
      return 'source';
    case 'data':
      return 'general';
    default:
      return 'general';
  }
}

export function fileIdFor(workspaceId: string, relativePath: string): string {
  return `f_${createHash('sha256').update(`${workspaceId}\0${relativePath}`).digest('hex').slice(0, 20)}`;
}

export function contentHashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function addTerm(bucket: Record<string, number>, term: string): void {
  bucket[term] = (bucket[term] ?? 0) + 1;
}

function termsToFrequency(terms: readonly string[]): Record<string, number> {
  const bucket: Record<string, number> = {};
  for (const term of terms) {
    if (!term) continue;
    addTerm(bucket, term);
  }
  return bucket;
}

function extractComments(content: string, language: LanguageId): string {
  if (language === 'markdown') {
    const headings = content.split(/\r?\n/).filter((line) => /^\s{0,3}#{1,6}\s/.test(line));
    return headings.join('\n');
  }
  const parts: string[] = [];
  if (language === 'python') {
    for (const match of content.matchAll(/#[^\n]*/g)) parts.push(match[0]);
    for (const match of content.matchAll(/("""|''')[\s\S]*?\1/g)) parts.push(match[0]);
    return parts.join('\n').slice(0, 200_000);
  }
  if (language === 'json' || language === 'yaml' || language === 'toml') {
    return '';
  }
  for (const match of content.matchAll(/\/\/[^\n]*/g)) parts.push(match[0]);
  for (const match of content.matchAll(/\/\*[\s\S]*?\*\//g)) parts.push(match[0]);
  return parts.join('\n').slice(0, 200_000);
}

function extractConfigKeys(content: string): string {
  const keys: string[] = [];
  for (const match of content.matchAll(/^\s*["']?([A-Za-z_][\w.-]*)["']?\s*[:=]/gm)) {
    if (match[1]) keys.push(match[1]);
  }
  return keys.join(' ');
}

function pathTokens(filePath: string): string[] {
  const terms: string[] = [];
  const normalized = filePath.replace(/\\/g, '/');
  terms.push(normalized.toLowerCase());
  for (const segment of normalized.split(/[/._-]+/)) {
    if (!segment) continue;
    const lowered = segment.toLowerCase();
    terms.push(lowered);
    for (const part of identifierTerms(segment)) terms.push(part);
  }
  return terms;
}

export function buildLexicalDocument(input: LexicalBuildInput): LexicalDocument {
  const filename = input.path.slice(input.path.lastIndexOf('/') + 1);
  const kind = input.fileKind ?? fileKindOf(input.path, input.language);
  const comments = extractComments(input.content, input.language);
  const tokenized = input.tokenized ?? tokenizeCode(input.content);
  const bodyTerms = tokenized.terms.filter((term) => term.length >= 2);
  const commentsTokenized = comments ? tokenizeCode(comments) : { terms: [], exactIdentifiers: [] };
  const symbolNames = [...(input.symbolNames ?? [])];
  const qualifiedNames = [...(input.qualifiedNames ?? [])];
  const symbolTerms = symbolNames.flatMap((name) => identifierTerms(name));
  const qualifiedTerms = qualifiedNames.flatMap((name) => identifierTerms(name));
  const importText = (input.imports ?? []).join(' ');
  const exportText = (input.exports ?? []).join(' ');
  const configText = input.content.includes(':') || input.content.includes('=') ? extractConfigKeys(input.content) : '';
  const fields: Partial<Record<LexicalField, Record<string, number>>> = {
    path: termsToFrequency(pathTokens(input.path)),
    filename: termsToFrequency([filename.toLowerCase(), ...pathTokens(filename)]),
    symbol: termsToFrequency(symbolTerms),
    qualified: termsToFrequency(qualifiedTerms),
    identifier: termsToFrequency(bodyTerms),
    body: termsToFrequency(bodyTerms),
    comment: termsToFrequency(commentsTokenized.terms),
    doc: termsToFrequency(commentsTokenized.terms),
    imports: termsToFrequency(importText ? tokenizeCode(importText).terms : []),
    exports: termsToFrequency(exportText ? tokenizeCode(exportText).terms : []),
    config: termsToFrequency(configText ? tokenizeCode(configText).terms : []),
  };
  const exact = new Set<string>();
  for (const identifier of tokenized.exactIdentifiers) {
    if (identifier.length >= 2 && identifier.length <= 128) exact.add(identifier);
  }
  for (const name of [...symbolNames, ...qualifiedNames]) {
    if (name.length >= 2 && name.length <= 200) exact.add(name);
  }
  return {
    fileId: input.fileId,
    path: input.path,
    filename,
    language: input.language,
    fileKind: kind,
    contentHash: input.contentHash,
    sizeBytes: input.sizeBytes,
    lineCount: input.lineCount ?? (input.content.length === 0 ? 0 : input.content.split(/\r?\n/).length),
    fields,
    exactIdentifiers: [...exact].slice(0, 5_000),
    symbolNames,
    definedNames: symbolNames,
  };
}

type PostingMap = Map<string, Map<string, number>>;

interface SerializedIndex {
  version: number;
  documents: LexicalDocument[];
  postings: Partial<Record<LexicalField, Array<[string, Array<[string, number]>]>>>;
}

export class LexicalIndex {
  private documents = new Map<string, LexicalDocument>();
  private postings: Record<LexicalField, PostingMap> = createPostingMaps();
  private docLengths: Record<LexicalField, Map<string, number>> = createLengthMaps();
  private exactPostings = new Map<string, Set<string>>();
  private symbolPostings = new Map<string, Set<string>>();
  private totalLengths: Record<LexicalField, number> = createTotalLengths();

  public static deserialize(raw: string): LexicalIndex {
    const index = new LexicalIndex();
    const parsed = JSON.parse(raw) as SerializedIndex;
    if (parsed.version !== 1) throw new Error(`unsupported lexical index version ${String(parsed.version)}`);
    index.documents = new Map(parsed.documents.map((doc) => [doc.fileId, doc]));
    for (const field of LEXICAL_FIELDS) {
      const entries = parsed.postings[field] ?? [];
      const posting = index.postings[field];
      for (const [term, docs] of entries) {
        posting.set(term, new Map(docs));
      }
    }
    index.rebuildAuxiliary();
    return index;
  }

  public serialize(): string {
    const postings: SerializedIndex['postings'] = {};
    for (const field of LEXICAL_FIELDS) {
      postings[field] = [...this.postings[field].entries()].map(([term, docs]) => [term, [...docs.entries()]]);
    }
    const payload: SerializedIndex = {
      version: 1,
      documents: [...this.documents.values()],
      postings,
    };
    return JSON.stringify(payload);
  }

  public get size(): number {
    return this.documents.size;
  }

  public getDocument(fileId: string): LexicalDocument | undefined {
    return this.documents.get(fileId);
  }

  public documentsList(): LexicalDocument[] {
    return [...this.documents.values()];
  }

  public addDocument(doc: LexicalDocument): void {
    if (this.documents.has(doc.fileId)) this.removeDocument(doc.fileId);
    this.documents.set(doc.fileId, doc);
    for (const field of LEXICAL_FIELDS) {
      const terms = doc.fields[field] ?? {};
      let length = 0;
      for (const [term, tf] of Object.entries(terms)) {
        if (!Number.isFinite(tf) || tf <= 0) continue;
        length += tf;
        let posting = this.postings[field].get(term);
        if (!posting) {
          posting = new Map();
          this.postings[field].set(term, posting);
        }
        posting.set(doc.fileId, tf);
      }
      this.docLengths[field].set(doc.fileId, length);
      this.totalLengths[field] += length;
    }
    for (const identifier of doc.exactIdentifiers) {
      let set = this.exactPostings.get(identifier);
      if (!set) {
        set = new Set();
        this.exactPostings.set(identifier, set);
      }
      set.add(doc.fileId);
    }
    for (const name of doc.symbolNames) {
      let set = this.symbolPostings.get(name);
      if (!set) {
        set = new Set();
        this.symbolPostings.set(name, set);
      }
      set.add(doc.fileId);
    }
  }

  public removeDocument(fileId: string): void {
    const existing = this.documents.get(fileId);
    if (!existing) return;
    for (const field of LEXICAL_FIELDS) {
      const terms = existing.fields[field] ?? {};
      for (const term of Object.keys(terms)) {
        const posting = this.postings[field].get(term);
        if (!posting) continue;
        posting.delete(fileId);
        if (posting.size === 0) this.postings[field].delete(term);
      }
      const length = this.docLengths[field].get(fileId) ?? 0;
      this.totalLengths[field] -= length;
      this.docLengths[field].delete(fileId);
    }
    for (const identifier of existing.exactIdentifiers) {
      const set = this.exactPostings.get(identifier);
      if (!set) continue;
      set.delete(fileId);
      if (set.size === 0) this.exactPostings.delete(identifier);
    }
    for (const name of existing.symbolNames) {
      const set = this.symbolPostings.get(name);
      if (!set) continue;
      set.delete(fileId);
      if (set.size === 0) this.symbolPostings.delete(name);
    }
    this.documents.delete(fileId);
  }

  private rebuildAuxiliary(): void {
    this.docLengths = createLengthMaps();
    this.totalLengths = createTotalLengths();
    this.exactPostings = new Map();
    this.symbolPostings = new Map();
    for (const doc of this.documents.values()) {
      for (const field of LEXICAL_FIELDS) {
        const terms = doc.fields[field] ?? {};
        let length = 0;
        for (const tf of Object.values(terms)) length += tf;
        this.docLengths[field].set(doc.fileId, length);
        this.totalLengths[field] += length;
      }
      for (const identifier of doc.exactIdentifiers) {
        let set = this.exactPostings.get(identifier);
        if (!set) {
          set = new Set();
          this.exactPostings.set(identifier, set);
        }
        set.add(doc.fileId);
      }
      for (const name of doc.symbolNames) {
        let set = this.symbolPostings.get(name);
        if (!set) {
          set = new Set();
          this.symbolPostings.set(name, set);
        }
        set.add(doc.fileId);
      }
    }
  }

  public search(query: string, options: LexicalSearchOptions = {}): LexicalHit[] {
    const limit = Math.max(1, options.limit ?? 20);
    const rawQuery = query.trim();
    if (!rawQuery || this.documents.size === 0) return [];
    const queryTerms = tokenizeQuery(rawQuery);
    if (queryTerms.length === 0) return [];
    const exactCandidates = this.lookupExactQueryTerms(rawQuery);
    const candidateScores = new Map<string, { score: number; matched: Set<string>; exactIdentifier: boolean; exactSymbol: boolean }>();
    const totalDocs = this.documents.size;

    for (const doc of this.documents.values()) {
      if (!passesDocFilters(doc, options)) continue;
      let score = 0;
      let matchedCount = 0;
      const matched = new Set<string>();
      let exactIdentifier = false;
      let exactSymbol = false;
      for (const term of queryTerms) {
        let termMatched = false;
        for (const field of LEXICAL_FIELDS) {
          const posting = this.postings[field].get(term);
          if (!posting) continue;
          const tf = posting.get(doc.fileId);
          if (tf === undefined || tf <= 0) continue;
          const df = posting.size;
          const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
          const length = this.docLengths[field].get(doc.fileId) ?? 0;
          const average = totalDocs > 0 ? this.totalLengths[field] / totalDocs : 1;
          const safeAverage = average > 0 ? average : 1;
          const norm = (tf * (BM25_DEFAULTS.k1 + 1)) / (tf + BM25_DEFAULTS.k1 * (1 - BM25_DEFAULTS.b + BM25_DEFAULTS.b * (length / safeAverage)));
          const profile = profileForFileKind(doc.fileKind);
          score += PROFILE_WEIGHTS[profile][field] * idf * norm;
          termMatched = true;
        }
        if (termMatched) {
          matched.add(term);
          matchedCount += 1;
        }
      }
      if (matchedCount === 0) continue;
      const coverage = matchedCount / queryTerms.length;
      score *= 1 + BM25_DEFAULTS.coverageBoost * coverage;
      for (const exact of exactCandidates) {
        if (this.exactPostings.get(exact)?.has(doc.fileId)) {
          exactIdentifier = true;
          score += BM25_DEFAULTS.exactIdentifierBoost;
        }
        if (this.symbolPostings.get(exact)?.has(doc.fileId)) {
          exactSymbol = true;
          score += BM25_DEFAULTS.exactSymbolBoost;
        }
      }
      candidateScores.set(doc.fileId, { score, matched, exactIdentifier, exactSymbol });
    }

    const profile = options.profile;
    const hits: LexicalHit[] = [];
    for (const [fileId, entry] of candidateScores) {
      const doc = this.documents.get(fileId);
      if (!doc) continue;
      const docProfile = profile ?? profileForFileKind(doc.fileKind);
      hits.push({
        fileId,
        path: doc.path,
        score: entry.score,
        matchedTerms: [...entry.matched],
        termCoverage: entry.matched.size / queryTerms.length,
        exactIdentifier: entry.exactIdentifier,
        exactSymbol: entry.exactSymbol,
        reason: entry.exactSymbol
          ? 'symbol name and lexical match'
          : entry.exactIdentifier
            ? 'exact identifier and lexical match'
            : 'BM25 lexical match',
        profile: docProfile,
      });
    }
    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return hits.slice(0, limit);
  }

  private lookupExactQueryTerms(query: string): string[] {
    const raw = query.trim().replace(/^["']|["']$/g, '');
    if (/^[A-Za-z_$][\w$]*$/.test(raw)) return [raw];
    const tokens = raw.split(/\s+/).filter((token) => /^[A-Za-z_$][\w$]*$/.test(token));
    return tokens.slice(0, 8);
  }
}

function createPostingMaps(): Record<LexicalField, PostingMap> {
  return {
    path: new Map(), filename: new Map(), symbol: new Map(), qualified: new Map(),
    identifier: new Map(), body: new Map(), comment: new Map(), doc: new Map(),
    imports: new Map(), exports: new Map(), config: new Map(),
  };
}

function createLengthMaps(): Record<LexicalField, Map<string, number>> {
  return {
    path: new Map(), filename: new Map(), symbol: new Map(), qualified: new Map(),
    identifier: new Map(), body: new Map(), comment: new Map(), doc: new Map(),
    imports: new Map(), exports: new Map(), config: new Map(),
  };
}

function createTotalLengths(): Record<LexicalField, number> {
  return {
    path: 0, filename: 0, symbol: 0, qualified: 0, identifier: 0, body: 0,
    comment: 0, doc: 0, imports: 0, exports: 0, config: 0,
  };
}

export function tokenizeQuery(query: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (term: string): void => {
    const lowered = term.toLowerCase();
    if (lowered.length < 2 || QUERY_STOPWORDS.has(lowered) || seen.has(lowered)) return;
    seen.add(lowered);
    terms.push(lowered);
  };
  for (const token of query.split(/[\s,;()[\]{}"'`]+/)) {
    if (!token) continue;
    for (const part of identifierTerms(token)) add(part);
    // Kebab-case and dotted paths.
    for (const part of token.split(/[./\\-]+/)) {
      if (part) for (const sub of identifierTerms(part)) add(sub);
    }
  }
  return terms.slice(0, 32);
}

function passesDocFilters(doc: LexicalDocument, options: LexicalSearchOptions): boolean {
  if (options.includePaths && options.includePaths.length > 0) {
    const included = options.includePaths.some((prefix) => doc.path === prefix || doc.path.startsWith(`${prefix}/`));
    if (!included) return false;
  }
  if (options.excludePaths && options.excludePaths.some((prefix) => doc.path === prefix || doc.path.startsWith(`${prefix}/`))) {
    return false;
  }
  if (options.extensions && options.extensions.length > 0) {
    const dot = doc.path.lastIndexOf('.');
    const ext = dot >= 0 ? doc.path.slice(dot + 1).toLowerCase() : '';
    const allowed = options.extensions.map((value) => value.replace(/^\./, '').toLowerCase());
    if (!allowed.includes(ext)) return false;
  }
  return true;
}

// ─── Path and filename search ─────────────────────────────────────────────

export interface PathSearchOptions {
  limit?: number;
  directory?: string;
  extensions?: readonly string[];
  includePaths?: readonly string[];
  excludePaths?: readonly string[];
  caseSensitive?: boolean;
  glob?: boolean;
  /** Fuzzy subsequence matching is off for term-derived lane queries to prevent short tokens matching unrelated paths. */
  fuzzy?: boolean;
}

export interface PathHit {
  path: string;
  score: number;
  reason: string;
  matchKind: 'literal' | 'fuzzy';
}

export function searchPaths(paths: readonly string[], query: string, options: PathSearchOptions = {}): PathHit[] {
  const raw = query.trim().replace(/\\/g, '/');
  if (!raw) return [];
  const caseSensitive = options.caseSensitive === true;
  const needle = caseSensitive ? raw : raw.toLowerCase();
  const isGlob = options.glob === true || /[*?[\]{}]/.test(raw);
  const globMatcher = isGlob ? picomatch(raw, { dot: true, nocase: !caseSensitive }) : null;
  const extensionSet = options.extensions && options.extensions.length > 0
    ? new Set(options.extensions.map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`)))
    : null;
  const directory = options.directory?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const hits: PathHit[] = [];

  for (const filePath of paths) {
    if (directory && !(filePath === directory || filePath.startsWith(`${directory}/`))) continue;
    if (extensionSet) {
      const dot = filePath.lastIndexOf('.');
      if (dot < 0 || !extensionSet.has(filePath.slice(dot).toLowerCase())) continue;
    }
    if (options.includePaths && options.includePaths.length > 0) {
      const included = options.includePaths.some((prefix) => filePath === prefix || filePath.startsWith(`${prefix}/`));
      if (!included) continue;
    }
    if (options.excludePaths?.some((prefix) => filePath === prefix || filePath.startsWith(`${prefix}/`))) continue;
    const candidate = caseSensitive ? filePath : filePath.toLowerCase();
    const basename = candidate.slice(candidate.lastIndexOf('/') + 1);
    const queryBase = needle.slice(needle.lastIndexOf('/') + 1);

    if (globMatcher) {
      if (globMatcher(filePath)) {
        hits.push({ path: filePath, score: 80, reason: 'glob match', matchKind: 'literal' });
        continue;
      }
    }
    if (candidate === needle) {
      hits.push({ path: filePath, score: 100, reason: 'exact path match', matchKind: 'literal' });
      continue;
    }
    if (basename === queryBase) {
      hits.push({ path: filePath, score: 92, reason: 'exact filename match', matchKind: 'literal' });
      continue;
    }
    if (basename.startsWith(queryBase)) {
      hits.push({ path: filePath, score: 76, reason: 'filename prefix match', matchKind: 'literal' });
      continue;
    }
    if (candidate.includes(needle)) {
      const shallowBonus = Math.max(0, 10 - filePath.split('/').length);
      hits.push({ path: filePath, score: 55 + shallowBonus, reason: 'path contains the query', matchKind: 'literal' });
      continue;
    }
    if (options.fuzzy !== false) {
      const fuzzy = fuzzyScore(basename, queryBase);
      if (fuzzy !== null) {
        hits.push({ path: filePath, score: fuzzy, reason: 'fuzzy filename match', matchKind: 'fuzzy' });
      }
    }
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return hits.slice(0, Math.max(1, options.limit ?? 20));
}

/** Subsequence scoring with adjacency bonuses, or null when the query is not a subsequence. */
export function fuzzyScore(text: string, pattern: string): number | null {
  if (!pattern) return null;
  if (pattern.length > text.length) return null;
  let score = 25;
  let textIndex = 0;
  let previousMatch = -2;
  for (let patternIndex = 0; patternIndex < pattern.length; patternIndex += 1) {
    const char = pattern[patternIndex];
    if (!char) return null;
    let found = -1;
    for (let i = textIndex; i < text.length; i += 1) {
      if (text[i] === char) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    if (found === previousMatch + 1) score += 6;
    if (found === 0 || text[found - 1] === '/' || text[found - 1] === '.' || text[found - 1] === '_' || text[found - 1] === '-') score += 4;
    previousMatch = found;
    textIndex = found + 1;
  }
  score += Math.max(0, 10 - (text.length - pattern.length));
  return score;
}
