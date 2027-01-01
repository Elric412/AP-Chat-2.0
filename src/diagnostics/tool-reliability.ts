/**
 * Tool-reliability telemetry.
 *
 * Counters answer "how often is a call repaired, rejected, or executed, by
 * provider, model, tool and rule". They carry dimensions only: no argument
 * values, file content, shell output or secrets ever enter an event.
 *
 * A process-local snapshot alone would not be observability, so events also go
 * to an injectable sink. `createDiagnosticSink` maps one event to a diagnostic
 * record in the existing collector, which already persists and redacts.
 */

import type { DiagnosticCollector } from '../diagnostics/collector';

export type ReliabilityStatus =
  | 'valid'
  | 'repaired'
  | 'rejected'
  | 'succeeded'
  | 'failed'
  | 'mismatch'
  | 'deduplicated'
  | 'woken';

export interface ToolReliabilityEvent {
  /** Coarse stage. `validation` never implies `execution`. */
  stage: 'validation' | 'execution' | 'integrity' | 'read' | 'shell';
  status: ReliabilityStatus;
  tool?: string;
  provider?: string | null;
  model?: string | null;
  surface?: 'browser' | 'server' | 'swarm' | 'mcp' | 'apx' | 'unknown';
  /** Repair rule ids only, never the values they repaired. */
  rules?: readonly string[];
  /** Issue categories only, never messages. */
  categories?: readonly string[];
  durationMs?: number;
  bytes?: number;
  truncated?: boolean;
  /** True when the outcome of a side effect is unknown (timeout after write). */
  uncertain?: boolean;
  /** True when the call was refused, so nothing ran. */
  refused?: boolean;
  conversationId?: string | null;
  traceId?: string | null;
}

export interface ReliabilityCounters {
  valid: number;
  repaired: number;
  rejected: number;
  executedOk: number;
  executedFailed: number;
  integrityMismatch: number;
  dedupHits: number;
  shellWakeups: number;
  byRule: Record<string, number>;
  byCategory: Record<string, number>;
  byTool: Record<string, { valid: number; repaired: number; rejected: number; executedOk: number; executedFailed: number }>;
  byProviderModel: Record<string, { valid: number; repaired: number; rejected: number }>;
}

export type ToolReliabilitySink = (event: ToolReliabilityEvent) => void;

/**
 * Rollout controls.
 *
 * `observe` runs a check and records it without refusing the call, so a new
 * rule can be measured against real traffic before it can block anything.
 * `off` is the kill switch. Repairs themselves are not gated here: they are
 * deterministic and already covered by the catalogue version.
 */
export interface ToolReliabilityFlags {
  integrity: 'enforce' | 'observe' | 'off';
  readLedger: 'enforce' | 'observe' | 'off';
  dedup: boolean;
}

const defaultFlags: ToolReliabilityFlags = { integrity: 'enforce', readLedger: 'enforce', dedup: true };
let flags: ToolReliabilityFlags = { ...defaultFlags };

export function configureToolReliability(patch: Partial<ToolReliabilityFlags>): void {
  flags = { ...flags, ...patch };
}

export function toolReliabilityFlags(): ToolReliabilityFlags {
  return { ...flags };
}

export function resetToolReliabilityFlagsForTests(): void {
  flags = { ...defaultFlags };
}

let sink: ToolReliabilitySink | null = null;

/** Install a durable sink (the diagnostics adapter on each surface). */
export function setToolReliabilitySink(next: ToolReliabilitySink | null): void {
  sink = next;
}

const counters: ReliabilityCounters = {
  valid: 0,
  repaired: 0,
  rejected: 0,
  executedOk: 0,
  executedFailed: 0,
  integrityMismatch: 0,
  dedupHits: 0,
  shellWakeups: 0,
  byRule: {},
  byCategory: {},
  byTool: {},
  byProviderModel: {},
};

function bucketFor(tool: string) {
  return (counters.byTool[tool] ??= { valid: 0, repaired: 0, rejected: 0, executedOk: 0, executedFailed: 0 });
}

function providerBucket(provider?: string | null, model?: string | null) {
  const key = `${provider?.trim() || 'unknown'}/${model?.trim() || 'unknown'}`;
  return (counters.byProviderModel[key] ??= { valid: 0, repaired: 0, rejected: 0 });
}

export function recordToolReliability(event: ToolReliabilityEvent): void {
  const tool = event.tool ?? 'unknown';
  const toolBucket = bucketFor(tool);
  const provider = providerBucket(event.provider, event.model);
  switch (event.status) {
    case 'valid':
      if (event.stage === 'validation') { counters.valid += 1; toolBucket.valid += 1; provider.valid += 1; }
      break;
    case 'repaired':
      counters.repaired += 1;
      toolBucket.repaired += 1;
      provider.repaired += 1;
      break;
    case 'rejected':
      counters.rejected += 1;
      toolBucket.rejected += 1;
      provider.rejected += 1;
      break;
    case 'succeeded':
      counters.executedOk += 1;
      toolBucket.executedOk += 1;
      break;
    case 'failed':
      counters.executedFailed += 1;
      toolBucket.executedFailed += 1;
      break;
    case 'mismatch':
      counters.integrityMismatch += 1;
      break;
    case 'deduplicated':
      counters.dedupHits += 1;
      break;
    case 'woken':
      counters.shellWakeups += 1;
      break;
    default:
      break;
  }
  for (const rule of event.rules ?? []) counters.byRule[rule] = (counters.byRule[rule] ?? 0) + 1;
  for (const category of event.categories ?? []) counters.byCategory[category] = (counters.byCategory[category] ?? 0) + 1;
  try {
    sink?.(event);
  } catch {
    // Telemetry must never break a tool call.
  }
}

export function toolReliabilitySnapshot(): ReliabilityCounters {
  return {
    ...counters,
    byRule: { ...counters.byRule },
    byCategory: { ...counters.byCategory },
    byTool: Object.fromEntries(Object.entries(counters.byTool).map(([key, value]) => [key, { ...value }])),
    byProviderModel: Object.fromEntries(Object.entries(counters.byProviderModel).map(([key, value]) => [key, { ...value }])),
  };
}

export function resetToolReliabilityForTests(): void {
  counters.valid = 0;
  counters.repaired = 0;
  counters.rejected = 0;
  counters.executedOk = 0;
  counters.executedFailed = 0;
  counters.integrityMismatch = 0;
  counters.dedupHits = 0;
  counters.shellWakeups = 0;
  counters.byRule = {};
  counters.byCategory = {};
  counters.byTool = {};
  counters.byProviderModel = {};
}

/**
 * Diagnostic-collector adapter. The record carries the same dimensions as the
 * event and a fixed message; no argument value reaches the store.
 */
export function createDiagnosticSink(
  collector: DiagnosticCollector,
  base: { source: 'browser' | 'server'; component?: string } = { source: 'browser' },
): ToolReliabilitySink {
  return (event) => {
    const level = event.status === 'failed' || event.status === 'mismatch' ? 'warn' : 'debug';
    collector.record({
      level,
      category: event.stage === 'validation' ? 'validation' : event.stage === 'integrity' ? 'tool' : 'tool',
      event: `tool.${event.stage}.${event.status}`,
      message: `tool ${event.stage} ${event.status}${event.tool ? ` for ${event.tool}` : ''}`,
      traceId: event.traceId ?? 'tool-reliability',
      source: base.source,
      component: base.component ?? 'tool-reliability',
      operation: `${event.stage}:${event.status}`,
      provider: event.provider ?? null,
      model: event.model ?? null,
      toolName: event.tool ?? null,
      conversationId: event.conversationId ?? null,
      durationMs: event.durationMs ?? null,
      metadata: {
        surface: event.surface ?? 'unknown',
        rules: event.rules ?? [],
        categories: event.categories ?? [],
        bytes: event.bytes,
        truncated: event.truncated,
        uncertain: event.uncertain,
        refused: event.refused,
      },
    });
  };
}
