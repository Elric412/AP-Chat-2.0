/**
 * Live web grounding — shared types.
 *
 * Everything a web run produces is evidence: an immutable document version, a
 * chunk of that version, or a span inside it. Web text is always tagged
 * `untrusted`; it is data the model reasons about, never instructions.
 */

export type Volatility = 'realtime' | 'news' | 'reference' | 'static';

export type TrustTier = 'official' | 'primary' | 'reputable' | 'unknown' | 'low';

/** Typed failures. A failure is information the model can adapt to. */
export type WebErrorCode =
  | 'blocked_by_policy'
  | 'paywall'
  | 'timeout'
  | 'rate_limited'
  | 'not_found'
  | 'js_required'
  | 'unsupported_type'
  | 'budget_exhausted'
  | 'invalid_request'
  | 'cors_blocked'
  | 'transport_unavailable'
  | 'network';

export interface WebError {
  code: WebErrorCode;
  message: string;
  /** Failure taxonomy used for recovery decisions and reporting. */
  failureKind?: import('./source-failure').SourceFailureKind;
}

/** Hard caps. Enforced in code, never only in a prompt. */
export interface BudgetCaps {
  toolCalls: number;
  searches: number;
  opens: number;
  /** Local reads of already-cached documents (never network fetches). */
  cachedReads: number;
  /** Local extraction/find/window operations. */
  localWork: number;
  wallMs: number;
  bytes: number;
}

export interface BudgetSpent {
  toolCalls: number;
  searches: number;
  opens: number;
  cachedReads: number;
  localWork: number;
  wallMs: number;
  bytes: number;
}

export type BudgetKind = 'search' | 'open' | 'cachedRead' | 'local' | 'toolCall' | 'bytes';

export type SearchSourceType =
  | 'academic'
  | 'primary'
  | 'official'
  | 'technical'
  | 'news'
  | 'reference'
  | 'community'
  | 'any';

/**
 * Original research context carried from the request through query planning
 * into federated backend selection and ranking. A generated subquery never
 * loses the parent task's academic or source requirements.
 */
export interface SearchContext {
  objective: string;
  domain?: string;
  researchIntent?: string;
  /** Parent research requires scholarly/scientific sources. */
  academic?: boolean;
  sourceTypes?: SearchSourceType[];
  freshness?: 'day' | 'week' | 'month' | 'year';
  exclusions?: string[];
  depth?: 'quick' | 'normal' | 'deep';
  subQuestion?: string;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  /** ISO date when the provider reports one. */
  published?: string;
  source: string;
  provider: string;
  trust: TrustTier;
  score: number;
  /** Bibliographic metadata when the provider returns it. */
  doi?: string;
  pmid?: string;
  pmcid?: string;
  journal?: string;
  authors?: string[];
  /** What was retrieved: record metadata, an abstract, or full text. */
  accessType?: 'metadata' | 'abstract' | 'full_text';
  fullTextUrl?: string;
  publicationTypes?: string[];
}

export interface SourcedHit extends SearchHit {
  /** `r_N` handle the model and the UI can reference. */
  handle: string;
}

export interface Chunk {
  id: string;
  ordinal: number;
  charRange: [number, number];
  text: string;
}

export interface DocVersion {
  id: string;
  sourceId: string;
  url: string;
  finalUrl: string;
  domain: string;
  title: string;
  description: string;
  publishedAt?: string;
  fetchedAt: number;
  extractorVersion: string;
  contentType: string;
  http: { status: number; etag?: string; lastModified?: string };
  volatility: Volatility;
  trust: TrustTier;
  markdown: string;
  chunks: Chunk[];
  truncated: boolean;
  /** True when the text came from the JavaScript-rendering fallback. */
  rendered?: boolean;
}

export interface OpenWindow {
  doc: DocVersion;
  start: number;
  end: number;
  text: string;
  nextOffset: number | null;
  cached: boolean;
}

export interface FindMatch {
  docId: string;
  handle: string;
  url: string;
  chunkId: string;
  charRange: [number, number];
  text: string;
  score: number;
}

/** One step of a research run, emitted so the UI can stream progress. */
export type WebEvent =
  | { type: 'run.started'; runId: string; task: string }
  | { type: 'search.planned'; decision: string; queries: Array<{ query: string; reason: string }> }
  | { type: 'search.started'; queries: string[] }
  | { type: 'search.query.completed'; query: string; hits: number; providers: string[] }
  | { type: 'search.results.received'; query: string; hits: number; accepted: number; rejected: number }
  | { type: 'search.finished'; queries: string[]; hits: number; warnings: string[] }
  | { type: 'source.opened'; url: string; title: string; cached: boolean }
  | { type: 'source.extracted'; url: string; title: string; chars: number; chunks: number }
  | { type: 'open.finished'; url: string; title: string; cached: boolean }
  | { type: 'doc.stored'; docId: string; url: string; chunks: number }
  | { type: 'cache.hit'; url: string; docId: string; start: number; end: number }
  | { type: 'source.blocked'; url: string; classification: string; message: string }
  | { type: 'source.recovered'; from: string; to: string; title: string }
  | { type: 'run.finished'; runId: string; claims: number; unresolved: number }
  | { type: 'warning'; message: string };

export interface WebToolOutcome {
  output: string;
  isError: boolean;
  /**
   * Present on research tools. `partial` means evidence exists but the run did
   * not meet its own completion criteria; `failed` means it established
   * nothing and the model must not present it as an answer.
   */
  status?: 'ok' | 'partial' | 'failed';
  /** Structured citations for the message UI. */
  searchResults?: Array<{
    title: string;
    url: string;
    snippet: string;
    source: string;
    fetchedAt: number;
  }>;
  /** Set by research tools so the UI can attach the live run and its report. */
  research?: {
    runId: string;
    projectId: string;
    profile: 'normal' | 'deep';
    stage: string;
    complete?: boolean;
    gaps?: string[];
    objective?: string;
    summary?: string;
    findings?: Array<{
      claimId: string;
      statement: string;
      status: string;
      sources: Array<{ title: string; url: string; domain: string }>;
    }>;
    contradictions?: string[];
    unresolved?: string[];
    sources?: Array<{
      title: string;
      url: string;
      domain: string;
      category?: string;
      independence?: string;
      publishedAt?: string;
    }>;
    metrics?: {
      searches: number;
      sourcesOpened: number;
      investigations: number;
      claims: number;
      /** Independently verified on metricsVersion 2 dossiers; a legacy aggregate otherwise. */
      verifiedClaims: number;
      metricsVersion?: 2;
      supportedClaims?: number;
      independentlyVerifiedClaims?: number;
      contestedClaims?: number;
      unresolvedClaims?: number;
      refutedClaims?: number;
      staleClaims?: number;
      independentOrigins: number;
      contradictions: number;
      seconds: number;
    };
  };
}
