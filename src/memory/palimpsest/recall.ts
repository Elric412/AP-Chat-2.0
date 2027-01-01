/**
 * Recall planning and candidate generation.
 *
 * Recall is planned like a query, not like a similarity search:
 *
 *   intent -> candidate generators -> RRF fusion -> validity filters
 *          -> rerank + MMR -> sufficiency -> tier escalation -> pack
 *
 * There is no LLM on the hot path and no UNIQUE step that can be silently
 * wrong: absence is returned as an explicit gap, and every item keeps the id
 * that the pack will cite.
 */

import {
  evaluateApplicability,
  evaluateDerivedApplicability,
  knownProjectNames,
  queryMentionsName,
  resolveActivationContext,
  type MemoryActivationContext,
} from './activation';
import { axesForClaim, axesForText } from './axes';
import { bm25RankIndexed } from './bm25';
import { cosine } from './embed';
import { shortId } from './hash';
import { compilePack, type PackSource } from './pack';
import type { PolicyConfig } from './policy';
import type { PalimpsestState } from './store';
import {
  buildIdfFromTokens,
  buildWeightedQueryTerms,
  estimateTokens,
  jaccardSimilaritySets,
  lexicalScorePrecomputed,
  redactSensitive,
  tokenize,
  truncate,
} from './text';
import type {
  Claim,
  ContextItem,
  ContextPack,
  Entity,
  LatencyClass,
  LedgerEvent,
  MemoryMode,
  RecallRejection,
  RecallRequest,
  RecallTier,
  RecallTrace,
  Trigger,
  TrustLevel,
  Volatility,
} from './types';

export type QuestionType =
  | 'current_state'
  | 'historical'
  | 'preference'
  | 'procedural'
  | 'episodic'
  | 'aggregation'
  | 'open_loop'
  | 'none';

export interface QueryPlan {
  query: string;
  tokens: string[];
  entities: Entity[];
  questionType: QuestionType;
  needsDeep: boolean;
  actionRisk: 'none' | 'low' | 'high';
}

export interface RecallDeps {
  policy: PolicyConfig;
  now: () => string;
  newId: () => string;
  latencyMs?: number;
  /**
   * Query vector for the dense channel. Supplied by the engine, which owns the
   * embedder and the latency policy; absent means the channel is skipped and
   * lexical/axis retrieval remains the fallback.
   */
  queryVector?: { model: string; dimensions: number; vector: number[] };
  /** Activation context supplied by the engine (resolved if omitted). */
  activation?: MemoryActivationContext;
}

export interface RecallOutcome {
  pack: ContextPack;
  trace: RecallTrace;
  activation: MemoryActivationContext;
  rejections: RecallRejection[];
}

interface Candidate {
  kind: ContextItem['kind'];
  id: string;
  text: string;
  section: PackSource['section'];
  axis?: string[];
  trust: TrustLevel;
  confidence: number;
  volatility: Volatility;
  timestamp: string;
  entityMatch: boolean;
  importance: number;
  utility?: { alpha: number; beta: number };
  score: number;
  tokens: number;
  chosenBy?: ContextItem['chosenBy'];
  activatedBy?: string;
  applicability?: ContextItem['applicability'];
}

interface PreparedRecall {
  scopeSet: Set<string>;
  asOf: string;
  asOfMs: number;
  historicalQuestion: boolean;
  entityById: Map<string, Entity>;
  planEntityIdSet: Set<string>;
  planEntityLowerNames: string[];
  predecessorBySupersededId: Map<string, Claim>;
  entityClaimCoverage: Map<string, { assertedOrDisputed: boolean; anyLive: boolean }>;
  claims: Claim[];
  events: LedgerEvent[];
  eventById: Map<string, LedgerEvent>;
  eventTokensById: Map<string, string[]>;
  rankedEventEntries: Array<[string, number]>;
  nonEventRankings: Map<string, number>[];
  baseNonEventCandidates: Candidate[];
  claimAxesById: Map<string, string[]>;
  activation: MemoryActivationContext;
  rejections: RecallRejection[];
  eligibleClaimIds: Set<string>;
  claimActivationById: Map<string, { activatedBy?: string; scope?: ContextItem['applicability'] }>;
}

const TIER_ORDER: readonly RecallTier[] = ['T0', 'T1', 'T2', 'T3'];

const MODE_PREDICATES: Record<MemoryMode, ReadonlySet<string>> = {
  chat: new Set(['prefers', 'dislikes', 'uses_tool', 'goal', 'aspiration', 'note', 'constraint:never']),
  coding: new Set(['uses_tool', 'prefers', 'dislikes', 'stopped_using', 'works_on', 'project_uses', 'has_role', 'constraint:never']),
  writing: new Set(['prefers', 'dislikes', 'goal', 'aspiration', 'constraint:never']),
  study: new Set(['goal', 'aspiration', 'prefers', 'works_on', 'has_role']),
  agent: new Set(['uses_tool', 'works_on', 'project_uses', 'constraint:never', 'prefers', 'dislikes', 'has_role', 'goal', 'aspiration']),
  research: new Set(['goal', 'works_on', 'prefers', 'has_role', 'constraint:never']),
};

const STABLE_PROFILE_PREDICATES = new Set([
  'prefers',
  'dislikes',
  'uses_tool',
  'stopped_using',
  'works_on',
  'project_uses',
  'goal',
  'aspiration',
  'lives_in',
  'works_at',
  'has_role',
]);

export function analyzeIntent(state: PalimpsestState, request: RecallRequest): QueryPlan {
  const query = request.query.text.trim();
  const queryLower = query.toLowerCase();
  const scopeSet = new Set(request.scopeIds);
  const entities = state.entities.filter(
    (entity) =>
      entity.userId === request.userId &&
      scopeSet.has(entity.scopeId) &&
      (queryLower.includes(entity.canonicalName.toLowerCase()) ||
        entity.aliases.some((alias) => queryLower.includes(alias.toLowerCase()))),
  );

  const tools = request.tools ?? [];
  const actionRisk = tools.some((tool) => tool.sensitivity === 'high')
    ? 'high'
    : tools.length > 0
      ? 'low'
      : 'none';

  return {
    query,
    tokens: tokenize(query),
    entities,
    questionType: classifyQuestion(query, request.mode, entities.length > 0),
    needsDeep: /\b(ever|every|all|how many|how often|timeline|history|across)\b/i.test(query),
    actionRisk,
  };
}

const NON_PERSONAL_HYPOTHETICAL =
  /\b(?:if your\b|if you (?:had|were|could)\b|what would happen if (?:humans?|everyone|the world|time|gravity)\b|imagine (?:you|we) could redesign\b|if your life were a\b)/i;

const PERSONAL_STATE_QUERY =
  /\b(?:(?:am|was|did|do|should) (?:i|we)\b|my (?:projects?|preferences?|goals?|stack|setup|workflow|tabs|indentation|commit messages?|package manager|database|editor|diet|schedule|notes?|team|role|constraints?|node version|life|history)|about me\b|what (?:i|we) (?:use|prefer|like|work on|worked on|own|built|decided|chose|said)|which \w+ (?:should|do|must) (?:i|we)\b|who owns\b|what am i\b|what was i\b|where do i\b|where am i\b)/i;

const SELF_CONTAINED_FACT_QUERY =
  /^\s*(?:what (?:is|are|was|were) (?:a|an|the) (?!project|goal|preference|stack|database|package manager|node version)\w+|what do you think\b|define \w+|explain (?:how|what|why) (?!i |my |we |our )|who (?:is|was|invented|wrote|discovered) (?!my |our |the owner|owns )|when (?:did|was) (?!i |we |my |our ))/i;

function classifyQuestion(query: string, mode?: MemoryMode, hasEntityMatch = false): QuestionType {
  const trimmed = query.trim();
  if (trimmed.length === 0) return 'none';
  if (NON_PERSONAL_HYPOTHETICAL.test(trimmed) && !/\b(?:what do you (?:know|remember)|about me)\b/i.test(trimmed)) {
    return 'none';
  }
  if (/\b(prefer|prefers|preference|preferences|like|love|favourite|favorite|dislike|enjoy)\b/i.test(trimmed)) {
    return 'preference';
  }
  if (/\b(remember when|last time|did we|that session|we discussed|earlier we|continue our|pick up where)\b/i.test(trimmed)) {
    return 'episodic';
  }
  if (/\b(as of|previously|back in \d{4}|last (?:year|month|week)|used to|what was i|history of my)\b/i.test(trimmed)) {
    return 'historical';
  }
  if (/\b(how do i|my workflow|steps|process|procedure|workflow)\b/i.test(trimmed)) {
    return 'procedural';
  }
  if (/\b(how many|how often|every time|all of|list all)\b/i.test(trimmed)) {
    return 'aggregation';
  }
  if (PERSONAL_STATE_QUERY.test(trimmed) || hasEntityMatch) {
    return 'current_state';
  }
  // Technical tasks benefit from the user's technical profile even when the wording is not a preference question.
  if (mode === 'coding' && !SELF_CONTAINED_FACT_QUERY.test(trimmed)) return 'preference';
  // Self-contained general questions and assistant-directed opinions should not become memory lookups.
  if (SELF_CONTAINED_FACT_QUERY.test(trimmed) && !hasEntityMatch) {
    return 'none';
  }
  if (/\b(?:what do you (?:know|remember)|what have you learned|show me my memor)\b/i.test(trimmed)) {
    return 'current_state';
  }
  return 'open_loop';
}

/**
 * Tenure router: small histories read raw evidence (T0), which is both cheaper
 * and more accurate than building views the user will outgrow in a week.
 */
export function chooseTier(
  state: PalimpsestState,
  request: RecallRequest,
  plan: QueryPlan,
  policy: PolicyConfig,
): RecallTier {
  const scopeSet = new Set(request.scopeIds);
  let ledgerTokens = 0;
  for (let i = 0; i < state.events.length; i++) {
    const event = state.events[i]!;
    if (event.userId === request.userId && scopeSet.has(event.scopeId)) {
      ledgerTokens += estimateTokens(event.contentText ?? '');
    }
  }
  let sessions = 0;
  for (let i = 0; i < state.episodes.length; i++) {
    const episode = state.episodes[i]!;
    if (episode.userId === request.userId && scopeSet.has(episode.scopeId)) {
      sessions++;
    }
  }

  const smallHistory = ledgerTokens <= policy.tiers.t0MaxTokens && sessions <= policy.tiers.t0MaxSessions;
  const maxTier = capTier(policy.tiers.maxTier, request.latency);

  if (smallHistory && request.latency !== 'deep' && TIER_ORDER.indexOf('T0') <= TIER_ORDER.indexOf(maxTier)) {
    return 'T0';
  }
  if (request.latency === 'interactive' && !plan.needsDeep) return clampTier('T1', maxTier);
  if (plan.questionType === 'aggregation' || plan.needsDeep || request.latency === 'deep') {
    return clampTier('T2', maxTier);
  }
  return clampTier('T1', maxTier);
}

function capTier(policyMax: RecallTier, latency: LatencyClass): RecallTier {
  const latencyMax: RecallTier = latency === 'interactive' ? 'T1' : latency === 'standard' ? 'T2' : 'T3';
  return TIER_ORDER.indexOf(policyMax) < TIER_ORDER.indexOf(latencyMax) ? policyMax : latencyMax;
}

function clampTier(tier: RecallTier, maximum: RecallTier): RecallTier {
  return TIER_ORDER.indexOf(tier) > TIER_ORDER.indexOf(maximum) ? maximum : tier;
}

/** One recall: choose a tier, escalate on insufficiency, compile one pack. */
export function recallMemory(state: PalimpsestState, request: RecallRequest, deps: RecallDeps): RecallOutcome {
  const traceId = deps.newId();
  const asOf = request.asOf ? new Date(request.asOf).toISOString() : deps.now();
  const plan = analyzeIntent(state, request);
  const activation =
    deps.activation ??
    resolveActivationContext(state, request, { mode: request.mode ?? 'chat', questionType: plan.questionType, now: asOf }).context;

  if (request.flags?.incognito || plan.questionType === 'none' || isTrivialTurn(plan.query)) {
    const pack = compilePack({
      sources: [],
      gaps: [],
      policy: deps.policy,
      tier: 'T1',
      asOf,
      traceId,
      policyVersionId: deps.policy.version,
    });
    return {
      pack,
      trace: traceFromPack(pack, request, plan, { ...deps, activation }),
      activation,
      rejections: [],
    };
  }

  const maximumTier = capTier(deps.policy.tiers.maxTier, request.latency);
  let tier = chooseTier(state, request, plan, deps.policy);
  const prepared = prepareRecall(state, request, plan, asOf, { ...deps, activation });
  const eventCandidateCache = new Map<string, Candidate>();
  let sources: PackSource[] = [];
  let gaps: string[] = [];
  let exploration: { itemId: string; propensity: number } | undefined;
  let candidateCount = 0;
  let selectedCount = 0;

  for (;;) {
    const candidates = gatherCandidatesForTier(prepared, plan, tier, deps.policy, eventCandidateCache);
    candidateCount = Math.max(candidateCount, candidates.length);
    const reranked = rerank(candidates, deps.policy, plan, asOf, prepared.asOfMs);
    const selected = selectWithMmr(reranked, deps.policy.retrieval.mmrLambda, explorationLimit(tier));
    selectedCount = Math.max(selectedCount, selected.length);

    const explorationPick = pickExploration(reranked, selected, deps.policy, traceId);
    if (explorationPick) {
      explorationPick.candidate.chosenBy = 'exploration';
      selected.push(explorationPick.candidate);
      exploration = { itemId: explorationPick.candidate.id, propensity: explorationPick.propensity };
    }

    sources = selected.map(toPackSource);
    gaps = computeGapsFast(prepared, plan, selected);
    const sufficiency = scoreSufficiencyFast(plan, selected, prepared);

    const nextTier = TIER_ORDER[Math.min(TIER_ORDER.indexOf(tier) + 1, TIER_ORDER.length - 1)]!;
    if (sufficiency >= deps.policy.sufficiency.tau1 || TIER_ORDER.indexOf(tier) >= TIER_ORDER.indexOf(maximumTier)) {
      break;
    }
    tier = nextTier;
  }

  // Constraints are never ranked away: revocations outrank every relevance score.
  const constraints = standingConstraintSources(state, request, asOf, prepared.entityById, prepared.asOfMs, { state, activation, plan });

  const pack = compilePack({
    sources,
    constraints,
    gaps,
    policy: deps.policy,
    tier,
    asOf,
    traceId,
    policyVersionId: deps.policy.version,
    ...(request.budgetTokens !== undefined ? { budgetTokens: request.budgetTokens } : {}),
  });

  if (exploration && !pack.items.some((item) => item.id === exploration?.itemId)) {
    exploration = undefined;
  }

  const trace: RecallTrace = {
    id: traceId,
    userId: request.userId,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    createdAt: deps.now(),
    query: plan.query,
    asOf,
    tier,
    latencyMs: deps.latencyMs ?? 0,
    tokens: pack.tokens,
    policyVersionId: deps.policy.version,
    served: pack.items.map((item) => ({
      kind: item.kind,
      id: item.id,
      section: item.section,
      tokens: item.tokens,
      score: item.score,
    })),
    ...(exploration ? { exploration } : {}),
    stages: {
      candidates: candidateCount,
      eligible: prepared.eligibleClaimIds.size + candidateCount,
      selected: selectedCount,
      injected: pack.items.length,
    },
    ...(prepared.rejections.length > 0 ? { rejections: prepared.rejections.slice(0, 80) } : {}),
    activation: {
      activeProject: activation.activeProject ?? null,
      activeProjects: activation.activeProjects ?? [],
      ...(activation.activeWorkspace ? { workspace: activation.activeWorkspace } : {}),
      ...(activation.repository ? { repository: activation.repository } : {}),
      source: activation.projectIdentitySource ?? 'unknown',
      mode: activation.mode,
    },
  };

  return { pack, trace, activation, rejections: prepared.rejections };
}

function isTrivialTurn(query: string): boolean {
  return /^(thanks|thank you|ok(ay)?|cool|great|nice|hi|hello|hey)[.!]?$/i.test(query.trim());
}

function explorationLimit(tier: RecallTier): number {
  return tier === 'T0' ? 8 : 12;
}

function prepareRecall(
  state: PalimpsestState,
  request: RecallRequest,
  plan: QueryPlan,
  asOf: string,
  deps: RecallDeps,
): PreparedRecall {
  const scopeSet = new Set(request.scopeIds);
  const asOfMs = Date.parse(asOf);
  const activation: MemoryActivationContext =
    deps.activation ??
    resolveActivationContext(state, request, { mode: request.mode ?? 'chat', questionType: plan.questionType, now: asOf }).context;
  const rejections: RecallRejection[] = [];
  const knownProjects = knownProjectNames(state, request.userId);
  const activeProjectSet = new Set((activation.activeProjects ?? []).map((project) => project.toLowerCase()));
  const mentionsOtherProject = (text: string): string | undefined =>
    knownProjects.find(
      (project) => !activeProjectSet.has(project) && queryMentionsName(text, project),
    );
  const claimActivationById = new Map<string, { activatedBy?: string; scope?: ContextItem['applicability'] }>();

  const entityById = new Map<string, Entity>();
  for (let i = 0; i < state.entities.length; i++) {
    const entity = state.entities[i]!;
    entityById.set(entity.id, entity);
  }
  const planEntityIdSet = new Set(plan.entities.map((entity) => entity.id));
  const planEntityLowerNames = plan.entities.map((entity) => entity.canonicalName.toLowerCase());

  const predecessorBySupersededId = new Map<string, Claim>();
  for (let i = 0; i < state.claims.length; i++) {
    const candidate = state.claims[i]!;
    if (candidate.supersededBy) {
      predecessorBySupersededId.set(candidate.supersededBy, candidate);
    }
  }

  const scoped = <T extends { userId: string; scopeId: string }>(items: readonly T[]): T[] => {
    const out: T[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (item.userId === request.userId && scopeSet.has(item.scopeId)) out.push(item);
    }
    return out;
  };

  const allClaims = scoped(state.claims);
  const entityClaimCoverage = new Map<string, { assertedOrDisputed: boolean; anyLive: boolean }>();
  const claims: Claim[] = [];
  for (let i = 0; i < allClaims.length; i++) {
    const claim = allClaims[i]!;
    if (!isRecallableClaimMs(claim, plan, asOfMs)) continue;
    // Hard applicability gate: runs before any candidate ranking. A semantic
    // similarity score can never override a project scope mismatch.
    const decision = evaluateApplicability(claim, activation, state, { asOf, questionType: plan.questionType });
    if (!decision.eligible) {
      rejections.push({
        id: claim.id,
        kind: 'raw_claim',
        reason: decision.reason,
        code: decision.code,
        stage: 'eligible',
      });
      continue;
    }
    claimActivationById.set(claim.id, {
      ...(decision.activatedBy ? { activatedBy: decision.activatedBy } : {}),
      scope: claim.applicability?.scope ?? 'personal',
    });
    claims.push(claim);
    if (
      planEntityIdSet.has(claim.subjectId) &&
      (claim.status === 'asserted' || claim.status === 'third_party_claim' || claim.status === 'disputed') &&
      isLiveAtMs(claim, asOfMs)
    ) {
      const prev = entityClaimCoverage.get(claim.subjectId) ?? { assertedOrDisputed: false, anyLive: false };
      prev.anyLive = true;
      if (claim.status === 'asserted' || claim.status === 'disputed') {
        prev.assertedOrDisputed = true;
      }
      entityClaimCoverage.set(claim.subjectId, prev);
    }
  }

  // An explicit `asOf` is time travel, so replaced values and their evidence remain visible.
  const historicalQuestion =
    Boolean(request.asOf) ||
    plan.questionType === 'historical' ||
    plan.questionType === 'aggregation' ||
    plan.questionType === 'episodic';
  const staleEvidence = new Set<string>();
  const stalePhrases: string[] = [];
  if (!historicalQuestion) {
    const liveSlots = new Set<string>();
    const keptEvidence = new Set<string>();
    for (let i = 0; i < allClaims.length; i++) {
      const claim = allClaims[i]!;
      if (claim.status === 'asserted' || claim.status === 'third_party_claim' || claim.status === 'disputed') {
        liveSlots.add(`${claim.subjectId}:${claim.slot ?? claim.predicate}`);
      }
      if (claim.status !== 'superseded') {
        for (let j = 0; j < claim.evidence.length; j++) {
          keptEvidence.add(claim.evidence[j]!.eventId);
        }
      }
    }
    for (let i = 0; i < allClaims.length; i++) {
      const claim = allClaims[i]!;
      if (claim.status !== 'superseded') continue;
      if (!liveSlots.has(`${claim.subjectId}:${claim.slot ?? claim.predicate}`)) continue;
      for (let j = 0; j < claim.evidence.length; j++) {
        const eventId = claim.evidence[j]!.eventId;
        if (!keptEvidence.has(eventId)) staleEvidence.add(eventId);
      }
      const object = claim.objectText.trim().toLowerCase();
      if (object.length >= 3) stalePhrases.push(object);
    }
  }

  const isStaleEpisode = (text: string): boolean => {
    if (stalePhrases.length === 0) return false;
    const clean = text.toLowerCase();
    for (let i = 0; i < stalePhrases.length; i++) {
      if (clean.includes(stalePhrases[i]!)) return true;
    }
    return false;
  };

  const events: LedgerEvent[] = [];
  const eventById = new Map<string, LedgerEvent>();
  for (let i = 0; i < state.events.length; i++) {
    const event = state.events[i]!;
    if (
      event.userId === request.userId &&
      scopeSet.has(event.scopeId) &&
      !event.redactedAt &&
      event.contentText !== null &&
      !staleEvidence.has(event.id) &&
      event.principal.kind === 'user' &&
      Date.parse(event.occurredAt) <= asOfMs
    ) {
      const leakedProject = mentionsOtherProject(event.contentText ?? '');
      if (leakedProject) {
        rejections.push({
          id: event.id,
          kind: 'raw_event',
          reason: `Episode mentions project ${leakedProject} which is not active in this context`,
          code: 'rejected-project-mismatch',
          stage: 'eligible',
        });
        continue;
      }
      events.push(event);
      eventById.set(event.id, event);
    }
  }

  const episodes = scoped(state.episodes);
  const beliefBuildId = state.activeBuilds.beliefs;
  const beliefs = scoped(state.beliefs).filter((belief) => {
    if (belief.invalidated || belief.stage === 'retired') return false;
    if (beliefBuildId !== undefined && belief.buildId !== beliefBuildId) return false;
    const decision = evaluateDerivedApplicability(belief.supportClaimIds, activation, state);
    if (!decision.eligible) {
      rejections.push({ id: belief.id, kind: 'raw_belief', reason: decision.reason, code: decision.code, stage: 'eligible' });
      return false;
    }
    return true;
  });
  const procedures = scoped(state.procedures).filter((procedure) => !procedure.invalidated && procedure.stage !== 'retired');
  const triggers = scoped(state.triggers).filter((trigger) => trigger.status === 'armed');
  const patternBuildId = state.activeBuilds.patterns;
  const patterns = scoped(state.patterns).filter((pattern) => {
    if (pattern.invalidated) return false;
    if (patternBuildId !== undefined && pattern.buildId !== patternBuildId) return false;
    const decision = evaluateDerivedApplicability(pattern.supportClaimIds, activation, state, pattern.axis);
    if (!decision.eligible) {
      rejections.push({ id: pattern.id, kind: 'raw_pattern', reason: decision.reason, code: decision.code, stage: 'eligible' });
      return false;
    }
    return true;
  });
  const viewBuildId = state.activeBuilds.views;
  const views = scoped(state.views).filter((view) => {
    if (!(viewBuildId === undefined || view.buildId === viewBuildId || view.userEdited)) return false;
    const applicability = view.applicability ?? { scope: 'personal' as const };
    const syntheticDecision = evaluateApplicability(
      {
        id: view.id,
        userId: view.userId,
        scopeId: view.scopeId,
        subjectId: '',
        predicate: 'note',
        object: { type: 'string', value: '' },
        objectText: '',
        claimant: { kind: 'user' },
        polarity: true,
        evidence: [],
        observedOrder: [0, 0, 0],
        observedAt: view.updatedAt,
        recordedAt: view.updatedAt,
        volatility: 'durable',
        confidence: 0.8,
        trust: view.trust,
        status: 'asserted',
        flags: {},
        buildId: view.buildId,
        utility: { alpha: 1, beta: 1 },
        applicability,
      },
      activation,
      state,
      { asOf, questionType: plan.questionType },
    );
    if (!syntheticDecision.eligible) {
      rejections.push({ id: view.id, kind: 'raw_view', reason: syntheticDecision.reason, code: syntheticDecision.code, stage: 'eligible' });
      return false;
    }
    return true;
  });

  // Tokenize each corpus document once so IDF, lexical scoring, and BM25 share the tokenized slices.
  const idfTokenLists: string[][] = [];
  const claimLexTokens: string[][] = new Array(claims.length);
  const claimUniqueLexTokens: string[][] = new Array(claims.length);
  for (let i = 0; i < claims.length; i++) {
    const claim = claims[i]!;
    const fullTokens = tokenize(`${claim.predicate} ${claim.slot ?? ''} ${claim.objectText}`);
    claimLexTokens[i] = fullTokens;
    claimUniqueLexTokens[i] = uniqueArray(fullTokens);
    const idfTokens = claim.slot ? tokenize(`${claim.predicate} ${claim.objectText}`) : fullTokens;
    idfTokenLists.push(idfTokens);
  }

  const eventTokensById = new Map<string, string[]>();
  const eventUniqueTokens: string[][] = new Array(events.length);
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    const tokens = tokenize(event.contentText ?? '');
    eventTokensById.set(event.id, tokens);
    eventUniqueTokens[i] = uniqueArray(tokens);
    idfTokenLists.push(tokens);
  }

  const episodeTexts: string[] = new Array(episodes.length);
  const episodeUniqueTokens: string[][] = new Array(episodes.length);
  for (let i = 0; i < episodes.length; i++) {
    const episode = episodes[i]!;
    const text = `${episode.title} ${episode.gist ?? ''}`;
    episodeTexts[i] = text;
    const tokens = tokenize(text);
    episodeUniqueTokens[i] = uniqueArray(tokens);
    idfTokenLists.push(tokens);
  }

  const beliefUniqueTokens: string[][] = new Array(beliefs.length);
  for (let i = 0; i < beliefs.length; i++) {
    const tokens = tokenize(beliefs[i]!.statement);
    beliefUniqueTokens[i] = uniqueArray(tokens);
    idfTokenLists.push(tokens);
  }

  const patternUniqueTokens: string[][] = new Array(patterns.length);
  for (let i = 0; i < patterns.length; i++) {
    const tokens = tokenize(patterns[i]!.statement);
    patternUniqueTokens[i] = uniqueArray(tokens);
    idfTokenLists.push(tokens);
  }

  const idf = buildIdfFromTokens(idfTokenLists);
  const weightedQuery = buildWeightedQueryTerms(plan.tokens, idf);
  const queryAxes = new Set(axesForText(plan.query));
  const modePredicates = MODE_PREDICATES[request.mode ?? 'chat'];
  // projectHints used to add ranking weight. Project context is now an
  // eligibility decision resolved above, not a similarity bonus.

  const claimAxesById = new Map<string, string[]>();
  for (let i = 0; i < claims.length; i++) {
    claimAxesById.set(claims[i]!.id, axesForClaim(claims[i]!));
  }

  const nonEventRankings: Map<string, number>[] = [];

  nonEventRankings.push(
    rankByIndexed(claims, (claim, i) => lexicalScorePrecomputed(weightedQuery, claimUniqueLexTokens[i]!) + (claim.flags.pinned ? 0.5 : 0)),
  );

  nonEventRankings.push(
    bm25RankIndexed(
      claims.map((claim, i) => ({ id: claim.id, tokens: claimLexTokens[i]! })),
      plan.tokens,
    ),
  );

  if (queryAxes.size > 0) {
    nonEventRankings.push(
      rankBy(
        claims.filter((claim) => (claimAxesById.get(claim.id) ?? []).some((axis) => queryAxes.has(axis))),
        (claim) => 0.5 + (claim.importance ?? 0.5) * 0.3 + claim.confidence * 0.2 + (claim.flags.pinned ? 0.4 : 0),
      ),
    );
  }

  const queryVector = deps.queryVector;
  if (queryVector) {
    const embeddingByClaimId = new Map<string, number[]>();
    for (let i = 0; i < state.embeddings.length; i++) {
      const emb = state.embeddings[i]!;
      if (emb.model === queryVector.model && emb.dimensions === queryVector.dimensions && emb.vector.length === queryVector.dimensions) {
        if (!embeddingByClaimId.has(emb.claimId)) embeddingByClaimId.set(emb.claimId, emb.vector);
      }
    }
    const dense = new Map<string, number>();
    for (let i = 0; i < claims.length; i++) {
      const claim = claims[i]!;
      const vector = embeddingByClaimId.get(claim.id);
      if (!vector) continue;
      const similarity = cosine(queryVector.vector, vector);
      if (similarity > 0.05) dense.set(claim.id, similarity);
    }
    if (dense.size > 0) nonEventRankings.push(dense);
  }

  nonEventRankings.push(
    rankBy(
      claims.filter((claim) => planEntityIdSet.has(claim.subjectId)),
      (claim) => claim.confidence,
    ),
  );

  if (
    request.mode !== 'chat'
    || plan.questionType === 'preference'
    || plan.questionType === 'current_state'
  ) {
    nonEventRankings.push(
      rankBy(
        claims.filter(
          (claim) =>
            modePredicates.has(claim.predicate) &&
            (claim.importance ?? 0) >= 0.5 &&
            claim.trust >= 2,
        ),
        (claim) => (claim.importance ?? 0.5) * claim.confidence,
      ),
    );
  }


  const rankedEventEntries = [
    ...rankByIndexed(events, (_event, i) => lexicalScorePrecomputed(weightedQuery, eventUniqueTokens[i]!)).entries(),
  ];

  nonEventRankings.push(rankByIndexed(episodes, (_episode, i) => lexicalScorePrecomputed(weightedQuery, episodeUniqueTokens[i]!)));
  nonEventRankings.push(
    rankBy(views, (view) => lexicalScorePrecomputed(weightedQuery, uniqueArray(tokenize(`${view.path} ${view.bodyMarkdown}`)))),
  );
  nonEventRankings.push(rankByIndexed(beliefs, (_belief, i) => lexicalScorePrecomputed(weightedQuery, beliefUniqueTokens[i]!)));
  nonEventRankings.push(
    rankBy(procedures, (procedure) => lexicalScorePrecomputed(weightedQuery, uniqueArray(tokenize(`${procedure.name} ${procedure.triggerDesc}`)))),
  );
  nonEventRankings.push(rankBy(triggers, (trigger) => (matchesTrigger(trigger, plan) ? 1 : 0)));
  if (patterns.length > 0) {
    nonEventRankings.push(rankByIndexed(patterns, (_pattern, i) => lexicalScorePrecomputed(weightedQuery, patternUniqueTokens[i]!)));
    if (queryAxes.size > 0) {
      nonEventRankings.push(rankBy(patterns.filter((pattern) => queryAxes.has(pattern.axis)), () => 1));
    }
  }

  // Pre-build non-event candidate templates once so escalation tiers only recompute RRF scores and evidence events.
  const baseNonEventCandidates: Candidate[] = [];
  for (let i = 0; i < claims.length; i++) {
    const claim = claims[i]!;
    const subject = entityById.get(claim.subjectId);
    const activationInfo = claimActivationById.get(claim.id);
    baseNonEventCandidates.push({
      kind: 'claim',
      id: claim.id,
      text: renderClaim(claim, subject, state, predecessorBySupersededId),
      section: sectionForClaim(claim),
      axis: claimAxesById.get(claim.id) ?? [],
      trust: claim.trust,
      confidence: claim.confidence,
      volatility: claim.volatility,
      timestamp: claim.validFrom ?? claim.observedAt,
      entityMatch: planEntityIdSet.has(claim.subjectId),
      importance: claim.importance ?? 0.5,
      utility: claim.utility,
      score: 0,
      tokens: 0,
      ...(activationInfo?.activatedBy ? { activatedBy: activationInfo.activatedBy } : {}),
      ...(activationInfo?.scope ? { applicability: activationInfo.scope } : {}),
    });
  }
  for (let i = 0; i < episodes.length; i++) {
    const episode = episodes[i]!;
    const text = episodeTexts[i]!;
    if (isStaleEpisode(text)) continue;
    if (mentionsOtherProject(text)) continue;
    const lowerText = text.toLowerCase();
    baseNonEventCandidates.push({
      kind: 'episode',
      id: episode.id,
      text: `${episode.startedAt.slice(0, 10)} ${episode.title}${episode.gist ? ` — ${episode.gist}` : ''}`,
      section: 'episodes',
      axis: [],
      trust: 2,
      confidence: 0.6,
      volatility: 'slow',
      timestamp: episode.startedAt,
      entityMatch: planEntityLowerNames.some((name) => lowerText.includes(name)),
      importance: 0.55,
      score: 0,
      tokens: 0,
    });
  }
  for (let i = 0; i < beliefs.length; i++) {
    const belief = beliefs[i]!;
    const decision = evaluateDerivedApplicability(belief.supportClaimIds, activation, state);
    baseNonEventCandidates.push({
      kind: 'belief',
      id: belief.id,
      text: `${belief.statement} (inference, conf ${belief.confidence.toFixed(2)})`,
      section: 'beliefs_procedures',
      axis: [],
      trust: belief.trust,
      confidence: belief.confidence,
      volatility: 'durable',
      timestamp: belief.lastConfirmed,
      entityMatch: false,
      importance: Math.max(0.5, belief.confidence),
      score: 0,
      tokens: 0,
      ...(decision.activatedBy ? { activatedBy: decision.activatedBy } : {}),
    });
  }
  for (let i = 0; i < procedures.length; i++) {
    const procedure = procedures[i]!;
    baseNonEventCandidates.push({
      kind: 'procedure',
      id: procedure.id,
      text: `${procedure.name}: ${procedure.steps.join(' → ')} (${procedure.successes}✓ / ${procedure.failures}✗)`,
      section: 'beliefs_procedures',
      axis: [],
      trust: procedure.trust,
      confidence: 0.6,
      volatility: 'durable',
      timestamp: asOf,
      entityMatch: false,
      importance: 0.6,
      score: 0,
      tokens: 0,
    });
  }
  for (let i = 0; i < triggers.length; i++) {
    const trigger = triggers[i]!;
    baseNonEventCandidates.push({
      kind: 'trigger',
      id: trigger.id,
      text: trigger.action.text,
      section: 'commitments',
      axis: [],
      trust: 2,
      confidence: 0.8,
      volatility: 'transient',
      timestamp: trigger.expiresAt ?? asOf,
      entityMatch: true,
      importance: 0.9,
      score: 0,
      tokens: 0,
    });
  }
  for (let i = 0; i < patterns.length; i++) {
    const pattern = patterns[i]!;
    const decision = evaluateDerivedApplicability(pattern.supportClaimIds, activation, state, pattern.axis);
    baseNonEventCandidates.push({
      kind: 'belief',
      id: pattern.id,
      text: `Pattern (from ${pattern.supportClaimIds.length} memories): ${pattern.statement}`,
      section: 'beliefs_procedures',
      axis: [pattern.axis],
      trust: pattern.trust,
      confidence: pattern.confidence,
      volatility: 'durable',
      timestamp: pattern.createdAt,
      entityMatch: false,
      importance: Math.max(0.6, pattern.confidence),
      score: 0,
      tokens: 0,
      ...(decision.activatedBy ? { activatedBy: decision.activatedBy } : {}),
    });
  }
  for (let i = 0; i < views.length; i++) {
    const view = views[i]!;
    const scope = view.applicability?.scope;
    baseNonEventCandidates.push({
      kind: 'view',
      id: view.id,
      text: view.bodyMarkdown,
      section: 'core',
      axis: [],
      trust: view.trust,
      confidence: 0.8,
      volatility: 'durable',
      timestamp: view.updatedAt,
      entityMatch: false,
      importance: 0.8,
      score: 0,
      tokens: 0,
      ...(scope === 'project' ? { activatedBy: `project:${view.applicability?.projects?.[0] ?? ''}`, applicability: scope } : {}),
    });
  }

  return {
    scopeSet,
    asOf,
    asOfMs,
    historicalQuestion,
    entityById,
    planEntityIdSet,
    planEntityLowerNames,
    predecessorBySupersededId,
    entityClaimCoverage,
    claims,
    events,
    eventById,
    eventTokensById,
    rankedEventEntries,
    nonEventRankings,
    baseNonEventCandidates,
    claimAxesById,
    activation,
    rejections,
    eligibleClaimIds: new Set(claims.map((claim) => claim.id)),
    claimActivationById,
  };
}

function gatherCandidatesForTier(
  prepared: PreparedRecall,
  plan: QueryPlan,
  tier: RecallTier,
  policy: PolicyConfig,
  eventCandidateCache: Map<string, Candidate>,
): Candidate[] {
  const includeEvidence = tier === 'T0' || tier === 'T2' || tier === 'T3';
  const rawEventLimit = tier === 'T0' || tier === 'T2' ? 40 : tier === 'T3' ? 120 : 12;

  const rankings = [...prepared.nonEventRankings];
  let rankedEvents: Map<string, number> | undefined;

  if (includeEvidence) {
    rankedEvents = new Map(prepared.rankedEventEntries.slice(0, rawEventLimit));
    rankings.push(rankedEvents);
    const indexedEvents: Array<{ id: string; tokens: readonly string[] }> = [];
    for (const id of rankedEvents.keys()) {
      const tokens = prepared.eventTokensById.get(id);
      if (tokens) indexedEvents.push({ id, tokens });
    }
    rankings.push(bm25RankIndexed(indexedEvents, plan.tokens));
    const wantsRecentFallback =
      plan.questionType === 'episodic'
      || plan.questionType === 'historical'
      || /\b(?:last time|recent|earlier|previous|we discussed|continue)\b/i.test(plan.query);
    if (tier === 'T0' && rankedEvents.size === 0 && wantsRecentFallback) {
      rankings.push(recentEvents(prepared.events, 8));
    }
  }

  const fused = reciprocalRankFusion(rankings, policy.retrieval.rrfK);
  const candidates: Candidate[] = [];

  for (let i = 0; i < prepared.baseNonEventCandidates.length; i++) {
    const base = prepared.baseNonEventCandidates[i]!;
    const score = fused.get(base.id) ?? 0;
    // Skip claims that did not match any retrieval channel when the query is not
    // an explicit preference/state lookup, so unrelated memories stay out.
    if (base.kind !== 'claim' && !fused.has(base.id)) continue;
    if (
      base.kind === 'claim'
      && score === 0
      && plan.questionType !== 'preference'
      && plan.questionType !== 'current_state'
      && !base.entityMatch
    ) {
      continue;
    }
    candidates.push({
      ...base,
      score,
    });
  }

  if (includeEvidence && rankedEvents) {
    const claimCoveredEvents = new Set<string>();
    if (!prepared.historicalQuestion) {
      for (let i = 0; i < prepared.claims.length; i++) {
        const claim = prepared.claims[i]!;
        if (!fused.has(claim.id)) continue;
        for (let j = 0; j < claim.evidence.length; j++) {
          claimCoveredEvents.add(claim.evidence[j]!.eventId);
        }
      }
    }

    for (const eventId of rankedEvents.keys()) {
      if (claimCoveredEvents.has(eventId)) continue;
      const record = prepared.eventById.get(eventId);
      if (!record) continue;
      let cached = eventCandidateCache.get(eventId);
      if (!cached) {
        const lowerContent = (record.contentText ?? '').toLowerCase();
        cached = {
          kind: 'episode',
          id: record.id,
          text: `${record.occurredAt.slice(0, 10)} ${principalLabel(record.principal)}: ${redactSensitive(truncate(record.contentText ?? '', 240))}`,
          section: 'episodes',
          axis: [],
          trust: record.trust,
          confidence: 0.9,
          volatility: 'slow',
          timestamp: record.occurredAt,
          entityMatch: prepared.planEntityLowerNames.some((name) => lowerContent.includes(name)),
          importance: 0.55,
          score: 0,
          tokens: 0,
        };
        eventCandidateCache.set(eventId, cached);
      }
      candidates.push({
        ...cached,
        score: fused.get(record.id) ?? 0,
      });
    }
  }

  return candidates;
}

function uniqueArray(tokens: readonly string[]): string[] {
  if (tokens.length <= 1) return [...tokens];
  return [...new Set(tokens)];
}

function rankBy<T extends { id: string }>(items: readonly T[], scoreOf: (item: T) => number): Map<string, number> {
  return rankByIndexed(items, scoreOf);
}

function rankByIndexed<T extends { id: string }>(
  items: readonly T[],
  scoreOf: (item: T, index: number) => number,
): Map<string, number> {
  const scored: Array<{ id: string; score: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const score = scoreOf(item, i);
    if (score > 0) scored.push({ id: item.id, score });
  }
  scored.sort((left, right) => right.score - left.score);
  return new Map(scored.map((entry) => [entry.id, entry.score]));
}

function recentEvents(events: readonly { id: string; occurredAt: string }[], limit: number): Map<string, number> {
  return new Map(
    [...events]
      .sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt))
      .slice(0, limit)
      .map((event) => [event.id, 1]),
  );
}

/** Reciprocal rank fusion: robust when the generators' scores are incomparable. */
export function reciprocalRankFusion(rankings: readonly Map<string, number>[], k: number): Map<string, number> {
  const fused = new Map<string, number>();
  for (let r = 0; r < rankings.length; r++) {
    const ranking = rankings[r]!;
    if (ranking.size === 0) continue;

    // Check if the map is already descending so pre-sorted channels skip array sort.
    let descending = true;
    let prevScore = Infinity;
    for (const score of ranking.values()) {
      if (score > prevScore) {
        descending = false;
        break;
      }
      prevScore = score;
    }

    if (descending) {
      let index = 0;
      for (const id of ranking.keys()) {
        fused.set(id, (fused.get(id) ?? 0) + 1 / (k + index + 1));
        index++;
      }
    } else {
      const ordered = [...ranking.entries()].sort((left, right) => right[1] - left[1]);
      for (let index = 0; index < ordered.length; index++) {
        const id = ordered[index]![0];
        fused.set(id, (fused.get(id) ?? 0) + 1 / (k + index + 1));
      }
    }
  }
  return fused;
}

function isRecallableClaimMs(claim: Claim, plan: QueryPlan, at: number): boolean {
  const historicallyRelevant =
    plan.questionType === 'historical' || plan.questionType === 'aggregation' || plan.questionType === 'episodic';

  if (claim.status === 'superseded') {
    return (
      historicallyRelevant &&
      (!claim.validFrom || Date.parse(claim.validFrom) <= at)
    );
  }
  if (claim.status !== 'asserted' && claim.status !== 'third_party_claim' && claim.status !== 'disputed') {
    return false;
  }
  if (claim.flags.sensitive) return false;
  return isLiveAtMs(claim, at);
}

function isLiveAtMs(claim: Claim, at: number): boolean {
  if (claim.validFrom && Date.parse(claim.validFrom) > at) return false;
  if (claim.validTo && Date.parse(claim.validTo) <= at) return false;
  return true;
}

/**
 * A claim is live at t when its event-time window contains t. Ingestion time
 * is deliberately not part of this test: a fact extracted today may still be
 * the correct answer for last year.
 */
export function isLiveAt(claim: Claim, asOf: string): boolean {
  return isLiveAtMs(claim, Date.parse(asOf));
}

function isRevocationPredicate(predicate: string): boolean {
  return predicate === 'constraint:never' || predicate === 'perm:deny_action';
}

function sectionForClaim(claim: Claim): PackSource['section'] {
  if (isRevocationPredicate(claim.predicate)) return 'standing_constraints';
  if (claim.flags.pinned) return 'core';
  if (claim.trust <= 1 || claim.status === 'third_party_claim') return 'unverified';
  if (STABLE_PROFILE_PREDICATES.has(claim.predicate) && (claim.importance ?? 0) >= 0.6) return 'core';
  return 'state';
}

function rerank(
  candidates: readonly Candidate[],
  policy: PolicyConfig,
  _plan: QueryPlan,
  asOf: string,
  asOfMs?: number,
): Candidate[] {
  let maxRrf = 0.0001;
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i]!.score > maxRrf) maxRrf = candidates[i]!.score;
  }
  const weights = policy.retrieval.weights;
  const resolvedAsOfMs = asOfMs ?? Date.parse(asOf);

  return candidates
    .map((candidate) => {
      const rrf = candidate.score / maxRrf;
      const trust = candidate.trust / 3;
      const utility = candidate.utility
        ? clamp(candidate.utility.alpha / (candidate.utility.alpha + candidate.utility.beta) - 0.5, -policy.utility.clip, policy.utility.clip)
        : 0;
      const attention = attentionForMs(candidate.volatility, candidate.timestamp, resolvedAsOfMs, policy);
      const entityBonus = candidate.entityMatch ? 0.1 : 0;
      const score =
        weights.rrf * rrf +
        weights.confidence * candidate.confidence +
        weights.trust * trust +
        weights.utility * utility +
        weights.attention * attention +
        weights.importance * candidate.importance +
        entityBonus;
      return { ...candidate, score };
    })
    .sort((left, right) => right.score - left.score);
}

function attentionForMs(
  volatility: Volatility,
  timestamp: string,
  asOfMs: number,
  policy: PolicyConfig,
): number {
  const halfLife = policy.retrieval.attentionHalfLifeDays[volatility];
  if (halfLife === null || halfLife === undefined) return 1;
  const ageDays = Math.max(0, (asOfMs - Date.parse(timestamp)) / 86_400_000);
  return 0.5 ** (ageDays / halfLife);
}

/** Decay applies to attention, never to validity (invariant I8). */
export function attentionFor(
  volatility: Volatility,
  timestamp: string,
  asOf: string,
  policy: PolicyConfig,
): number {
  return attentionForMs(volatility, timestamp, Date.parse(asOf), policy);
}

/** Maximal marginal relevance: one fact, one slot. */
function selectWithMmr(candidates: readonly Candidate[], lambda: number, limit: number): Candidate[] {
  if (candidates.length === 0 || limit <= 0) return [];
  const entries = candidates.map((candidate) => ({
    candidate,
    tokens: new Set(tokenize(candidate.text)),
    maxRedundancy: 0,
  }));
  const selected: Candidate[] = [];

  while (selected.length < limit && entries.length > 0) {
    let bestIndex = 0;
    let bestValue = -Infinity;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const value = lambda * entry.candidate.score - (1 - lambda) * entry.maxRedundancy;
      if (value > bestValue) {
        bestValue = value;
        bestIndex = index;
      }
    }
    const chosen = entries.splice(bestIndex, 1)[0]!;
    selected.push(chosen.candidate);
    if (selected.length < limit && entries.length > 0) {
      // Running max over selected entries preserves exact Math.max(similarity) in O(N) per pick.
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!;
        const sim = jaccardSimilaritySets(chosen.tokens, entry.tokens);
        if (sim > entry.maxRedundancy) entry.maxRedundancy = sim;
      }
    }
  }
  return selected;
}

function pickExploration(
  pool: readonly Candidate[],
  selected: readonly Candidate[],
  policy: PolicyConfig,
  seed: string,
): { candidate: Candidate; propensity: number } | null {
  if (policy.utility.explorationSlots < 1) return null;
  const selectedIds = new Set(selected.map((chosen) => chosen.id));
  const eligible: Array<{ candidate: Candidate; exposure: number; tieKey: string }> = [];
  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[i]!;
    if (
      candidate.section !== 'standing_constraints' &&
      candidate.section !== 'unverified' &&
      candidate.trust >= 2 &&
      !selectedIds.has(candidate.id)
    ) {
      eligible.push({
        candidate,
        exposure: (candidate.utility?.alpha ?? 1) + (candidate.utility?.beta ?? 1),
        tieKey: shortId(`${seed}:${candidate.id}`),
      });
    }
  }
  if (eligible.length === 0) return null;

  eligible.sort((left, right) => {
    if (left.exposure !== right.exposure) return left.exposure - right.exposure;
    return left.tieKey.localeCompare(right.tieKey);
  });
  return { candidate: eligible[0]!.candidate, propensity: 1 / eligible.length };
}

function toPackSource(candidate: Candidate): PackSource {
  const text = candidate.text;
  return {
    kind: candidate.kind,
    id: candidate.id,
    section: candidate.section,
    trust: candidate.trust,
    score: candidate.score,
    text,
    tokens: estimateTokens(text),
    chosenBy: candidate.chosenBy ?? 'score',
    ...(candidate.axis && candidate.axis.length > 0 ? { axis: candidate.axis } : {}),
    ...(candidate.activatedBy ? { activatedBy: candidate.activatedBy } : {}),
    ...(candidate.applicability ? { applicability: candidate.applicability } : {}),
  };
}

function scoreSufficiencyFast(plan: QueryPlan, selected: readonly Candidate[], prepared: PreparedRecall): number {
  if (selected.length === 0) return 0;

  let covered = 0;
  for (let i = 0; i < plan.entities.length; i++) {
    if (prepared.entityClaimCoverage.get(plan.entities[i]!.id)?.assertedOrDisputed) covered++;
  }
  const coverage = plan.entities.length === 0 ? 1 : covered / plan.entities.length;

  return computeSufficiencyScore(plan, selected, coverage);
}

export function scoreSufficiency(
  plan: QueryPlan,
  selected: readonly Candidate[],
  state: PalimpsestState,
  request: RecallRequest,
  asOf: string,
): number {
  if (selected.length === 0) return 0;

  const scopeSet = new Set(request.scopeIds);
  const asOfMs = Date.parse(asOf);
  const coveredIds = new Set<string>();
  if (plan.entities.length > 0) {
    const entityIds = new Set(plan.entities.map((entity) => entity.id));
    for (let i = 0; i < state.claims.length; i++) {
      const claim = state.claims[i]!;
      if (
        claim.userId === request.userId &&
        scopeSet.has(claim.scopeId) &&
        entityIds.has(claim.subjectId) &&
        (claim.status === 'asserted' || claim.status === 'disputed') &&
        isLiveAtMs(claim, asOfMs)
      ) {
        coveredIds.add(claim.subjectId);
      }
    }
  }
  const coverage =
    plan.entities.length === 0
      ? 1
      : plan.entities.filter((entity) => coveredIds.has(entity.id)).length / plan.entities.length;

  return computeSufficiencyScore(plan, selected, coverage);
}

function computeSufficiencyScore(plan: QueryPlan, selected: readonly Candidate[], coverage: number): number {
  let topMass = 0;
  const topCount = Math.min(3, selected.length);
  for (let i = 0; i < topCount; i++) topMass += selected[i]!.score;
  const mass = Math.min(1, topMass / 1.6);
  const hasSlot = slotFilled(plan, selected);
  const disputed = selected.some(
    (candidate) => candidate.kind === 'claim' && candidate.section === 'state' && hasDisputeMarker(candidate.text),
  );

  return clamp(0.45 * coverage + 0.35 * mass + 0.2 * (hasSlot ? 1 : 0) - (disputed ? 0.2 : 0), 0, 1);
}

function hasDisputeMarker(text: string): boolean {
  return text.includes('[DISPUTED]');
}

function slotFilled(plan: QueryPlan, selected: readonly Candidate[]): boolean {
  switch (plan.questionType) {
    case 'historical':
      return selected.some((candidate) => candidate.kind === 'claim' && candidate.text.includes('until'));
    case 'preference':
      return selected.some((candidate) => candidate.kind === 'claim' && /prefer|dislike/.test(candidate.text));
    case 'current_state':
      return selected.some((candidate) => candidate.kind === 'claim');
    default:
      return selected.length > 0;
  }
}

function computeGapsFast(prepared: PreparedRecall, plan: QueryPlan, selected: readonly Candidate[]): string[] {
  const gaps: string[] = [];

  for (let i = 0; i < plan.entities.length; i++) {
    const entity = plan.entities[i]!;
    if (!prepared.entityClaimCoverage.get(entity.id)?.anyLive) {
      gaps.push(`No evidence about ${entity.canonicalName}.`);
    }
  }

  if (selected.length === 0) {
    gaps.push(`No evidence found about: ${plan.query || 'this turn'}.`);
  }

  if (selected.some((candidate) => candidate.text.includes('[DISPUTED]'))) {
    gaps.push('Conflicting evidence exists; ask the user before relying on it.');
  }
  return gaps;
}

function standingConstraintSources(
  state: PalimpsestState,
  request: RecallRequest,
  asOf: string,
  entityById: ReadonlyMap<string, Entity>,
  asOfMs: number,
  opts: { state: PalimpsestState; activation: MemoryActivationContext; plan: QueryPlan },
): PackSource[] {
  const scopeSet = new Set(request.scopeIds);
  const sources: PackSource[] = [];
  for (let i = 0; i < state.claims.length; i++) {
    const claim = state.claims[i]!;
    if (
      claim.userId === request.userId &&
      scopeSet.has(claim.scopeId) &&
      isRevocationPredicate(claim.predicate) &&
      (claim.status === 'asserted' || claim.status === 'disputed') &&
      claim.trust === 3 &&
      isLiveAtMs(claim, asOfMs)
    ) {
      const decision = evaluateApplicability(claim, opts.activation, opts.state, {
        asOf,
        questionType: opts.plan.questionType,
      });
      if (!decision.eligible) continue;
      sources.push({
        kind: 'claim',
        id: claim.id,
        section: 'standing_constraints',
        trust: claim.trust,
        score: 1,
        text: renderConstraint(claim, entityById.get(claim.subjectId)),
        tokens: 0,
        chosenBy: 'score',
        activatedBy: decision.activatedBy ?? 'global',
        applicability: claim.applicability?.scope ?? 'global',
      });
    }
  }
  return sources;
}

export function renderClaim(
  claim: Claim,
  subject: Entity | undefined,
  state: PalimpsestState,
  predecessorBySupersededId?: ReadonlyMap<string, Claim>,
): string {
  const who = subject?.canonicalName ?? 'User';
  const predicate = claim.predicate.replace(/_/g, ' ').replace(':', ': ');
  const phrase =
    claim.predicate === 'diet'
      ? `${who} is ${claim.objectText} by diet`
      : claim.predicate === 'project_constraint'
        ? `${who} must keep ${claim.objectText}`
        : claim.predicate === 'owns'
          ? `${who} owns ${claim.objectText}`
          : `${who} ${predicate} ${claim.objectText}`;
  const parts = [`${claim.polarity ? '' : 'NOT '}${phrase}`.trim()];

  const predecessor = predecessorBySupersededId
    ? predecessorBySupersededId.get(claim.id)
    : state.claims.find((candidate) => candidate.supersededBy === claim.id);
  if (predecessor) {
    const until = predecessor.validTo?.slice(0, 7) ?? 'unknown';
    parts.push(`(previously ${predecessor.objectText}, until ${until})`);
  }
  if (claim.validFrom) parts.push(`since ${claim.validFrom.slice(0, 7)}`);
  if (claim.status === 'disputed') parts.push('[DISPUTED]');
  if (claim.status === 'superseded') parts.push(`(historical, until ${claim.validTo?.slice(0, 7) ?? 'unknown'})`);
  parts.push(`conf ${claim.confidence.toFixed(2)}`);
  if (claim.trust < 3) parts.push('(unverified)');
  return parts.join(' ');
}

function renderConstraint(claim: Claim, subject: Entity | undefined): string {
  const who = subject?.canonicalName ?? 'User';
  const date = (claim.validFrom ?? claim.observedAt).slice(0, 10);
  return `${claim.predicate === 'perm:allow_action' ? 'Allowed' : 'Never'}: ${claim.objectText} (${who}, ${date})`;
}

function principalLabel(principal: Claim['claimant']): string {
  switch (principal.kind) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'system':
      return 'system';
    case 'tool':
      return `tool:${principal.name}`;
    case 'third_party':
      return `third_party:${principal.channel}${principal.author ? `/${principal.author}` : ''}`;
    case 'import':
      return `import:${principal.source}`;
  }
}

function matchesTrigger(trigger: Trigger, plan: QueryPlan): boolean {
  const condition = trigger.condition;
  if (condition.notAfter && Date.parse(condition.notAfter) < Date.now()) return false;
  if (condition.entities?.some((name) => plan.query.toLowerCase().includes(name.toLowerCase()))) return true;
  return condition.intents?.some((intent) => plan.tokens.includes(intent.toLowerCase())) ?? false;
}

function traceFromPack(pack: ContextPack, request: RecallRequest, plan: QueryPlan, deps: RecallDeps): RecallTrace {
  return {
    id: pack.traceId,
    userId: request.userId,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    createdAt: deps.now(),
    query: plan.query,
    asOf: pack.asOf,
    tier: pack.tier,
    latencyMs: deps.latencyMs ?? 0,
    tokens: pack.tokens,
    policyVersionId: deps.policy.version,
    served: [],
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Number.isFinite(value) ? value : 0));
}
