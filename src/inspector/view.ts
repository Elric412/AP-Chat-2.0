/**
 * Execution inspector view (P1 Workstream F).
 *
 * One builder for both the compact and the advanced view. It composes the
 * existing owners — profile snapshot, model route, context accounting, usage
 * events — rather than collecting its own telemetry.
 *
 * Aggregation rules:
 * - a model request contributes once, keyed by request id; a retry is a new
 *   request and is counted, not merged;
 * - cache-read tokens are not added to billed input;
 * - costs carry the price-catalog version and an `exact`/`estimated` label.
 *
 * Raw prompts and provider payloads are never part of this view. A redacted
 * preview is a separate opt-in the host must supply.
 */

import type { AdaptiveDecision } from '../profiles/adaptive/types';
import type { EffectiveProfile } from '../profiles/types';
import { CONTEXT_SOURCE_KINDS, type ContextAccounting } from '../context/accounting';
import type { UsageReport } from '../context/accounting';
import type { SessionEvent } from '../session/types';

export interface RouteView {
  readonly requested: string;
  readonly physical: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly reason: string;
  readonly fallbackFrom?: string;
}

export interface ModelRequestUsage {
  readonly requestId: string;
  readonly usage: UsageReport;
  readonly durationMs: number;
  readonly timeToFirstTokenMs?: number;
  readonly retries: number;
  readonly modelKey: string;
  readonly costUsd?: number;
  readonly costExact?: boolean;
}

export interface ToolUsage {
  readonly callId: string;
  readonly toolName: string;
  readonly outcome: 'ok' | 'error' | 'cancelled';
  readonly durationMs?: number;
  readonly argsPreview?: string;
  readonly isBlocked?: boolean;
}

export interface TimelineEvent {
  readonly id: string;
  readonly at: number;
  readonly kind:
    | 'branch'
    | 'profile'
    | 'model-request'
    | 'tool'
    | 'disclosure'
    | 'compaction'
    | 'approval'
    | 'verification'
    | 'error'
    | 'retry'
    | 'fallback';
  readonly summary: string;
  /** Grouped events are indented under their parent in the advanced view. */
  readonly parentId?: string;
}

export interface InspectorRunStatus {
  readonly runId: string | null;
  readonly status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  readonly error?: string;
  readonly stopReason?: string;
}

export interface InspectorVerificationView {
  readonly status: 'not-run' | 'started' | 'passed' | 'failed' | 'skipped';
  readonly issues: readonly string[];
  readonly summary?: string;
}

export interface InspectorInput {
  readonly sessionId: string;
  readonly branchId: string;
  readonly branchName: string;
  readonly workspace: { readonly mode: 'shared' | 'isolated'; readonly revision: string };
  readonly profile: EffectiveProfile;
  readonly route: RouteView;
  readonly context: ContextAccounting;
  readonly usage: readonly ModelRequestUsage[];
  readonly tools: readonly ToolUsage[];
  readonly events: readonly TimelineEvent[];
  readonly priceCatalogVersion: string;
  readonly runId?: string | null;
  readonly adaptive?: AdaptiveDecision | null;
  readonly verification?: InspectorVerificationView;
  readonly run?: InspectorRunStatus;
}

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly requests: number;
  readonly retries: number;
  readonly costUsd: number;
  readonly costExact: boolean;
  readonly available: boolean;
}

export interface AdvancedInspectorView {
  readonly route: RouteView;
  readonly profile: {
    readonly id: string;
    readonly name: string;
    readonly authority: string;
    readonly explanation: readonly string[];
    readonly mode?: 'adaptive' | 'manual';
    readonly stage?: string;
    readonly category?: string;
  };
  readonly context: {
    readonly available: boolean;
    readonly usableWindow: number;
    readonly totalTokens: number;
    readonly method: string;
    readonly pressure: number;
    readonly pressurePct: number | null;
    readonly byKind: Readonly<Record<string, number>>;
    readonly warnings: readonly string[];
  };
  readonly tools: readonly ToolUsage[];
  readonly events: readonly TimelineEvent[];
  readonly usage: UsageTotals;
  readonly priceCatalogVersion: string;
  readonly adaptive: AdaptiveDecision | null;
  readonly verification: InspectorVerificationView;
  readonly run: InspectorRunStatus;
}

export interface CompactInspectorView {
  readonly title: string;
  readonly subtitle: string;
  readonly contextLine: string;
  readonly queuedSteering: number;
}

export interface InspectorView {
  readonly compact: CompactInspectorView;
  readonly advanced: AdvancedInspectorView;
  readonly timeline: readonly TimelineEvent[];
}

export interface InspectorRunSummary {
  readonly runId: string;
  readonly label: string;
  readonly profileName: string;
  readonly modelKey: string;
  readonly status: InspectorRunStatus['status'];
  readonly startedAt: number;
  readonly lastEventAt: number;
  readonly contextPct: number | null;
  readonly errorCount: number;
}

export function aggregateUsage(requests: readonly ModelRequestUsage[]): UsageTotals {
  const seen = new Set<string>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let retries = 0;
  let costUsd = 0;
  let costExact = true;
  let counted = 0;
  for (const request of requests) {
    if (seen.has(request.requestId)) continue;
    seen.add(request.requestId);
    counted += 1;
    inputTokens += request.usage.inputTokens;
    outputTokens += request.usage.outputTokens;
    cacheReadTokens += request.usage.cacheReadTokens ?? 0;
    retries += request.retries;
    if (typeof request.costUsd === 'number') {
      costUsd += request.costUsd;
      if (request.costExact !== true) costExact = false;
    } else {
      costExact = false;
    }
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    requests: counted,
    retries,
    costUsd,
    costExact,
    available: counted > 0,
  };
}

export function buildInspectorView(input: InspectorInput, queuedSteering = 0): InspectorView {
  return composeInspectorView({
    profile: {
      id: input.profile.profileId,
      name: input.profile.displayName,
      authority: input.profile.authority,
      explanation: input.profile.explanation,
      ...(input.adaptive ? { mode: input.adaptive.mode, stage: input.adaptive.stage, category: input.adaptive.category } : {}),
    },
    title: `${input.profile.displayName} on ${input.route.physical}`,
    branchName: input.branchName,
    workspace: input.workspace,
    route: input.route,
    context: input.context,
    usage: input.usage,
    tools: input.tools,
    events: input.events,
    priceCatalogVersion: input.priceCatalogVersion,
    queuedSteering,
    adaptive: input.adaptive ?? null,
    verification: input.verification,
    run: input.run ?? { runId: input.runId ?? null, status: 'idle' },
  });
}

export interface ComposeInspectorInput {
  readonly profile: AdvancedInspectorView['profile'];
  readonly title: string;
  readonly branchName: string;
  readonly workspace: InspectorInput['workspace'];
  readonly route: RouteView;
  readonly context: ContextAccounting;
  readonly usage: readonly ModelRequestUsage[];
  readonly tools: readonly ToolUsage[];
  readonly events: readonly TimelineEvent[];
  readonly priceCatalogVersion: string;
  readonly queuedSteering: number;
  readonly adaptive?: AdaptiveDecision | null;
  readonly verification?: InspectorVerificationView;
  readonly run?: InspectorRunStatus;
}

/** Shared assembly for a live view and a view folded from the session log. */
export function composeInspectorView(input: ComposeInspectorInput): InspectorView {
  const totals = aggregateUsage(input.usage);
  const hasContext = input.context.usableWindow > 0 || input.context.totalMethod !== 'unknown';
  const contextPercent = hasContext ? Math.round(input.context.pressure * 100) : null;
  return {
    compact: {
      title: input.title,
      subtitle: `${input.branchName} · ${input.workspace.mode === 'isolated' ? `isolated workspace ${input.workspace.revision}` : `shared workspace ${input.workspace.revision}`}`,
      contextLine: contextPercent !== null
        ? `Context ${contextPercent}% of the usable window${input.context.totalMethod === 'estimated' ? ' (estimated)' : ''}`
        : 'Context Not recorded',
      queuedSteering: input.queuedSteering,
    },
    advanced: {
      route: input.route,
      profile: input.profile,
      context: {
        available: hasContext,
        usableWindow: input.context.usableWindow,
        totalTokens: input.context.totalTokens,
        method: input.context.totalMethod,
        pressure: hasContext ? input.context.pressure : 0,
        pressurePct: contextPercent,
        byKind: input.context.byKind,
        warnings: input.context.warnings,
      },
      tools: input.tools,
      events: input.events,
      usage: totals,
      priceCatalogVersion: input.priceCatalogVersion,
      adaptive: input.adaptive ?? null,
      verification: input.verification ?? { status: 'not-run', issues: [] },
      run: input.run ?? { runId: null, status: 'idle' },
    },
    timeline: [...input.events].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
  };
}

const EMPTY_CONTEXT: ContextAccounting = {
  sessionId: '',
  branchId: 'main',
  leafId: '',
  epoch: 0,
  modelKey: 'unknown',
  limits: { inputTokens: null, outputTokens: null, contextTokens: null },
  usableWindow: 0,
  totalTokens: 0,
  totalMethod: 'unknown',
  byKind: Object.fromEntries(CONTEXT_SOURCE_KINDS.map((kind) => [kind, 0])) as ContextAccounting['byKind'],
  reserveTokens: 0,
  safetyTokens: 0,
  pressure: 0,
  reportedUsage: null,
  promptFingerprint: '',
  toolsetFingerprint: '',
  warnings: [],
};

export function listInspectorRunsFromEvents(events: readonly SessionEvent[]): InspectorRunSummary[] {
  const byRun = new Map<string, SessionEvent[]>();
  for (const event of events) {
    if (!event.runId) continue;
    const list = byRun.get(event.runId);
    if (list) list.push(event);
    else byRun.set(event.runId, [event]);
  }
  const summaries: InspectorRunSummary[] = [];
  for (const [runId, group] of byRun) {
    let profileName = 'General';
    let modelKey = 'unknown';
    let status: InspectorRunStatus['status'] = 'idle';
    let contextPct: number | null = null;
    let errorCount = 0;
    for (const evt of group) {
      if (evt.type === 'profile/selected') {
        profileName = evt.effective.split(' · ')[0] || evt.profileId;
      } else if (evt.type === 'profile/adaptive_decision') {
        profileName = evt.decision.selectedDisplayName;
      } else if (evt.type === 'model/route') {
        modelKey = evt.physical;
      } else if (evt.type === 'context/snapshot' && (evt.usableWindow > 0 || evt.method !== 'unknown')) {
        contextPct = Math.round(evt.pressure * 100);
      } else if (evt.type === 'run/status') {
        status = evt.status;
        if (evt.status === 'failed') errorCount += 1;
      } else if (evt.type === 'tool/result' && evt.isError) {
        errorCount += 1;
      } else if (evt.type === 'turn/end' && status === 'idle') {
        status = evt.status === 'complete' ? 'completed' : evt.status === 'aborted' ? 'cancelled' : 'failed';
      } else if (evt.type === 'turn/start' && status === 'idle') {
        status = 'running';
      }
    }
    const startedAt = group[0]?.at ?? 0;
    const lastEventAt = group[group.length - 1]?.at ?? startedAt;
    summaries.push({
      runId,
      label: `${profileName}${modelKey !== 'unknown' ? ` · ${modelKey}` : ''}`,
      profileName,
      modelKey,
      status,
      startedAt,
      lastEventAt,
      contextPct,
      errorCount,
    });
  }
  return summaries.sort((a, b) => b.lastEventAt - a.lastEventAt || b.startedAt - a.startedAt);
}

/**
 * Fold the append-only session log into the same view a live run produces.
 * Only metadata events are read; transcript text never enters the inspector.
 */
export function buildInspectorViewFromEvents(
  events: readonly SessionEvent[],
  options: { readonly runId?: string | null; readonly priceCatalogVersion?: string; readonly queuedSteering?: number } = {},
): InspectorView {
  let targetRunId: string | null = options.runId ?? null;
  if (!targetRunId) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.runId) {
        targetRunId = events[i]!.runId!;
        break;
      }
    }
  }
  const scopedEvents = targetRunId
    ? events.filter((event) => event.runId === targetRunId)
    : events;

  let profile: AdvancedInspectorView['profile'] = {
    id: 'general',
    name: 'General',
    authority: 'unknown',
    explanation: [],
  };
  let route: RouteView = {
    requested: 'unknown',
    physical: 'unknown',
    providerId: 'unknown',
    modelId: 'unknown',
    reason: 'no request has been made in this session yet',
  };
  let context = EMPTY_CONTEXT;
  let branchName = 'Main';
  let adaptive: AdaptiveDecision | null = null;
  let verification: InspectorVerificationView = { status: 'not-run', issues: [] };
  let runStatus: InspectorRunStatus = { runId: targetRunId, status: 'idle' };
  const usage: ModelRequestUsage[] = [];
  const tools = new Map<string, ToolUsage>();
  const callNames = new Map<string, string>();
  const timeline: TimelineEvent[] = [];

  for (const event of scopedEvents) {
    switch (event.type) {
      case 'turn/start':
        if (runStatus.status === 'idle') {
          runStatus = { ...runStatus, status: 'running' };
        }
        break;
      case 'turn/end':
        if (runStatus.status === 'idle' || runStatus.status === 'running') {
          runStatus = {
            ...runStatus,
            status: event.status === 'complete' ? 'completed' : event.status === 'aborted' ? 'cancelled' : 'failed',
          };
        }
        break;
      case 'profile/selected': {
        const authority = /authority=([a-z_]+)/.exec(event.effective)?.[1] ?? 'unknown';
        profile = {
          ...profile,
          id: event.profileId,
          name: event.effective.split(' · ')[0] || event.profileId,
          authority,
          explanation: [event.effective, `fingerprint ${event.fingerprint.slice(0, 12)}`],
        };
        timeline.push({ id: event.id, at: event.at, kind: 'profile', summary: `${event.profileId} v${event.profileVersion}` });
        break;
      }
      case 'profile/adaptive_decision': {
        adaptive = event.decision;
        profile = {
          ...profile,
          mode: event.decision.mode,
          stage: event.decision.stage,
          category: event.decision.category,
        };
        timeline.push({
          id: event.id,
          at: event.at,
          kind: 'profile',
          summary: `${event.decision.mode === 'adaptive' ? 'Adaptive' : 'Manual'} -> ${event.decision.selectedDisplayName} (${event.decision.stage})`,
        });
        break;
      }
      case 'model/route':
        route = {
          requested: event.requested,
          physical: event.physical,
          providerId: event.providerId,
          modelId: event.modelId,
          reason: event.reason,
        };
        timeline.push({ id: event.id, at: event.at, kind: 'model-request', summary: `${event.requested} → ${event.physical}` });
        break;
      case 'context/snapshot':
        context = {
          ...EMPTY_CONTEXT,
          sessionId: event.sessionId,
          branchId: event.branchId,
          leafId: event.leafId,
          epoch: event.epoch,
          modelKey: event.modelKey,
          usableWindow: event.usableWindow,
          totalTokens: event.totalTokens,
          totalMethod: event.method,
          byKind: Object.fromEntries(
            CONTEXT_SOURCE_KINDS.map((kind) => [kind, event.byKind[kind] ?? 0]),
          ) as ContextAccounting['byKind'],
          pressure: event.pressure,
          warnings: event.warnings,
        };
        break;
      case 'usage/request':
        usage.push({
          requestId: event.requestId,
          modelKey: event.modelKey,
          durationMs: event.durationMs,
          retries: event.retries,
          usage: {
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            ...(event.cacheReadTokens !== undefined ? { cacheReadTokens: event.cacheReadTokens } : {}),
          },
        });
        break;
      case 'tool/call': {
        callNames.set(event.callId, event.toolName);
        const rawArgs = Object.keys(event.args ?? {}).length > 0 ? JSON.stringify(event.args) : '';
        const argsPreview = rawArgs ? redactPreview(rawArgs).text.slice(0, 180) : undefined;
        tools.set(event.callId, {
          callId: event.callId,
          toolName: event.toolName,
          outcome: 'cancelled',
          ...(argsPreview ? { argsPreview } : {}),
        });
        timeline.push({ id: event.id, at: event.at, kind: 'tool', summary: event.toolName });
        break;
      }
      case 'tool/result': {
        const prior = tools.get(event.callId);
        const blocked = event.isError && /blocked by profile|read_only authority|outside the allowlist|disabled for profile/i.test(event.output);
        tools.set(event.callId, {
          ...prior,
          callId: event.callId,
          toolName: callNames.get(event.callId) ?? prior?.toolName ?? 'tool',
          outcome: event.isError ? 'error' : 'ok',
          ...(blocked ? { isBlocked: true } : {}),
        });
        if (event.isError) {
          timeline.push({
            id: `${event.id}:result`,
            at: event.at,
            kind: 'error',
            summary: `${callNames.get(event.callId) ?? prior?.toolName ?? 'tool'} ${blocked ? 'blocked' : 'failed'}`,
            parentId: event.callId,
          });
        }
        break;
      }
      case 'verification/status':
        verification = {
          status: event.status,
          issues: event.issues ?? [],
          ...(event.summary ? { summary: event.summary } : {}),
        };
        timeline.push({
          id: event.id,
          at: event.at,
          kind: 'verification',
          summary: event.summary ?? `verification ${event.status}`,
        });
        break;
      case 'run/status':
        runStatus = {
          runId: targetRunId,
          status: event.status,
          ...(event.error ? { error: event.error } : {}),
          ...(event.stopReason ? { stopReason: event.stopReason } : {}),
        };
        if (event.status === 'failed' && event.error) {
          timeline.push({ id: event.id, at: event.at, kind: 'error', summary: event.error });
        }
        break;
      case 'branch/fork':
      case 'branch/switch':
        timeline.push({ id: event.id, at: event.at, kind: 'branch', summary: event.type === 'branch/fork' ? `fork → ${event.branchId}` : `switch to ${event.branchId}` });
        if (event.type === 'branch/fork') branchName = event.branchId === 'main' ? 'Main' : event.branchId;
        break;
      case 'context/compaction':
        timeline.push({ id: event.id, at: event.at, kind: 'compaction', summary: `${event.status} · ${event.summaryTokens} tokens` });
        break;
      case 'steering/status':
        timeline.push({ id: event.id, at: event.at, kind: 'approval', summary: `${event.kind} ${event.status}` });
        break;
      default:
        break;
    }
  }

  return composeInspectorView({
    profile,
    title: `${profile.name} on ${route.physical}`,
    branchName,
    workspace: { mode: 'shared', revision: 'working copy' },
    route,
    context,
    usage,
    tools: [...tools.values()],
    events: timeline,
    priceCatalogVersion: options.priceCatalogVersion ?? 'unpriced',
    queuedSteering: options.queuedSteering ?? 0,
    adaptive,
    verification,
    run: runStatus,
  });
}

export interface RedactionResult {
  readonly text: string;
  readonly redactions: number;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b(?:api[_-]?key|authorization|secret|token)\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}["']?/gi,
];

/** Opt-in prompt preview. Redacts common credential shapes; never a default export. */
export function redactPreview(text: string): RedactionResult {
  let redactions = 0;
  let output = text;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, () => {
      redactions += 1;
      return '[redacted]';
    });
  }
  return { text: output, redactions };
}

/** Filter a large timeline without loading everything into one row list. */
export function filterTimeline(
  events: readonly TimelineEvent[],
  filter: { readonly kinds?: readonly TimelineEvent['kind'][]; readonly search?: string; readonly limit?: number },
): TimelineEvent[] {
  const search = filter.search?.trim().toLowerCase() ?? '';
  const kinds = filter.kinds ? new Set(filter.kinds) : null;
  const matched = events
    .filter((event) => (kinds ? kinds.has(event.kind) : true))
    .filter((event) => (search ? event.summary.toLowerCase().includes(search) : true))
    .sort((a, b) => a.at - b.at);
  return filter.limit ? matched.slice(-filter.limit) : matched;
}
