/**
 * Adaptive Intelligence Router — deterministic, explainable model selection.
 *
 * Four stages, in this order, always:
 *   1. understand the request's requirements (no LLM call);
 *   2. remove every candidate that fails a hard constraint;
 *   3. score what remains for the active policy and task category;
 *   4. select, and record why.
 *
 * Principles worth stating because they are easy to erode:
 * - **Manual never routes.** `mode: 'manual'` returns no decision at all, so a
 *   pinned model is the model actually sent to the provider.
 * - **Hard constraints first.** A cheap model that cannot take the context is not
 *   a candidate, whatever it scores.
 * - **Unknown is not true.** A capability nobody established excludes a candidate
 *   when that capability is required.
 * - **Keyless is not reachable.** Ollama is only a candidate when someone has
 *   confirmed its endpoint answers.
 * - **Confidence is not quality.** Provenance, sample size and staleness shape
 *   how much observed evidence is allowed to move a score.
 *
 * There is deliberately no universal "intelligence score": each policy weights
 * different dimensions, and a coding job, a vision request and a quick factual
 * turn rank differently.
 */

import type { ProviderId } from '../types/models';
import { modelProfileFor } from '../engine/model-profile';
import { isKeylessProvider } from '../lib/model-availability';
import {
  buildModelPassport,
  type CapabilityVerification,
  type ModelPassport,
} from './passport';
import {
  confidenceFromSamples,
  evidenceLevelFor,
  type EvidenceLevel,
  type ModelObservation,
  type ModelTaskCategory,
} from './observation';
import {
  DEFAULT_ROUTING_POLICY,
  ROUTING_POLICY_VERSION,
  type RoutingPolicy,
  type RoutingMode,
} from './routing-policy';
import { uuidv7 } from '../lib/uuid';

// ─── Stage 1: requirements ─────────────────────────────────────────────────

export type RequestMode = 'chat' | 'agent' | 'research' | 'swarm' | 'comparison' | 'job';

export interface RoutingRequirements {
  taskCategory: ModelTaskCategory;
  mode: RequestMode;
  requiresTools: boolean;
  requiresFunctionCalling: boolean;
  requiresStructuredOutput: boolean;
  requiresReasoning: boolean;
  requiresVision: boolean;
  requiresAudio: boolean;
  requiresStreaming: boolean;
  estimatedInputTokens: number;
  outputReserveTokens: number;
  preferFast: boolean;
  maxCostUsd: number | null;
}

export interface RequirementInput {
  text: string;
  mode: RequestMode;
  hasImages?: boolean;
  hasAudio?: boolean;
  /** Number of tools the turn will offer; > 0 means the model must call tools. */
  toolCount?: number;
  agentMode?: boolean;
  historyTokens?: number;
  outputTokens?: number;
  policy?: Partial<RoutingPolicy>;
  /** Actual attachment-aware estimate when the caller has one. */
  estimatedInputTokens?: number;
}

const CODING_RE = /\b(code|coding|function|typescript|javascript|python|rust|go|sql|refactor|debug|bug|stack trace|api|regex|compile|unit test|implement|algorithm)\b/i;
const REASONING_RE = /\b(prove|derive|step by step|reason|analy[sz]e|why|trade.?off|optimi[sz]e|architecture|design|evaluate|compare)\b/i;
const STRUCTURED_RE = /\b(json|schema|structured output|valid json|as a table|return .*fields|yaml)\b/i;
const RESEARCH_RE = /\b(research|sources|citations|literature|survey|investigate|gather evidence)\b/i;

const TOKENS_PER_CHAR = 0.25;

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length * TOKENS_PER_CHAR));
}

/**
 * Extract requirements from what the app already knows.
 *
 * Deterministic by design: classification must not cost a model call per turn,
 * and a router whose first act is to spend money is not a router. The text
 * heuristics are coarse on purpose — they decide *category*, and the hard
 * constraints below are what actually protect the request.
 */
export function extractRoutingRequirements(input: RequirementInput): RoutingRequirements {
  const policy = { ...DEFAULT_ROUTING_POLICY, ...(input.policy ?? {}) };
  const text = input.text ?? '';
  const toolCount = Math.max(0, input.toolCount ?? 0);
  const estimatedInputTokens =
    input.estimatedInputTokens
    ?? (input.historyTokens ?? 0) + estimateTokens(text);

  const requiredCapabilities = new Set(policy.requiredCapabilities ?? []);
  const requiresStructuredOutput =
    requiredCapabilities.has('structured_output') || input.mode === 'comparison' && false || STRUCTURED_RE.test(text);
  const requiresTools = toolCount > 0 || input.mode === 'agent' || input.mode === 'job' || input.mode === 'swarm';
  const requiresVision = Boolean(input.hasImages) || requiredCapabilities.has('vision');
  const requiresAudio = Boolean(input.hasAudio) || requiredCapabilities.has('audio_input');
  const requiresReasoning =
    requiredCapabilities.has('reasoning') || Boolean(input.agentMode) || REASONING_RE.test(text);

  let taskCategory: ModelTaskCategory = 'conversation';
  if (requiresVision) taskCategory = 'vision';
  else if (input.mode === 'research' || (RESEARCH_RE.test(text) && requiresTools)) taskCategory = 'research';
  else if (requiresTools && (input.mode === 'agent' || input.mode === 'job' || toolCount > 0)) taskCategory = 'tool_agent';
  else if (requiresStructuredOutput) taskCategory = 'structured_output';
  else if (estimatedInputTokens > 100_000) taskCategory = 'long_context';
  else if (CODING_RE.test(text)) taskCategory = 'coding';
  else if (requiresReasoning) taskCategory = 'reasoning';

  const outputReserveTokens = input.outputTokens ?? Math.min(8_192, Math.max(1_024, Math.ceil(estimateTokens(text) * 0.5)));

  return {
    taskCategory,
    mode: input.mode,
    requiresTools,
    requiresFunctionCalling: requiredCapabilities.has('function_calling') || (requiresTools && input.mode !== 'research'),
    requiresStructuredOutput,
    requiresReasoning,
    requiresVision,
    requiresAudio,
    requiresStreaming: requiredCapabilities.has('streaming') || input.mode === 'chat',
    estimatedInputTokens,
    outputReserveTokens,
    preferFast: policy.mode === 'latency_first',
    maxCostUsd: policy.maxEstimatedCostUsd ?? null,
  };
}

// ─── Stage 2: eligibility ──────────────────────────────────────────────────

export type ExclusionCode =
  | 'provider_not_allowed'
  | 'provider_excluded'
  | 'model_not_allowed'
  | 'model_excluded'
  | 'no_credential'
  | 'keyless_endpoint_unverified'
  | 'provider_unavailable'
  | 'provider_rate_limited'
  | 'deprecated'
  | 'capability_unknown_streaming'
  | 'capability_unknown_tool_use'
  | 'capability_unknown_structured_output'
  | 'capability_missing_tool_use'
  | 'capability_missing_function_calling'
  | 'capability_missing_structured_output'
  | 'capability_missing_reasoning'
  | 'capability_missing_vision'
  | 'capability_missing_audio'
  | 'context_too_small'
  | 'output_ceiling_too_small'
  | 'cost_above_limit';

export const EXCLUSION_LABELS: Record<ExclusionCode, string> = {
  provider_not_allowed: 'Provider is not in the allowed list',
  provider_excluded: 'Provider is excluded by policy',
  model_not_allowed: 'Model is not in the allowed list',
  model_excluded: 'Model is excluded by policy',
  no_credential: 'No usable credential for this provider',
  keyless_endpoint_unverified: 'Keyless endpoint has never been confirmed reachable',
  provider_unavailable: 'Provider is currently unavailable',
  provider_rate_limited: 'Provider is rate limiting this credential',
  deprecated: 'Model is deprecated in the registry',
  capability_unknown_streaming: 'Streaming support is unknown',
  capability_unknown_tool_use: 'Tool-use support is unknown',
  capability_unknown_structured_output: 'Structured-output support is unknown',
  capability_missing_tool_use: 'Declared without tool use, which this task needs',
  capability_missing_function_calling: 'Declared without native function calling, which this task needs',
  capability_missing_structured_output: 'Declared without structured output, which this task needs',
  capability_missing_reasoning: 'Declared without reasoning support, which this task needs',
  capability_missing_vision: 'Declared without vision input, which this request has',
  capability_missing_audio: 'Declared without audio input, which this request has',
  context_too_small: 'Context window cannot hold the request',
  output_ceiling_too_small: 'Output ceiling is below the requested reserve',
  cost_above_limit: 'Estimated cost exceeds the policy limit',
};

export type ProviderHealthState = 'healthy' | 'degraded' | 'rate_limited' | 'unavailable' | 'unknown';

export interface CredentialAvailability {
  /** Providers with a usable stored credential; null means "not known yet". */
  keyedProviders: ReadonlySet<ProviderId> | null;
  /** Keyless providers whose endpoint has actually answered. */
  verifiedKeyless?: ReadonlySet<ProviderId>;
}

export interface ProviderHealthPort {
  state(providerId: ProviderId): ProviderHealthState;
}

export const UNKNOWN_HEALTH: ProviderHealthPort = { state: () => 'unknown' };

export type CandidateAvailability = 'keyed' | 'keyless_verified' | 'unknown' | 'missing';

export interface CandidateScores {
  quality: number;
  reliability: number;
  latency: number;
  cost: number;
  context: number;
  total: number;
}

export interface RouterCandidate {
  providerId: ProviderId;
  modelId: string;
  wireId: string;
  displayName: string;
  family: string | null;
  availability: CandidateAvailability;
  health: ProviderHealthState;
  eligible: boolean;
  exclusions: ExclusionCode[];
  evidence: EvidenceLevel;
  confidence: number;
  scores: CandidateScores;
  /** Estimated cost for this specific request, when pricing is declared. */
  estimatedRequestCostUsd: number | null;
  passport: ModelPassport;
}

export interface CandidateInput {
  providerId: ProviderId;
  modelId: string;
}

export interface EligibilityContext {
  requirements: RoutingRequirements;
  policy: RoutingPolicy;
  credentials: CredentialAvailability;
  health: ProviderHealthPort;
}

/** Which passport capability proves a requirement. */
function capabilityFor(key: 'streaming' | 'tool_use' | 'function_calling' | 'structured_output' | 'reasoning' | 'vision' | 'audio_input') {
  return key;
}

function capabilityUnknownCode(key: string): ExclusionCode {
  switch (key) {
    case 'streaming': return 'capability_unknown_streaming';
    case 'tool_use': return 'capability_unknown_tool_use';
    case 'structured_output': return 'capability_unknown_structured_output';
    default: return 'capability_unknown_tool_use';
  }
}

/**
 * Whether a capability is proven enough to satisfy a hard requirement.
 *
 * `declared` counts — the registry is authoritative for declared facts, which is
 * a different claim from `verified`. `unknown` never counts.
 */
function capabilitySatisfied(passport: ModelPassport, key: ReturnType<typeof capabilityFor>): 'yes' | 'no' | 'unknown' {
  const capability = passport.capabilities.find((entry) => entry.key === key);
  if (!capability) return 'unknown';
  if (capability.value === 'unknown') return 'unknown';
  return capability.value ? 'yes' : 'no';
}

function estimateRequestCost(passport: ModelPassport, requirements: RoutingRequirements): number | null {
  const pricing = passport.declared.pricing;
  if (!pricing) return null;
  const inputCost = (requirements.estimatedInputTokens / 1_000_000) * pricing.inputPerMillionTokens;
  const outputCost = (requirements.outputReserveTokens / 1_000_000) * pricing.outputPerMillionTokens;
  return inputCost + outputCost;
}

export function evaluateCandidate(input: CandidateInput, context: EligibilityContext): RouterCandidate {
  const { requirements, policy, credentials, health } = context;
  const profile = modelProfileFor(input.providerId, input.modelId);
  const passport = buildModelPassport({
    providerId: input.providerId,
    modelId: input.modelId,
    observations: [],
    verifications: [],
  });

  const exclusions: ExclusionCode[] = [];
  const keyed = credentials.keyedProviders;
  const verifiedKeyless = credentials.verifiedKeyless ?? new Set<ProviderId>();

  let availability: CandidateAvailability;
  if (policy.allowedProviders.length > 0 && !policy.allowedProviders.includes(input.providerId)) {
    exclusions.push('provider_not_allowed');
  }
  if (policy.excludedProviders.includes(input.providerId)) exclusions.push('provider_excluded');
  if (policy.allowedModels.length > 0 && !policy.allowedModels.includes(input.modelId)) {
    exclusions.push('model_not_allowed');
  }
  if (policy.excludedModels.includes(input.modelId)) exclusions.push('model_excluded');

  if (isKeylessProvider(input.providerId)) {
    // "Needs no key" is not "is running". Only a confirmed endpoint may be chosen.
    availability = verifiedKeyless.has(input.providerId) ? 'keyless_verified' : 'unknown';
    if (!verifiedKeyless.has(input.providerId)) exclusions.push('keyless_endpoint_unverified');
  } else if (keyed === null) {
    availability = 'unknown';
  } else if (keyed.has(input.providerId)) {
    availability = 'keyed';
  } else {
    availability = 'missing';
    exclusions.push('no_credential');
  }

  const providerHealth = health.state(input.providerId);
  if (providerHealth === 'unavailable') exclusions.push('provider_unavailable');
  if (providerHealth === 'rate_limited') exclusions.push('provider_rate_limited');

  if (passport.declared.deprecated) exclusions.push('deprecated');

  if (requirements.requiresStreaming) {
    const state = capabilitySatisfied(passport, 'streaming');
    if (state === 'unknown') exclusions.push(capabilityUnknownCode('streaming'));
    else if (state === 'no') exclusions.push('capability_unknown_streaming');
  }
  if (requirements.requiresTools) {
    const state = capabilitySatisfied(passport, 'tool_use');
    if (state === 'unknown') exclusions.push(capabilityUnknownCode('tool_use'));
    else if (state === 'no') exclusions.push('capability_missing_tool_use');
  }
  if (requirements.requiresFunctionCalling) {
    const state = capabilitySatisfied(passport, 'function_calling');
    if (state === 'unknown') exclusions.push(capabilityUnknownCode('tool_use'));
    else if (state === 'no') exclusions.push('capability_missing_function_calling');
  }
  if (requirements.requiresStructuredOutput) {
    const state = capabilitySatisfied(passport, 'structured_output');
    if (state === 'unknown') exclusions.push(capabilityUnknownCode('structured_output'));
    else if (state === 'no') exclusions.push('capability_missing_structured_output');
  }
  if (requirements.requiresReasoning) {
    const state = capabilitySatisfied(passport, 'reasoning');
    // Reasoning is a preference expressed by the task, so a model that simply
    // does not declare it is excluded only when the policy demanded it.
    if (state === 'no' && policy.requiredCapabilities.includes('reasoning')) {
      exclusions.push('capability_missing_reasoning');
    }
  }
  if (requirements.requiresVision) {
    const state = capabilitySatisfied(passport, 'vision');
    if (state === 'unknown') exclusions.push('capability_missing_vision');
    else if (state === 'no') exclusions.push('capability_missing_vision');
  }
  if (requirements.requiresAudio) {
    const state = capabilitySatisfied(passport, 'audio_input');
    if (state !== 'yes') exclusions.push('capability_missing_audio');
  }

  const contextWindow = passport.declared.contextWindow ?? profile.contextWindow;
  const needed = requirements.estimatedInputTokens + requirements.outputReserveTokens;
  if (contextWindow !== null && contextWindow < needed) exclusions.push('context_too_small');

  const outputCeiling = passport.declared.maxOutputTokens ?? profile.maxOutputTokens;
  if (outputCeiling !== null && outputCeiling < requirements.outputReserveTokens) {
    exclusions.push('output_ceiling_too_small');
  }

  const estimatedRequestCostUsd = estimateRequestCost(passport, requirements);
  if (policy.maxEstimatedCostUsd !== null && estimatedRequestCostUsd !== null
    && estimatedRequestCostUsd > policy.maxEstimatedCostUsd) {
    exclusions.push('cost_above_limit');
  }

  const eligible = exclusions.length === 0;

  return {
    providerId: input.providerId,
    modelId: input.modelId,
    wireId: passport.identity.wireId,
    displayName: passport.identity.displayName,
    family: passport.identity.family,
    availability,
    health: providerHealth,
    eligible,
    exclusions,
    evidence: passport.evidence,
    confidence: passport.observed?.confidence ?? 0,
    scores: { quality: 0, reliability: 0, latency: 0, cost: 0, context: 0, total: 0 },
    estimatedRequestCostUsd,
    passport,
  };
}

// ─── Stage 3: scoring ─────────────────────────────────────────────────────

export interface PolicyWeights {
  quality: number;
  reliability: number;
  latency: number;
  cost: number;
  context: number;
}

/**
 * Weights per policy, and per task category inside a policy.
 *
 * `auto` is documented as balanced-with-user-constraints rather than a hidden
 * seventh behaviour: a mode the user cannot predict is not a policy.
 */
export function weightsFor(mode: RoutingMode, taskCategory: ModelTaskCategory): PolicyWeights {
  const base: Record<RoutingMode, PolicyWeights> = {
    manual: { quality: 0, reliability: 0, latency: 0, cost: 0, context: 0 },
    auto: { quality: 0.34, reliability: 0.28, latency: 0.16, cost: 0.12, context: 0.1 },
    quality_first: { quality: 0.46, reliability: 0.34, latency: 0.08, cost: 0.04, context: 0.08 },
    balanced: { quality: 0.32, reliability: 0.28, latency: 0.18, cost: 0.14, context: 0.08 },
    cost_first: { quality: 0.22, reliability: 0.2, latency: 0.1, cost: 0.4, context: 0.08 },
    latency_first: { quality: 0.2, reliability: 0.22, latency: 0.42, cost: 0.1, context: 0.06 },
  };
  const weights = { ...base[mode] };

  // Task shape moves weight, not the policy's intent: a tool-heavy agent job on a
  // cheap model is a false economy, and a one-line chat does not need the best
  // reasoner at 40× the price.
  if (taskCategory === 'tool_agent' || taskCategory === 'coding') {
    weights.quality += 0.06;
    weights.reliability += 0.04;
    weights.cost -= 0.04;
  } else if (taskCategory === 'long_context') {
    weights.context += 0.12;
    weights.cost -= 0.06;
    weights.latency -= 0.06;
  } else if (taskCategory === 'vision' || taskCategory === 'structured_output') {
    weights.reliability += 0.04;
    weights.quality += 0.02;
    weights.latency -= 0.03;
    weights.cost -= 0.03;
  } else if (taskCategory === 'conversation') {
    weights.latency += 0.08;
    weights.quality -= 0.05;
    weights.reliability -= 0.03;
  }

  const total = Object.values(weights).reduce((sum, value) => sum + Math.max(0, value), 0) || 1;
  return {
    quality: Math.max(0, weights.quality) / total,
    reliability: Math.max(0, weights.reliability) / total,
    latency: Math.max(0, weights.latency) / total,
    cost: Math.max(0, weights.cost) / total,
    context: Math.max(0, weights.context) / total,
  };
}

/** Shrink an observed value toward a prior by how much the evidence is trusted. */
function shrink(observed: number | null, prior: number, confidence: number): number {
  if (observed === null) return prior;
  return observed * confidence + prior * (1 - confidence);
}

export interface ScoringContext {
  requirements: RoutingRequirements;
  policy: RoutingPolicy;
  /** Per-route observations, already scoped to the caller. */
  observationsFor: (providerId: ProviderId, modelId: string) => readonly ModelObservation[];
  verificationsFor?: (providerId: ProviderId, modelId: string) => readonly CapabilityVerification[];
}

/**
 * Score one eligible candidate.
 *
 * Latency and cost are scored relative to the candidate set's own range by the
 * caller-supplied normalizer, so a policy is comparable across workspaces without
 * a global constant that goes stale.
 */
export function scoreCandidate(
  candidate: RouterCandidate,
  context: ScoringContext,
  normalizers: { maxCost: number; minLatency: number; maxLatency: number },
): RouterCandidate {
  const weights = weightsFor(context.policy.mode, context.requirements.taskCategory);
  const observations = context.observationsFor(candidate.providerId, candidate.modelId);
  const passport = observations.length > 0
    ? buildModelPassport({
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      observations,
      verifications: context.verificationsFor?.(candidate.providerId, candidate.modelId),
    })
    : candidate.passport;

  const observed = passport.observed;
  const confidence = observed?.confidence ?? 0;
  // Below the policy's evidence floor the observed numbers are present but are
  // not allowed to dominate: the score falls back toward conservative priors.
  const trusted = observed && observed.invocations >= context.policy.minEvidenceSamples ? confidence : 0;

  const taskSpecific = passport.byTaskCategory.find(
    (entry) => entry.taskCategory === context.requirements.taskCategory,
  )?.performance ?? null;

  const qualityObserved = taskSpecific?.taskVerificationSuccessRate
    ?? taskSpecific?.successRateLowerBound
    ?? observed?.successRateLowerBound
    ?? null;
  // A cold model is middling, not zero: it stays selectable when nothing better
  // is available, which is what stops a new model being unreachable forever.
  const quality = shrink(qualityObserved, 0.55, trusted);

  const reliabilityObserved = observed?.successRateLowerBound ?? null;
  const reliability = shrink(reliabilityObserved, 0.8, trusted);

  const latencyMs = observed?.medianLatencyMs ?? null;
  const latency = latencyMs === null
    ? 0.5
    : (() => {
      const span = Math.max(1, normalizers.maxLatency - normalizers.minLatency);
      // Inverse-normalized: fastest in the set scores 1, slowest 0.
      return 1 - Math.max(0, Math.min(1, (latencyMs - normalizers.minLatency) / span));
    })();

  const costPerRequest = candidate.estimatedRequestCostUsd;
  const cost = costPerRequest === null || normalizers.maxCost <= 0
    ? 0.5
    : 1 - Math.max(0, Math.min(1, costPerRequest / normalizers.maxCost));

  const contextWindow = passport.declared.contextWindow;
  const contextScore = contextWindow === null
    ? 0.5
    : Math.min(1, contextWindow / Math.max(1, context.requirements.estimatedInputTokens * 2));

  // Provider health is a multiplier, not a weight: an unknown provider is not
  // demoted for our ignorance, but a degraded one is preferred less.
  const healthFactor =
    candidate.health === 'healthy' ? 1
      : candidate.health === 'degraded' ? 0.92
        : candidate.health === 'unknown' ? 0.98
          : 0.85;

  const total =
    (quality * weights.quality
      + reliability * weights.reliability
      + latency * weights.latency
      + cost * weights.cost
      + contextScore * weights.context) * healthFactor;

  return {
    ...candidate,
    passport,
    evidence: passport.evidence,
    confidence,
    scores: { quality, reliability, latency, cost, context: contextScore, total },
  };
}

// ─── Stage 4: select ──────────────────────────────────────────────────────

export interface RouteDecisionRecord {
  id: string;
  userId: string;
  requestId: string | null;
  jobId: string | null;
  taskCategory: ModelTaskCategory;
  mode: RoutingMode;
  policyVersion: number;
  requirements: RoutingRequirements;
  candidates: Array<{
    providerId: ProviderId;
    modelId: string;
    eligible: boolean;
    exclusions: ExclusionCode[];
    total: number;
    scores: CandidateScores;
    evidence: EvidenceLevel;
  }>;
  selected: { providerId: ProviderId; modelId: string; wireId: string } | null;
  fallback: { providerId: ProviderId; modelId: string } | null;
  reason: string;
  createdAt: number;
}

export interface RouteOptions {
  userId: string;
  models: readonly CandidateInput[];
  requirements: RoutingRequirements;
  policy: RoutingPolicy;
  credentials: CredentialAvailability;
  health?: ProviderHealthPort;
  observations?: readonly ModelObservation[];
  verifications?: readonly CapabilityVerification[];
  requestId?: string | null;
  jobId?: string | null;
  now?: number;
}

export interface RouteResult {
  /** Null when the policy is manual: manual selection is not a routing decision. */
  decision: RouteDecisionRecord | null;
  /** The model the caller should use, or null when routing could not pick one. */
  selected: { providerId: ProviderId; modelId: string } | null;
  candidates: RouterCandidate[];
}

/**
 * Run the pipeline.
 *
 * Returns `decision: null` for manual mode so no caller can accidentally treat a
 * pinned model as an auto decision.
 */
export function resolveRoute(options: RouteOptions): RouteResult {
  if (options.policy.mode === 'manual') return { decision: null, selected: null, candidates: [] };

  const now = options.now ?? Date.now();
  const context: EligibilityContext = {
    requirements: options.requirements,
    policy: options.policy,
    credentials: options.credentials,
    health: options.health ?? UNKNOWN_HEALTH,
  };

  const observations = options.observations ?? [];
  const observationsFor = (providerId: ProviderId, modelId: string) => {
    const profile = modelProfileFor(providerId, modelId);
    const wire = profile.wireId;
    return observations.filter((row) => row.providerId === providerId && row.wireModelId === wire);
  };
  const verificationsFor = (providerId: ProviderId, modelId: string) => {
    const wire = modelProfileFor(providerId, modelId).wireId;
    return (options.verifications ?? []).filter((row) => row.providerId === providerId && row.wireId === wire);
  };

  // Stage 2
  const evaluated = options.models.map((input) => evaluateCandidate(input, context));
  const eligible = evaluated.filter((candidate) => candidate.eligible);

  // Stage 3
  const costs = eligible.map((candidate) => candidate.estimatedRequestCostUsd ?? 0);
  const latencies = eligible.map((candidate) => candidate.passport.observed?.medianLatencyMs ?? null);
  const knownLatencies = latencies.filter((value): value is number => value !== null);
  const normalizers = {
    maxCost: costs.length > 0 ? Math.max(...costs) : 0,
    minLatency: knownLatencies.length > 0 ? Math.min(...knownLatencies) : 0,
    maxLatency: knownLatencies.length > 0 ? Math.max(...knownLatencies) : 1,
  };
  const scoring: ScoringContext = {
    requirements: options.requirements,
    policy: options.policy,
    observationsFor,
    verificationsFor,
  };
  const scored = eligible
    .map((candidate) => scoreCandidate(candidate, scoring, normalizers))
    .sort((a, b) => b.scores.total - a.scores.total);

  const byId = new Map<string, RouterCandidate>();
  for (const candidate of [...scored, ...evaluated]) byId.set(`${candidate.providerId}:${candidate.modelId}`, candidate);

  const selectedCandidate = scored[0] ?? null;
  const fallbackCandidate = options.policy.allowFallback ? scored[1] ?? null : null;

  const candidatesForRecord = [...byId.values()].map((candidate) => ({
    providerId: candidate.providerId,
    modelId: candidate.modelId,
    eligible: candidate.eligible,
    exclusions: candidate.exclusions,
    total: candidate.scores.total,
    scores: candidate.scores,
    evidence: candidate.evidence,
  }));

  const decision: RouteDecisionRecord = {
    id: uuidv7(),
    userId: options.userId,
    requestId: options.requestId ?? null,
    jobId: options.jobId ?? null,
    taskCategory: options.requirements.taskCategory,
    mode: options.policy.mode,
    policyVersion: options.policy.policyVersion || ROUTING_POLICY_VERSION,
    requirements: options.requirements,
    candidates: candidatesForRecord,
    selected: selectedCandidate
      ? {
        providerId: selectedCandidate.providerId,
        modelId: selectedCandidate.modelId,
        wireId: selectedCandidate.wireId,
      }
      : null,
    fallback: fallbackCandidate
      ? { providerId: fallbackCandidate.providerId, modelId: fallbackCandidate.modelId }
      : null,
    reason: explainSelection(options.requirements, options.policy, selectedCandidate, evaluated),
    createdAt: now,
  };

  return {
    decision,
    selected: selectedCandidate
      ? { providerId: selectedCandidate.providerId, modelId: selectedCandidate.modelId }
      : null,
    candidates: [...byId.values()],
  };
}

/**
 * A short, honest sentence.
 *
 * It names the signals that actually decided, and says so plainly when the
 * decision rests on a prior because there is no evidence yet.
 */
export function explainSelection(
  requirements: RoutingRequirements,
  policy: RoutingPolicy,
  selected: RouterCandidate | null,
  all: readonly RouterCandidate[],
): string {
  if (!selected) {
    const reasons = new Set<string>();
    for (const candidate of all) {
      for (const code of candidate.exclusions) reasons.add(EXCLUSION_LABELS[code]);
    }
    const detail = [...reasons].slice(0, 3).join('; ');
    return `No eligible model met this request's requirements under the ${policy.mode.replace(/_/g, ' ')} policy.${detail ? ` Excluded by: ${detail}.` : ''}`;
  }

  const task = requirements.taskCategory.replace(/_/g, ' ');
  const parts: string[] = [];
  if (requirements.requiresTools) parts.push('it must call tools');
  if (requirements.requiresStructuredOutput) parts.push('it must return structured output');
  if (requirements.requiresVision) parts.push('it must read images');
  if (requirements.estimatedInputTokens > 100_000) parts.push('the request is long');

  const evidenceLine = selected.evidence === 'none' || selected.evidence === 'insufficient'
    ? 'no reliable measurements for it yet, so this is a conservative choice'
    : `${selected.passport.observed?.invocations ?? 0} measured invocation(s) with ≥${Math.round((selected.passport.observed?.successRateLowerBound ?? 0) * 100)}% success`;

  const why = parts.length > 0 ? ` because ${parts.join(', ')}` : '';
  return `Selected ${selected.displayName} for this ${task} request under the ${policy.mode.replace(/_/g, ' ')} policy${why}. Evidence: ${evidenceLine}.`;
}

/** The candidates a policy would rule out, for the "why not X" detail view. */
export function summarizeExclusions(decision: RouteDecisionRecord): Array<{ modelId: string; providerId: ProviderId; reasons: string[] }> {
  return decision.candidates
    .filter((candidate) => !candidate.eligible)
    .map((candidate) => ({
      modelId: candidate.modelId,
      providerId: candidate.providerId,
      reasons: candidate.exclusions.map((code) => EXCLUSION_LABELS[code]),
    }));
}

/** Whether a route may fall back before any token has been shown. */
export function canFallbackBeforeStream(policy: RoutingPolicy, decision: RouteDecisionRecord): boolean {
  return policy.allowFallback && decision.fallback !== null;
}

export { confidenceFromSamples, evidenceLevelFor };
