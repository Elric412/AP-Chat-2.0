/**
 * Web grounding engine.
 *
 * One run-scoped object owns the budget, the evidence store and the provenance
 * set. Every tool call goes through it, so caps and citations cannot be
 * bypassed by a prompt or a page. Nothing here emits instructions into a
 * system role: web text is returned as tagged, untrusted data.
 */

import type {
  BudgetCaps,
  DocVersion,
  FindMatch,
  OpenWindow,
  SearchContext,
  SearchHit,
  SourcedHit,
  WebError,
  WebErrorCode,
  WebEvent,
} from './types';
import { classifySourceFailure, describeSourceFailure, isAggregatorWrapperUrl } from './source-failure';
import { BudgetLedger } from './budget';
import { EvidenceStore, terms } from './store';
import { SearchRouter, interleave, rankHits, type Freshness } from './backends';
import { filterHitsForRelevance } from './search-policy';
import { fetchPage, ttlFor, type FetchOutcome, type FetchRequest, type RawPage } from './fetcher';
import { createUnifiedSearchRouter, smartFetchPage, type UnifiedRouterContext } from './federated';
import { EXTRACTOR_VERSION, chunkMarkdown, extractFromHtml, extractFromText, stableHash, summarizeMarkdown } from './extract';
import { createReaderBackend, looksLikeJavaScriptShell, type RenderBackend } from './render';
import {
  ProvenanceRegistry,
  checkUrlSafety,
  domainOf,
  extractLinks,
  extractUserUrls,
  normalizeUrl,
  trustTierFor,
  volatilityFor,
} from './url-policy';
import {
  buildResearchPlan,
  applyPlanEdit,
  collectClaims,
  corroborateClaims,
  auditClaim,
  splitIntoGroups,
  compileResearch,
  renderDeepReport,
  makeRunId,
  MemoryResearchStore,
  transitionResearchStatus,
  type DeepClaim,
  type DeepSource,
  type PlanQuestion,
  type ResearchCheckpoint,
  type ResearchCheckpointStore,
  type ResearchPlan,
  type ResearchStatus,
} from './deep-research';

export interface WebEngineDeps {
  router?: SearchRouter;
  fetchPage?: (request: FetchRequest) => Promise<FetchOutcome>;
  /** `null` disables the JavaScript-rendering fallback entirely. */
  render?: RenderBackend | null;
  researchStore?: ResearchCheckpointStore;
  now?: () => number;
}

/** A render is a third-party round trip; a run may do at most this many. */
const MAX_RENDERS_PER_RUN = 3;

/**
 * Aggregator links whose host robots.txt always refuses. They can only be
 * resolved by searching for the publisher article, never by fetching the
 * wrapper itself.
 */
function isResolvableOnlyBySearch(url: string): boolean {
  if (!isAggregatorWrapperUrl(url)) return false;
  const host = domainOf(url);
  return host === 'news.google.com' || host === 'news.google.co.uk';
}

export interface WebEngineOptions {
  conversationId?: string;
  caps?: Partial<BudgetCaps>;
  deps?: WebEngineDeps;
  emit?: (event: WebEvent) => void;
  searchContext?: UnifiedRouterContext;
  /**
   * Conversation-wide provenance. The research engine and the chat engine are
   * separate instances, yet both surface URLs the other may open, so they must
   * share one registry instead of each keeping a private set.
   */
  provenance?: ProvenanceRegistry;
}

export interface SearchInput {
  queries: string[];
  /** The user's objective; when set, hits are filtered for relevance to it. */
  objective?: string;
  /** Typed parent research context that survives query planning. */
  context?: SearchContext;
  freshness?: Freshness;
  domains?: { allow?: string[]; deny?: string[] };
  maxResults?: number;
}

export interface SearchQueryStats {
  query: string;
  /** Raw hits this query returned before cross-query deduplication. */
  hits: number;
}

export interface SearchValue {
  query: string;
  hits: SourcedHit[];
  providers: string[];
  warnings: string[];
  /** Per-query outcome, so "no results" can name the query that found nothing. */
  queryStats: SearchQueryStats[];
}

export interface OpenInput {
  handle?: string;
  url?: string;
  offset?: number;
  limit?: number;
}

export interface FindInput {
  pattern: string;
  doc?: string;
  maxResults?: number;
}

export interface ResearchInput {
  task: string;
  maxQueries?: number;
  maxOpen?: number;
}

export interface ResearchClaim {
  text: string;
  url: string;
  domain: string;
  title: string;
  handle: string;
  chunkId: string;
  question: string;
  corroboratedBy: string[];
  score: number;
}

export interface ResearchValue {
  runId: string;
  task: string;
  questions: string[];
  claims: ResearchClaim[];
  unresolved: string[];
  sources: Array<{ title: string; url: string; domain: string; trust: string; handle: string }>;
  warnings: string[];
  seconds: number;
}

export interface DeepResearchInput {
  task: string;
  runId?: string;
  questions?: readonly string[];
  maxWorkers?: number;
  steer?: string;
}

export interface DeepResearchValue {
  runId: string;
  status: ResearchStatus;
  plan: ResearchPlan;
  workers: number;
  claims: DeepClaim[];
  supported: number;
  unverified: number;
  unresolved: PlanQuestion[];
  report: string;
  sources: DeepSource[];
}

export type WebOutcome<T> =
  | { ok: true; value: T; warnings: string[] }
  | { ok: false; error: WebError; warnings: string[] };

function failure(code: WebErrorCode, message: string, warnings: string[] = []): { ok: false; error: WebError; warnings: string[] } {
  return { ok: false, error: { code, message, failureKind: classifySourceFailure(code, message) }, warnings };
}

function randomId(): string {
  const cryptoApi = typeof globalThis !== 'undefined' ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function sentenceSplit(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'“”])/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 40 && sentence.length <= 340);
}

function claimKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 14).join(' ');
}

/**
 * Deterministic sub-question derivation. This is not pretending to be an LLM
 * planner: it splits an explicit compound task and falls back to the task
 * itself, which is honest, free, and testable.
 */
export function deriveQuestions(task: string): string[] {
  const cleaned = task.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const parts = cleaned
    .split(/\s+(?:and|versus|vs\.?|plus)\s+|;\s*|\n+/i)
    .map((part) => part.replace(/^(?:research|investigate|find out|explain|compare)\s+/i, '').trim())
    .filter((part) => part.length >= 4);
  const unique: string[] = [];
  for (const part of [cleaned, ...parts]) {
    const key = part.toLowerCase();
    if (!unique.some((existing) => existing.toLowerCase() === key)) unique.push(part.slice(0, 200));
  }
  return unique.slice(0, 4);
}

export class WebEngine {
  readonly conversationId: string;
  /** Caps are fixed for the engine's lifetime; the ledger is per turn. */
  private readonly caps: Partial<BudgetCaps>;
  private currentBudget: BudgetLedger;
  /** The budget for the current turn. */
  get budget(): BudgetLedger {
    return this.currentBudget;
  }
  readonly store = new EvidenceStore();
  readonly provenance: ProvenanceRegistry;
  readonly researchStore: ResearchCheckpointStore;
  private readonly router: SearchRouter;
  private readonly searchContext: UnifiedRouterContext;
  private readonly fetchImpl: (request: FetchRequest) => Promise<FetchOutcome>;
  private emitEvent: (event: WebEvent) => void;
  private readonly renderBackend: RenderBackend | null;
  /** Parallel workers often want the same page; share one fetch. */
  private readonly inflightOpens = new Map<string, Promise<WebOutcome<OpenWindow>>>();
  private rendersUsed = 0;
  /** Search-hit metadata kept so a blocked aggregator link can be resolved. */
  private readonly hitByUrl = new Map<string, SearchHit>();
  private readonly windowReads = new Map<string, number>();
  private readonly identicalWindowReads = new Map<string, number>();
  /** Bounded local pagination: a page cannot be windowed without limit. */
  private static readonly MAX_WINDOWS_PER_DOC = 24;
  private static readonly MAX_IDENTICAL_WINDOW_READS = 3;
  /** Each recovery search opens one replacement, never a deeper chain. */
  private static readonly MAX_RECOVERY_OPENS = 2;

  constructor(options: WebEngineOptions = {}) {
    this.conversationId = options.conversationId ?? 'web';
    this.caps = options.caps ?? {};
    this.currentBudget = new BudgetLedger(this.caps);
    this.provenance = options.provenance ?? new ProvenanceRegistry();
    this.searchContext = { ...(options.searchContext ?? {}) };
    this.router = options.deps?.router ?? createUnifiedSearchRouter(this.searchContext);
    this.fetchImpl = options.deps?.fetchPage ?? smartFetchPage;
    this.renderBackend = options.deps?.render === undefined ? createReaderBackend() : options.deps.render;
    this.researchStore = options.deps?.researchStore ?? new MemoryResearchStore();
    this.emitEvent = options.emit ?? (() => {});
  }

  /** Forward real search/source lifecycle events to a live run stream. */
  setEventListener(listener: (event: WebEvent) => void): void {
    this.emitEvent = listener;
  }

  /** Update user/credential search context on an active conversation engine. */
  setSearchContext(context: UnifiedRouterContext): void {
    if (context.userId !== undefined) this.searchContext.userId = context.userId;
    if (context.credentials !== undefined) {
      this.searchContext.credentials = {
        ...(this.searchContext.credentials ?? {}),
        ...context.credentials,
      };
    }
  }

  /**
   * Start a new turn with a fresh budget and wall clock.
   *
   * The engine is conversation-scoped so handles keep resolving, but caps are
   * per turn: a ledger that started when the first message was sent exhausted
   * its 120-second window once and every later search in the chat failed.
   * Evidence already stored survives, so an earlier page remains citable.
   */
  beginTurn(): void {
    this.currentBudget = new BudgetLedger(this.caps);
    this.rendersUsed = 0;
    this.windowReads.clear();
    this.identicalWindowReads.clear();
  }

  private emit(event: WebEvent): void {
    try {
      this.emitEvent(event);
    } catch {
      // A UI listener must never be able to fail a grounded run.
    }
  }

  /** URLs the user typed are always openable; everything else must be seen. */
  registerUserText(text: string): void {
    this.provenance.addAll(extractUserUrls(text), 'user');
  }

  private budgetWarning(): string[] {
    const remaining = this.budget.snapshot().remaining;
    const warnings: string[] = [];
    if (remaining.opens === 0) warnings.push('The network page-open budget for this run is exhausted; cached pages can still be re-read.');
    if (remaining.searches === 0) warnings.push('The network search budget for this run is exhausted.');
    if (remaining.cachedReads === 0) warnings.push('The local cache read budget for this run is exhausted.');
    if (remaining.toolCalls === 0) warnings.push('The tool invocation budget for this run is exhausted.');
    return warnings;
  }

  async search(input: SearchInput, signal?: AbortSignal): Promise<WebOutcome<SearchValue>> {
    const normalized = input.queries.map((query) => query.replace(/\s+/g, ' ').trim());
    const usable = normalized.filter((query) => query.length >= 2 && query.length <= 400);
    const queries = [...new Set(usable)].slice(0, 4);
    if (queries.length === 0) {
      return failure('invalid_request', 'Provide at least one query of 2–400 characters.');
    }
    const skipped = normalized.length - usable.length;
    const merged = usable.length - new Set(usable).size;
    const overflow = new Set(usable).size - queries.length;

    const charge = this.budget.charge('search', queries.length);
    if (!charge.ok) return failure('budget_exhausted', charge.reason ?? 'Budget exhausted.');

    this.emit({
      type: 'search.planned',
      decision: input.objective ? 'web-search' : 'direct',
      queries: queries.map((query) => ({ query, reason: input.objective ? `Answer the objective: ${input.objective.slice(0, 120)}` : 'Requested query' })),
    });
    this.emit({ type: 'search.started', queries });
    const warnings: string[] = [];
    if (skipped > 0) warnings.push(`${skipped} query${skipped === 1 ? ' was' : 's were'} ignored for being shorter than 2 or longer than 400 characters.`);
    if (merged > 0) warnings.push(`${merged} duplicate quer${merged === 1 ? 'y was' : 'ies were'} merged.`);
    if (overflow > 0) warnings.push(`${overflow} extra quer${overflow === 1 ? 'y was' : 'ies were'} not run; at most 4 are searched per call.`);
    const providers: string[] = [];
    const answered = new Set<string>();
    let primaryAnswered = false;
    const perQuery: SearchHit[][] = [];

    for (let index = 0; index < queries.length; index += 2) {
      if (signal?.aborted) break;
      const batch = queries.slice(index, index + 2);
      const results = await Promise.all(batch.map(async (query) => {
        const routerResult = await this.router.search({
          query,
          limit: clampInt(input.maxResults, 6, 1, 10),
          ...(input.context ? { context: input.context } : {}),
          ...(input.freshness ? { freshness: input.freshness } : {}),
          ...(input.domains ? { domains: input.domains } : {}),
        }, signal);
        warnings.push(...routerResult.warnings.map((warning) => `${query}: ${warning}`));
        providers.push(...routerResult.providers);
        for (const backend of routerResult.answered) {
          answered.add(backend);
          if (backend !== 'wikipedia') primaryAnswered = true;
        }
        const ranked = rankHits(routerResult.hits, query, {
          ...(input.context ? { context: input.context } : {}),
          ...(input.freshness ? { freshness: input.freshness } : {}),
          ...(input.domains ? { domains: input.domains } : {}),
        });
        if (!input.objective) return ranked;
        // Relevance is judged against the objective, not only provider rank.
        const filtered = filterHitsForRelevance(ranked, query, input.objective);
        this.emit({
          type: 'search.results.received',
          query,
          hits: ranked.length,
          accepted: filtered.kept.length,
          rejected: filtered.rejected.length,
        });
        if (filtered.rejected.length > 0) {
          warnings.push(`${query}: ${filtered.rejected.length} result${filtered.rejected.length === 1 ? ' was' : 's were'} dropped as irrelevant to the objective.`);
        }
        return filtered.kept;
      }));
      perQuery.push(...results);
      for (let i = 0; i < batch.length; i += 1) {
        this.emit({
          type: 'search.query.completed',
          query: batch[i] ?? '',
          hits: results[i]?.length ?? 0,
          providers: [...new Set(providers)],
        });
      }
    }

    if (signal?.aborted) {
      return failure('timeout', 'The search was cancelled before it finished.', [...new Set(warnings)]);
    }

    // No backend answered: this is an outage or a configuration error, not an
    // empty web. Returning success here made research report "0% coverage" and
    // discard the actual cause.
    if (answered.size === 0) {
      const uniqueWarnings = [...new Set(warnings)];
      return failure(
        'transport_unavailable',
        uniqueWarnings.join(' ') || 'No search backend answered.',
        uniqueWarnings,
      );
    }
    if (!primaryAnswered && answered.has('wikipedia')) {
      warnings.push('Wikipedia fallback used because no web-search provider answered.');
    }

    const totalLimit = Math.min(12, clampInt(input.maxResults, 6, 1, 10) * Math.max(1, queries.length));
    const seen = new Set<string>();
    const hits: SourcedHit[] = [];
    for (const hit of interleave(perQuery)) {
      const normalized = normalizeUrl(hit.url);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      if (!checkUrlSafety(normalized).ok) continue;
      const sourced = this.store.addHit(hit);
      if (sourced) {
        this.provenance.add(sourced.url, 'search');
        this.rememberHit(sourced);
        hits.push(sourced);
      }
      if (hits.length >= totalLimit) break;
    }

    this.emit({
      type: 'search.finished',
      queries,
      hits: hits.length,
      warnings: [...new Set(warnings)],
    });

    return {
      ok: true,
      value: {
        query: queries.join(' · '),
        hits,
        providers: [...new Set(providers)],
        warnings: [...new Set([...warnings, ...this.budgetWarning()])],
        queryStats: perQuery.map((hitsForQuery, index) => ({
          query: queries[index] ?? '',
          hits: hitsForQuery.length,
        })),
      },
      warnings: [...new Set(warnings)],
    };
  }

  private async pageToDoc(page: RawPage): Promise<DocVersion> {
    const url = page.finalUrl;
    const extracted = page.contentType.toLowerCase().includes('text/html') || /^\s*<(!doctype|html)/i.test(page.body)
      ? extractFromHtml(page.body, url)
      : extractFromText(page.body, url);
    const publishedAt = extracted.publishedAt;
    const volatility = volatilityFor(url, publishedAt);
    const baseHash = extracted.hash;
    let id = baseHash;
    const collision = this.store.getDoc(id);
    if (collision && normalizeUrl(collision.finalUrl) !== normalizeUrl(url)) {
      id = `${baseHash}-${stableHash(normalizeUrl(url) ?? url).slice(0, 6)}`;
    }
    return {
      id,
      sourceId: this.store.nextSourceId(),
      url: normalizeUrl(url) ?? url,
      finalUrl: url,
      domain: domainOf(url),
      title: extracted.title,
      description: extracted.description,
      ...(publishedAt ? { publishedAt } : {}),
      fetchedAt: Date.now(),
      extractorVersion: EXTRACTOR_VERSION,
      contentType: page.contentType,
      http: {
        status: page.status,
        ...(page.etag ? { etag: page.etag } : {}),
        ...(page.lastModified ? { lastModified: page.lastModified } : {}),
      },
      volatility,
      trust: trustTierFor(url),
      markdown: extracted.markdown,
      chunks: extracted.chunks,
      truncated: extracted.truncated || page.truncated,
    };
  }

  private windowFor(doc: DocVersion, offset: unknown, limit: unknown, cached: boolean): OpenWindow {
    const window = this.store.openWindow(
      doc,
      clampInt(offset, 0, 0, Math.max(0, doc.markdown.length)),
      clampInt(limit, 4_000, 200, 8_000),
    );
    return { ...window, cached };
  }

  private rememberHit(hit: SearchHit): void {
    if (this.hitByUrl.size >= 500 && !this.hitByUrl.has(hit.url)) {
      const oldest = this.hitByUrl.keys().next();
      if (!oldest.done) this.hitByUrl.delete(oldest.value);
    }
    this.hitByUrl.set(hit.url, hit);
  }

  /**
   * Read a window from an already-stored document. This is local work: it is
   * bounded by the local-read, local-work and pagination limits, and never by
   * the network search or page-open allowances.
   */
  private cachedWindow(doc: DocVersion, input: OpenInput): WebOutcome<OpenWindow> {
    const offset = clampInt(input.offset, 0, 0, Math.max(0, doc.markdown.length));
    const limit = clampInt(input.limit, 4_000, 200, 8_000);
    const docReads = (this.windowReads.get(doc.id) ?? 0) + 1;
    if (docReads > WebEngine.MAX_WINDOWS_PER_DOC) {
      return failure(
        'budget_exhausted',
        `Local cache read limit reached for this document (${WebEngine.MAX_WINDOWS_PER_DOC} windows). Use web_find to locate a passage instead of paging the same page.`,
      );
    }
    const identicalKey = `${doc.id}:${offset}:${limit}`;
    const identical = (this.identicalWindowReads.get(identicalKey) ?? 0) + 1;
    if (identical > WebEngine.MAX_IDENTICAL_WINDOW_READS) {
      return failure(
        'budget_exhausted',
        `Repeated identical cached window read limit reached (${WebEngine.MAX_IDENTICAL_WINDOW_READS}). Use the text already returned, or call web_find for a different passage.`,
      );
    }
    const charge = this.budget.charge('cachedRead');
    if (!charge.ok) return failure('budget_exhausted', charge.reason ?? 'Local cache read budget exhausted.');
    this.windowReads.set(doc.id, docReads);
    this.identicalWindowReads.set(identicalKey, identical);
    this.provenance.add(doc.finalUrl, 'document');
    this.emit({ type: 'cache.hit', url: doc.finalUrl, docId: doc.id, start: offset, end: Math.min(doc.markdown.length, offset + limit) });
    this.emit({ type: 'source.opened', url: doc.finalUrl, title: doc.title, cached: true });
    return { ok: true, value: this.windowFor(doc, input.offset, input.limit, true), warnings: this.budgetWarning() };
  }

  async open(input: OpenInput, signal?: AbortSignal): Promise<WebOutcome<OpenWindow>> {
    let url: string | null = null;
    if (input.handle) {
      const resolved = this.store.resolveHandle(input.handle);
      if (!resolved) return failure('not_found', `Unknown result handle "${input.handle}". Run web_search first or pass a URL.`);
      url = resolved.url;
    }
    if (!url && input.url) url = normalizeUrl(input.url);
    if (!url) return failure('invalid_request', 'Pass a result `handle` or an absolute URL.');

    const pending = this.inflightOpens.get(url);
    if (pending) return pending;

    const work = this.fetchAndStore(url, input, signal);
    this.inflightOpens.set(url, work);
    try {
      return await work;
    } finally {
      this.inflightOpens.delete(url);
    }
  }

  private async fetchAndStore(url: string, input: OpenInput, signal?: AbortSignal): Promise<WebOutcome<OpenWindow>> {
    const safety = checkUrlSafety(url);
    if (!safety.ok) return failure('blocked_by_policy', safety.reason ?? 'URL refused by network policy.');

    // Cached documents are local reads: check the cache before charging the
    // network page-open budget, and never consume it for a cached window.
    const cachedDoc = this.store.getDocByUrl(url);
    if (cachedDoc && Date.now() - cachedDoc.fetchedAt < ttlFor(cachedDoc.volatility)) {
      return this.cachedWindow(cachedDoc, input);
    }

    if (!this.provenance.has(url)) {
      return failure(
        'blocked_by_policy',
        `URL provenance check failed: ${url} did not come from the user's message, a search result, or a previously opened page. Search for it first, or ask the user for the link.`,
      );
    }

    // Google News RSS links are opaque wrappers that robots.txt forbids, so a
    // direct fetch can never succeed. Resolve the publisher article first
    // instead of spending page-open budget on a guaranteed refusal.
    if (isResolvableOnlyBySearch(url)) {
      this.emit({
        type: 'source.blocked',
        url,
        classification: 'robots_exclusion',
        message: `robots.txt disallows ${new URL(url).pathname} on ${domainOf(url)}; this link wraps a publisher article.`,
      });
      const recovered = await this.recoverAggregator(url, 'robots_exclusion', input, signal);
      if (recovered) return recovered;
      return failure(
        'blocked_by_policy',
        `This link is an aggregator wrapper (${domainOf(url)}), not the publisher page, and no accessible publisher article was found for it. Use web_search for the publisher's article, or pass the publisher's direct URL instead of this wrapper link.`,
        [...this.budgetWarning(), 'Source failure classified as: robots.txt exclusion.'],
      );
    }

    const charge = this.budget.charge('open');
    if (!charge.ok) return failure('budget_exhausted', charge.reason ?? 'Budget exhausted.');

    const outcome = await this.fetchImpl({ url, acceptMarkdown: true, ...(signal ? { signal } : {}) });
    if (!outcome.ok) {
      // A direct fetch can fail for reasons the reader transport can fix: a
      // cross-origin block, or a page that only exists after JavaScript runs.
      // Try exactly one alternative transport, and only after URL policy has
      // already passed above.
      const viaReader = await this.readViaTransport(url, outcome.code, input, signal);
      if (viaReader) return viaReader;
      const failureKind = classifySourceFailure(outcome.code, outcome.message, outcome.status);
      this.emit({ type: 'source.blocked', url, classification: failureKind, message: outcome.message });
      if (isAggregatorWrapperUrl(url)) {
        const recovered = await this.recoverAggregator(url, failureKind, input, signal);
        if (recovered) return recovered;
        return failure(
          outcome.code,
          `${outcome.message} This link is an aggregator wrapper (${describeSourceFailure(failureKind)}), not the publisher page; no accessible publisher article was found for it.`,
          [...this.budgetWarning(), `Source failure classified as: ${describeSourceFailure(failureKind)}.`],
        );
      }
      const classified = failure(outcome.code, outcome.message, this.budgetWarning());
      classified.error.failureKind = failureKind;
      return classified;
    }

    const localWork = this.budget.recordLocalWork(1);
    if (!localWork.ok) return failure('budget_exhausted', localWork.reason ?? 'Local processing budget exhausted.');
    const bytes = this.budget.recordBytes(outcome.page.bytes);
    if (!bytes.ok) return failure('budget_exhausted', bytes.reason ?? 'Download budget exhausted.');

    let doc = await this.pageToDoc(outcome.page);
    const warnings = this.budgetWarning();
    if (outcome.page.warning) warnings.push(outcome.page.warning);
    if (outcome.page.truncated) warnings.push('The page exceeded the download cap; only the beginning was stored.');

    // A client-rendered page can extract to almost nothing. Try the reader once;
    // the text is still attributable to the same URL and is labelled as rendered.
    const rendered = await this.renderIfNeeded(doc, outcome.page, signal);
    if (rendered) {
      doc = rendered.doc;
      warnings.push(rendered.warning);
    }

    this.store.putDoc(doc);
    this.provenance.add(doc.finalUrl, 'document');
    this.provenance.addAll(extractLinks(doc.markdown), 'document');

    this.emit({ type: 'doc.stored', docId: doc.id, url: doc.finalUrl, chunks: doc.chunks.length });
    this.emit({ type: 'source.extracted', url: doc.finalUrl, title: doc.title, chars: doc.markdown.length, chunks: doc.chunks.length });
    this.emit({ type: 'open.finished', url: doc.finalUrl, title: doc.title, cached: false });

    if (doc.truncated) warnings.push('The extracted text exceeded the per-document cap; the tail was dropped.');

    return { ok: true, value: this.windowFor(doc, input.offset, input.limit, false), warnings };
  }

  /**
   * Recover a blocked aggregator wrapper without bypassing access controls:
   * search for the article by its discovered title, then open only legitimate,
   * policy-checked publisher URLs. Robots and SSRF refusals are never retried
   * through another route; one bounded search and at most two attempts run.
   */
  private async recoverAggregator(
    url: string,
    failureKind: ReturnType<typeof classifySourceFailure>,
    input: OpenInput,
    signal?: AbortSignal,
  ): Promise<WebOutcome<OpenWindow> | null> {
    if (signal?.aborted) return null;
    const original = this.hitByUrl.get(url);
    if (!original) return null;
    if (this.budget.snapshot().remaining.searches <= 0) {
      this.emit({ type: 'warning', message: `Blocked aggregator link ${domainOf(url)} could not be resolved: network search budget exhausted.` });
      return null;
    }
    const title = original.title.replace(/\s+[-|–—]\s+[^-|–—]{2,40}$/, '').trim();
    if (!title) return null;
    const sourceName = original.source && original.source !== domainOf(url) ? original.source : '';
    const query = `${title}${sourceName ? ` ${sourceName}` : ''}`.slice(0, 240);
    this.emit({
      type: 'warning',
      message: `Aggregator link ${domainOf(url)} failed (${describeSourceFailure(failureKind)}); searching for the publisher article "${title.slice(0, 80)}".`,
    });
    const searchCharge = this.budget.charge('search');
    if (!searchCharge.ok) return null;
    let results: SearchHit[] = [];
    try {
      const routed = await this.router.search({ query, limit: 5 }, signal);
      results = routed.hits;
    } catch {
      return null;
    }
    const titleTokens = [...new Set(terms(title).filter((term) => term.length >= 3))];
    const candidates = results
      .map((hit) => ({ hit, normalized: normalizeUrl(hit.url) }))
      .filter((entry): entry is { hit: SearchHit; normalized: string } => {
        if (!entry.normalized || entry.normalized === url) return false;
        if (isAggregatorWrapperUrl(entry.normalized)) return false;
        if (!checkUrlSafety(entry.normalized).ok) return false;
        const haystack = `${entry.hit.title} ${entry.hit.snippet}`.toLowerCase();
        const overlaps = titleTokens.filter((token) => haystack.includes(token)).length;
        return titleTokens.length === 0 || overlaps >= Math.max(1, Math.ceil(titleTokens.length * 0.4));
      })
      .slice(0, WebEngine.MAX_RECOVERY_OPENS);
    for (const { hit, normalized } of candidates) {
      if (signal?.aborted) break;
      if (this.budget.snapshot().remaining.opens <= 0) break;
      this.provenance.add(normalized, 'search');
      this.rememberHit({ ...hit, url: normalized });
      const opened = await this.fetchAndStore(normalized, input, signal);
      if (opened.ok) {
        this.emit({ type: 'source.recovered', from: url, to: opened.value.doc.finalUrl, title: opened.value.doc.title });
        return {
          ok: true,
          value: opened.value,
          warnings: [
            `Aggregator link was blocked (${describeSourceFailure(failureKind)}); opened the publisher article instead: ${opened.value.doc.finalUrl}`,
            ...opened.warnings,
          ],
        };
      }
    }
    return null;
  }

  /**
   * Second transport for a direct fetch that could not read the page.
   *
   * The reader sees the URL, so this runs only for a URL that already passed
   * `checkUrlSafety` and the provenance check, is capped by the same render
   * budget, and labels the document as rendered.
   */
  private async readViaTransport(
    url: string,
    code: WebErrorCode,
    input: OpenInput,
    signal?: AbortSignal,
  ): Promise<WebOutcome<OpenWindow> | null> {
    if (!this.renderBackend || this.rendersUsed >= MAX_RENDERS_PER_RUN) return null;
    if (code !== 'cors_blocked' && code !== 'js_required') return null;
    if (!checkUrlSafety(url).ok) return null;

    this.rendersUsed += 1;
    this.emit({ type: 'warning', message: `Direct fetch failed (${code}); trying the reader transport.` });
    let rendered;
    try {
      rendered = await this.renderBackend.render(url, signal);
    } catch {
      return null;
    }
    if (!rendered || !rendered.markdown.trim()) return null;

    const markdown = rendered.markdown.slice(0, 200_000);
    const budget = this.budget.recordBytes(markdown.length);
    if (!budget.ok) return null;

    const finalUrl = rendered.finalUrl || url;
    if (!checkUrlSafety(finalUrl).ok) return null;

    const page: RawPage = {
      url,
      finalUrl,
      status: 200,
      contentType: 'text/markdown (rendered)',
      body: markdown,
      bytes: markdown.length,
      truncated: false,
      markdownNegotiated: false,
    };
    const doc = { ...(await this.pageToDoc(page)), rendered: true };

    this.store.putDoc(doc);
    this.provenance.add(doc.finalUrl, 'document');
    this.provenance.addAll(extractLinks(doc.markdown), 'document');
    this.emit({ type: 'doc.stored', docId: doc.id, url: doc.finalUrl, chunks: doc.chunks.length });
    this.emit({ type: 'open.finished', url: doc.finalUrl, title: doc.title, cached: false });

    return {
      ok: true,
      value: this.windowFor(doc, input.offset, input.limit, false),
      warnings: [...this.budgetWarning(), rendered.warning, `Read via ${rendered.via} after a direct fetch failed (${code}).`],
    };
  }

  private async renderIfNeeded(
    doc: DocVersion,
    page: RawPage,
    signal?: AbortSignal,
  ): Promise<{ doc: DocVersion; warning: string } | null> {
    if (!this.renderBackend || this.rendersUsed >= MAX_RENDERS_PER_RUN) return null;
    if (!/html/i.test(page.contentType)) return null;
    if (!looksLikeJavaScriptShell(page.body, doc.markdown)) return null;

    this.rendersUsed += 1;
    const rendered = await this.renderBackend.render(doc.finalUrl, signal);
    if (!rendered || rendered.markdown.length <= doc.markdown.length) return null;

    const markdown = rendered.markdown.slice(0, 200_000);
    this.budget.recordBytes(markdown.length);
    return {
      doc: {
        ...doc,
        id: `${stableHash(`${EXTRACTOR_VERSION}\nrendered\n${markdown}`)}-${stableHash(doc.finalUrl).slice(0, 6)}`,
        title: rendered.title ?? doc.title,
        markdown,
        chunks: chunkMarkdown(markdown),
        contentType: `${doc.contentType} (rendered)`,
        rendered: true,
      },
      warning: rendered.warning,
    };
  }

  find(input: FindInput): WebOutcome<FindMatch[]> {
    const pattern = (input.pattern ?? '').trim();
    if (!pattern) return failure('invalid_request', '`pattern` must be a non-empty string.');
    const charge = this.budget.charge('toolCall');
    if (!charge.ok) return failure('budget_exhausted', charge.reason ?? 'Budget exhausted.');
    const local = this.budget.recordLocalWork(1);
    if (!local.ok) return failure('budget_exhausted', local.reason ?? 'Local processing budget exhausted.');
    const matches = this.store.find(pattern, {
      ...(input.doc ? { doc: input.doc } : {}),
      maxResults: clampInt(input.maxResults, 6, 1, 20),
    });
    return { ok: true, value: matches, warnings: this.budgetWarning() };
  }

  /**
   * Bounded, deterministic research: fan out sub-questions, open the best
   * pages, then quote the passages that answer each sub-question. Every claim
   * is an extract, so its citation provably supports it; anything not found is
   * reported as unresolved instead of invented.
   */
  async research(input: ResearchInput, signal?: AbortSignal): Promise<WebOutcome<ResearchValue>> {
    const task = (input.task ?? '').trim();
    if (!task) return failure('invalid_request', '`task` must be a non-empty description of what to research.');
    const runId = randomId();
    const startedAt = Date.now();
    const questions = deriveQuestions(task).slice(0, clampInt(input.maxQueries, 4, 1, 4));
    const warnings: string[] = [];

    this.emit({ type: 'run.started', runId, task });

    const searchOutcome = await this.search({
      queries: questions,
      maxResults: 5,
    }, signal);
    if (!searchOutcome.ok) return searchOutcome;
    warnings.push(...searchOutcome.value.warnings);
    const hits = searchOutcome.value.hits;

    const maxOpen = clampInt(input.maxOpen, 5, 1, 8);
    const opened: DocVersion[] = [];
    for (const hit of hits) {
      if (opened.length >= maxOpen) break;
      if (this.budget.snapshot().remaining.opens <= 0) {
        warnings.push('Stopped opening pages at the run budget.');
        break;
      }
      const outcome = await this.open({ handle: hit.handle }, signal);
      if (outcome.ok) {
        opened.push(outcome.value.doc);
      } else {
        warnings.push(`Could not open ${domainOf(hit.url)}: ${outcome.error.code}.`);
      }
    }

    const claimsByQuestion = new Map<string, ResearchClaim[]>();
    const allClaims: ResearchClaim[] = [];
    const seenClaims = new Set<string>();

    for (const question of questions) {
      const candidates: ResearchClaim[] = [];
      for (const doc of opened) {
        const handle = this.store.handleForDoc(doc);
        for (const chunk of doc.chunks) {
          for (const sentence of sentenceSplit(chunk.text)) {
            const lower = sentence.toLowerCase();
            const matched = terms(question).filter((term) => lower.includes(term));
            if (matched.length === 0) continue;
            const key = claimKey(sentence);
            if (seenClaims.has(key)) continue;
            const score = matched.length / Math.max(1, terms(question).length) + (doc.trust === 'official' ? 0.6 : doc.trust === 'primary' ? 0.4 : 0);
            candidates.push({
              text: sentence,
              url: doc.finalUrl,
              domain: doc.domain,
              title: doc.title,
              handle,
              chunkId: chunk.id,
              question,
              corroboratedBy: [],
              score,
            });
          }
        }
      }

      const chosen = candidates.sort((a, b) => b.score - a.score).slice(0, 3);
      for (const claim of chosen) {
        if (allClaims.length >= 14) break;
        seenClaims.add(claimKey(claim.text));
        allClaims.push(claim);
      }
      claimsByQuestion.set(question, chosen);
    }

    // Corroboration counts independent domains, never links or copies.
    for (const claim of allClaims) {
      const claimTerms = new Set(terms(claim.text).slice(0, 18));
      const domains = new Set<string>();
      for (const other of allClaims) {
        if (other === claim) continue;
        const overlap = terms(other.text).filter((term) => claimTerms.has(term));
        if (overlap.length >= 2 && other.domain !== claim.domain) domains.add(other.domain);
      }
      claim.corroboratedBy = [...domains];
    }

    const unresolved = questions.filter((question) => (claimsByQuestion.get(question) ?? []).length === 0);
    const sources = [...new Map(opened.map((doc) => [doc.finalUrl, doc])).values()].map((doc) => ({
      title: doc.title,
      url: doc.finalUrl,
      domain: doc.domain,
      trust: doc.trust,
      handle: this.store.handleForDoc(doc),
    }));

    this.emit({ type: 'run.finished', runId, claims: allClaims.length, unresolved: unresolved.length });

    return {
      ok: true,
      value: {
        runId,
        task,
        questions,
        claims: allClaims,
        unresolved,
        sources,
        warnings: [...new Set(warnings)],
        seconds: Math.round((Date.now() - startedAt) / 100) / 10,
      },
      warnings: [...new Set(warnings)],
    };
  }

  async deepResearch(input: DeepResearchInput, signal?: AbortSignal): Promise<WebOutcome<DeepResearchValue>> {
    let checkpoint: ResearchCheckpoint | undefined;
    if (input.runId) {
      checkpoint = await this.researchStore.load(input.runId);
    }

    if (checkpoint) {
      if (input.steer && !checkpoint.steering.includes(input.steer)) {
        checkpoint.steering.push(input.steer);
      }
      if (input.questions && input.questions.length > 0) {
        const edited = applyPlanEdit(input.task || checkpoint.task, checkpoint.plan, input.questions);
        checkpoint.plan = edited.plan;
      }
      // Resuming a finished checkpoint is an explicit reopen; the status
      // machine decides whether that is allowed.
      transitionResearchStatus(checkpoint, 'running');
    } else {
      const runId = input.runId || makeRunId();
      const plan = buildResearchPlan(input.task, input.questions);
      checkpoint = {
        runId,
        task: input.task,
        plan,
        status: 'running',
        completedQuestionIds: [],
        claims: [],
        sources: [],
        warnings: [],
        steering: input.steer ? [input.steer] : [],
        workers: Math.max(1, Math.min(4, input.maxWorkers ?? 2)),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    }

    const completedSet = new Set(checkpoint.completedQuestionIds);
    const pendingQuestions = checkpoint.plan.questions.filter((q) => !completedSet.has(q.id));

    if (pendingQuestions.length > 0) {
      const groups = splitIntoGroups(pendingQuestions, checkpoint.workers);
      await Promise.all(
        groups.map(async (group) => {
          for (const question of group) {
            if (signal?.aborted) break;
            const queryText = checkpoint!.steering.length > 0
              ? `${question.question} ${checkpoint!.steering.join(' ')}`
              : question.question;

            const searchOutcome = await this.search({ queries: [queryText], maxResults: 5 }, signal);
            if (!searchOutcome.ok) {
              checkpoint!.warnings.push(`Search failed for ${question.question}: ${searchOutcome.error.message}`);
              continue;
            }

            const openedForQuestion: DocVersion[] = [];
            for (const hit of searchOutcome.value.hits) {
              if (openedForQuestion.length >= 2) break;
              if (this.budget.snapshot().remaining.opens <= 0) break;
              const openOutcome = await this.open({ handle: hit.handle, url: hit.url }, signal);
              if (openOutcome.ok) {
                openedForQuestion.push(openOutcome.value.doc);
                if (!checkpoint!.sources.some((s) => s.url === openOutcome.value.doc.finalUrl)) {
                  checkpoint!.sources.push({
                    url: openOutcome.value.doc.finalUrl,
                    title: openOutcome.value.doc.title,
                    domain: openOutcome.value.doc.domain,
                    trust: openOutcome.value.doc.trust,
                    handle: this.store.handleForDoc(openOutcome.value.doc),
                  });
                }
              } else {
                checkpoint!.warnings.push(`Could not open ${hit.url}: ${openOutcome.error.message}`);
              }
            }

            if (openedForQuestion.length > 0) {
              const extracted = collectClaims(
                question,
                openedForQuestion,
                (doc) => this.store.handleForDoc(doc),
                checkpoint!.claims.length,
              );
              checkpoint!.claims.push(...extracted);
              checkpoint!.completedQuestionIds.push(question.id);
              checkpoint!.updatedAt = Date.now();
              await this.researchStore.save(checkpoint!);
            }
          }
        }),
      );
    }

    corroborateClaims(checkpoint.claims);

    for (const claim of checkpoint.claims) {
      const doc = this.store.get(claim.handle);
      claim.audit = auditClaim(claim, doc);
    }

    // A checkpoint that cannot move to its next status keeps the status it had
    // rather than reporting a phase the run never reached.
    if (checkpoint.completedQuestionIds.length === checkpoint.plan.questions.length) {
      transitionResearchStatus(checkpoint, 'done');
    } else {
      transitionResearchStatus(checkpoint, 'paused');
    }

    checkpoint.updatedAt = Date.now();
    await this.researchStore.save(checkpoint);

    const compiled = compileResearch(checkpoint);
    const report = renderDeepReport(checkpoint);

    return {
      ok: true,
      value: {
        runId: checkpoint.runId,
        status: checkpoint.status,
        plan: checkpoint.plan,
        workers: checkpoint.workers,
        claims: compiled.claims,
        supported: compiled.supported,
        unverified: compiled.unverified,
        unresolved: compiled.unresolved,
        report,
        sources: checkpoint.sources,
      },
      warnings: [...new Set(checkpoint.warnings)],
    };
  }

}

/**
 * Session-scoped engines. Tool calls carry a conversation id, so a run's
 * handles keep resolving across turns without leaking between chats. The
 * budget belongs to the turn, not the session.
 */
const engines = new Map<string, WebEngine>();
const MAX_ENGINES = 12;
/**
 * Provenance is conversation-scoped rather than engine-scoped: a URL the
 * research engine discovered (or that an earlier turn surfaced in the
 * transcript) must stay openable by the chat engine, including after a reload
 * that replaced the in-memory engines.
 */
const provenances = new Map<string, ProvenanceRegistry>();
const MAX_PROVENANCE_SCOPES = 32;

export function getConversationProvenance(conversationId?: string | null): ProvenanceRegistry {
  const key = conversationId || 'web';
  const existing = provenances.get(key);
  if (existing) return existing;
  if (provenances.size >= MAX_PROVENANCE_SCOPES) {
    const oldest = provenances.keys().next();
    if (!oldest.done) provenances.delete(oldest.value);
  }
  const registry = new ProvenanceRegistry();
  provenances.set(key, registry);
  return registry;
}

/**
 * URLs already present in the conversation transcript (earlier search results
 * or opened pages) are legitimate provenance. The model still sees them after
 * a page reload, so they must be openable in the recreated engine too.
 */
export function seedWebProvenance(conversationId: string | null | undefined, text: string): number {
  if (!text) return 0;
  const registry = getConversationProvenance(conversationId);
  let added = 0;
  const pattern = /\b(?:https?:\/\/|www\.)[^\s<>"'`)\]]+/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    // Transcripts quote URLs inside markdown and JSON; strip sentence punctuation.
    const normalized = normalizeUrl(match[0].replace(/[.,;:!?]+$/, ''));
    if (normalized && registry.add(normalized, 'search')) added += 1;
    if (added >= 400) break;
  }
  return added;
}

export function getWebEngine(
  conversationId?: string | null,
  searchContext?: UnifiedRouterContext,
): WebEngine {
  const key = conversationId || 'web';
  const existing = engines.get(key);
  if (existing) {
    if (searchContext) existing.setSearchContext(searchContext);
    return existing;
  }
  if (engines.size >= MAX_ENGINES) {
    const oldest = engines.keys().next();
    if (!oldest.done) engines.delete(oldest.value);
  }
  const engine = new WebEngine({
    conversationId: key,
    provenance: getConversationProvenance(key),
    ...(searchContext ? { searchContext } : {}),
  });
  engines.set(key, engine);
  return engine;
}

export function beginWebTurn(conversationId?: string | null): WebEngine {
  const engine = getWebEngine(conversationId);
  engine.beginTurn();
  return engine;
}

export function registerUserUrls(conversationId: string | null | undefined, text: string): void {
  if (!text) return;
  getWebEngine(conversationId).registerUserText(text);
}

/** Test hook: drop every session engine and its in-memory evidence. */
export function resetWebEngines(): void {
  engines.clear();
  provenances.clear();
}

export { summarizeMarkdown };
