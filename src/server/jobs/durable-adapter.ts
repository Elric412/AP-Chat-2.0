/**
 * Durable provider edge.
 *
 * The agent loop is one long function that calls the provider many times. Rather
 * than re-implement the loop to make each turn durable, this wraps the adapter —
 * the exact boundary `AgentRunRequest.adapter` already exists for — so every
 * provider request becomes a recorded step:
 *
 *   before the request  → insert the step as `in_flight`
 *   after the response  → commit the normalized event stream
 *   on a restart        → replay the committed stream, do not call the provider
 *
 * The events are buffered and yielded after the step commits. A background job
 * does not need token-by-token streaming to the client — its progress surface is
 * the job timeline — and buffering is what makes "completed model call is never
 * regenerated" true rather than aspirational.
 *
 * No wire format is implemented here: `inner` is the existing provider adapter.
 */

import type { ProviderAdapter, StreamRequest } from '../../adapters/types';
import type { NormalizedStreamEvent, TokenUsage } from '../../types/adapters';
import type { DurableStepRecorder } from '../../jobs/runner';
import type { ProviderId } from '../../types/models';

interface RecordedTurn {
  events: NormalizedStreamEvent[];
}

export interface DurableTurnInfo {
  turn: number;
  replayed: boolean;
  latencyMs: number;
  usage: TokenUsage | null;
}

export interface DurableAdapterDeps {
  inner: ProviderAdapter;
  recorder: DurableStepRecorder;
  providerId: ProviderId;
  modelId: string;
  routeDecisionId?: string | null;
  /** Keeps turn keys unique to this job. */
  keyPrefix: string;
  /** Called after each turn commits, so the driver can meter and record. */
  onTurn?: (info: DurableTurnInfo) => void;
  now?: () => number;
}

/** Union members that carry usage; scanned generically to avoid a second schema. */
function usageFromEvents(events: readonly NormalizedStreamEvent[]): TokenUsage | null {
  let usage: TokenUsage | null = null;
  for (const event of events) {
    const candidate = (event as { usage?: Partial<TokenUsage> }).usage;
    if (!candidate) continue;
    const inputTokens = Number(candidate.inputTokens ?? 0);
    const outputTokens = Number(candidate.outputTokens ?? 0);
    const thinkingTokens = Number(candidate.thinkingTokens ?? 0);
    usage = {
      inputTokens,
      outputTokens,
      thinkingTokens,
      cachedTokens: Number(candidate.cachedTokens ?? 0),
      totalTokens: Number(candidate.totalTokens ?? inputTokens + outputTokens + thinkingTokens),
    };
  }
  return usage;
}

function decodeTurn(step: { result: string | null }): RecordedTurn {
  if (!step.result) return { events: [] };
  try {
    const parsed = JSON.parse(step.result) as RecordedTurn;
    return { events: Array.isArray(parsed.events) ? parsed.events : [] };
  } catch {
    // A corrupt or oversized payload is not replayable; returning an empty turn
    // makes the loop end rather than silently inventing content.
    return { events: [] };
  }
}

export interface DurableAdapter extends ProviderAdapter {
  /** How many provider requests this attempt made (including replays). */
  turnCount(): number;
}

export function createDurableAdapter(deps: DurableAdapterDeps): DurableAdapter {
  const now = deps.now ?? (() => Date.now());
  let callIndex = 0;

  async function* durableStream(
    apiKey: string,
    request: StreamRequest,
  ): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
    const turn = callIndex;
    callIndex += 1;
    const stableKey = `${deps.keyPrefix}:model:${turn}`;
    const startedAt = now();

    const outcome = await deps.recorder.model<RecordedTurn>({
      stableKey,
      name: turn === 0 ? 'Model call' : `Model call ${turn + 1}`,
      modelId: deps.modelId,
      providerId: deps.providerId,
      routeDecisionId: deps.routeDecisionId ?? null,
      decode: decodeTurn,
      encode: (value) => {
        const usage = usageFromEvents(value.events);
        return {
          result: JSON.stringify({ events: value.events }),
          usage: usage
            ? {
              modelTurns: 0,
              toolCalls: 0,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              thinkingTokens: usage.thinkingTokens,
              cachedTokens: usage.cachedTokens,
              estimatedCostUsd: 0,
            }
            : null,
        };
      },
      execute: async () => {
        const events: NormalizedStreamEvent[] = [];
        for await (const event of deps.inner.stream(apiKey, request)) {
          events.push(event);
        }
        return { events };
      },
    });

    deps.onTurn?.({
      turn,
      replayed: outcome.replayed,
      latencyMs: Math.max(0, now() - startedAt),
      usage: usageFromEvents(outcome.value.events),
    });

    for (const event of outcome.value.events) yield event;
  }

  return {
    providerId: deps.inner.providerId,
    stream: durableStream,
    validateKey: (apiKey: string) => deps.inner.validateKey(apiKey),
    turnCount: () => callIndex,
  };
}
