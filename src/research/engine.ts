/**
 * Unified research engine.
 *
 * Normal and Deep Research run through this one state machine. They share the
 * compiler, graphs, frontier, source ingestion, verification and reporting; the
 * profile only changes budgets, expansion and whether adversarial verification
 * is required.
 *
 * Design rules enforced here:
 *  - every fact in a report is a quoted, re-verified passage;
 *  - a model never schedules work and never owns state;
 *  - every investigation is bounded, cancellable and independently checkpointed;
 *  - a failed task preserves everything that succeeded.
 */

import { claimTerms, detectContradictions, extractAtomicClaims, isTimeSensitiveContract, sourceCategoryFor, assessSource, statusForClaim, verifyClaimAgainstPassage } from './evidence';
import { compileResearchContract, researchSubject, reviseContract } from './compiler';
import { looksScientificSubject } from '../web/research-intent';
import { trustAdjustment } from './trust';
import {
  publicationRecencyBoost,
  resolvePublicationMetadata,
  isAggregatorHost,
  extractArxivId,
} from './publication';
import {
  buildConfidenceBasis,
  buildEvidenceProfile,
  classifyEvidenceStrength,
  classifyEvidenceType,
  extractClaimLimitations,
} from './domain-evaluation';
import { isolateResearchEvidence, provenanceSummary } from './provenance';
import { EvidenceGraph, InvestigationGraph, newResearchId } from './graph';
import {
  prioritizeFrontier,
  questionSimilarity,
  type FrontierContext,
  type FrontierWeights,
  type FrontierScore,
} from './frontier';
import { auditDossier, claimSimilarityKey, refineExecutiveSummary, synthesizeDossier, renderDossierMarkdown } from './synthesize';
import { isStaleChunkError } from '../lib/dynamic-import';
import type {
  AdversarialChallenge,
  ContradictionRecord,
  InvestigationNode,
  InvestigationNodeKind,
  ResearchBudget,
  ResearchClaim,
  ResearchContract,
  ResearchDossier,
  ResearchDocument,
  ResearchEvent,
  ResearchEventType,
  ResearchInspection,
  ResearchModel,
  ResearchPortResult,
  ResearchProject,
  ResearchProfile,
  ResearchRunState,
  ResearchRunStore,
  ResearchSearchContext,
  ResearchSearchHit,
  ResearchStartRequest,
  ResearchToolPort,
  ResearchTrustTier,
  ResearchUsage,
  ResearchWorkerRole,
  SourceCategory,
} from './types';
import { canTransitionResearchStage } from './types';
import type { ResearchSearchFailureContext } from './types';
import { normalizeError } from '../diagnostics/classify';
import { captureImmutableMutation } from '../diagnostics/immutable';
import type { SpanHandle, Tracer } from '../diagnostics/trace';
import type { ErrorCategory, NormalizedError, SpanKind, SpanStatus } from '../diagnostics/types';
import type { ContextArchiveStore } from '../context/archive';
import { compactResearchContext } from './compaction';

export interface ResearchEngineConfig {
  eventLimit?: number;
  maxParallel?: number;
  frontierWeights?: Partial<FrontierWeights>;
  budgets?: Partial<Record<ResearchProfile, Partial<ResearchBudget>>>;
}

export interface ResearchEngineDeps {
  tools: ResearchToolPort;
  store: ResearchRunStore;
  model?: ResearchModel;
  now?: () => number;
  emit?: (event: ResearchEvent) => void;
  config?: ResearchEngineConfig;
  /** Shared diagnostic tracer; includes the collector and run trace context. */
  tracer?: Tracer;
  /** Archive store for source text moved out of the research projection. */
  archiveStore?: ContextArchiveStore;
  contextWindow?: number;
}

export type ResearchOutcome =
  | { ok: true; run: ResearchRunState; dossier?: ResearchDossier; warnings: string[] }
  | { ok: false; error: string; run?: ResearchRunState; warnings: string[]; errorDetails?: NormalizedError };

export interface ResearchRunOptions {
  signal?: AbortSignal;
}

export interface ResearchResumeRequest {
  runId: string;
  questions?: string[];
  steer?: string;
  signal?: AbortSignal;
}

export interface ResearchContinuationRequest {
  projectId: string;
  objective?: string;
  profile?: ResearchProfile;
  signal?: AbortSignal;
}

interface RunControl {
  abort: AbortController;
  paused: boolean;
  cancelled: boolean;
}

const TRUST_SCORE: Record<ResearchTrustTier, number> = {
  official: 2.2,
  primary: 1.8,
  reputable: 1.1,
  unknown: 0.5,
  low: 0.1,
};

const STOP_QUERY_WORDS = new Set([
  'what', 'which', 'does', 'do', 'did', 'is', 'are', 'was', 'were', 'the', 'a', 'an', 'of',
  'for', 'to', 'and', 'in', 'on', 'about', 'with', 'that', 'this', 'evidence', 'available',
  'exist', 'exists', 'there', 'how', 'why', 'who', 'when', 'where', 'be', 'been', 'being',
]);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function keywords(text: string, max = 12): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s.+-]/g, ' ')
    .split(/\s+/)
    .filter((term) => term.length >= 3 && !STOP_QUERY_WORDS.has(term))
    .slice(0, max)
    .join(' ');
}

function short(text: string, max = 110): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function numericSignature(statement: string): string {
  return (statement.match(/\b\d[\d,]*(?:\.\d+)?%?\b/g) ?? [])
    .map((value) => value.replace(/,/g, ''))
    .sort()
    .join('|');
}

function workerForQuestion(question: string, contract: ResearchContract): ResearchWorkerRole {
  const text = question.toLowerCase();
  if (/contradict|undermine|criticis|refut|disagree|limitation/.test(text)) return 'contradiction';
  if (/paper|study|studies|literature|methodolog|sample|archive|peer.review/.test(text)) return 'academic';
  if (/repo|architecture|implementation|benchmark|documentation|api|technical/.test(text)) return 'technical';
  if (contract.sourceRequirements.some((requirement) => requirement.kind === 'academic') && /evidence|method/.test(text)) {
    return 'academic';
  }
  return 'web';
}

const ENTITY_STOP = new Set([
  'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'the', 'this',
  'that', 'these', 'those', 'compare', 'comparison', 'versus', 'vs', 'research', 'investigate',
  'explain', 'analyze', 'analyse', 'study', 'report', 'find', 'does', 'do', 'is', 'are', 'was',
  'were', 'can', 'could', 'should', 'would', 'available', 'documented', 'primary', 'evidence',
]);

function distinctiveTerms(text: string): string[] {
  const caps = (text.match(/\b[A-Z][A-Za-z0-9.+_-]{2,}\b/g) ?? [])
    .map((term) => term.toLowerCase())
    .filter((term) => !ENTITY_STOP.has(term));
  if (caps.length > 0) return [...new Set(caps)];
  return [...new Set(
    (text.toLowerCase().match(/\b[a-z0-9.+_-]{3,}\b/g) ?? [])
      .filter((term) => !ENTITY_STOP.has(term) && !GENERIC_ENTITIES.has(term)),
  )];
}

function aspectFor(question: string): string {
  const text = question.toLowerCase();
  if (/limitation|criticis|risk|undermine|contradict|failure/.test(text)) return 'limitations';
  if (/quantitative|benchmark|measurement|metric|performance/.test(text)) return 'benchmarks performance';
  if (/current|recent|changed|since|latest/.test(text)) return 'latest updates';
  if (/alternative|competing|differ|comparison/.test(text)) return 'comparison';
  if (/implemented|architecture|constraint|technical/.test(text)) return 'architecture documentation';
  if (/method|sample|archive|academic|study/.test(text)) return 'methodology';
  if (/price|pricing|cost|subscription|licen[cs]e/.test(text)) return 'pricing';
  if (/capabilit|feature|establish|primary|documentation/.test(text)) return 'documentation capabilities';
  return keywords(question, 4) || 'overview';
}

/** Predicate words that end the subject noun phrase in a research objective. */
const PREDICATE_WORDS = new Set([
  'improve', 'improves', 'improved', 'affect', 'affects', 'affected', 'help', 'helps', 'prevent',
  'prevents', 'reduce', 'reduces', 'increase', 'increases', 'cause', 'causes', 'compare', 'compares',
  'work', 'works', 'matter', 'matters', 'detect', 'detects', 'protect', 'protects', 'provide', 'provides',
  'offer', 'offers', 'enable', 'enables', 'allow', 'allows', 'mean', 'means', 'differ', 'differs',
  'impact', 'impacts', 'benefit', 'benefits', 'relate', 'relates', 'depend', 'depends', 'shape', 'shapes',
]);

/** Protocol and format names that say nothing about the topic on their own. */
const GENERIC_ENTITIES = new Set(['https', 'http', 'html', 'css', 'url', 'uri', 'api', 'json', 'xml', 'web']);

/** The noun phrase a question is about: "HTTPS certificate transparency logs". */
function subjectPhrase(subject: string): string {
  const words = keywords(subject, 10).split(' ').filter(Boolean);
  const cut = words.findIndex((word) => PREDICATE_WORDS.has(word));
  const phrase = (cut > 0 ? words.slice(0, cut) : words).slice(0, 6).join(' ');
  return phrase || keywords(subject, 6) || subject;
}

function querySeedsFor(question: string, contract: ResearchContract): string[] {
  const subject = researchSubject(contract.objective);
  const phrase = subjectPhrase(subject);
  const phraseWords = new Set(phrase.split(' '));
  // A capitalised acronym ("HTTPS") is not the subject; the noun phrase is.
  const entities = distinctiveTerms(subject)
    .filter((term) => term.length > 3 && !phraseWords.has(term) && !GENERIC_ENTITIES.has(term))
    .slice(0, 3);
  const aspect = aspectFor(question)
    .split(/\s+/)
    .filter((term) => term && !phraseWords.has(term.toLowerCase()))
    .join(' ');
  const seeds: string[] = [];
  const add = (value: string): void => {
    const clean = value.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (clean && !seeds.some((seed) => seed.toLowerCase() === clean.toLowerCase())) seeds.push(clean);
  };

  // Short subject queries recall far better than long, aspect-stuffed ones.
  add(phrase);
  if (aspect && aspect !== 'overview') add(`${phrase} ${aspect}`);
  for (const entity of entities) add(`${entity} ${aspect || phrase}`);
  if (entities.length > 1) add(`${entities.slice(0, 2).join(' ')} comparison`);

  return seeds.slice(0, 4);
}

function freshnessFor(contract: ResearchContract): 'day' | 'week' | 'month' | 'year' | undefined {
  const boundary = contract.scope.temporalBoundary?.toLowerCase() ?? '';
  if (!boundary) return undefined;
  if (/\b(as of|current|latest|today|now)\b/.test(boundary)) return 'year';
  return undefined;
}

function independentRequirement(contract: ResearchContract): number {
  const requirement = contract.verificationRequirements.find((item) => item.kind === 'independent_corroboration');
  return requirement ? Math.max(2, requirement.minimumEvidence) : 1;
}

function completionCoverageThreshold(contract: ResearchContract): number {
  return contract.completionCriteria.find((criterion) => criterion.kind === 'coverage')?.threshold ?? 0.8;
}

/** Successful opens plus failed attempts: a failing page still costs a request. */
function openAttempts(run: ResearchRunState): number {
  return run.usage.opens + (run.usage.openFailures ?? 0);
}

function hasBudget(run: ResearchRunState, profile: ResearchProfile, now: number): boolean {
  const budget = run.contract.budget;
  if (run.usage.searches >= budget.maxSearches) return false;
  if (openAttempts(run) >= budget.maxOpens) return false;
  if (run.usage.investigations >= budget.maxInvestigations) return false;
  const wallLimit = profile === 'deep' ? budget.maxWallMs : budget.maxWallMs;
  return now - run.usage.startedAt < wallLimit;
}

/** Order-insensitive normalized token signature for near-duplicate query detection. */
function querySignature(query: string): string {
  const tokens = query
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  return [...new Set(tokens)].sort().join(' ');
}

function cloneState<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fall through to JSON for environments that cannot clone the value.
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export class ResearchEngine {
  private readonly tools: ResearchToolPort;
  private readonly store: ResearchRunStore;
  private model?: ResearchModel;
  private readonly clock: () => number;
  private readonly sink?: (event: ResearchEvent) => void;
  private readonly tracer?: Tracer;
  private readonly config: ResearchEngineConfig;
  private readonly archiveStore?: ContextArchiveStore;
  private readonly contextWindow?: number;
  private readonly controls = new Map<string, RunControl>();
  private readonly persistChains = new Map<string, Promise<void>>();
  private readonly executedQueryCache = new WeakMap<ResearchRunState, { exact: Set<string>; sigs: Set<string> }>();
  private readonly searchReservations = new WeakMap<ResearchRunState, number>();
  private readonly openReservations = new WeakMap<ResearchRunState, number>();

  private getExecutedQuerySets(run: ResearchRunState): { exact: Set<string>; sigs: Set<string> } {
    let cached = this.executedQueryCache.get(run);
    if (!cached) {
      const exact = new Set<string>();
      const sigs = new Set<string>();
      for (const event of run.events) {
        if (event.type !== 'QUERY_EXECUTED') continue;
        const queries = (event.data?.queries as string[] | undefined) ?? [];
        for (const q of queries) {
          const lower = q.toLowerCase();
          exact.add(lower);
          const sig = querySignature(q);
          if (sig) sigs.add(sig);
        }
      }
      cached = { exact, sigs };
      this.executedQueryCache.set(run, cached);
    }
    return cached;
  }

  private recordExecutedQueries(run: ResearchRunState, queries: readonly string[]): void {
    const cache = this.getExecutedQuerySets(run);
    for (const q of queries) {
      cache.exact.add(q.toLowerCase());
      const sig = querySignature(q);
      if (sig) cache.sigs.add(sig);
    }
  }

  private reserveSearches(run: ResearchRunState, requested: number, closingReserve = 0): number {
    const held = this.searchReservations.get(run) ?? 0;
    const usableMax = Math.max(0, run.contract.budget.maxSearches - Math.max(0, closingReserve));
    const remaining = Math.max(0, usableMax - run.usage.searches - held);
    const grant = Math.min(requested, remaining);
    if (grant > 0) this.searchReservations.set(run, held + grant);
    return grant;
  }

  /**
   * Keep a small closing reserve so contradiction checking and source
   * verification still have a search/open left after exploratory workers.
   */
  private closingReserveFor(node: InvestigationNode): number {
    if (node.kind === 'adversarial' || node.worker === 'contradiction' || node.worker === 'auditor') return 0;
    return 1;
  }

  private releaseSearchReservation(run: ResearchRunState, reserved: number, consumed: number): void {
    const held = this.searchReservations.get(run) ?? 0;
    this.searchReservations.set(run, Math.max(0, held - reserved));
    if (consumed > 0) run.usage.searches += consumed;
  }

  private reserveOpens(run: ResearchRunState, requested: number, closingReserve = 0): number {
    const held = this.openReservations.get(run) ?? 0;
    const usableMax = Math.max(0, run.contract.budget.maxOpens - Math.max(0, closingReserve));
    const remaining = Math.max(0, usableMax - openAttempts(run) - held);
    const grant = Math.min(requested, remaining);
    if (grant > 0) this.openReservations.set(run, held + grant);
    return grant;
  }

  private releaseOpenReservation(run: ResearchRunState, reserved: number): void {
    const held = this.openReservations.get(run) ?? 0;
    this.openReservations.set(run, Math.max(0, held - reserved));
  }

  constructor(deps: ResearchEngineDeps) {
    this.tools = deps.tools;
    this.store = deps.store;
    this.model = deps.model;
    this.clock = deps.now ?? Date.now;
    this.sink = deps.emit;
    this.config = deps.config ?? {};
    this.tracer = deps.tracer;
    this.archiveStore = deps.archiveStore;
    this.contextWindow = deps.contextWindow;
  }

  /* ── lifecycle ─────────────────────────────────────────────────────── */

  private now(): number {
    return this.clock();
  }

  private startSpan(
    name: string,
    kind: SpanKind,
    attributes?: Record<string, unknown>,
    taskId?: string,
  ): SpanHandle | undefined {
    try {
      return this.tracer?.startSpan(name, kind, {
        ...(attributes ? { attributes } : {}),
        ...(taskId ? { taskId } : {}),
      });
    } catch {
      return undefined;
    }
  }

  private endSpan(
    handle: SpanHandle | undefined,
    status: SpanStatus,
    attributes?: Record<string, unknown>,
    error?: unknown,
  ): void {
    try {
      this.tracer?.endSpan(handle, status, attributes, error);
    } catch {
      // Diagnostics must never break an investigation.
    }
  }

  private recordDiagnostic(input: {
    level: 'debug' | 'info' | 'warn' | 'error';
    category: ErrorCategory;
    event: string;
    message: string;
    operation: string;
    taskId?: string;
    provider?: string | null;
    durationMs?: number;
    normalizedError?: NormalizedError;
    error?: unknown;
    metadata?: Record<string, unknown>;
  }): void {
    try {
      this.tracer?.record({
        level: input.level,
        category: input.category,
        event: input.event,
        message: input.message,
        component: 'research-engine',
        operation: input.operation,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        ...(input.normalizedError ? { normalizedError: input.normalizedError } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
    } catch {
      // Never throw from diagnostics.
    }
  }

  private searchFailure(
    run: ResearchRunState,
    nodeId: string,
    operation: 'search' | 'open' | 'extract',
    code: string,
    message: string,
    failure: ResearchSearchFailureContext | undefined,
    extra: { warnings?: string[]; durationMs?: number; urlDomain?: string; error?: unknown } = {},
  ): NormalizedError {
    const failureMessage = `${operation === 'search' ? 'Search' : operation === 'open' ? 'Page open' : 'Extraction'} execution failed: ${message}`;
    const errorInput = extra.error !== undefined
      ? extra.error
      : {
          name: 'ResearchProviderError',
          message: failureMessage,
          code: failure?.providerCode ?? code,
          providerCode: failure?.providerCode ?? code,
          ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
          ...(failure?.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
        };
    const timedOut = /timeout|timed out|stalled|deadline exceeded/i.test(message);
    const normalized = normalizeError(
      errorInput,
      {
        message: failureMessage,
        code: failure?.providerCode ?? code,
        ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
        ...(failure?.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
        ...(extra.error instanceof Error ? { providerCode: failure?.providerCode ?? code } : {}),
        component: 'research-search',
        operation: `research.${operation === 'search' ? 'search.provider' : operation === 'open' ? 'page.open' : 'document.extract'}`,
        stage: operation,
        branch: failure?.httpStatus === 401 || failure?.httpStatus === 403 ? undefined : 'search',
        details: {
          operation,
          provider: failure?.provider ?? null,
          providerCode: failure?.providerCode ?? code,
          httpStatus: failure?.httpStatus,
          retryable: failure?.retryable,
          retryAfterMs: failure?.retryAfterMs,
          attempts: failure?.attempts ?? 1,
          fallbackAttempted: failure?.fallbackAttempted ?? false,
          remainingSearchBudget: Math.max(0, run.contract.budget.maxSearches - run.usage.searches),
          ...(extra.urlDomain ? { sourceDomain: extra.urlDomain } : {}),
          ...(extra.warnings && extra.warnings.length > 0 ? { warnings: extra.warnings.slice(0, 3) } : {}),
        },
        recoveryContext: {
          category: 'search',
          nonIdempotent: false,
          timedOut,
          searchFallbackAvailable: failure?.fallbackAttempted === false,
          retryAfterMs: failure?.retryAfterMs,
          attempts: failure?.attempts ?? 1,
        },
      },
    );
    this.recordDiagnostic({
      level: 'error',
      category: 'search',
      event: `research.${operation}.failed`,
      message: normalized.message,
      operation: normalized.operation ?? `research.${operation}`,
      taskId: nodeId,
      provider: failure?.provider ?? null,
      durationMs: extra.durationMs,
      normalizedError: normalized,
      metadata: normalized.details,
    });
    return normalized;
  }

  private describeSearchFailure(normalized: NormalizedError): string {
    const details = normalized.details ?? {};
    const parts: string[] = [];
    if (details.provider) parts.push(`Provider: ${String(details.provider)}`);
    if (details.operation) parts.push(`Operation: ${String(details.operation)}`);
    if (details.httpStatus !== undefined) parts.push(`HTTP status: ${String(details.httpStatus)}`);
    if (details.retryable !== undefined) parts.push(`Retryable: ${String(details.retryable)}`);
    if (details.retryAfterMs !== undefined) parts.push(`Retry-After: ${Math.round(Number(details.retryAfterMs) / 100) / 10}s`);
    if (details.fallbackAttempted !== undefined) parts.push(`Fallback attempted: ${String(details.fallbackAttempted)}`);
    if (normalized.recovery) parts.push(`Next: ${normalized.recovery.action}`);
    return `${normalized.message}${parts.length > 0 ? ` (${parts.join('; ')})` : ''}`;
  }

  private safeRunState(run: ResearchRunState): Record<string, unknown> {
    const nodes = run.investigation.nodes;
    const countStatus = (status: string) => nodes.filter((node) => node.status === status).length;
    const claims = run.evidence.claims;
    return {
      investigation: {
        total: nodes.length,
        ready: countStatus('ready') + countStatus('pending'),
        running: countStatus('running'),
        completed: countStatus('completed'),
        failed: countStatus('failed'),
        blocked: countStatus('blocked'),
        frontierSize: nodes.filter((node) => node.status === 'ready' || node.status === 'pending').length,
      },
      search: {
        attempts: run.usage.searches,
        successfulProviderCalls: run.usage.searchResponses ?? 0,
        usableHits: run.usage.searchResultHits ?? 0,
        failures: run.usage.searchFailures ?? 0,
      },
      pages: {
        opened: run.usage.opens,
        openFailures: run.usage.openFailures ?? 0,
        extractionFailures: run.usage.openFailures ?? 0,
      },
      evidence: {
        sources: run.evidence.sources.length,
        passages: run.evidence.passages.length,
        claims: claims.length,
        verified: claims.filter((claim) => claim.status === 'verified' || claim.status === 'supported').length,
        refutedOrUnresolved: claims.filter((claim) => claim.status === 'refuted' || claim.status === 'unresolved').length,
      },
      budget: {
        maxSearches: run.contract.budget.maxSearches,
        remainingSearches: Math.max(0, run.contract.budget.maxSearches - run.usage.searches),
        maxOpens: run.contract.budget.maxOpens,
        remainingOpens: Math.max(0, run.contract.budget.maxOpens - openAttempts(run)),
        maxWallMs: run.contract.budget.maxWallMs,
        remainingWallMs: Math.max(0, run.contract.budget.maxWallMs - (this.now() - run.usage.startedAt)),
      },
      stage: run.stage,
    };
  }

  private searchContextFor(run: ResearchRunState, node: InvestigationNode): ResearchSearchContext {
    const contract = run.contract;
    const kinds = contract.sourceRequirements.map((requirement) => requirement.kind);
    const academic = kinds.includes('academic') || looksScientificSubject(contract.objective);
    const freshness = freshnessFor(contract);
    const exclusions = contract.scope.excluded.filter((item) => !/^unrelated background|^speculation/i.test(item));
    return {
      objective: contract.objective,
      subQuestion: node.question,
      researchIntent: run.profile === 'deep' ? 'deep_research' : 'broad_investigation',
      domain: academic ? 'scientific' : 'general',
      academic,
      sourceTypes: [...new Set([...kinds, 'any'])],
      ...(freshness ? { freshness } : {}),
      ...(exclusions.length > 0 ? { exclusions } : {}),
      depth: run.profile,
    };
  }

  private budgetSnapshot(run: ResearchRunState): Record<string, number> {
    const budget = run.contract.budget;
    return {
      searchesSpent: run.usage.searches,
      searchesRemaining: Math.max(0, budget.maxSearches - run.usage.searches),
      opensSpent: run.usage.opens,
      opensRemaining: Math.max(0, budget.maxOpens - openAttempts(run)),
      investigationsSpent: run.usage.investigations,
      investigationsRemaining: Math.max(0, budget.maxInvestigations - run.usage.investigations),
      wallMsSpent: Math.max(0, this.now() - run.usage.startedAt),
      wallMsRemaining: Math.max(0, budget.maxWallMs - (this.now() - run.usage.startedAt)),
    };
  }

  private record(
    run: ResearchRunState,
    type: ResearchEventType,
    message: string,
    data?: Record<string, unknown>,
  ): ResearchEvent {
    const last = run.events[run.events.length - 1];
    const event: ResearchEvent = {
      id: newResearchId('ev'),
      runId: run.runId,
      seq: (last?.seq ?? 0) + 1,
      type,
      at: this.now(),
      message,
      stage: run.stage,
      ...(data ? { data } : {}),
    };
    run.events.push(event);
    const limit = this.config.eventLimit ?? 500;
    if (run.events.length > limit) run.events.splice(0, run.events.length - limit);
    try {
      this.sink?.(event);
    } catch {
      // A listener must never be able to fail a run.
    }
    return event;
  }

  private setStage(
    run: ResearchRunState,
    stage: ResearchRunState['stage'],
    note?: string,
  ): boolean {
    if (run.stage === stage) return true;
    if (!canTransitionResearchStage(run.stage, stage)) {
      // Refusing the move is the point: a late callback must not overwrite a
      // verdict the run already reached.
      run.warnings.push(`Ignored stage transition ${run.stage} → ${stage}.`);
      return false;
    }
    run.stage = stage;
    this.record(run, 'STAGE_CHANGED', note ? `${stage}: ${note}` : `Stage: ${stage}`, { stage });
    return true;
  }

  private async persist(run: ResearchRunState): Promise<void> {
    run.updatedAt = this.now();
    run.checkpoint += 1;
    const snapshot = cloneState(run);
    const span = this.startSpan('research.checkpoint', 'checkpoint', {
      checkpoint: run.checkpoint,
      stage: run.stage,
      durableInvestigations: run.investigation.nodes.filter((node) => node.status === 'completed').length,
    });
    const previous = this.persistChains.get(run.runId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.store.save(snapshot);
          this.endSpan(span, 'ok', { checkpoint: run.checkpoint, safeToResume: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          run.warnings.push(`Checkpoint failed: ${message}`);
          const normalized = normalizeError(error, {
            component: 'research-engine',
            operation: 'research.checkpoint',
            stage: 'checkpoint',
            branch: 'checkpoint',
            details: {
              runId: run.runId,
              checkpoint: run.checkpoint,
              stage: run.stage,
              completedInvestigations: run.investigation.nodes.filter((node) => node.status === 'completed').length,
              priorCheckpointDurable: run.checkpoint > 1,
              safeToResume: run.checkpoint > 1,
            },
            recoveryContext: { category: 'checkpoint', durableProgress: run.checkpoint > 1 },
          });
          this.recordDiagnostic({
            level: 'error',
            category: 'checkpoint',
            event: 'research.checkpoint_failed',
            message: `Research checkpoint save failed: ${normalized.message}`,
            operation: 'research.checkpoint',
            normalizedError: normalized,
            metadata: { ...normalized.details, safeState: this.safeRunState(run) },
          });
          this.endSpan(span, 'error', { checkpoint: run.checkpoint, safeToResume: run.checkpoint > 1 }, error);
        }
      });
    this.persistChains.set(run.runId, next);
    await next;
  }

  private async persistProject(run: ResearchRunState): Promise<void> {
    try {
      const runs = await this.store.list({ projectId: run.projectId });
      const runIds = [...new Set([...runs.map((item) => item.runId), run.runId])];
      const project: ResearchProject = {
        projectId: run.projectId,
        title: short(run.contract.objective, 120),
        objective: run.contract.objective,
        latestRunId: run.runId,
        runIds,
        createdAt: Math.min(run.createdAt, ...runs.map((item) => item.createdAt)),
        updatedAt: run.updatedAt,
        ...(run.userId ? { userId: run.userId } : {}),
      };
      await this.store.saveProject(project);
    } catch (error) {
      run.warnings.push(`Project index update failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private normalizeContractBudget(contract: ResearchContract): ResearchContract {
    const override = this.config.budgets?.[contract.executionProfile];
    return override
      ? { ...contract, budget: { ...contract.budget, ...override } }
      : contract;
  }

  /** Set or clear the optional advisor for subsequent operations on this engine. */
  setModel(model: ResearchModel | undefined): void {
    this.model = model;
  }

  async compile(request: ResearchStartRequest, signal?: AbortSignal): Promise<{ contract: ResearchContract; warnings: string[] }> {
    const compileSpan = this.startSpan('research.contract.compile', 'parse', {
      profile: request.profile,
      objectiveChars: request.objective.length,
      hasModelAdvisor: Boolean(this.model),
    });
    let compiled: Awaited<ReturnType<typeof compileResearchContract>>;
    const generateSpan = this.startSpan('research.plan.generate', 'parse', {
      profile: request.profile,
      hasModelAdvisor: Boolean(this.model),
    });
    try {
      compiled = await compileResearchContract({
        objective: request.objective,
        profile: request.profile,
        ...(request.context ? { context: request.context } : {}),
        questions: request.questions,
        constraints: request.constraints,
        temporalBoundary: request.temporalBoundary,
        geographicBoundary: request.geographicBoundary,
        model: this.model,
        signal,
        now: this.clock,
      });
      this.endSpan(generateSpan, 'ok', {
        questions: compiled.contract.subQuestions.length,
        warnings: compiled.warnings.length,
      });
      this.endSpan(compileSpan, 'ok', {
        questions: compiled.contract.subQuestions.length,
        warnings: compiled.warnings.length,
      });
    } catch (error) {
      this.endSpan(generateSpan, 'error', { profile: request.profile }, error);
      this.endSpan(compileSpan, 'error', { profile: request.profile }, error);
      const normalized = normalizeError(error, {
        component: 'research-engine',
        operation: 'research.contract.compile',
        stage: 'planning',
        branch: 'planning',
        details: { profile: request.profile, hasModelAdvisor: Boolean(this.model) },
      });
      this.recordDiagnostic({
        level: 'error',
        category: 'planning',
        event: 'research.plan.failed',
        message: `Research planning failed: ${normalized.message}`,
        operation: 'research.contract.compile',
        normalizedError: normalized,
        metadata: normalized.details,
      });
      throw error;
    }
    const validateSpan = this.startSpan('research.plan.validate', 'validate', {
      questions: compiled.contract.subQuestions.length,
    });
    const contract = this.normalizeContractBudget(compiled.contract);
    this.endSpan(validateSpan, contract.subQuestions.length > 0 ? 'ok' : 'error', {
      valid: contract.subQuestions.length > 0,
      searchBudget: contract.budget.maxSearches,
      openBudget: contract.budget.maxOpens,
    });
    return { contract, warnings: compiled.warnings };
  }

  /**
   * Compile and persist a plan without starting the investigation. The plan
   * can be revised before any search budget is spent.
   */
  async plan(request: ResearchStartRequest): Promise<ResearchOutcome> {
    const compiled = await this.compile(request);
    const run = this.createRun(compiled.contract, request, compiled.warnings);
    this.setStage(run, 'awaiting_approval', 'Plan compiled; waiting for approval or edits.');
    this.record(run, 'PLAN_CREATED', `Plan ready with ${run.contract.subQuestions.length} questions.`, {
      questions: run.contract.subQuestions.map((question) => ({ id: question.id, question: question.question, importance: question.importance })),
    });
    await this.persist(run);
    await this.persistProject(run);
    return { ok: true, run, warnings: run.warnings };
  }

  async start(request: ResearchStartRequest, options: ResearchRunOptions = {}): Promise<ResearchOutcome> {
    const compiled = await this.compile(request, options.signal);
    const run = this.createRun(compiled.contract, request, compiled.warnings);
    this.record(run, 'RESEARCH_CREATED', `Research started: ${short(run.contract.objective)}`, {
      profile: run.profile,
      projectId: run.projectId,
    });
    this.record(run, 'CONTRACT_COMPILED', `Contract compiled with ${run.contract.subQuestions.length} questions.`, {
      contractId: run.contract.id,
      assumptions: run.contract.assumptions,
    });
    this.record(run, 'INTENT_DETECTED', `Research intent classified for "${short(run.contract.objective, 90)}".`, {
      objective: run.contract.objective,
      profile: run.profile,
      scientific: looksScientificSubject(run.contract.objective),
      sourceRequirements: run.contract.sourceRequirements.map((requirement) => requirement.kind),
      freshness: run.contract.scope.temporalBoundary ?? null,
    });
    this.record(run, 'ROUTE_SELECTED', `Using ${run.profile === 'deep' ? 'deep' : 'normal'} research profile with ${run.contract.budget.maxSearches} searches and ${run.contract.budget.maxOpens} page opens.`, {
      profile: run.profile,
      executionProfile: run.contract.executionProfile,
      maxSearches: run.contract.budget.maxSearches,
      maxOpens: run.contract.budget.maxOpens,
      maxInvestigations: run.contract.budget.maxInvestigations,
      maxWallMs: run.contract.budget.maxWallMs,
    });
    await this.persist(run);
    await this.persistProject(run);
    if (request.requireApproval) {
      this.setStage(run, 'awaiting_approval', 'Plan compiled; waiting for approval or edits.');
      this.record(run, 'PLAN_CREATED', 'Plan ready for review.');
      await this.persist(run);
      return { ok: true, run, warnings: run.warnings };
    }
    return this.execute(run, options.signal);
  }

  async resume(request: ResearchResumeRequest): Promise<ResearchOutcome> {
    const loaded = await this.store.load(request.runId);
    if (!loaded) {
      return { ok: false, error: `No saved research run "${request.runId}" was found on this surface.`, warnings: [] };
    }
    const run = loaded;
    const hadQuestions = Boolean(request.questions && request.questions.length > 0);
    const steer = (request.steer ?? '').trim();

    if (hadQuestions || steer) {
      const previousId = run.contract.id;
      run.contract = reviseContract(run.contract, request.questions, steer, this.clock);
      run.version += 1;
      this.rebuildInvestigation(run);
      this.record(run, 'PLAN_UPDATED', `Research plan revised to ${run.contract.subQuestions.length} questions.`, {
        previousContractId: previousId,
        contractId: run.contract.id,
        version: run.version,
      });
    }
    if (steer) run.steering.push(steer.slice(0, 300));

    // Reopen work interrupted by a pause; completed investigations are never
    // repeated, and pruned branches stay pruned.
    const graph = new InvestigationGraph(run.investigation);
    for (const node of graph.all()) {
      if (node.status === 'running' || node.status === 'blocked') graph.reopen(node.id, this.now());
    }
    run.investigation = graph.toJSON();

    run.error = undefined;
    run.completion = undefined;
    this.setStage(run, 'recovering', 'Resuming from the saved checkpoint.');
    this.record(run, 'CHECKPOINT_SAVED', `Resumed at checkpoint ${run.checkpoint}.`, { checkpoint: run.checkpoint });
    await this.persist(run);
    return this.execute(run, request.signal);
  }

  async pause(runId: string): Promise<ResearchOutcome> {
    const loaded = await this.store.load(runId);
    if (!loaded) return { ok: false, error: `Unknown research run "${runId}".`, warnings: [] };
    const control = this.controls.get(runId);
    if (control) {
      control.paused = true;
      control.abort.abort();
      return { ok: true, run: loaded, warnings: [] };
    }
    if (loaded.stage !== 'completed' && loaded.stage !== 'failed') {
      this.setStage(loaded, 'paused', 'Paused by request.');
      this.record(loaded, 'RESEARCH_PAUSED', 'Research paused; the checkpoint is saved.');
      await this.persist(loaded);
    }
    return { ok: true, run: loaded, warnings: loaded.warnings };
  }

  async cancel(runId: string): Promise<ResearchOutcome> {
    const loaded = await this.store.load(runId);
    if (!loaded) return { ok: false, error: `Unknown research run "${runId}".`, warnings: [] };
    const control = this.controls.get(runId);
    if (control) {
      control.cancelled = true;
      control.abort.abort();
      return { ok: true, run: loaded, warnings: [] };
    }
    if (this.setStage(loaded, 'cancelled', 'Cancelled by request.')) {
      this.record(loaded, 'RESEARCH_CANCELLED', 'Research cancelled; completed work is preserved.');
    }
    await this.persist(loaded);
    return { ok: true, run: loaded, warnings: loaded.warnings };
  }

  async inspect(runIdOrProjectId: string): Promise<ResearchInspection | null> {
    let run = await this.store.load(runIdOrProjectId);
    if (!run) {
      const runs = await this.store.list({ projectId: runIdOrProjectId });
      run = runs.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    }
    if (!run) return null;
    return {
      runId: run.runId,
      projectId: run.projectId,
      ...(run.conversationId ? { conversationId: run.conversationId } : {}),
      stage: run.stage,
      profile: run.profile,
      contract: run.contract,
      investigation: run.investigation,
      claims: run.evidence.claims,
      sources: run.evidence.sources,
      contradictions: run.evidence.contradictions,
      challenges: run.challenges,
      ...(run.dossier ? { dossier: run.dossier } : {}),
      usage: run.usage,
      budget: run.contract.budget,
      warnings: run.warnings,
      events: run.events,
    };
  }

  async listProjects(): Promise<ResearchProject[]> {
    return this.store.listProjects();
  }

  /**
   * Start a new investigation in an existing project. Time-sensitive findings
   * from the previous run become explicit revalidation questions; prior
   * evidence is *not* copied in as current truth.
   */
  async continueProject(request: ResearchContinuationRequest): Promise<ResearchOutcome> {
    const runs = await this.store.list({ projectId: request.projectId });
    if (runs.length === 0) {
      return { ok: false, error: `No research project "${request.projectId}" was found.`, warnings: [] };
    }
    const previous = runs.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const previousDate = new Date(previous.updatedAt).toISOString().slice(0, 10);
    const revalidation = (previous.dossier?.keyFindings ?? [])
      .filter((finding) => finding.status === 'verified' || finding.status === 'supported')
      .slice(0, 4)
      .map((finding) => `Is this still accurate as of ${new Date(this.now()).toISOString().slice(0, 10)}: "${finding.statement}"?`);
    const questions = [
      `What has changed about the subject since ${previousDate}?`,
      ...revalidation,
    ];
    const objective = `${previous.contract.objective} — ${request.objective ?? `what has changed since ${previousDate}`}`;
    const compiled = await this.compile({
      objective,
      profile: request.profile ?? previous.profile,
      questions,
      temporalBoundary: `As of ${new Date(this.now()).toISOString().slice(0, 10)}`,
    }, request.signal);
    const run = this.createRun(compiled.contract, {
      objective,
      profile: request.profile ?? previous.profile,
      projectId: previous.projectId,
    }, [
      ...compiled.warnings,
      `Continues project ${previous.projectId} from ${previousDate}; earlier findings are treated as prior claims to revalidate, not current evidence.`,
    ]);
    run.priorRuns = [
      ...previous.priorRuns,
      {
        runId: previous.runId,
        contractId: previous.contract.id,
        objective: previous.contract.objective,
        completedAt: new Date(previous.updatedAt).toISOString(),
        claimCount: previous.evidence.claims.length,
        sourceCount: previous.evidence.sources.length,
      },
    ].slice(-5);
    this.record(run, 'RESEARCH_CREATED', `Continuation started from ${previousDate}.`, {
      projectId: run.projectId,
      priorRunId: previous.runId,
    });
    this.record(run, 'CONTRACT_COMPILED', `${revalidation.length} prior findings queued for revalidation.`, {
      contractId: run.contract.id,
    });
    await this.persist(run);
    await this.persistProject(run);
    return this.execute(run, request.signal);
  }

  /* ── setup ─────────────────────────────────────────────────────────── */

  private createRun(
    contract: ResearchContract,
    request: Pick<ResearchStartRequest, 'objective' | 'profile' | 'runId' | 'conversationId' | 'projectId' | 'steer' | 'userId'>,
    warnings: string[],
  ): ResearchRunState {
    const at = this.now();
    const run: ResearchRunState = {
      runId: request.runId ?? newResearchId('rr'),
      projectId: request.projectId ?? newResearchId('rp'),
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      ...(request.userId ? { userId: request.userId } : {}),
      profile: contract.executionProfile,
      stage: 'created',
      contract,
      investigation: { nodes: [], edges: [] },
      evidence: { sources: [], passages: [], claims: [], edges: [], contradictions: [] },
      challenges: [],
      events: [],
      usage: { searches: 0, opens: 0, investigations: 0, modelCalls: 0, startedAt: at },
      warnings: [...warnings],
      steering: request.steer ? [request.steer.trim().slice(0, 300)] : [],
      checkpoint: 0,
      version: 1,
      priorRuns: [],
      createdAt: at,
      updatedAt: at,
    };
    this.seedInvestigation(run);
    return run;
  }

  private seedInvestigation(run: ResearchRunState): void {
    const graph = new InvestigationGraph(run.investigation);
    for (const question of run.contract.subQuestions) {
      const node = graph.addNode({
        question: question.question,
        objective: run.contract.objective,
        kind: 'question',
        questionId: question.id,
        importance: question.importance,
        worker: workerForQuestion(question.question, run.contract),
        evidenceRequirements: question.evidenceRequirements,
        querySeeds: querySeedsFor(question.question, run.contract),
        at: this.now(),
      });
      this.record(run, 'INVESTIGATION_NODE_CREATED', `Investigation queued: ${short(question.question)}`, {
        nodeId: node.id,
        worker: node.worker,
        importance: node.importance,
      });
    }
    run.investigation = graph.toJSON();
  }

  /** Rebuild task nodes after a plan revision, preserving completed work. */
  private rebuildInvestigation(run: ResearchRunState): void {
    const graph = new InvestigationGraph(run.investigation);
    const live = new Set(run.contract.subQuestions.map((question) => question.id));
    for (const node of graph.all()) {
      if (!live.has(node.questionId) && node.status !== 'completed') {
        graph.cancel(node.id, this.now());
      }
    }
    for (const question of run.contract.subQuestions) {
      if (graph.byQuestion(question.id).length > 0) continue;
      const node = graph.addNode({
        question: question.question,
        objective: run.contract.objective,
        kind: 'question',
        questionId: question.id,
        importance: question.importance,
        worker: workerForQuestion(question.question, run.contract),
        evidenceRequirements: question.evidenceRequirements,
        querySeeds: querySeedsFor(question.question, run.contract),
        at: this.now(),
      });
      this.record(run, 'INVESTIGATION_NODE_CREATED', `New question queued: ${short(question.question)}`, {
        nodeId: node.id,
        worker: node.worker,
      });
    }
    run.investigation = graph.toJSON();
  }

  /* ── execution ─────────────────────────────────────────────────────── */

  private async execute(run: ResearchRunState, signal?: AbortSignal): Promise<ResearchOutcome> {
    if (this.controls.has(run.runId)) {
      return { ok: false, error: 'This research run is already executing.', run, warnings: run.warnings };
    }
    const control: RunControl = { abort: new AbortController(), paused: false, cancelled: false };
    this.controls.set(run.runId, control);
    const onAbort = (): void => control.abort.abort();
    if (signal) {
      if (signal.aborted) control.abort.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const toolSignal = control.abort.signal;
    const runSpan = this.startSpan('research.run', 'run', {
      profile: run.profile,
      questions: run.contract.subQuestions.length,
      maxSearches: run.contract.budget.maxSearches,
      maxOpens: run.contract.budget.maxOpens,
    });

    this.setStage(run, 'researching', `${run.contract.subQuestions.length} questions queued.`);
    await this.persist(run);

    try {
      await this.investigationLoop(run, control, toolSignal);
    } catch (error) {
      if (control.abort.signal.aborted) {
        // A pause/cancel is not a failure: the checkpoint is valid work.
      } else {
        run.error = error instanceof Error ? error.message : String(error);
        const immutableCapture = captureImmutableMutation(error, {
          component: 'research-engine',
          operation: 'research.run',
          stage: run.stage,
          runId: run.runId ?? null,
          boundaries: [
            { label: 'researchRun', value: run },
            { label: 'researchContract', value: run.contract },
            { label: 'investigationState', value: run.investigation },
          ],
        });
        const normalized = normalizeError(error, {
          component: 'research-engine',
          operation: 'research.run',
          stage: run.stage,
          branch: 'runtime',
          details: {
            runId: run.runId,
            profile: run.profile,
            safeState: this.safeRunState(run),
            ...(immutableCapture ? { immutableCapture } : {}),
          },
          recoveryContext: immutableCapture ? { category: 'immutable_mutation' } : undefined,
        });
        this.setStage(run, 'failed', short(run.error, 160));
        this.record(run, 'RESEARCH_FAILED', `Research failed: ${short(normalized.message, 160)}`, {
          error: normalized,
          safeState: this.safeRunState(run),
        });
        this.recordDiagnostic({
          level: 'error',
          category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'runtime',
          event: 'research.run.failed',
          message: `Research failed: ${normalized.message}`,
          operation: 'research.run',
          normalizedError: normalized,
          metadata: { safeState: this.safeRunState(run) },
        });
        run.lastFailure = normalized;
        run.usage.finishedAt = this.now();
        await this.persist(run);
        this.endSpan(runSpan, control.abort.signal.aborted ? 'cancelled' : 'error', {
          stage: run.stage,
          searches: run.usage.searches,
          openFailures: run.usage.openFailures ?? 0,
          sources: run.evidence.sources.length,
          claims: run.evidence.claims.length,
        }, error);
        this.controls.delete(run.runId);
        signal?.removeEventListener('abort', onAbort);
        return { ok: false, error: run.error, run, warnings: run.warnings, errorDetails: normalized };
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.controls.delete(run.runId);
    }

    if (control.cancelled) {
      this.setStage(run, 'cancelled', 'Cancelled; completed investigations were kept.');
      this.record(run, 'RESEARCH_CANCELLED', 'Research cancelled.');
      run.usage.finishedAt = this.now();
      await this.finalize(run, 'cancelled');
      this.endSpan(runSpan, 'cancelled', {
        searches: run.usage.searches,
        sources: run.evidence.sources.length,
        claims: run.evidence.claims.length,
        cancelled: true,
      });
      return { ok: true, run, ...(run.dossier ? { dossier: run.dossier } : {}), warnings: run.warnings };
    }

    if (control.paused || control.abort.signal.aborted) {
      await this.finalize(run, 'paused');
      this.endSpan(runSpan, 'cancelled', {
        searches: run.usage.searches,
        sources: run.evidence.sources.length,
        claims: run.evidence.claims.length,
        paused: true,
      });
      return { ok: true, run, ...(run.dossier ? { dossier: run.dossier } : {}), warnings: run.warnings };
    }

    await this.finalize(run, 'completed');
    this.endSpan(runSpan, run.stage === 'failed' ? 'error' : 'ok', {
      stage: run.stage,
      searches: run.usage.searches,
      searchFailures: run.usage.searchFailures ?? 0,
      searchResponses: run.usage.searchResponses ?? 0,
      sources: run.evidence.sources.length,
      claims: run.evidence.claims.length,
      completedInvestigations: run.investigation.nodes.filter((node) => node.status === 'completed').length,
      failedInvestigations: run.investigation.nodes.filter((node) => node.status === 'failed').length,
    }, run.stage === 'failed' ? new Error(run.error ?? 'Research failed') : undefined);
    if (run.stage === 'failed') {
      const normalized = run.lastFailure ?? normalizeError(run.error ?? 'The investigation ended without usable evidence.', {
        component: 'research-engine',
        operation: 'research.finalize',
        stage: 'synthesis',
        branch: 'synthesis',
        details: { safeState: this.safeRunState(run) },
      });
      this.recordDiagnostic({
        level: 'error',
        category: normalized.category === 'immutable_mutation' ? 'immutable_mutation' : 'synthesis',
        event: 'research.run.incomplete',
        message: `Research produced no usable evidence: ${normalized.message}`,
        operation: 'research.finalize',
        normalizedError: normalized,
        metadata: { safeState: this.safeRunState(run) },
      });
      run.lastFailure = normalized;
      await this.persist(run);
      return {
        ok: false,
        error: run.error ?? 'The investigation ended without usable evidence.',
        run,
        warnings: run.warnings,
        ...(run.lastFailure ? { errorDetails: run.lastFailure } : {}),
      };
    }
    return { ok: true, run, ...(run.dossier ? { dossier: run.dossier } : {}), warnings: run.warnings };
  }

  private async investigationLoop(run: ResearchRunState, control: RunControl, signal: AbortSignal): Promise<void> {
    let zeroGainRounds = 0;
    let expandedWithoutProgress = 0;
    let stopReason: string | null = null;
    const budget = run.contract.budget;
    const concurrencyLimit = Math.max(
      1,
      Math.min(
        this.config.maxParallel ?? budget.maxWorkers,
        run.profile === 'deep' ? budget.maxWorkers : Math.max(2, budget.maxWorkers),
      ),
    );
    const synthesisReserveMs = Math.min(45_000, Math.max(10_000, Math.round(budget.maxWallMs * 0.15)));

    // Single authoritative live graphs for the active loop prevent lost updates
    // and avoid full-graph JSON cloning on every page open.
    const liveInvestigation = new InvestigationGraph(run.investigation);
    const liveEvidence = new EvidenceGraph(run.evidence);
    const syncSnapshots = () => {
      run.investigation = liveInvestigation.toJSON();
      run.evidence = liveEvidence.toJSON();
    };

    let budgetWarningSent = false;
    const stopForBudget = (reason: string) => {
      stopReason = reason;
      if (budgetWarningSent) return;
      budgetWarningSent = true;
      this.record(run, 'BUDGET_WARNING', reason, {
        ...this.budgetSnapshot(run),
        reason,
      });
    };

    const inFlight = new Map<string, Promise<void>>();
    const inFlightQuestions = new Map<string, string>();
    let wakeResolve: (() => void) | null = null;
    const wake = () => {
      const resolve = wakeResolve;
      wakeResolve = null;
      resolve?.();
    };
    const isBudgetExhausted = () => {
      const reservedSearches = this.searchReservations.get(run) ?? 0;
      const reservedOpens = this.openReservations.get(run) ?? 0;
      return (run.usage.searches + reservedSearches >= budget.maxSearches)
        && (openAttempts(run) + reservedOpens >= budget.maxOpens);
    };

    let lastClaimsCount = run.evidence.claims.length;

    const dispatchEligible = (): void => {
      let cachedEvidenceSnapshot: ReturnType<EvidenceGraph['toJSON']> | null = null;
      while (inFlight.size < concurrencyLimit) {
        if (control.paused || control.cancelled || signal.aborted) break;
        const elapsedMs = this.now() - run.usage.startedAt;
        if (elapsedMs >= budget.maxWallMs) {
          stopForBudget('The research wall-clock budget was exhausted.');
          break;
        }
        if (elapsedMs >= budget.maxWallMs - synthesisReserveMs) {
          stopForBudget('Stopped exploring to reserve time for evidence evaluation and synthesis.');
          break;
        }
        if (run.usage.investigations >= budget.maxInvestigations) {
          stopForBudget('The investigation budget was exhausted.');
          break;
        }
        if (isBudgetExhausted()) {
          stopForBudget('The search and page-open budgets were exhausted.');
          break;
        }
        if (run.backendError && liveEvidence.allSources().length === 0) {
          run.error = `Search backend unavailable: ${run.backendError}`;
          stopReason = 'Research stopped after the first batch: the search backend is unavailable, so no source was retrieved.';
          break;
        }
        const completionCheck = this.evaluateCompletion(run);
        if (completionCheck.complete) {
          this.record(run, 'COMPLETION_EVALUATED', 'Completion criteria met during exploration; remaining investigations were not required.', {
            complete: true,
            gaps: [],
            ...this.budgetSnapshot(run),
          });
          stopReason = 'Plan completion criteria were met; remaining investigations were not required.';
          break;
        }

        if (!cachedEvidenceSnapshot) cachedEvidenceSnapshot = liveEvidence.toJSON();
        const context: FrontierContext = {
          contract: run.contract,
          profile: run.profile,
          investigation: liveInvestigation,
          evidence: cachedEvidenceSnapshot,
          usage: run.usage,
          searchesRemaining: Math.max(0, budget.maxSearches - run.usage.searches - (this.searchReservations.get(run) ?? 0)),
          opensRemaining: Math.max(0, budget.maxOpens - openAttempts(run) - (this.openReservations.get(run) ?? 0)),
          ...(this.config.frontierWeights ? { weights: this.config.frontierWeights } : {}),
        };
        const frontierSpan = this.startSpan('research.frontier.select', 'dispatch', {
          frontierSize: context.investigation.size,
          searchesRemaining: context.searchesRemaining,
          opensRemaining: context.opensRemaining,
        });
        const scores = prioritizeFrontier(context);
        this.endSpan(frontierSpan, 'ok', { ready: scores.length, active: inFlight.size, concurrencyLimit });
        // Skip nodes already running or near-duplicate to an active investigation.
        const candidate = scores.find((score) => {
          if (inFlight.has(score.nodeId)) return false;
          const node = liveInvestigation.get(score.nodeId);
          if (!node) return false;
          for (const activeQuestion of inFlightQuestions.values()) {
            if (questionSimilarity(activeQuestion, node.question) >= 0.82) return false;
          }
          return true;
        });

        if (!candidate) break;
        const node = liveInvestigation.get(candidate.nodeId);
        if (!node) break;

        if (inFlight.size === 0 || scores.length > 0) {
          this.record(
            run,
            'FRONTIER_UPDATED',
            `Scheduling ${node.worker} investigation (${inFlight.size + 1}/${concurrencyLimit} active, ${scores.length} ready).`,
            {
              scores: scores.slice(0, 5).map((score) => ({
                nodeId: score.nodeId,
                total: Number(score.total.toFixed(3)),
                breakdown: score.breakdown,
              })),
            },
          );
        }

        // Reserve synchronously so no sibling can pick the same node before async work starts.
        const scheduleSpan = this.startSpan('research.investigation.schedule', 'dispatch', {
          worker: node.worker,
          active: inFlight.size + 1,
          concurrencyLimit,
          frontierSize: liveInvestigation.size,
          remainingWallMs: Math.max(0, budget.maxWallMs - (this.now() - run.usage.startedAt)),
        }, candidate.nodeId);
        this.endSpan(scheduleSpan, 'ok', { nodeId: candidate.nodeId, worker: node.worker });
        inFlightQuestions.set(candidate.nodeId, node.question);
        const taskPromise = (async () => {
          try {
            await this.runInvestigation(run, candidate.nodeId, liveInvestigation, liveEvidence, control, signal);
          } finally {
            inFlight.delete(candidate.nodeId);
            inFlightQuestions.delete(candidate.nodeId);
            syncSnapshots();
            this.refreshCorroboration(run);
            const verifySpan = this.startSpan('research.claim.verify', 'claim', {
              claims: run.evidence.claims.length,
              sources: run.evidence.sources.length,
            }, candidate.nodeId);
            this.refreshClaimStatuses(run);
            this.endSpan(verifySpan, 'ok', {
              verified: run.evidence.claims.filter((claim) => claim.status === 'verified' || claim.status === 'supported').length,
            });
            const contradictionSpan = this.startSpan('research.contradiction.investigate', 'claim', {
              contradictions: run.evidence.contradictions.length,
              openChallenges: run.challenges.filter((challenge) => challenge.status === 'open').length,
            }, candidate.nodeId);
            this.refreshContradictions(run);
            this.refreshChallenges(run);
            this.endSpan(contradictionSpan, 'ok', {
              contradictions: run.evidence.contradictions.length,
              resolvedChallenges: run.challenges.filter((challenge) => challenge.status !== 'open').length,
            });
            // Reload updated snapshots into live graphs after maintenance/expansion.
            const updatedEvidence = new EvidenceGraph(run.evidence);
            this.expand(run);
            const expandedGraph = new InvestigationGraph(run.investigation);
            // Re-sync live graphs from authoritative run state.
            liveInvestigation.replaceFrom(expandedGraph.toJSON());
            liveEvidence.replaceFrom(updatedEvidence.toJSON());

            const currentClaims = run.evidence.claims.length;
            zeroGainRounds = currentClaims === lastClaimsCount ? zeroGainRounds + 1 : 0;
            lastClaimsCount = currentClaims;
            void this.persist(run);
            wake();
          }
        })();
        inFlight.set(candidate.nodeId, taskPromise);
      }
    };

    try {
      while (!control.paused && !control.cancelled && !signal.aborted) {
        if (stopReason) break;
        dispatchEligible();
        if (stopReason) break;

        if (inFlight.size === 0) {
          // Recover failed investigations within a bounded attempt budget before expanding or stopping.
          const maxRecoveries = run.profile === 'deep' ? 2 : 1;
          let reopened = 0;
          for (const node of liveInvestigation.all()) {
            if (node.status === 'failed' && (node.attempts ?? 0) <= maxRecoveries) {
              liveInvestigation.reopen(node.id, this.now());
              reopened += 1;
            }
          }
          if (reopened > 0) {
            run.investigation = liveInvestigation.toJSON();
            const reopenedIds = liveInvestigation.all().filter((node) => node.status === 'ready').map((node) => node.id);
            this.record(run, 'RECOVERY_STARTED', `Recovering ${reopened} failed investigation${reopened === 1 ? '' : 's'}.`, {
              reopened,
              strategy: 'bounded-reopen',
              ...(reopenedIds.length > 0 ? { nodeIds: reopenedIds } : {}),
              ...this.budgetSnapshot(run),
            });
            this.record(run, 'FRONTIER_UPDATED', `Recovering ${reopened} failed investigation${reopened === 1 ? '' : 's'}.`, {
              reopened,
            });
            continue;
          }

          if (zeroGainRounds >= 2 && liveInvestigation.ready().length === 0) {
            stopReason = 'Two consecutive investigation rounds produced no new evidence; stopping at diminishing returns.';
            break;
          }

          const before = liveInvestigation.size;
          syncSnapshots();
          this.expand(run);
          liveInvestigation.replaceFrom(run.investigation);
          const after = liveInvestigation.size;
          if (after <= before) {
            const unfinished = liveInvestigation.all()
              .filter((node) => node.status !== 'completed' && node.status !== 'cancelled')
              .slice(0, 6)
              .map((node) => `${node.worker}:${node.status}`);
            stopReason = `No further investigation could be scheduled${unfinished.length > 0 ? ` (${unfinished.join(', ')})` : ''}.`;
            break;
          }
          expandedWithoutProgress += 1;
          if (expandedWithoutProgress > 3) {
            stopReason = 'The frontier kept expanding without producing new evidence.';
            break;
          }
          continue;
        }

        // Event-driven wait: wakes the instant any single investigation finishes (no wave barrier).
        await new Promise<void>((resolve) => {
          wakeResolve = resolve;
        });
      }
    } finally {
      wakeResolve = null;
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
      }
      syncSnapshots();
      await this.persist(run);
    }

    if (stopReason) {
      if (
        !stopReason.startsWith('Plan completion criteria')
      ) {
        run.warnings.push(stopReason);
      }
      this.closeUnfinishedInvestigations(run, stopReason);
    }
  }

  /**
   * A normal stop must not leave planned investigations silently pending or
   * running. Mark every unfinished node blocked with the real stop reason so
   * the graph is terminal and the report can say what was not investigated.
   */
  private closeUnfinishedInvestigations(run: ResearchRunState, reason: string): void {
    const graph = new InvestigationGraph(run.investigation);
    let closed = 0;
    for (const node of graph.all()) {
      if (node.status !== 'pending' && node.status !== 'ready' && node.status !== 'blocked' && node.status !== 'running') continue;
      graph.block(node.id, reason, this.now());
      closed += 1;
    }
    if (closed === 0) return;
    run.investigation = graph.toJSON();
    run.warnings.push(`Left ${closed} investigation${closed === 1 ? '' : 's'} incomplete: ${reason}`);
    this.record(run, 'FRONTIER_UPDATED', `Closed ${closed} unfinished investigation${closed === 1 ? '' : 's'}: ${short(reason, 120)}`, {
      incomplete: closed,
      reason,
    });
  }

  private queriesFor(run: ResearchRunState, node: InvestigationNode, attempt: number): string[] {
    const subject = researchSubject(run.contract.objective);
    const base = node.querySeeds.length > 0 ? node.querySeeds : [node.question];
    const year = new Date(this.now()).getUTCFullYear();
    const variants = attempt === 0
      ? base
      : [
          ...base.map((seed) => `${seed} ${attempt === 1 ? 'analysis' : 'review'}`),
          `${subject} ${attempt === 1 ? 'independent evaluation' : `news ${year}`}`,
        ];
    const queries: string[] = [];
    const steering = run.steering[run.steering.length - 1];
    for (const variant of variants) {
      const clean = variant.replace(/\s+/g, ' ').trim();
      if (!clean || queries.some((query) => query.toLowerCase() === clean.toLowerCase())) continue;
      queries.push(clean.slice(0, 240));
    }
    if (steering) {
      if (queries.length > 0) queries[0] = `${queries[0]} ${steering}`.slice(0, 260);
      const steerQuery = `${subject} ${steering}`.replace(/\s+/g, ' ').trim();
      if (steerQuery && !queries.some((query) => query.toLowerCase() === steerQuery.toLowerCase())) {
        queries.push(steerQuery.slice(0, 260));
      }
    }
    // Deduplicate against cached exact and order-insensitive token signatures.
    const executed = this.getExecutedQuerySets(run);
    const seenFreshSigs = new Set<string>();
    const fresh = queries.filter((query) => {
      const lower = query.toLowerCase();
      if (executed.exact.has(lower)) return false;
      const sig = querySignature(query);
      if (sig && (executed.sigs.has(sig) || seenFreshSigs.has(sig))) return false;
      if (sig) seenFreshSigs.add(sig);
      return true;
    });
    if (fresh.length > 0) return fresh.slice(0, 3);

    const fromQuestion = [
      `${subjectPhrase(subject)} ${keywords(node.question, 5)}`,
      keywords(node.question, 6),
    ]
      .map((query) => query.replace(/\s+/g, ' ').trim())
      .filter((query) => {
        if (query.length === 0) return false;
        const lower = query.toLowerCase();
        if (executed.exact.has(lower)) return false;
        const sig = querySignature(query);
        if (sig && (executed.sigs.has(sig) || seenFreshSigs.has(sig))) return false;
        if (sig) seenFreshSigs.add(sig);
        return true;
      });
    return [...new Set(fromQuestion)].slice(0, 2);
  }

  private rankHits(run: ResearchRunState, node: InvestigationNode, hits: readonly ResearchSearchHit[]): ResearchSearchHit[] {
    const questionTerms = new Set(claimTerms(node.question));
    const subjectText = researchSubject(run.contract.objective);
    // Rank against the noun phrase, not a bare protocol acronym that matches
    // almost any page ("HTTPS" matched Playwright, proxies and anthrax).
    const subjectTerms = new Set(claimTerms(subjectPhrase(subjectText)));
    const distinctive = new Set(distinctiveTerms(subjectText).filter((term) => !GENERIC_ENTITIES.has(term)));
    const required = new Set(run.contract.sourceRequirements.map((requirement) => requirement.kind));
    const knownDomains = new Set(run.evidence.sources.map((source) => source.domain));
    const knownUrls = new Set(run.evidence.sources.map((source) => source.canonicalUrl));

    const candidateHits = hits.filter((hit) => !knownUrls.has(hit.url));
    const minSubjectMatches = subjectTerms.size >= 2 ? 2 : (subjectTerms.size === 1 ? 1 : 0);

    let filtered = candidateHits.filter((hit) => {
      const text = `${hit.title} ${hit.snippet}`.toLowerCase();
      const subjectOverlap = [...subjectTerms].filter((term) => text.includes(term)).length;
      const entityMatch = [...distinctive].some((term) => text.includes(term));
      const questionOverlap = [...questionTerms].filter((term) => text.includes(term)).length;
      return entityMatch || (minSubjectMatches > 0 ? subjectOverlap >= minSubjectMatches : false) || (subjectOverlap >= 1 && questionOverlap >= 1);
    });

    if (filtered.length === 0 && candidateHits.length > 0) {
      const withOverlap = candidateHits.filter((hit) => {
        const text = `${hit.title} ${hit.snippet}`.toLowerCase();
        return [...subjectTerms].some((term) => text.includes(term)) ||
               [...questionTerms].some((term) => text.includes(term)) ||
               [...distinctive].some((term) => text.includes(term));
      });
      filtered = withOverlap.length > 0 ? withOverlap : candidateHits.slice(0, 5);
    }

    return filtered
      .map((hit) => {
        const category = sourceCategoryFor(hit.url, hit.source, hit.title);
        const text = `${hit.title} ${hit.snippet}`.toLowerCase();
        const overlap = [...questionTerms].filter((term) => text.includes(term)).length;
        let score = TRUST_SCORE[hit.trust] + overlap * 0.6;
        if (required.has(category)) score += 1.6;
        if (node.domainHints.some((hint) => hit.source === hint || hit.source.endsWith(`.${hint}`))) score += 1.2;
        if (knownDomains.has(hit.source)) score -= 0.5;
        if (hit.published) {
          const age = this.now() - Date.parse(hit.published);
          if (Number.isFinite(age) && age < 90 * 24 * 60 * 60_000) score += 0.3;
        }
        return { hit, score };
      })
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.hit);
  }

  private async runInvestigation(
    run: ResearchRunState,
    nodeId: string,
    investigation: InvestigationGraph,
    evidence: EvidenceGraph,
    control: RunControl,
    signal: AbortSignal,
  ): Promise<void> {
    const node = investigation.get(nodeId);
    if (!node || node.status === 'completed' || node.status === 'cancelled') return;

    const investigationSpan = this.startSpan('research.investigation.execute', 'worker', {
      worker: node.worker,
      questionChars: node.question.length,
      attempt: node.attempts,
      dependencies: node.dependencies?.length ?? 0,
    }, node.id);
    investigation.start(node.id, node.worker, this.now());
    run.usage.investigations += 1;
    this.record(run, 'WORKER_STARTED', `${node.worker} investigator: ${short(node.question)}`, {
      nodeId: node.id,
      worker: node.worker,
      attempt: node.attempts,
    });

    // Another investigation may already have opened a page that answers this
    // question. Completing from stored evidence avoids a duplicate search and
    // keeps the claim attributed to the question it actually addresses.
    const alreadyAnswered = evidence.allClaims().filter((claim) => claim.questionId === node.questionId);
    if (alreadyAnswered.length > 0) {
      investigation.complete(
        node.id,
        `${alreadyAnswered.length} stored claim${alreadyAnswered.length === 1 ? '' : 's'}`,
        this.now(),
      );
      this.record(run, 'INVESTIGATION_COMPLETED', `${short(node.question)} — answered by stored evidence.`, {
        nodeId: node.id,
        claims: alreadyAnswered.length,
        reused: true,
      });
      this.record(run, 'CACHE_HIT', `Reused ${alreadyAnswered.length} stored claim${alreadyAnswered.length === 1 ? '' : 's'} for this question instead of searching again.`, {
        nodeId: node.id,
        claims: alreadyAnswered.length,
      });
      this.endSpan(investigationSpan, 'ok', { reusedStoredEvidence: true, claims: alreadyAnswered.length });
      return;
    }

    let openedDocs = 0;
    let newClaims = 0;
    let lastFailure = 'No search could be executed.';
    let lastFailureDiagnostic: NormalizedError | null = null;
    let queryCount = 0;
    let successfulSearchCount = 0;
    let sourcesDiscovered = 0;
    let extractionFailures = 0;
    let recoveryAttempt = 0;
    const maxAttempts = run.profile === 'deep' ? 2 : 1;

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        recoveryAttempt = attempt;
        if (control.paused || control.cancelled || signal.aborted) break;
        if (run.usage.searches >= run.contract.budget.maxSearches) {
          lastFailure = 'Search budget exhausted before this investigation.';
          break;
        }
        if (attempt > 0) {
          this.record(run, 'RECOVERY_STARTED', `Retrying failed investigation (attempt ${attempt + 1}/${maxAttempts}): ${short(node.question, 80)}`, {
            nodeId: node.id,
            attempt,
            strategy: 'retry-search',
            ...this.budgetSnapshot(run),
          });
        }
        const querySpan = this.startSpan('research.query.generate', 'parse', {
          attempt,
          maxQueries: run.profile === 'deep' ? 3 : 2,
        }, node.id);
        const queries = this.queriesFor(run, node, attempt);
        this.endSpan(querySpan, 'ok', { queries: queries.length });
        const queryLimit = run.profile === 'deep' ? 3 : 2;
        const readinessSpan = this.startSpan('research.search.readiness', 'validate', {
          queries: queries.length,
          searchesUsed: run.usage.searches,
          maxSearches: run.contract.budget.maxSearches,
        }, node.id);
        const granted = this.reserveSearches(run, Math.min(queryLimit, queries.length), this.closingReserveFor(node));
        const toRun = queries.slice(0, granted);
        this.endSpan(readinessSpan, toRun.length > 0 ? 'ok' : 'error', {
          granted,
          remainingSearches: Math.max(0, run.contract.budget.maxSearches - run.usage.searches),
        });
        if (toRun.length === 0) {
          lastFailure = 'Search budget exhausted.';
          break;
        }
        queryCount += toRun.length;
        this.recordExecutedQueries(run, toRun);
        this.record(run, 'QUERY_EXECUTED', `Searching: ${toRun.join(' · ')}`, { nodeId: node.id, queries: toRun });

        const dispatchSpan = this.startSpan('research.search.dispatch', 'dispatch', {
          queries: toRun.length,
          searchesRemaining: Math.max(0, run.contract.budget.maxSearches - run.usage.searches),
        }, node.id);
        const providerSpan = this.startSpan('research.search.provider', 'search', {
          queries: toRun.length,
          phase: 'request',
        }, node.id);
        const searchStartedAt = this.now();
        const searchContext = this.searchContextFor(run, node);
        this.record(run, 'PROVIDER_SELECTED', `Searching ${toRun.length} quer${toRun.length === 1 ? 'y' : 'ies'} with parent context (${searchContext.academic ? 'scholarly' : 'general'} sources${searchContext.freshness ? `, ${searchContext.freshness}` : ''}).`, {
          nodeId: node.id,
          queries: toRun,
          intent: searchContext.academic ? 'academic' : 'general',
          researchIntent: searchContext.researchIntent,
          academic: searchContext.academic,
          sourceTypes: searchContext.sourceTypes,
          depth: searchContext.depth,
          ...(searchContext.freshness ? { freshness: searchContext.freshness } : {}),
        });
        let outcome: ResearchPortResult<{ query: string; hits: ResearchSearchHit[]; warnings: string[] }>;
        let thrownSearchError: unknown;
        try {
          outcome = await this.tools.search({
            queries: toRun,
            maxResults: run.profile === 'deep' ? 6 : 5,
            ...(freshnessFor(run.contract) ? { freshness: freshnessFor(run.contract) } : {}),
            context: searchContext,
          }, signal);
          this.endSpan(providerSpan, outcome.ok ? 'ok' : (outcome.failure?.retryable && signal.aborted ? 'cancelled' : 'error'), {
            ok: outcome.ok,
            ...(outcome.ok ? { hits: outcome.value.hits.length, providers: [...new Set(outcome.value.hits.map((hit) => hit.source))].slice(0, 5) } : { code: outcome.code }),
          });
        } catch (error) {
          thrownSearchError = error;
          const reason = error instanceof Error ? error.message : String(error);
          outcome = {
            ok: false,
            code: 'search_rejected',
            message: reason,
            warnings: [],
            failure: {
              operation: 'search',
              providerCode: 'search_rejected',
              retryable: true,
            },
          };
          this.endSpan(providerSpan, 'error', { code: 'search_rejected' }, error);
        } finally {
          this.releaseSearchReservation(run, granted, toRun.length);
        }
        this.endSpan(dispatchSpan, outcome.ok ? 'ok' : 'error', {
          ok: outcome.ok,
          durationMs: Math.max(0, this.now() - searchStartedAt),
        }, outcome.ok ? undefined : new Error(outcome.message));
        this.record(
          run,
          'SEARCH_COMPLETED',
          outcome.ok
            ? `Search returned ${outcome.value.hits.length} candidate source${outcome.value.hits.length === 1 ? '' : 's'}.`
            : `Search failed (${outcome.code}).`,
          {
            nodeId: node.id,
            ok: outcome.ok,
            intent: searchContext.academic ? 'academic' : 'general',
            durationMs: Math.max(0, this.now() - searchStartedAt),
            ...(outcome.ok
              ? {
                  hits: outcome.value.hits.length,
                  providers: [...new Set(outcome.value.hits.map((hit) => hit.provider ?? hit.source))].slice(0, 8),
                }
              : { code: outcome.code, failure: outcome.failure ?? null }),
            ...this.budgetSnapshot(run),
          },
        );

        const normalizeSpan = this.startSpan('research.search.normalize', 'validate', {
          ok: outcome.ok,
          hits: outcome.ok ? outcome.value.hits.length : 0,
          warnings: outcome.warnings.length,
        }, node.id);
        if (outcome.ok) {
          successfulSearchCount += 1;
          run.usage.searchResponses = (run.usage.searchResponses ?? 0) + 1;
          run.usage.searchResultHits = (run.usage.searchResultHits ?? 0) + outcome.value.hits.length;
          sourcesDiscovered += outcome.value.hits.length;
        } else {
          run.usage.searchFailures = (run.usage.searchFailures ?? 0) + 1;
        }

        if (!outcome.ok) {
          if (
            isStaleChunkError(outcome.message)
            || outcome.code === 'transport_unavailable'
            || outcome.code === 'unavailable'
          ) {
            run.backendError = outcome.message;
          }
          const normalized = this.searchFailure(run, node.id, 'search', outcome.code, outcome.message, outcome.failure, {
            warnings: outcome.warnings,
            durationMs: Math.max(0, this.now() - searchStartedAt),
            ...(thrownSearchError !== undefined ? { error: thrownSearchError } : {}),
          });
          lastFailureDiagnostic = normalized;
          lastFailure = `Search failed (${outcome.code}): ${this.describeSearchFailure(normalized)}`;
          run.warnings.push(`${short(node.question, 60)}: ${lastFailure}`);
          this.endSpan(normalizeSpan, 'error', { code: outcome.code, retryable: normalized.retryable });
          continue;
        }
        run.warnings.push(...outcome.warnings);
        if (outcome.value.hits.length === 0) {
          lastFailure = 'The search returned no usable results.';
          this.recordDiagnostic({
            level: 'info',
            category: 'search',
            event: 'research.search.empty',
            message: `Search succeeded but returned no usable results (${toRun.length} quer${toRun.length === 1 ? 'y' : 'ies'}).`,
            operation: 'research.search.normalize',
            taskId: node.id,
            metadata: {
              operation: 'search',
              queries: toRun.length,
              warnings: outcome.warnings.slice(0, 3),
              remainingSearchBudget: Math.max(0, run.contract.budget.maxSearches - run.usage.searches),
            },
          });
          this.endSpan(normalizeSpan, 'ok', { hits: 0, empty: true });
          continue;
        }
        this.endSpan(normalizeSpan, 'ok', { hits: outcome.value.hits.length, warnings: outcome.warnings.length });

        this.record(run, 'SOURCE_DISCOVERED', `Found ${outcome.value.hits.length} candidate sources.`, {
          nodeId: node.id,
          sources: outcome.value.hits.slice(0, 8).map((hit) => ({ title: hit.title, url: hit.url, domain: hit.source })),
        });

        const rankSpan = this.startSpan('research.source.rank', 'dispatch', {
          candidates: outcome.value.hits.length,
          requiredCategories: run.contract.sourceRequirements.length,
        }, node.id);
        const ranked = this.rankHits(run, node, outcome.value.hits);
        this.endSpan(rankSpan, 'ok', { ranked: ranked.length });
        const openLimit = Math.max(0, (run.profile === 'deep' ? 3 : 2) - openedDocs);
        const openBatchSize = this.reserveOpens(run, Math.min(openLimit, ranked.length), this.closingReserveFor(node));
        const candidatesToOpen = ranked.slice(0, openBatchSize);

        if (candidatesToOpen.length > 0 && !control.paused && !control.cancelled && !signal.aborted) {
          const openResults = await Promise.all(candidatesToOpen.map(async (hit) => {
            const openSpan = this.startSpan('research.page.open', 'source', {
              sourceDomain: hit.source || 'unknown',
              hasHandle: Boolean(hit.handle),
            }, node.id);
            const startedAt = this.now();
            try {
              const opened = await this.tools.open(hit.handle ? { handle: hit.handle } : { url: hit.url }, signal);
              if (!opened.ok) {
                const normalized = this.searchFailure(run, node.id, 'open', opened.code, opened.message, opened.failure, {
                  warnings: opened.warnings,
                  durationMs: Math.max(0, this.now() - startedAt),
                  urlDomain: hit.source || 'unknown',
                });
                this.endSpan(openSpan, 'error', { code: opened.code, sourceDomain: hit.source || 'unknown' }, new Error(opened.message));
                return { hit, opened, normalized };
              }
              this.endSpan(openSpan, 'ok', { sourceDomain: hit.source || 'unknown', textChars: opened.value.text.length });
              return { hit, opened, normalized: null as NormalizedError | null };
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              const opened: ResearchPortResult<ResearchDocument> = {
                ok: false,
                code: 'open_rejected',
                message: reason,
                warnings: [],
                failure: { operation: 'open', providerCode: 'open_rejected', retryable: true },
              };
              const normalized = this.searchFailure(run, node.id, 'open', 'open_rejected', reason, opened.failure, {
                durationMs: Math.max(0, this.now() - startedAt),
                urlDomain: hit.source || 'unknown',
                error,
              });
              this.endSpan(openSpan, 'error', { code: 'open_rejected', sourceDomain: hit.source || 'unknown' }, error);
              return { hit, opened, normalized };
            }
          }));
          this.releaseOpenReservation(run, openBatchSize);

          let interrupted = false;
          for (const result of openResults) {
            const hit = result.hit;
            if (control.paused || control.cancelled || signal.aborted) {
              interrupted = true;
              continue;
            }
            if (!result.opened.ok) {
              run.usage.openFailures = (run.usage.openFailures ?? 0) + 1;
              extractionFailures += 1;
              if (result.normalized) lastFailureDiagnostic = result.normalized;
              const reason = result.normalized
                ? this.describeSearchFailure(result.normalized)
                : `${result.opened.code}: ${result.opened.message}`;
              run.warnings.push(`Could not open ${hit.source || hit.url}: ${reason}`);
              this.record(run, 'SOURCE_BLOCKED', `Source inaccessible (${result.opened.code}): ${hit.source || hit.url}`, {
                nodeId: node.id,
                url: hit.url,
                domain: hit.source,
                provider: hit.provider ?? null,
                code: result.opened.code,
                failure: result.opened.failure ?? null,
                reason,
              });
              continue;
            }
            run.usage.opens += 1;
            openedDocs += 1;
            if (control.paused || control.cancelled || signal.aborted) {
              interrupted = true;
              continue;
            }
            const ingestSpan = this.startSpan('research.evidence.ingest', 'evidence', {
              sourceDomain: result.opened.value.domain,
              passages: result.opened.value.passages.length,
              textChars: result.opened.value.text.length,
            }, node.id);
            try {
              const ingested = this.ingestDocument(run, node, result.opened.value, evidence);
              newClaims += ingested.newClaims;
              if (ingested.newClaims === 0) extractionFailures += 1;
              this.endSpan(ingestSpan, ingested.newClaims > 0 ? 'ok' : 'error', {
                claims: ingested.newClaims,
                sourceId: ingested.sourceId || null,
              });
            } catch (error) {
              extractionFailures += 1;
              this.endSpan(ingestSpan, 'error', {}, error);
              throw error;
            }
          }

          if (interrupted) {
            investigation.block(node.id, 'Interrupted after opening a source; safe to resume.', this.now());
            this.endSpan(investigationSpan, 'cancelled', {
              interrupted: true,
              openedDocs,
              newClaims,
              queryCount,
              extractionFailures,
            });
            return;
          }
        } else if (openBatchSize > 0) {
          this.releaseOpenReservation(run, openBatchSize);
        }

        if (newClaims > 0) break;
        lastFailure = openedDocs > 0
          ? 'Pages opened, but no passage addressed this question.'
          : 'No result page could be opened.';
      }

      // A page opened for one question often contains evidence for another.
      // Re-read stored passages for this question instead of refetching the
      // same URL or paying for a duplicate search.
      if (newClaims === 0) {
        newClaims = this.ingestExistingPassages(run, node, evidence);
        if (newClaims > 0) {
          run.evidence = evidence.toJSON();
          this.record(run, 'EVIDENCE_EXTRACTED', `Reused stored passages for ${short(node.question, 80)}.`, {
            nodeId: node.id,
            claims: newClaims,
            reused: true,
          });
        }
      }

      // A concurrent sibling investigation may have ingested claims for this
      // question while this one was searching. Re-check shared evidence before
      // declaring failure: a duplicate page or claim is not an unanswered
      // question, and this node must not be failed for work already done.
      if (newClaims === 0 && !control.paused && !control.cancelled && !signal.aborted) {
        const answered = evidence.allClaims().filter((claim) => claim.questionId === node.questionId);
        if (answered.length > 0) {
          newClaims = answered.length;
          run.evidence = evidence.toJSON();
          this.record(run, 'EVIDENCE_EXTRACTED', `Reused ${answered.length} stored claim${answered.length === 1 ? '' : 's'} for ${short(node.question, 80)}.`, {
            nodeId: node.id,
            claims: answered.length,
            reused: true,
          });
        }
      }

      if (control.paused || control.cancelled || signal.aborted) {
        investigation.block(node.id, 'Interrupted by pause or cancel; safe to resume.', this.now());
        this.record(run, 'INVESTIGATION_FAILED', `Paused during: ${short(node.question)}`, { nodeId: node.id, interrupted: true });
        this.endSpan(investigationSpan, 'cancelled', {
          interrupted: true,
          queryCount,
          successfulSearchCount,
          openedDocs,
          extractionFailures,
          newClaims,
        });
        return;
      }

      const investigationStats = {
        nodeId: node.id,
        worker: node.worker,
        queryCount,
        successfulSearchCount,
        sourcesDiscovered,
        openedDocs,
        extractionFailures,
        claims: newClaims,
      };
      if (newClaims > 0) {
        investigation.complete(
          node.id,
          `${openedDocs} source${openedDocs === 1 ? '' : 's'}, ${newClaims} claim${newClaims === 1 ? '' : 's'}`,
          this.now(),
        );
        this.record(
          run,
          'INVESTIGATION_COMPLETED',
          `${short(node.question)} — ${newClaims} claim${newClaims === 1 ? '' : 's'} from ${openedDocs} source${openedDocs === 1 ? '' : 's'}.`,
          { nodeId: node.id, claims: newClaims, sources: openedDocs, diagnostics: investigationStats },
        );
        if ((node.attempts ?? 0) > 0 || recoveryAttempt > 0) {
          this.record(run, 'RECOVERY_COMPLETED', `Recovered investigation: ${short(node.question, 90)}`, {
            nodeId: node.id,
            claims: newClaims,
            sources: openedDocs,
            ...this.budgetSnapshot(run),
          });
        }
        this.endSpan(investigationSpan, 'ok', investigationStats);
      } else {
        investigation.fail(node.id, lastFailure, this.now());
        const failureNormalized = lastFailureDiagnostic
          ?? normalizeError(new Error(lastFailure), {
            component: 'research-engine',
            operation: 'research.investigation.execute',
            stage: 'evidence',
            branch: 'evidence',
            details: { ...investigationStats, lastFailure, safeState: this.safeRunState(run) },
          });
        run.lastFailure = failureNormalized;
        this.record(run, 'INVESTIGATION_FAILED', `${short(node.question)} — ${lastFailure}`, {
          nodeId: node.id,
          reason: lastFailure,
          diagnostics: investigationStats,
          lastSuccessfulState: { openedDocs, newClaims, queryCount, successfulSearchCount },
          error: failureNormalized,
        });
        this.recordDiagnostic({
          level: 'error',
          category: lastFailureDiagnostic?.recovery?.action === 'fix_contract' ? 'immutable_mutation' : lastFailureDiagnostic ? 'search' : 'evidence',
          event: 'research.investigation.failed',
          message: `Investigation failed: ${lastFailure}`,
          operation: 'research.investigation.execute',
          taskId: node.id,
          normalizedError: failureNormalized,
          metadata: {
            ...investigationStats,
            lastSuccessfulState: { openedDocs, newClaims, queryCount, successfulSearchCount },
            safeState: this.safeRunState(run),
          },
        });
        this.endSpan(investigationSpan, 'error', investigationStats, new Error(lastFailure));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (signal.aborted) {
        investigation.block(node.id, 'Interrupted; safe to resume.', this.now());
        this.endSpan(investigationSpan, 'cancelled', { aborted: true, openedDocs, newClaims, queryCount });
        return;
      }
      const immutableCapture = captureImmutableMutation(error, {
        component: 'research-engine',
        operation: 'research.investigation.execute',
        stage: run.stage,
        runId: run.runId ?? null,
        taskId: node.id,
        boundaries: [
          { label: 'investigationNode', value: node },
          { label: 'evidenceGraph', value: evidence },
          { label: 'researchContract', value: run.contract },
        ],
      });
      const normalized = normalizeError(error, {
        component: 'research-engine',
        operation: 'research.investigation.execute',
        stage: run.stage,
        branch: 'worker',
        details: {
          nodeId: node.id,
          ...(immutableCapture ? { immutableCapture } : {}),
          worker: node.worker,
          questionChars: node.question.length,
          queryCount,
          successfulSearchCount,
          sourcesDiscovered,
          openedDocs,
          extractionFailures,
          claims: newClaims,
          lastSuccessfulState: { openedDocs, newClaims, queryCount, successfulSearchCount },
          safeState: this.safeRunState(run),
        },
      });
      investigation.fail(node.id, `Investigation failed: ${short(message, 100)}`, this.now());
      run.lastFailure = normalized;
      run.warnings.push(`${short(node.question, 60)}: investigation failed: ${message}`);
      this.record(run, 'INVESTIGATION_FAILED', `Investigation failed: ${short(message, 140)}`, {
        nodeId: node.id,
        error: normalized,
        lastSuccessfulState: { openedDocs, newClaims, queryCount, successfulSearchCount },
      });
      this.recordDiagnostic({
        level: 'error',
        category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'worker_execution',
        event: 'research.investigation.failed',
        message: `Investigation failed: ${normalized.message}`,
        operation: 'research.investigation.execute',
        taskId: node.id,
        normalizedError: normalized,
        metadata: normalized.details,
      });
      this.endSpan(investigationSpan, 'error', { openedDocs, newClaims, queryCount }, error);
    }
  }

  private ingestDocument(
    run: ResearchRunState,
    node: InvestigationNode,
    doc: ResearchDocument,
    evidence: EvidenceGraph,
  ): { newClaims: number; sourceId: string } {
    const extractSpan = this.startSpan('research.document.extract', 'document', {
      sourceDomain: doc.domain || 'unknown',
      textChars: doc.text.length,
      passages: doc.passages.length,
      accessible: doc.accessible,
    }, node.id);
    const subject = researchSubject(run.contract.objective);
    const entities = distinctiveTerms(subject).filter((entity) => !GENERIC_ENTITIES.has(entity));
    const opening = `${doc.title} ${doc.text.slice(0, 4000)}`.toLowerCase();
    const entityMatch = entities.some((entity) => opening.includes(entity));
    const subjectTerms = claimTerms(subjectPhrase(subject));
    const subjectMatches = subjectTerms.filter((term) => opening.includes(term)).length;
    // The noun phrase must actually appear; one shared acronym does not count.
    const subjectMatch = subjectTerms.length >= 2 ? subjectMatches >= 2 : subjectMatches >= 1;
    const nodeQuestionTerms = claimTerms(node.question);
    const questionMatches = nodeQuestionTerms.filter((term) => opening.includes(term)).length;
    if (!subjectMatch && (entities.length === 0 || !entityMatch) && questionMatches < 1 && subjectMatches < 1) {
      run.warnings.push(`Skipped unrelated page ${doc.domain}: it did not match the research subject.`);
      this.endSpan(extractSpan, 'error', { unrelated: true, claims: 0, reason: 'subject_mismatch' });
      return { newClaims: 0, sourceId: '' };
    }

    const assessment = assessSource({
      url: doc.finalUrl,
      domain: doc.domain,
      title: doc.title,
      trust: doc.trust,
      ...(doc.publishedAt ? { publishedAt: doc.publishedAt } : {}),
      fetchedAt: doc.fetchedAt,
      text: doc.text,
    });
    const { source, duplicate } = evidence.addSource({
      url: doc.finalUrl,
      canonicalUrl: doc.url,
      domain: doc.domain,
      title: doc.title,
      category: assessment.category,
      trust: doc.trust,
      ...(doc.publishedAt ? { publishedAt: doc.publishedAt } : {}),
      fetchedAt: doc.fetchedAt,
      accessible: doc.accessible,
      text: doc.text,
      extractionQuality: assessment.extractionQuality,
      selfInterested: assessment.selfInterested,
      assessment: assessment.assessment,
    });

    if (duplicate) {
      this.endSpan(extractSpan, 'ok', { duplicate: true, claims: 0 });
      return { newClaims: 0, sourceId: source.id };
    }

    this.record(run, 'SOURCE_INSPECTED', `Inspected ${doc.domain}: ${short(doc.title, 80)}`, {
      nodeId: node.id,
      sourceId: source.id,
      url: doc.url,
      category: source.category,
      independence: source.independence,
      quality: source.extractionQuality,
    });

    const existing = new Set(evidence.allClaims().map((claim) => claimSimilarityKey(claim.statement)));
    const questionTerms = new Set(claimTerms(node.question));
    const candidates: Array<{
      statement: string;
      charRange: [number, number];
      critical: boolean;
      passageId: string;
      overlap: number;
      key: string;
    }> = [];

    const claimExtractSpan = this.startSpan('research.claim.extract', 'claim', {
      passages: doc.passages.length,
      existingClaims: existing.size,
    }, node.id);
    for (const passage of doc.passages) {
      const passageId = `${source.id}_${passage.chunkId}`;
      evidence.addPassage({
        id: passageId,
        sourceId: source.id,
        chunkId: passage.chunkId,
        charRange: passage.charRange,
        text: passage.text,
      });
      for (const candidate of extractAtomicClaims(passage.text)) {
        const key = claimSimilarityKey(candidate.statement);
        if (existing.has(key)) continue;
        const terms = claimTerms(candidate.statement);
        const overlap = terms.filter((term) => questionTerms.has(term)).length;
        if (overlap === 0) continue;
        candidates.push({
          statement: candidate.statement,
          // Claim offsets are relative to the stored passage text: that is what
          // verification re-reads. Document offsets would point at the wrong
          // span as soon as a source is split into more than one chunk.
          charRange: [candidate.charRange[0], candidate.charRange[1]],
          critical: candidate.critical,
          passageId,
          overlap,
          key,
        });
      }
    }

    this.endSpan(claimExtractSpan, 'ok', { candidates: candidates.length, passages: doc.passages.length });
    candidates.sort((a, b) => b.overlap - a.overlap || Number(b.critical) - Number(a.critical));
    const limit = run.profile === 'deep' ? 5 : 3;
    let added = 0;
    for (const candidate of candidates.slice(0, limit)) {
      if (existing.has(candidate.key)) continue;
      existing.add(candidate.key);
      const claim = evidence.addClaim({
        statement: candidate.statement,
        questionId: this.bestQuestionFor(run, candidate.statement, doc.title, node.questionId) ?? node.questionId,
        sourceId: source.id,
        passageId: candidate.passageId,
        charRange: candidate.charRange,
        critical: candidate.critical,
        at: this.now(),
      });
      added += 1;
      this.record(run, 'CLAIM_CREATED', `Claim: ${short(candidate.statement, 100)}`, {
        claimId: claim.id,
        nodeId: node.id,
        critical: claim.critical,
        sourceId: source.id,
      });
    }

    this.record(run, 'EVIDENCE_EXTRACTED', `${added} claim${added === 1 ? '' : 's'} extracted from ${doc.domain}.`, {
      nodeId: node.id,
      claims: added,
      sourceId: source.id,
    });

    this.endSpan(extractSpan, added > 0 ? 'ok' : 'error', {
      sourceDomain: doc.domain || 'unknown',
      claims: added,
      candidates: candidates.length,
    });
    return { newClaims: added, sourceId: source.id };
  }

  /**
   * Extract claims for a question from passages already stored by another
   * investigation. Nothing is refetched and every new claim keeps the exact
   * passage it came from, so verification and citation checks are unchanged.
   */
  private ingestExistingPassages(
    run: ResearchRunState,
    node: InvestigationNode,
    evidence: EvidenceGraph,
  ): number {
    const existing = new Set(evidence.allClaims().map((claim) => claimSimilarityKey(claim.statement)));
    const questionTerms = new Set(claimTerms(node.question));
    const limit = run.profile === 'deep' ? 5 : 3;
    let added = 0;

    for (const passage of run.evidence.passages) {
      const source = evidence.getSource(passage.sourceId);
      if (!source?.accessible) continue;
      for (const candidate of extractAtomicClaims(passage.text)) {
        const key = claimSimilarityKey(candidate.statement);
        if (existing.has(key)) continue;
        const terms = claimTerms(candidate.statement);
        if (!terms.some((term) => questionTerms.has(term))) continue;
        existing.add(key);
        evidence.addClaim({
          statement: candidate.statement,
          questionId: this.bestQuestionFor(run, candidate.statement, source.title, node.questionId) ?? node.questionId,
          sourceId: source.id,
          passageId: passage.id,
          charRange: candidate.charRange,
          critical: candidate.critical,
          at: this.now(),
        });
        added += 1;
        if (added >= limit) return added;
      }
    }

    return added;
  }

  /**
   * Pick the contract question a claim best answers. Source titles are part
   * of the signal because a passage often omits the subject its page names.
   */
  private bestQuestionFor(
    run: ResearchRunState,
    statement: string,
    title: string,
    preferredQuestionId?: string,
  ): string | undefined {
    const statementTerms = new Set(claimTerms(statement));
    const titleTerms = new Set(claimTerms(title));
    let best: { id: string; score: number } | undefined;

    for (const question of run.contract.subQuestions) {
      const terms = new Set(claimTerms(question.question));
      let score = 0;
      for (const term of statementTerms) if (terms.has(term)) score += 1;
      for (const term of titleTerms) if (terms.has(term)) score += 2;
      // The investigation that opened this page is the default attribution.
      // Another branch must beat it clearly to take the claim over.
      if (preferredQuestionId === question.id) score += 0.5;
      if (score === 0) continue;
      if (!best || score > best.score) best = { id: question.id, score };
    }

    return best?.id;
  }

  /* ── evidence maintenance ──────────────────────────────────────────── */

  private refreshCorroboration(run: ResearchRunState): void {
    const evidence = new EvidenceGraph(run.evidence);
    const claims = evidence.allClaims();
    const termSets: Array<Set<string>> = new Array(claims.length);
    const numSigs: string[] = new Array(claims.length);
    const sources: Array<ReturnType<EvidenceGraph['getSource']>> = new Array(claims.length);
    for (let i = 0; i < claims.length; i++) {
      const claim = claims[i]!;
      claim.corroboratedBySourceIds = [];
      termSets[i] = new Set(claimTerms(claim.statement));
      numSigs[i] = numericSignature(claim.statement);
      sources[i] = evidence.getSource(claim.sourceId);
    }

    for (let i = 0; i < claims.length; i++) {
      const a = claims[i]!;
      const sourceA = sources[i];
      const termsA = termSets[i]!;
      if (!sourceA || termsA.size === 0) continue;
      for (let j = i + 1; j < claims.length; j++) {
        const b = claims[j]!;
        if (a.sourceId === b.sourceId) continue;
        const sourceB = sources[j];
        if (!sourceB || sourceA.originKey === sourceB.originKey) continue;
        const termsB = termSets[j]!;
        if (termsB.size === 0) continue;
        if (numSigs[i] !== numSigs[j]) continue;
        let shared = 0;
        const smaller = termsA.size <= termsB.size ? termsA : termsB;
        const larger = termsA.size <= termsB.size ? termsB : termsA;
        for (const term of smaller) if (larger.has(term)) shared += 1;
        if (shared / smaller.size < 0.72) continue;
        if (!a.corroboratedBySourceIds.includes(b.sourceId)) a.corroboratedBySourceIds.push(b.sourceId);
        if (!b.corroboratedBySourceIds.includes(a.sourceId)) b.corroboratedBySourceIds.push(a.sourceId);
        evidence.link(a.id, b.id, 'CORROBORATES');
        evidence.link(b.id, a.id, 'CORROBORATES');
      }
    }

    run.evidence = evidence.toJSON();
  }

  private refreshClaimStatuses(run: ResearchRunState): void {
    const evidence = new EvidenceGraph(run.evidence);
    const timeSensitive = isTimeSensitiveContract(run.contract);
    const required = independentRequirement(run.contract);
    const questions = new Map(run.contract.subQuestions.map((question) => [question.id, question]));

    for (const claim of evidence.allClaims()) {
      const source = evidence.sourceFor(claim);
      const passage = evidence.passageFor(claim);
      const origins = evidence.independentOrigins(claim);
      const contradictionCount = evidence.allContradictions().filter(
        (record) => record.claimIds.includes(claim.id),
      ).length;
      const questionTerms = claimTerms(questions.get(claim.questionId)?.question ?? '');
      const verification = verifyClaimAgainstPassage(claim, passage?.text ?? '', source, {
        questionTerms,
        independentOrigins: origins.length,
        timeSensitive,
        now: this.now(),
      });
      claim.qualifications = [...new Set(verification.qualifications)];
      claim.confidence = clamp(
        (verification.passageSupports ? 0.45 : 0)
        + (verification.accessible ? 0.15 : 0)
        + Math.min(0.3, origins.length * 0.15)
        + (verification.relevant ? 0.1 : 0)
        // Primary/official sources rank slightly above a recap of the same
        // claim; aggregators rank slightly below. Never a substitute for
        // corroboration, which is counted by independent origins above.
        + trustAdjustment(source?.domain)
        - (verification.outdated ? 0.1 : 0)
        - (contradictionCount > 0 ? 0.1 : 0),
        0,
        1,
      );
      const next = statusForClaim({
        verification,
        contradictionCount,
        critical: claim.critical,
        independentRequired: required,
      });
      if (next !== claim.status) {
        evidence.setClaimStatus(claim.id, next, this.now());
        this.record(run, 'CLAIM_VERIFIED', `${next}: ${short(claim.statement, 90)}`, {
          claimId: claim.id,
          status: next,
          issues: verification.issues,
          origins: origins.length,
        });
      }
    }

    run.evidence = evidence.toJSON();
  }

  private refreshContradictions(run: ResearchRunState): void {
    const evidence = new EvidenceGraph(run.evidence);
    const detected = detectContradictions(evidence.allClaims());
    for (const record of detected) {
      const created = evidence.addContradiction(record);
      if (created.kind === 'temporal' && !created.resolved) {
        evidence.resolveContradiction(created.id, 'The claims describe different periods; both can be correct, with the newer evidence preferred for current questions.');
      }
      this.record(run, 'CONFLICT_DETECTED', created.description, {
        contradictionId: created.id,
        kind: created.kind,
        claimIds: created.claimIds,
        resolved: created.resolved,
      });
    }
    run.evidence = evidence.toJSON();
  }

  private refreshChallenges(run: ResearchRunState): void {
    const investigation = new InvestigationGraph(run.investigation);
    for (const challenge of run.challenges) {
      if (challenge.status !== 'open') continue;
      const node = investigation.all().find(
        (item) => item.kind === 'adversarial' && item.targetClaimId === challenge.claimId,
      );
      if (!node) continue;
      if (node.status === 'completed') {
        const contradicting = run.evidence.claims.filter(
          (claim) => claim.contradictingEvidenceIds.includes(challenge.claimId),
        ).length;
        challenge.status = 'resolved';
        challenge.finding = contradicting > 0
          ? `Counter-investigation found ${contradicting} conflicting claim${contradicting === 1 ? '' : 's'}; the provisional conclusion is contested.`
          : `Counter-investigation (${node.lastOutcome ?? 'completed'}) found no contradictory passage; the conclusion survives this challenge, not every possible challenge.`;
        this.record(run, 'VERIFICATION_COMPLETED', `Adversarial check for ${challenge.claimId}: ${short(challenge.finding, 120)}`, {
          challengeId: challenge.id,
          claimId: challenge.claimId,
        });
      } else if (node.status === 'failed' || node.status === 'cancelled') {
        challenge.status = 'investigated';
        challenge.finding = `The counter-investigation could not retrieve usable evidence (${node.lastOutcome ?? 'no result'}); independence of this conclusion remains unverified.`;
        this.record(run, 'VERIFICATION_COMPLETED', `Adversarial check incomplete for ${challenge.claimId}.`, {
          challengeId: challenge.id,
          claimId: challenge.claimId,
        });
      }
    }
    run.investigation = investigation.toJSON();
  }

  /* ── adaptive expansion ────────────────────────────────────────────── */

  private expand(run: ResearchRunState): void {
    const investigation = new InvestigationGraph(run.investigation);
    const evidence = new EvidenceGraph(run.evidence);
    const cap = Math.ceil(run.contract.budget.maxInvestigations * 1.5);
    const subject = researchSubject(run.contract.objective);
    let added = 0;

    const addNode = (
      question: string,
      kind: InvestigationNodeKind,
      worker: ResearchWorkerRole,
      importance: number,
      questionId: string,
      extra: { targetClaimId?: string; evidenceRequirements?: string[] } = {},
    ): boolean => {
      if (investigation.size >= cap) return false;
      if (investigation.hasSimilarQuestion(question, kind)) return false;
      if (investigation.all().some((node) => questionSimilarity(node.question, question) >= 0.86)) return false;
      const node = investigation.addNode({
        question,
        objective: run.contract.objective,
        kind,
        questionId,
        importance,
        worker,
        evidenceRequirements: extra.evidenceRequirements ?? ['A directly relevant source passage'],
        querySeeds: querySeedsFor(question, run.contract),
        ...(extra.targetClaimId ? { targetClaimId: extra.targetClaimId } : {}),
        at: this.now(),
      });
      added += 1;
      this.record(run, 'INVESTIGATION_NODE_CREATED', `${kind === 'adversarial' ? 'Counter-investigation' : 'New investigation'}: ${short(question)}`, {
        nodeId: node.id,
        worker: node.worker,
        questionId: node.questionId,
      });
      return true;
    };

    // Unanswered questions get a second, primary-source-oriented attempt.
    for (const question of run.contract.subQuestions) {
      const claims = evidence.byQuestion(question.id);
      if (claims.length > 0) continue;
      const nodes = investigation.byQuestion(question.id);
      if (nodes.length >= 2) continue;
      addNode(
        `Find a primary source that directly answers: ${question.question}`,
        'task',
        'web',
        clamp(question.importance * 0.9, 0.2, 1),
        question.id,
        { evidenceRequirements: ['A primary or official source', 'A dated statement'] },
      );
    }

    // Missing source categories become explicit investigations.
    const present = evidence.categoriesPresent();
    for (const requirement of run.contract.sourceRequirements) {
      if (requirement.kind === 'any') {
        const origins = new Set(run.evidence.sources.map((source) => source.originKey)).size;
        if (origins < requirement.minimum) {
          addNode(`${subject} independent analysis`, 'requirement', 'web', 0.75, run.contract.subQuestions[0]?.id ?? 'q1', {
            evidenceRequirements: ['An origin independent of the first source found'],
          });
        }
        continue;
      }
      if (present.has(requirement.kind as SourceCategory)) continue;
      const worker: ResearchWorkerRole = requirement.kind === 'academic'
        ? 'academic'
        : requirement.kind === 'technical'
          ? 'technical'
          : 'web';
      const focus = requirement.kind === 'academic'
        ? `${subject} peer reviewed study`
        : requirement.kind === 'technical'
          ? `${subject} documentation repository`
          : requirement.kind === 'news'
            ? `${subject} announcement report`
            : requirement.kind === 'official'
              ? `${subject} official site`
              : `${subject} primary source`;
      addNode(`Find ${requirement.kind} evidence: ${focus}`, 'requirement', worker, 0.78, run.contract.subQuestions[0]?.id ?? 'q1', {
        evidenceRequirements: [requirement.description],
      });
    }

    // Unresolved contradictions get a targeted investigation.
    for (const contradiction of run.evidence.contradictions) {
      if (contradiction.resolved || contradiction.investigationId) continue;
      const claim = evidence.getClaim(contradiction.claimIds[0]);
      const question = `Why do the sources disagree about: ${short(claim?.statement ?? contradiction.description, 90)}?`;
      const created = addNode(question, 'task', 'contradiction', 0.82, claim?.questionId ?? run.contract.subQuestions[0]?.id ?? 'q1', {
        evidenceRequirements: ['An independent source that resolves the discrepancy', 'The method behind each conflicting figure'],
      });
      if (created) {
        const graph = new InvestigationGraph(run.investigation);
        const node = graph.all().find((item) => item.question === question);
        if (node) {
          const latestEvidence = new EvidenceGraph(run.evidence);
          latestEvidence.setContradictionInvestigation(contradiction.id, node.id);
          run.evidence = latestEvidence.toJSON();
        }
      }
    }

    // Deep research must attempt to falsify its most consequential finding.
    if (run.profile === 'deep' && !run.challenges.some((challenge) => challenge.status === 'open')
      && !investigation.all().some((node) => node.kind === 'adversarial')) {
      const candidate = evidence.allClaims()
        .filter((claim) => (claim.status === 'verified' || claim.status === 'supported') && claim.critical)
        .sort((a, b) => b.confidence - a.confidence)[0];
      if (candidate) {
        const question = `What evidence refutes or qualifies: "${short(candidate.statement, 200)}"?`;
        const created = addNode(question, 'adversarial', 'contradiction', 0.8, candidate.questionId, {
          targetClaimId: candidate.id,
          evidenceRequirements: ['Counterexample, critical evaluation or independent measurement'],
        });
        if (created) {
          const challenge: AdversarialChallenge = {
            id: newResearchId('adv'),
            claimId: candidate.id,
            question,
            kind: 'counterevidence',
            status: 'open',
            createdAt: new Date(this.now()).toISOString(),
          };
          run.challenges.push(challenge);
          this.record(run, 'ADVERSARIAL_CHALLENGE', `Challenging: ${short(candidate.statement, 110)}`, {
            challengeId: challenge.id,
            claimId: candidate.id,
          });
        }
      }
    }

    investigation.pruneRedundant();
    run.investigation = investigation.toJSON();
    if (added > 0) {
      this.record(run, 'FRONTIER_UPDATED', `Frontier expanded by ${added} investigation${added === 1 ? '' : 's'}.`, {
        added,
        ready: investigation.ready().length,
      });
    }
  }

  /* ── stopping, reporting, audit ────────────────────────────────────── */

  private evaluateCompletion(run: ResearchRunState): { complete: boolean; gaps: string[] } {
    const gaps: string[] = [];
    const answered = new Set(
      run.evidence.claims
        .filter((claim) => claim.status === 'supported' || claim.status === 'verified')
        .map((claim) => claim.questionId),
    );
    // A falsification question is not a coverage question: it is satisfied by
    // the adversarial criterion below, not by finding a claim that answers it.
    const coverageQuestions = run.contract.subQuestions.filter(
      (question) => !/\b(contradict|undermine|refute|refutes|falsif|challenge)\b/i.test(question.question),
    );
    const totalImportance = coverageQuestions.reduce((total, question) => total + question.importance, 0);
    const answeredImportance = coverageQuestions
      .filter((question) => answered.has(question.id))
      .reduce((total, question) => total + question.importance, 0);
    const coverage = totalImportance > 0 ? answeredImportance / totalImportance : 0;
    const threshold = completionCoverageThreshold(run.contract);
    if (coverage < threshold) {
      gaps.push(`question coverage ${Math.round(coverage * 100)}% is below the required ${Math.round(threshold * 100)}%`);
    }

    if (run.evidence.sources.length === 0) gaps.push('no source was successfully inspected');
    const categoryCounts = new Map<SourceCategory, number>();
    for (const source of run.evidence.sources) {
      categoryCounts.set(source.category, (categoryCounts.get(source.category) ?? 0) + 1);
    }
    const origins = new Set(run.evidence.sources.map((source) => source.originKey)).size;
    for (const requirement of run.contract.sourceRequirements) {
      if (requirement.kind === 'any') {
        if (origins < requirement.minimum) gaps.push(`${origins} independent origins found; ${requirement.minimum} required`);
        continue;
      }
      const count = categoryCounts.get(requirement.kind as SourceCategory) ?? 0;
      const needed = Math.max(1, requirement.minimum);
      if (count < needed) {
        gaps.push(needed === 1
          ? `no ${requirement.kind} source found`
          : `${count} ${requirement.kind} source${count === 1 ? '' : 's'} found; ${needed} required`);
      }
    }

    if (isTimeSensitiveContract(run.contract) && run.evidence.sources.length > 0) {
      const dated = run.evidence.sources.filter((source) => Boolean(source.publishedAt)).length;
      if (dated === 0) gaps.push('no inspected source has a publication date; recency cannot be verified');
    }

    const critical = run.evidence.claims.filter((claim) => claim.critical);
    const unresolvedCritical = critical.filter((claim) => claim.status === 'unresolved' || claim.status === 'proposed');
    if (unresolvedCritical.length > 0) {
      gaps.push(`${unresolvedCritical.length} critical claim${unresolvedCritical.length === 1 ? '' : 's'} could not be verified`);
    }
    const contestedCritical = critical.filter((claim) => claim.status === 'contested');
    if (contestedCritical.length > 0) {
      gaps.push(`${contestedCritical.length} critical claim${contestedCritical.length === 1 ? ' is' : 's are'} contested by another source`);
    }
    if (run.evidence.claims.length === 0) gaps.push('no claim was extracted');
    if (run.evidence.claims.length > 0 && run.evidence.sources.length > 0 && run.usage.searchFailures && run.usage.searchResponses === 0) {
      gaps.push('all search requests failed');
    }

    if (run.profile === 'deep') {
      const open = run.challenges.filter((challenge) => challenge.status === 'open');
      if (run.challenges.length === 0) gaps.push('no adversarial challenge was executed');
      if (open.length > 0) gaps.push(`${open.length} adversarial challenge${open.length === 1 ? '' : 's'} still open`);
    }

    const complete = gaps.length === 0;
    run.completion = { complete, gaps };
    return run.completion;
  }

  private async finalize(run: ResearchRunState, outcome: 'completed' | 'paused' | 'cancelled'): Promise<void> {
    this.setStage(run, 'analyzing', 'Consolidating evidence and contradictions.');
    this.refreshCorroboration(run);
    const verifySpan = this.startSpan('research.claim.verify', 'claim', {
      claims: run.evidence.claims.length,
      phase: 'finalize',
    });
    this.refreshClaimStatuses(run);
    this.endSpan(verifySpan, 'ok', {
      verified: run.evidence.claims.filter((claim) => claim.status === 'verified' || claim.status === 'supported').length,
    });
    const contradictionSpan = this.startSpan('research.contradiction.investigate', 'claim', {
      contradictions: run.evidence.contradictions.length,
      phase: 'finalize',
    });
    this.refreshContradictions(run);
    this.refreshChallenges(run);
    this.endSpan(contradictionSpan, 'ok', {
      contradictions: run.evidence.contradictions.length,
      resolvedChallenges: run.challenges.filter((challenge) => challenge.status !== 'open').length,
    });

    this.setStage(run, 'verifying', 'Re-reading cited passages and adversarial checks.');
    const supported = run.evidence.claims.filter((claim) => claim.status === 'verified' || claim.status === 'supported').length;
    this.record(run, 'VERIFICATION_COMPLETED', `Verified ${supported} of ${run.evidence.claims.length} extracted claims.`, {
      supported,
      total: run.evidence.claims.length,
      contradictions: run.evidence.contradictions.length,
    });

    if (run.evidence.sources.length > 0 || run.evidence.claims.length > 0) {
      const compactionSpan = this.startSpan('research.context.compact', 'synthesis', {
        claims: run.evidence.claims.length,
        sources: run.evidence.sources.length,
      });
      try {
        const compacted = await compactResearchContext(run, {
          archiveStore: this.archiveStore,
          sessionId: run.conversationId,
          contextWindow: this.contextWindow,
        });
        if (compacted.integrity.ok) {
          run.contextCompaction = {
            summary: compacted.summary,
            note: compacted.note,
            archiveIds: compacted.archiveIds,
            integrityOk: true,
            updatedAt: this.now(),
          };
          this.endSpan(compactionSpan, 'ok', { archived: compacted.archiveIds.length });
          this.record(run, 'CONTEXT_COMPACTED', `Context projection kept ${compacted.summary.verifiedFacts.length} verified and ${compacted.summary.unverified.length} unverified claim(s); ${compacted.archiveIds.length} source(s) archived.`, {
            tokensBefore: compacted.report.tokensBefore,
            tokensAfter: compacted.report.tokensAfter,
            archived: compacted.archiveIds.length,
          });
        } else {
          this.endSpan(compactionSpan, 'error', { issues: compacted.integrity.issues.length });
          run.warnings.push(`Context projection was rejected by integrity check: ${compacted.integrity.issues.join('; ')}`);
        }
      } catch (error) {
        this.endSpan(compactionSpan, 'error', {}, error);
        run.warnings.push(`Context projection failed; the evidence graph is unchanged: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    this.setStage(run, 'synthesizing', 'Compiling the cited dossier.');
    const synthesisSpan = this.startSpan('research.synthesis', 'synthesis', {
      claims: run.evidence.claims.length,
      sources: run.evidence.sources.length,
      profile: run.profile,
      outcome,
    });
    let dossier: ReturnType<typeof synthesizeDossier>;
    try {
      dossier = synthesizeDossier(run);
    } catch (error) {
      const immutableCapture = captureImmutableMutation(error, {
        component: 'research-engine',
        operation: 'research.synthesis',
        stage: 'synthesis',
        runId: run.runId ?? null,
        boundaries: [
          { label: 'researchRun', value: run },
          { label: 'evidenceState', value: run.evidence },
          { label: 'researchContract', value: run.contract },
        ],
      });
      const normalized = normalizeError(error, {
        component: 'research-engine',
        operation: 'research.synthesis',
        stage: 'synthesis',
        branch: 'synthesis',
        details: { profile: run.profile, outcome, safeState: this.safeRunState(run), ...(immutableCapture ? { immutableCapture } : {}) },
      });
      this.endSpan(synthesisSpan, 'error', { outcome }, error);
      run.error = `Synthesis failed: ${normalized.message}`;
      run.lastFailure = normalized;
      this.setStage(run, 'failed', short(run.error, 160));
      this.record(run, 'RESEARCH_FAILED', run.error, {
        complete: false,
        error: normalized,
        safeState: this.safeRunState(run),
      });
      this.recordDiagnostic({
        level: 'error',
        category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'synthesis',
        event: 'research.synthesis.failed',
        message: `Research synthesis failed: ${normalized.message}`,
        operation: 'research.synthesis',
        normalizedError: normalized,
        metadata: { safeState: this.safeRunState(run) },
      });
      run.usage.finishedAt = this.now();
      await this.persist(run);
      return;
    }

    if (this.model && run.profile === 'deep' && run.usage.modelCalls < run.contract.budget.maxModelCalls && dossier.keyFindings.length > 0) {
      const refineSpan = this.startSpan('research.synthesis', 'synthesis', { phase: 'model_summary', findings: dossier.keyFindings.length });
      try {
        run.usage.modelCalls += 1;
        const refined = await refineExecutiveSummary(dossier, this.model);
        if (refined.warning) run.warnings.push(refined.warning);
        dossier.executiveSummary = refined.summary;
        this.endSpan(refineSpan, 'ok', { refined: true, warning: Boolean(refined.warning) });
      } catch (error) {
        run.warnings.push(`Model summary failed; deterministic summary kept: ${error instanceof Error ? error.message : String(error)}`);
        const normalized = normalizeError(error, {
          component: 'research-engine',
          operation: 'research.synthesis.model_summary',
          stage: 'synthesis',
          branch: 'synthesis',
          details: { profile: run.profile, profilePhase: 'model_summary' },
        });
        this.recordDiagnostic({
          level: 'warn',
          category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'synthesis',
          event: 'research.synthesis.refine_failed',
          message: `Model summary failed; deterministic summary kept: ${normalized.message}`,
          operation: 'research.synthesis.model_summary',
          normalizedError: normalized,
          metadata: normalized.details,
        });
        this.endSpan(refineSpan, 'error', { refined: false }, error);
      }
    }
    this.endSpan(synthesisSpan, 'ok', { outcome, findings: dossier.keyFindings.length, sources: dossier.sources.length });

    run.dossier = dossier;
    this.record(run, 'REPORT_GENERATED', `Report generated: ${dossier.keyFindings.length} key findings, ${dossier.sources.length} sources.`, {
      dossier: renderDossierMarkdown(dossier),
      metrics: dossier.metrics,
    });
    this.record(run, 'DOSSIER_GENERATED', `Research dossier compiled for "${short(run.contract.objective, 90)}".`, {
      profile: run.profile,
      findings: dossier.keyFindings.length,
      sections: dossier.sections.length,
      sources: dossier.sources.length,
      contradictions: dossier.contradictions.length,
      unresolved: dossier.unresolvedQuestions.length,
      ...this.budgetSnapshot(run),
    });

    this.setStage(run, 'auditing', 'Checking citations, coverage and completeness.');
    const auditSpan = this.startSpan('research.citation.audit', 'citation', {
      findings: dossier.keyFindings.length,
      sources: dossier.sources.length,
    });
    let issues: string[];
    try {
      issues = auditDossier(dossier, run.contract, run);
      this.endSpan(auditSpan, 'ok', { issues: issues.length });
    } catch (error) {
      const normalized = normalizeError(error, {
        component: 'research-engine',
        operation: 'research.citation.audit',
        stage: 'synthesis',
        branch: 'verification',
        details: { findings: dossier.keyFindings.length, sources: dossier.sources.length },
      });
      this.recordDiagnostic({
        level: 'warn',
        category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'verification',
        event: 'research.citation.audit_failed',
        message: `Citation audit failed: ${normalized.message}`,
        operation: 'research.citation.audit',
        normalizedError: normalized,
        metadata: normalized.details,
      });
      this.endSpan(auditSpan, 'error', {}, error);
      issues = [`Citation audit could not complete: ${normalized.message}`];
    }
    if (issues.length > 0) {
      this.recordDiagnostic({
        level: 'warn',
        category: 'verification',
        event: 'research.citation.audit',
        message: `Citation audit reported ${issues.length} issue${issues.length === 1 ? '' : 's'}.`,
        operation: 'research.citation.audit',
        metadata: { issueCount: issues.length, issues: issues.slice(0, 8) },
      });
    }
    for (const issue of issues) run.warnings.push(`Audit: ${issue}`);
    run.warnings = [...new Set(run.warnings)].slice(0, 40);

    const completion = this.evaluateCompletion(run);
    this.record(run, 'COMPLETION_EVALUATED', completion.complete
      ? 'All research completion criteria are met.'
      : `Research incomplete: ${completion.gaps.join('; ')}.`, {
      complete: completion.complete,
      gaps: completion.gaps,
      ...this.budgetSnapshot(run),
    });
    run.usage.finishedAt = this.now();

    if (outcome === 'completed') {
      // No inspected source and no page-open attempt means the investigation
      // could not actually run (for example, the search provider failed). If
      // pages were attempted but inaccessible, keep the honest incomplete
      // dossier below: that is a documented gap, not a completed report.
      // `opens` counts successful opens now, so the attempt count decides here:
      // pages tried but unreachable stay an honest gap, while a backend that
      // never loaded cannot have produced a report at all.
      if (run.evidence.sources.length === 0 && (openAttempts(run) === 0 || run.backendError)) {
        // Lead with what actually went wrong. A coverage list is a consequence
        // of zero evidence, never the reason for it.
        const searchWarnings = [...new Set(
          run.warnings.filter((warning) => /search|provider|backend/i.test(warning)),
        )].slice(0, 3);
        run.error = run.backendError
          ? `Search backend unavailable: ${run.backendError}`
          : searchWarnings.length > 0
            ? `Research could not gather evidence: ${searchWarnings.join('; ')}`
            : `Research failed: ${completion.gaps.join('; ') || 'no usable sources were found'}`;
        this.setStage(run, 'failed', run.error);
        const normalized = run.lastFailure ?? normalizeError(run.error, {
          component: 'research-engine',
          operation: 'research.finalize',
          stage: 'synthesis',
          branch: 'synthesis',
          details: { safeState: this.safeRunState(run) },
        });
        run.lastFailure = normalized;
        this.record(run, 'RESEARCH_FAILED', run.error, {
          complete: false,
          gaps: completion.gaps,
          metrics: dossier.metrics,
          error: normalized,
        });
      } else if (completion.complete) {
        this.setStage(run, 'completed', 'All completion criteria met.');
        this.record(run, 'RESEARCH_COMPLETED', `Research complete: ${supported} supported claims from ${run.evidence.sources.length} sources.`, {
          complete: true,
          metrics: dossier.metrics,
        });
      } else {
        this.setStage(run, 'completed', `Stopped with ${completion.gaps.length} unmet criteria.`);
        this.record(
          run,
          'RESEARCH_COMPLETED',
          `Report produced, but the investigation is incomplete: ${completion.gaps.join('; ')}.`,
          { complete: false, gaps: completion.gaps, metrics: dossier.metrics },
        );
      }
    } else if (outcome === 'paused') {
      this.setStage(run, 'paused', 'Paused with a partial dossier; the checkpoint can be resumed.');
      this.record(run, 'RESEARCH_PAUSED', 'Research paused. Completed investigations and the partial dossier are saved.', {
        runId: run.runId,
        checkpoint: run.checkpoint,
      });
    } else {
      this.setStage(run, 'cancelled', 'Cancelled; completed work is preserved.');
    }

    await this.persist(run);
    await this.persistProject(run);
  }
}

export function createResearchEngine(deps: ResearchEngineDeps): ResearchEngine {
  return new ResearchEngine(deps);
}

export type { FrontierScore, ResearchUsage, ResearchClaim, InvestigationNode, ResearchContract, ResearchDossier, ContradictionRecord };
