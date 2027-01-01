/**
 * Runner-facing helpers for the P1 run contract.
 *
 * Both runners build the same requirement set and token accounting from their
 * own turn facts. Keeping the conversion here means the browser and the server
 * cannot disagree about what "requires tools" or "estimated input" means.
 */

import type { ModelEntry } from '../types/models';
import { modalityTokenEstimate, type ContextLimits, type ContextSource, type ContextSourceKind, type UsageReport } from '../context/accounting';
import type { ContextSourceType } from '../context-intelligence/types';
import { resolveLimitsForModel } from '../context/limits';
import { estimateTokens as estimateContentTokens } from '../lib/token-accounting';
import type { RequestRequirements } from '../models/capabilities';

/** Content-aware estimate; JSON and code are charged tighter than prose. */
export function estimateTokens(text: string): number {
  return estimateContentTokens(text);
}

export interface TurnRequirementInput {
  readonly inputModalities: readonly ('text' | 'image' | 'audio' | 'video' | 'file')[];
  readonly offeredToolCount: number;
  readonly nativeTools: boolean;
  readonly requiresReasoning: boolean;
  readonly thinking: number;
  readonly outputReserveTokens: number;
}

export function requirementsForTurn(input: TurnRequirementInput): RequestRequirements {
  return {
    inputModalities: input.inputModalities,
    requiresTools: input.nativeTools && input.offeredToolCount > 0,
    requiresParallelTools: false,
    requiresStrictSchemas: false,
    requiresStructuredOutput: false,
    requiresToolSearch: false,
    requiresReasoning: input.requiresReasoning,
    requiresContinuation: false,
    requiresNativeCompaction: false,
    requiresStreaming: false,
    estimatedInputTokens: input.thinking,
    outputReserveTokens: input.outputReserveTokens,
  };
}

/** Map a registry source type onto the accounting kind for one report. */
export function accountingKindForSource(sourceType: ContextSourceType): ContextSourceKind {
  switch (sourceType) {
    case 'system-instruction':
    case 'execution-contract':
      return 'system';
    case 'personalization':
      return 'profile';
    case 'user-instruction':
      return 'instructions';
    case 'tool-schema':
    case 'mcp-definition':
      return 'tool-schemas';
    case 'plugin':
      return 'plugin-prompt';
    case 'skill':
      return 'skill-body';
    case 'memory':
    case 'project-brain':
    case 'environment-twin':
      return 'memory';
    case 'conversation-history':
    case 'working-set':
    case 'mission-state':
    case 'artifact':
      return 'history';
    case 'image':
    case 'audio':
    case 'video':
    case 'file':
      return 'multimodal';
    case 'summary':
      return 'summary';
    default:
      return 'history';
  }
}

export function contextLimitsFor(entry: ModelEntry | null): ContextLimits {
  // An unknown model keeps null limits so accounting reports the conservative
  // fallback it assumed. A known model is resolved by the shared limits module.
  if (!entry) {
    return { inputTokens: null, outputTokens: null, contextTokens: null };
  }
  const resolved = resolveLimitsForModel(entry);
  return {
    inputTokens: resolved.confidence === 'conservative' ? null : resolved.contextWindow,
    outputTokens: resolved.confidence === 'conservative' ? null : resolved.maxOutputTokens,
    contextTokens: resolved.confidence === 'conservative' ? null : resolved.contextWindow,
  };
}

export interface ContextSourceInput {
  readonly systemPrompt: string;
  readonly profileDirective: string;
  readonly instructions: string;
  readonly memory: string;
  readonly skillMetadata: string;
  readonly skillBody: string;
  readonly history: string;
  readonly toolSchemas: string;
  readonly summary: string;
  readonly multimodal: { tokens: number; method: 'estimated' | 'unknown' } | null;
  readonly toolSchemaKind?: 'prose' | 'json';
}

export function contextSourcesForTurn(input: ContextSourceInput): ContextSource[] {
  const sources: ContextSource[] = [
    { id: 'system', kind: 'system', tokens: estimateTokens(input.systemPrompt), method: 'estimated' },
    { id: 'profile', kind: 'profile', tokens: estimateTokens(input.profileDirective), method: 'estimated' },
    { id: 'instructions', kind: 'instructions', tokens: estimateTokens(input.instructions), method: 'estimated' },
    { id: 'tool-schemas', kind: 'tool-schemas', tokens: estimateContentTokens(input.toolSchemas, input.toolSchemaKind ?? 'json'), method: 'estimated' },
    { id: 'skill-metadata', kind: 'skill-metadata', tokens: estimateTokens(input.skillMetadata), method: 'estimated' },
    { id: 'skill-body', kind: 'skill-body', tokens: estimateTokens(input.skillBody), method: 'estimated' },
    { id: 'memory', kind: 'memory', tokens: estimateTokens(input.memory), method: 'estimated' },
    { id: 'history', kind: 'history', tokens: estimateTokens(input.history), method: 'estimated' },
    { id: 'summary', kind: 'summary', tokens: estimateTokens(input.summary), method: 'estimated' },
  ];
  if (input.multimodal) {
    sources.push({
      id: 'multimodal',
      kind: 'multimodal',
      tokens: input.multimodal.tokens,
      method: input.multimodal.method,
      // A modality with no local tokenizer is charged a bound, never zero.
      conservativeFloor: Math.max(modalityTokenEstimate('image'), input.multimodal.tokens),
      note: 'attachment tokens depend on the provider encoder; this is a bounded estimate',
    });
  }
  return sources.filter((source) => source.tokens > 0 || source.kind === 'multimodal');
}

/**
 * Conservative multimodal allowance for a turn. Provider usage replaces this
 * after the response; before it, the estimate is labelled as an estimate.
 */
export function multimodalTokensForAttachments(
  attachments: readonly { attachment: { type: string; size?: number } }[] | undefined,
): { tokens: number; method: 'estimated' } | null {
  if (!attachments || attachments.length === 0) return null;
  let tokens = 0;
  for (const item of attachments) {
    const type = item.attachment.type;
    if (type === 'image' || type === 'audio' || type === 'video' || type === 'file') {
      tokens += modalityTokenEstimate(type, item.attachment.size ?? 0);
    }
  }
  return tokens > 0 ? { tokens, method: 'estimated' } : null;
}

/** Read the provider usage a run reports into the P1 accounting shape. */
export function usageReportFrom(usage: {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
} | null | undefined): UsageReport | null {
  if (!usage || (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) <= 0) return null;
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    ...(typeof usage.cachedTokens === 'number' ? { cacheReadTokens: usage.cachedTokens } : {}),
  };
}

export function modalitiesForAttachments(
  attachments: readonly { attachment: { type: string } }[] | undefined,
): readonly ('text' | 'image' | 'audio' | 'video' | 'file')[] {
  const kinds = new Set<'text' | 'image' | 'audio' | 'video' | 'file'>(['text']);
  for (const item of attachments ?? []) {
    const type = item.attachment.type;
    if (type === 'image' || type === 'audio' || type === 'video' || type === 'file') kinds.add(type);
  }
  return [...kinds];
}
