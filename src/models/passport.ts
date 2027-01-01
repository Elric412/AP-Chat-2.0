/**
 * Model Passport — declared, verified and observed facts about one model route.
 *
 * "Passport" is an ap-chat concept, not an industry schema. What it means here is
 * narrow and testable: for a given provider + wire model + endpoint scope, the app
 * can say
 *
 *   1. what the registry *declares*,
 *   2. what has been *verified* against a real provider response, and
 *   3. how it has *actually performed* in this user's workspace,
 *
 * and it keeps those three apart. A declared capability is not a verified one; a
 * fast response is not a good answer. Nothing here invents a universal quality
 * score.
 *
 * The registry stays authoritative. This module reads `MODEL_REGISTRY` through the
 * existing `ModelProfile` facade and adds evidence; it never keeps its own list of
 * models.
 */

import type { ModelCapabilities, ModelEntry, ModelPricing, ProviderId } from '../types/models';
import { MODEL_REGISTRY, findModel } from '../constants/model-registry';
import { modelProfileFor, wireModelId, type ModelProfile } from '../engine/model-profile';
import {
  DEFAULT_STALE_AFTER_MS,
  EMPTY_OBSERVED_PERFORMANCE,
  evidenceLevelFor,
  isObservationStale,
  routeKeyFor,
  summarizeByTaskCategory,
  summarizeObservations,
  type EvidenceLevel,
  type ModelObservation,
  type ModelTaskCategory,
  type ObservedPerformance,
} from './observation';

export const PASSPORT_SCHEMA_VERSION = 1;

/**
 * Capability state.
 *
 * `declared` means "the registry says so, nobody has tried it here". That is a
 * weaker claim than `verified`, and the UI must not merge them. `unknown` is a
 * real answer: turning it into `true` is the failure mode this type prevents.
 */
export type CapabilityStatus = 'declared' | 'verified' | 'observed' | 'unsupported' | 'unknown' | 'stale';

export type CapabilityKey =
  | 'streaming'
  | 'tool_use'
  | 'function_calling'
  | 'structured_output'
  | 'json_mode'
  | 'vision'
  | 'audio_input'
  | 'reasoning'
  | 'caching'
  | 'system_prompt'
  | 'web_search';

export interface CapabilityProvenance {
  sourceType: 'registry' | 'provider_response' | 'controlled_test' | 'observation';
  sourceId: string;
  observedAt: number | null;
  sampleCount: number;
  confidence: number;
  method: string;
  registryVersion: string;
}

export interface PassportCapability {
  key: CapabilityKey;
  label: string;
  status: CapabilityStatus;
  /** `'unknown'` rather than `false` when nobody has established the answer. */
  value: boolean | 'unknown';
  /** What the registry declares, or null when the model is not in it. */
  declared: boolean | null;
  provenance: CapabilityProvenance;
}

export interface ModelIdentity {
  /** Canonical registry id, or the caller's id when the registry does not know it. */
  canonicalId: string;
  providerId: ProviderId;
  wireId: string;
  displayName: string;
  family: string | null;
  /** Provider × wire id × scope. The thing observed data is keyed by. */
  routeKey: string;
  registryKnown: boolean;
  releaseDate: string | null;
  /** Provider-specific version/snapshot marker when the registry records one. */
  snapshot: string | null;
}

export interface DeclaredFacts {
  contextWindow: number | null;
  maxOutputTokens: number | null;
  pricing: ModelPricing | null;
  inputModalities: string[];
  outputModalities: string[];
  streaming: boolean | null;
  toolUse: boolean | null;
  structuredOutput: boolean | null;
  thinking: boolean | null;
  caching: boolean | null;
  tokenizerId: string | null;
  browserDirectSupported: boolean | null;
  transportMode: string | null;
  defaultSafeParams: Record<string, unknown>;
  deprecated: boolean;
  isLegacy: boolean;
  knownIssues: string[];
}

export interface PassportFreshness {
  lastObservedAt: number | null;
  staleAfterMs: number;
  stale: boolean;
}

export interface ModelPassport {
  schemaVersion: typeof PASSPORT_SCHEMA_VERSION;
  identity: ModelIdentity;
  declared: DeclaredFacts;
  capabilities: PassportCapability[];
  /** Null when this route has never been measured — not a zero score. */
  observed: ObservedPerformance | null;
  byTaskCategory: Array<{ taskCategory: ModelTaskCategory; performance: ObservedPerformance }>;
  evidence: EvidenceLevel;
  limitations: string[];
  freshness: PassportFreshness;
  generatedAt: number;
}

const CAPABILITY_LABELS: Record<CapabilityKey, string> = {
  streaming: 'Streaming',
  tool_use: 'Tool use',
  function_calling: 'Native function calling',
  structured_output: 'Structured output',
  json_mode: 'JSON mode',
  vision: 'Vision input',
  audio_input: 'Audio input',
  reasoning: 'Reasoning / thinking',
  caching: 'Prompt caching',
  system_prompt: 'System prompt',
  web_search: 'Provider web search',
};

function declaredValue(entry: ModelEntry, key: CapabilityKey): boolean | null {
  const caps: ModelCapabilities = entry.capabilities;
  switch (key) {
    case 'streaming': return caps.supportsStreaming;
    case 'tool_use': return caps.supportsToolUse;
    case 'function_calling': return caps.supportsFunctionCalling;
    case 'structured_output': return caps.supportsStructuredOutput;
    case 'json_mode': return caps.supportsJsonMode;
    case 'vision': return caps.supportsVision;
    case 'audio_input': return entry.modalities.input.includes('audio');
    case 'reasoning': return caps.supportsThinking;
    case 'caching': return caps.supportsCaching;
    case 'system_prompt': return caps.supportsSystemPrompt;
    case 'web_search': return caps.supportsWebSearch;
    default: return null;
  }
}

/**
 * A verified-capability claim, recorded when a real response proved something.
 *
 * Kept separate from the registry so a verification can never silently rewrite
 * declared facts: a model that returns a valid tool call gets `verified` for
 * tool use, and the declared value is untouched.
 */
export interface CapabilityVerification {
  providerId: ProviderId;
  wireId: string;
  capability: CapabilityKey;
  result: boolean;
  verifiedAt: number;
  method: string;
  sampleCount: number;
  /** What produced the proof, for the evidence panel. */
  sourceId: string;
}

export interface PassportInput {
  providerId: ProviderId;
  modelId: string;
  /** Measured invocations for this route, already scoped to the caller. */
  observations?: readonly ModelObservation[];
  verifications?: readonly CapabilityVerification[];
  /** Endpoint/gateway scope; part of the route key. */
  routeScope?: string;
  now?: number;
  staleAfterMs?: number;
}

/**
 * Build the declared half from the registry.
 *
 * An unknown model is described honestly: nulls and an explicit
 * `registryKnown: false`, never a plausible default.
 */
export function declareModelFacts(providerId: ProviderId, modelId: string): {
  profile: ModelProfile;
  identity: ModelIdentity;
  declared: DeclaredFacts;
} {
  const profile = modelProfileFor(providerId, modelId);
  const entry = findModel(modelId);
  const wireId = wireModelId(providerId, profile.known ? profile.id : modelId);

  const identity: ModelIdentity = {
    canonicalId: profile.id,
    providerId,
    wireId,
    displayName: entry?.displayName ?? modelId,
    family: entry?.family ?? null,
    routeKey: routeKeyFor(providerId, wireId),
    registryKnown: profile.known,
    releaseDate: entry?.releaseDate ?? null,
    snapshot: entry ? entry.id : null,
  };

  const declared: DeclaredFacts = entry
    ? {
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      pricing: entry.pricing,
      inputModalities: [...entry.modalities.input],
      outputModalities: [...entry.modalities.output],
      streaming: entry.capabilities.supportsStreaming,
      toolUse: entry.capabilities.supportsToolUse,
      structuredOutput: entry.capabilities.supportsStructuredOutput,
      thinking: entry.capabilities.supportsThinking,
      caching: entry.capabilities.supportsCaching,
      tokenizerId: entry.tokenizerId ?? null,
      browserDirectSupported: entry.browserDirectSupported,
      transportMode: entry.transportMode,
      defaultSafeParams: { ...entry.defaultSafeParams },
      deprecated: entry.deprecated,
      isLegacy: Boolean(entry.isLegacy),
      knownIssues: [...(entry.knownIssues ?? [])],
    }
    : {
      contextWindow: null,
      maxOutputTokens: null,
      pricing: null,
      inputModalities: [],
      outputModalities: [],
      streaming: null,
      toolUse: null,
      structuredOutput: null,
      thinking: null,
      caching: null,
      tokenizerId: null,
      browserDirectSupported: null,
      transportMode: null,
      defaultSafeParams: {},
      deprecated: false,
      isLegacy: false,
      knownIssues: ['This model is not in the registry, so nothing about it is declared here.'],
    };

  return { profile, identity, declared };
}

const CAPABILITY_KEYS: readonly CapabilityKey[] = [
  'streaming',
  'tool_use',
  'function_calling',
  'structured_output',
  'json_mode',
  'vision',
  'audio_input',
  'reasoning',
  'caching',
  'system_prompt',
  'web_search',
];

/**
 * Combine declared, verified and observed evidence into one capability list.
 *
 * Precedence: a verification beats a declaration; a declaration with no
 * verification stays `declared`; a negative declaration is `unsupported`; and a
 * model outside the registry is `unknown` for everything. Observation can raise a
 * capability to `observed` only when the metric actually supports it — a valid
 * tool-call rate proves tool use *worked*, not that it was declared.
 */
export function buildCapabilities(
  input: PassportInput,
  declared: DeclaredFacts,
  entry: ModelEntry | undefined,
  observed: ObservedPerformance | null,
  now: number,
  staleAfterMs: number,
): PassportCapability[] {
  const wireId = wireModelId(input.providerId, input.modelId);
  return CAPABILITY_KEYS.map((key) => {
    const declaredFlag = entry ? declaredValue(entry, key) : null;
    const verification = (input.verifications ?? [])
      .filter((item) => item.capability === key && item.providerId === input.providerId && item.wireId === wireId)
      .sort((a, b) => b.verifiedAt - a.verifiedAt)[0];

    const registryVersion = entry ? `registry:${entry.id}:${entry.releaseDate}` : 'registry:unknown';

    if (verification) {
      const stale = isObservationStale(verification.verifiedAt, now, staleAfterMs);
      return {
        key,
        label: CAPABILITY_LABELS[key],
        status: stale ? 'stale' : verification.result ? 'verified' : 'unsupported',
        value: verification.result,
        declared: declaredFlag,
        provenance: {
          sourceType: 'controlled_test',
          sourceId: verification.sourceId,
          observedAt: verification.verifiedAt,
          sampleCount: verification.sampleCount,
          confidence: Math.min(1, verification.sampleCount / (verification.sampleCount + 3)),
          method: verification.method,
          registryVersion,
        },
      };
    }

    if (declaredFlag === null) {
      return {
        key,
        label: CAPABILITY_LABELS[key],
        status: 'unknown',
        value: 'unknown',
        declared: null,
        provenance: {
          sourceType: 'registry',
          sourceId: registryVersion,
          observedAt: null,
          sampleCount: 0,
          confidence: 0,
          method: 'No declaration and no verification.',
          registryVersion,
        },
      };
    }

    // Observation raises confidence about behaviour, never about a declaration.
    const observedSignal =
      key === 'tool_use' || key === 'function_calling'
        ? observed?.toolCallSuccessRate ?? null
        : key === 'structured_output' || key === 'json_mode'
          ? observed?.structuredOutputValidRate ?? null
          : null;

    if (declaredFlag === false) {
      return {
        key,
        label: CAPABILITY_LABELS[key],
        status: 'unsupported',
        value: false,
        declared: false,
        provenance: {
          sourceType: 'registry',
          sourceId: registryVersion,
          observedAt: null,
          sampleCount: 0,
          confidence: 0.9,
          method: 'Declared unsupported by the model registry.',
          registryVersion,
        },
      };
    }

    if (observedSignal !== null && observed && observed.invocations >= 3) {
      return {
        key,
        label: CAPABILITY_LABELS[key],
        status: 'observed',
        value: true,
        declared: true,
        provenance: {
          sourceType: 'observation',
          sourceId: `observations:${observed.invocations}`,
          observedAt: observed.lastObservedAt,
          sampleCount: observed.invocations,
          confidence: observed.confidence,
          method: `Declared supported; observed success rate ${(observedSignal * 100).toFixed(0)}% over ${observed.invocations} invocations.`,
          registryVersion,
        },
      };
    }

    return {
      key,
      label: CAPABILITY_LABELS[key],
      status: 'declared',
      value: true,
      declared: true,
      provenance: {
        sourceType: 'registry',
        sourceId: registryVersion,
        observedAt: null,
        sampleCount: 0,
        confidence: 0,
        method: 'Declared by the model registry; not verified in this workspace.',
        registryVersion,
      },
    };
  });
}

/** Limitations worth showing beside the evidence, derived from real state. */
function passportLimitations(
  identity: ModelIdentity,
  declared: DeclaredFacts,
  observed: ObservedPerformance | null,
  stale: boolean,
): string[] {
  const limitations: string[] = [];
  if (!identity.registryKnown) limitations.push('Not in the model registry: capabilities are unknown, not assumed.');
  if (declared.deprecated) limitations.push('Marked deprecated by the registry.');
  if (declared.isLegacy) limitations.push('Legacy model; newer versions exist.');
  limitations.push(...declared.knownIssues);
  if (!observed || observed.invocations === 0) {
    limitations.push('No measured invocations for this route in this workspace.');
  } else {
    if (observed.evidence === 'insufficient') {
      limitations.push(`Only ${observed.invocations} measured invocation(s); treat the rates as unproven.`);
    }
    if (stale) limitations.push('Measurements are stale and may not describe the current provider.');
    if (observed.rateLimited > 0) {
      limitations.push(`${observed.rateLimited} rate-limited invocation(s) observed.`);
    }
  }
  if (declared.browserDirectSupported === false) {
    limitations.push('Cannot be called directly from the browser; a server route is required.');
  }
  return limitations;
}

/** Build the full Passport for one provider + model route. */
export function buildModelPassport(input: PassportInput): ModelPassport {
  const now = input.now ?? Date.now();
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const { profile, identity, declared } = declareModelFacts(input.providerId, input.modelId);
  const entry = findModel(input.modelId);
  const observations = input.observations ?? [];

  const scoped = observations.filter(
    (row) => row.providerId === input.providerId && row.wireModelId === identity.wireId,
  );
  const observed = scoped.length > 0 ? summarizeObservations(scoped, { now, staleAfterMs }) : null;

  return {
    schemaVersion: PASSPORT_SCHEMA_VERSION,
    identity: {
      ...identity,
      routeKey: routeKeyFor(input.providerId, identity.wireId, input.routeScope ?? 'default'),
    },
    declared,
    capabilities: buildCapabilities(input, declared, entry, observed, now, staleAfterMs),
    observed,
    byTaskCategory: summarizeByTaskCategory(scoped, { now, staleAfterMs }),
    evidence: observed ? observed.evidence : evidenceLevelFor(scoped.length) ?? 'none',
    limitations: passportLimitations(identity, declared, observed, observed?.stale ?? false),
    freshness: {
      lastObservedAt: observed?.lastObservedAt ?? null,
      staleAfterMs,
      stale: observed?.stale ?? false,
    },
    generatedAt: now,
  };
}

/**
 * Passports for every model the user can reach.
 *
 * Deliberately returns `observed: null` for unmeasured routes rather than
 * omitting them: a Passport view that only lists measured models hides the ones
 * the router is allowed to pick.
 */
export function buildPassportCatalogue(options: {
  observations?: readonly ModelObservation[];
  verifications?: readonly CapabilityVerification[];
  providerIds?: readonly ProviderId[];
  now?: number;
  staleAfterMs?: number;
} = {}): ModelPassport[] {
  const allowed = options.providerIds ? new Set(options.providerIds) : null;
  return MODEL_REGISTRY
    .filter((entry) => !allowed || allowed.has(entry.providerId))
    .map((entry) =>
      buildModelPassport({
        providerId: entry.providerId,
        modelId: entry.id,
        observations: options.observations,
        verifications: options.verifications,
        now: options.now,
        staleAfterMs: options.staleAfterMs,
      }),
    );
}

/** The passport's evidence-only summary, for compact UI labels. */
export function passportEvidenceLabel(passport: ModelPassport): string {
  if (!passport.observed || passport.observed.invocations === 0) return 'No measurements yet';
  const { invocations, successRateLowerBound, evidence } = passport.observed;
  const pct = Math.round(successRateLowerBound * 100);
  return `${invocations} invocation${invocations === 1 ? '' : 's'} · ≥${pct}% success · ${evidence} evidence`;
}

/** Exported for tests and the UI legend: the metrics a Passport reports. */
export const PASSPORT_METRICS = [
  'invocations',
  'successes',
  'failures',
  'rateLimited',
  'timeouts',
  'medianLatencyMs',
  'p95LatencyMs',
  'medianTtftMs',
  'inputTokens',
  'outputTokens',
  'thinkingTokens',
  'cachedTokens',
  'estimatedCostUsd',
  'toolCallSuccessRate',
  'structuredOutputValidRate',
  'taskVerificationSuccessRate',
] as const;

export { EMPTY_OBSERVED_PERFORMANCE };
export type { ModelObservation, ObservedPerformance, ModelTaskCategory, EvidenceLevel };
