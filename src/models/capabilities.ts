/**
 * Provider/model capability manifests and request negotiation (P1).
 *
 * The model registry stays the single catalog. This module projects its
 * booleans into a tri-state manifest that can also say `unknown`, because a
 * feature nobody verified is not a supported feature.
 *
 * Negotiation runs before a request is built: requirements are intersected
 * with the manifest, and every gap becomes either an explicit degradation the
 * caller opted into, or a blocking reason the user can act on.
 */

import type { ModelEntry, ProviderId } from '../types/models';

export type Support = 'supported' | 'unsupported' | 'unknown';
export type CapabilitySource = 'advertised' | 'documented' | 'runtime-tested' | 'unknown';

export interface CapabilityRecord {
  readonly value: Support;
  readonly source: CapabilitySource;
  readonly note?: string;
}

export type ApiFamily = 'chat-completions' | 'responses' | 'anthropic-messages' | 'gemini' | 'openai-compatible' | 'unknown';

export interface OpaqueStateRequirement {
  readonly kind: 'thought-signature' | 'encrypted-reasoning' | 'response-item' | 'native-compaction';
  readonly requirement: Support;
  readonly scope: 'same-model' | 'same-family' | 'same-provider' | 'portable';
}

export interface ModelCapabilityManifest {
  readonly modelKey: string;
  readonly providerId: ProviderId;
  readonly family: string;
  readonly api: ApiFamily;
  readonly contextInputTokens: CapabilityRecord;
  readonly contextTotalTokens: CapabilityRecord;
  readonly outputTokens: CapabilityRecord;
  readonly modalities: {
    readonly input: Readonly<Record<'text' | 'image' | 'audio' | 'video' | 'file', CapabilityRecord>>;
    readonly output: Readonly<Record<'text' | 'image' | 'audio', CapabilityRecord>>;
  };
  readonly tools: CapabilityRecord;
  readonly parallelTools: CapabilityRecord;
  readonly strictSchemas: CapabilityRecord;
  readonly structuredOutput: CapabilityRecord;
  readonly toolSearch: CapabilityRecord;
  readonly reasoning: CapabilityRecord;
  readonly continuation: CapabilityRecord;
  readonly caching: CapabilityRecord;
  readonly nativeCompaction: CapabilityRecord;
  readonly streaming: CapabilityRecord;
  readonly opaqueState: readonly OpaqueStateRequirement[];
  /** Evidence that overrides the registry, e.g. a live contract test. */
  readonly evidence: readonly string[];
}

export interface CapabilityOverrides {
  readonly parallelTools?: CapabilityRecord;
  readonly strictSchemas?: CapabilityRecord;
  readonly toolSearch?: CapabilityRecord;
  readonly continuation?: CapabilityRecord;
  readonly nativeCompaction?: CapabilityRecord;
  readonly caching?: CapabilityRecord;
  readonly opaqueState?: readonly OpaqueStateRequirement[];
  readonly api?: ApiFamily;
  readonly evidence?: readonly string[];
}

function advertised(value: boolean, note?: string): CapabilityRecord {
  return value
    ? { value: 'supported', source: 'advertised', ...(note ? { note } : {}) }
    : { value: 'unsupported', source: 'advertised', ...(note ? { note } : {}) };
}

function unknown(note: string): CapabilityRecord {
  return { value: 'unknown', source: 'unknown', note };
}

/** The registry carries no API family; a provider default is the honest guess. */
export function defaultApiFor(providerId: ProviderId): ApiFamily {
  switch (providerId) {
    case 'openai':
      return 'responses';
    case 'anthropic':
      return 'anthropic-messages';
    case 'google':
      return 'gemini';
    case 'openrouter':
    case 'together':
    case 'groq':
    case 'kimi':
    case 'mistral':
    case 'cohere':
    case 'ollama':
    case 'opencode':
      return 'openai-compatible';
    default:
      return 'unknown';
  }
}

/**
 * Known protocol requirements that are not in the registry. These are stated
 * as requirements with a scope, not as guarantees: only a live test upgrades
 * `unknown` to `supported`.
 */
function knownOpaqueState(entry: ModelEntry): readonly OpaqueStateRequirement[] {
  if (entry.providerId === 'google') {
    return [{ kind: 'thought-signature', requirement: 'unknown', scope: 'same-model' }];
  }
  if (entry.providerId === 'openai') {
    return [{ kind: 'response-item', requirement: 'unknown', scope: 'same-family' }];
  }
  if (entry.providerId === 'anthropic') {
    return [{ kind: 'native-compaction', requirement: 'unknown', scope: 'same-provider' }];
  }
  return [];
}

export function manifestFor(entry: ModelEntry, overrides: CapabilityOverrides = {}): ModelCapabilityManifest {
  const modalities = entry.modalities;
  const inputKinds = ['text', 'image', 'audio', 'video', 'file'] as const;
  const outputKinds = ['text', 'image', 'audio'] as const;
  return Object.freeze({
    modelKey: `${entry.providerId}/${entry.id}`,
    providerId: entry.providerId,
    family: entry.family,
    api: overrides.api ?? defaultApiFor(entry.providerId),
    contextInputTokens: advertised(entry.contextWindow > 0),
    contextTotalTokens: advertised(entry.contextWindow > 0),
    outputTokens: advertised(entry.maxOutputTokens > 0),
    modalities: {
      input: Object.fromEntries(
        inputKinds.map((kind) => [kind, advertised(modalities.input.includes(kind))]),
      ) as Record<(typeof inputKinds)[number], CapabilityRecord>,
      output: Object.fromEntries(
        outputKinds.map((kind) => [kind, advertised(modalities.output.includes(kind))]),
      ) as Record<(typeof outputKinds)[number], CapabilityRecord>,
    },
    tools: advertised(entry.capabilities.supportsToolUse),
    parallelTools: overrides.parallelTools ?? unknown('parallel tool calls are not declared by the registry'),
    strictSchemas: overrides.strictSchemas ?? unknown('strict schema support is not declared by the registry'),
    structuredOutput: advertised(entry.capabilities.supportsStructuredOutput),
    toolSearch: overrides.toolSearch ?? unknown('deferred tool search is not declared by the registry'),
    reasoning: advertised(entry.capabilities.supportsThinking),
    continuation: overrides.continuation ?? unknown('provider continuation is not declared by the registry'),
    caching: overrides.caching ?? advertised(entry.capabilities.supportsCaching),
    nativeCompaction: overrides.nativeCompaction ?? unknown('server-side compaction is not declared by the registry'),
    streaming: advertised(entry.capabilities.supportsStreaming),
    opaqueState: overrides.opaqueState ?? knownOpaqueState(entry),
    evidence: Object.freeze([...(overrides.evidence ?? [])]),
  });
}

export interface RequestRequirements {
  readonly inputModalities: readonly ('text' | 'image' | 'audio' | 'video' | 'file')[];
  readonly requiresTools: boolean;
  readonly requiresParallelTools: boolean;
  readonly requiresStrictSchemas: boolean;
  readonly requiresStructuredOutput: boolean;
  readonly requiresToolSearch: boolean;
  readonly requiresReasoning: boolean;
  readonly requiresContinuation: boolean;
  readonly requiresNativeCompaction: boolean;
  readonly requiresStreaming: boolean;
  readonly estimatedInputTokens: number;
  readonly outputReserveTokens: number;
}

export type DegradationKind =
  | 'local-tool-discovery'
  | 'stateless-replay'
  | 'local-compaction'
  | 'sequential-tools';

export interface NegotiationDecision {
  readonly feature: string;
  readonly outcome: 'supported' | 'degraded' | 'blocked' | 'unknown';
  readonly detail: string;
}

export interface NegotiationResult {
  readonly ok: boolean;
  readonly manifestKey: string;
  readonly decisions: readonly NegotiationDecision[];
  readonly degradations: readonly DegradationKind[];
  readonly blocking: readonly string[];
  /** True when the request fits the declared window with its reserve. */
  readonly fitsWindow: boolean;
}

export interface NegotiationOptions {
  /** Caller opts into these explicit degradations; unknown features stay blocking otherwise. */
  readonly acceptDegradations?: readonly DegradationKind[];
  /** Treat unknown as blocking. Default true; false is only for an interactive preview. */
  readonly strictUnknown?: boolean;
}

const FEATURE_DEGRADATION: Readonly<Record<string, DegradationKind>> = {
  toolSearch: 'local-tool-discovery',
  continuation: 'stateless-replay',
  nativeCompaction: 'local-compaction',
  parallelTools: 'sequential-tools',
};

export function negotiateRequest(
  manifest: ModelCapabilityManifest,
  requirements: RequestRequirements,
  options: NegotiationOptions = {},
): NegotiationResult {
  const decisions: NegotiationDecision[] = [];
  const degradations = new Set<DegradationKind>();
  const blocking: string[] = [];
  const strictUnknown = options.strictUnknown ?? true;
  const accepted = new Set(options.acceptDegradations ?? []);

  const evaluate = (feature: string, record: CapabilityRecord, required: boolean): void => {
    if (!required) return;
    if (record.value === 'supported') {
      decisions.push({ feature, outcome: 'supported', detail: record.note ?? 'supported' });
      return;
    }
    if (record.value === 'unsupported') {
      blocking.push(`${feature} is not supported by ${manifest.modelKey}.`);
      decisions.push({ feature, outcome: 'blocked', detail: 'declared unsupported' });
      return;
    }
    const degradation = FEATURE_DEGRADATION[feature];
    if (degradation && accepted.has(degradation)) {
      degradations.add(degradation);
      decisions.push({ feature, outcome: 'degraded', detail: `unknown; using ${degradation}` });
      return;
    }
    if (strictUnknown) {
      blocking.push(`${feature} is unverified for ${manifest.modelKey}. Confirm it, or accept the ${degradation ?? 'fallback'} path.`);
      decisions.push({ feature, outcome: 'unknown', detail: 'not verified; nothing is assumed' });
    } else {
      decisions.push({ feature, outcome: 'unknown', detail: 'not verified; caller chose to continue' });
    }
  };

  for (const modality of requirements.inputModalities) {
    const record = manifest.modalities.input[modality];
    if (modality === 'text') continue;
    if (record.value !== 'supported') {
      blocking.push(`This request includes ${modality} input, which ${manifest.modelKey} does not accept. Choose a model with ${modality} input or remove the attachment.`);
      decisions.push({ feature: `input:${modality}`, outcome: 'blocked', detail: record.value });
    } else {
      decisions.push({ feature: `input:${modality}`, outcome: 'supported', detail: 'accepted' });
    }
  }

  evaluate('tools', manifest.tools, requirements.requiresTools);
  evaluate('parallelTools', manifest.parallelTools, requirements.requiresParallelTools);
  evaluate('strictSchemas', manifest.strictSchemas, requirements.requiresStrictSchemas);
  evaluate('structuredOutput', manifest.structuredOutput, requirements.requiresStructuredOutput);
  evaluate('toolSearch', manifest.toolSearch, requirements.requiresToolSearch);
  evaluate('reasoning', manifest.reasoning, requirements.requiresReasoning);
  evaluate('continuation', manifest.continuation, requirements.requiresContinuation);
  evaluate('nativeCompaction', manifest.nativeCompaction, requirements.requiresNativeCompaction);
  evaluate('streaming', manifest.streaming, requirements.requiresStreaming);

  const inputLimit = readLimit(manifest.contextInputTokens, manifest.contextTotalTokens);
  const outputLimit = readLimit(manifest.outputTokens, null);
  const fitsWindow =
    inputLimit === null
      || requirements.estimatedInputTokens + requirements.outputReserveTokens <= inputLimit;
  if (!fitsWindow) {
    blocking.push(
      `The request needs about ${requirements.estimatedInputTokens.toLocaleString('en-US')} input tokens plus a ${requirements.outputReserveTokens.toLocaleString('en-US')} reserve, above the ${inputLimit?.toLocaleString('en-US')} limit of ${manifest.modelKey}.`,
    );
    decisions.push({ feature: 'context-window', outcome: 'blocked', detail: 'request exceeds the declared window' });
  }
  if (outputLimit !== null && requirements.outputReserveTokens > outputLimit) {
    blocking.push(`The output reserve exceeds ${manifest.modelKey}'s output limit of ${outputLimit.toLocaleString('en-US')} tokens.`);
  }

  return {
    ok: blocking.length === 0,
    manifestKey: manifest.modelKey,
    decisions,
    degradations: [...degradations],
    blocking,
    fitsWindow,
  };
}

function readLimit(primary: CapabilityRecord, secondary: CapabilityRecord | null): number | null {
  if (primary.value !== 'supported') return null;
  const note = primary.note;
  const parsed = parseNoteLimit(note);
  return parsed ?? (secondary && parseNoteLimit(secondary.note)) ?? null;
}

/** Notes may carry `limit:12345` from a catalog refresh; absent means unknown. */
function parseNoteLimit(note: string | undefined): number | null {
  const match = note ? /limit:(\d+)/.exec(note) : null;
  return match ? Number(match[1]) : null;
}
