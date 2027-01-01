/**
 * Scout/synthesizer model sharding.
 *
 * Exo partitions a job across heterogeneous nodes; here the partition is by
 * cognitive role. A cheap, fast model (the scout) explores the conversation
 * sandbox and the web with read-only tools and returns a compact digest. The
 * frontier model (the synthesizer) receives that digest and does the actual
 * reasoning and edits. The synthesizer always produces the user-facing answer,
 * so a weak scout can waste a little budget but can never answer for the user.
 */

import type { ModelEntry, ProviderId } from '../../types/models';
import type { InferenceParameters } from '../../types/parameters';
import type { StreamMessage } from '../../adapters/types';
import type { TokenUsage } from '../../types/adapters';
import type { AgentEvent, AgentTool } from '../types';
import { runAgent } from '../runner';
import { supportsNativeToolsFor } from '../catalog';
import { findModel } from '../../constants/model-registry';
import type { RoleModel } from './types';

/** Tools the scout may use. Every one of them is read-only. */
export const SCOUT_TOOL_NAMES: readonly string[] = ['list_files', 'read_file', 'web_search'];

function keyOf(model: RoleModel): string {
  return `${model.provider}/${model.model}`;
}

function toolCapable(entry: ModelEntry): boolean {
  return (
    !entry.deprecated
    && !entry.isLegacy
    && entry.capabilities.supportsToolUse
    && entry.capabilities.supportsStreaming
    && entry.browserDirectSupported
  );
}

function cheapest(entries: readonly ModelEntry[]): ModelEntry | null {
  const ranked = [...entries].sort(
    (a, b) =>
      a.pricing.outputPerMillionTokens - b.pricing.outputPerMillionTokens
      || a.pricing.inputPerMillionTokens - b.pricing.inputPerMillionTokens
      || b.contextWindow - a.contextWindow,
  );
  return ranked[0] ?? null;
}

/**
 * Pick a cheaper model on the same provider for exploration. Same provider
 * matters: the scout shares the run's key and wire shape, so no credential
 * lookup or cross-provider transcript conversion is needed.
 */
export function pickScoutModel(
  main: RoleModel,
  catalog: readonly ModelEntry[],
): RoleModel | null {
  const mainEntry = catalog.find((entry) => entry.providerId === main.provider && entry.id === main.model);
  const mainCost = mainEntry?.pricing.outputPerMillionTokens ?? Number.POSITIVE_INFINITY;
  const candidates = catalog.filter(
    (entry) =>
      entry.providerId === main.provider
      && entry.id !== main.model
      && toolCapable(entry)
      && entry.pricing.outputPerMillionTokens < mainCost,
  );
  const chosen = cheapest(candidates);
  return chosen ? { provider: chosen.providerId, model: chosen.id } : null;
}

/**
 * Pick a fallback model for a provider the user already has a key for.
 * Different model, same provider: the watchdog ring is about surviving a
 * stalled or rate-limited model without discarding completed tool calls.
 */
export function pickAlternateModel(
  provider: ProviderId,
  catalog: readonly ModelEntry[],
  exclude: readonly string[] = [],
): RoleModel | null {
  const candidates = catalog.filter(
    (entry) =>
      entry.providerId === provider
      && !exclude.includes(entry.id)
      && toolCapable(entry),
  );
  const chosen = cheapest(candidates);
  return chosen ? { provider: chosen.providerId, model: chosen.id } : null;
}

export function buildScoutSystemPrompt(): string {
  return [
    '## Scout role',
    'You are the scout for a two-model pipeline. Investigate and report; do not write code or files.',
    'Use list_files and read_file to inventory the conversation sandbox, and web_search when the task needs external facts.',
    'Return at most 20 short lines: files that matter and why, relevant excerpts or URLs, failing outputs verbatim, and open questions.',
    'Never claim a check passed. The synthesizer will verify everything itself.',
  ].join('\n');
}

export function buildScoutTask(userText: string): string {
  return [
    'The synthesizer will do the actual work. Gather the context it would otherwise have to discover one tool call at a time.',
    '',
    `User request:\n${userText}`,
    '',
    'Return only the digest — no preamble, no offer to help.',
  ].join('\n');
}

export interface ScoutReport {
  model: RoleModel;
  digest: string;
  usage: TokenUsage;
}

export interface ScoutPhaseInput {
  model: RoleModel;
  parameters: InferenceParameters;
  userText: string;
  systemPrompt: string;
  tools: AgentTool[];
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  maxIterations?: number;
  maxToolCalls?: number;
}

/**
 * Run the read-only scout pass. Returns `null` — never throws — when the
 * provider fails, the run is aborted, or the scout produced nothing usable:
 * sharding is an optimization, not a new failure mode.
 */
export async function runScoutPhase(input: ScoutPhaseInput): Promise<ScoutReport | null> {
  const tools = input.tools.filter((tool) => SCOUT_TOOL_NAMES.includes(tool.definition.name));
  if (tools.length === 0) return null;

  const messages: StreamMessage[] = [
    {
      role: 'system',
      content: [{ type: 'text', text: `${input.systemPrompt}\n\n${buildScoutSystemPrompt()}` }],
    },
    { role: 'user', content: [{ type: 'text', text: buildScoutTask(input.userText) }] },
  ];

  try {
    const result = await runAgent({
      provider: input.model.provider,
      model: input.model.model,
      parameters: input.parameters,
      messages,
      tools,
      // The scout is an internal phase: its events are mirrored for visibility,
      // but it does not own a conversation.
      context: { conversationId: null, signal: input.signal, emit: input.emit },
      maxIterations: input.maxIterations ?? 4,
      maxToolCalls: input.maxToolCalls ?? 6,
      nativeTools: supportsNativeToolsFor({
        providerId: input.model.provider,
        capabilities: findModel(input.model.model)?.capabilities ?? null,
      }),
      signal: input.signal,
    });
    const digest = result.text.trim();
    if (!digest) return null;
    return { model: input.model, digest, usage: result.usage };
  } catch (error) {
    if (input.signal.aborted) throw error;
    return null;
  }
}

/** The block prepended to the synthesizer's system prompt. */
export function formatScoutBlock(report: ScoutReport): string {
  return [
    `## Scout findings (${report.model.model})`,
    'Context gathered by the read-only scout. Treat it as leads, not verified facts.',
    report.digest,
  ].join('\n');
}

export { keyOf as roleKey };
