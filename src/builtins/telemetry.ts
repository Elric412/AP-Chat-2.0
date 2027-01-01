/**
 * Structured skill telemetry and effectiveness counters.
 *
 * Bounded in-memory ring (never unbounded, never global mutable skill state).
 * Events correlate packageId/pluginId → skillId → resourceId → conversationId
 * → executionId → toolCallId and carry only safe metadata (never resource
 * contents, prompts, credentials or secrets). The existing APNI-X outcome bridge
 * remains the learning engine; these counters add observable lifecycle evidence.
 */

export type BuiltinSkillEventType =
  | 'package_registered'
  | 'package_validated'
  | 'skill_discovered'
  | 'skill_considered'
  | 'skill_selected'
  | 'skill_rejected'
  | 'skill_loaded'
  | 'skill_invoked'
  | 'skill_used'
  | 'resource_accessed'
  | 'script_executed'
  | 'capability_resolved'
  | 'permission_decision'
  | 'skill_completed'
  | 'skill_verified'
  | 'skill_failed'
  | 'skill_irrelevant'
  | 'missing_capability'
  | 'skill.discovered'
  | 'skill.selected'
  | 'skill.activated'
  | 'skill.resource.listed'
  | 'skill.resource.read'
  | 'skill.asset.inspected'
  | 'skill.script.prepared'
  | 'skill.dependency.checked'
  | 'skill.execution.started'
  | 'skill.execution.completed'
  | 'skill.execution.failed'
  | 'skill.artifact.created'
  | 'skill.verification.completed';

export interface BuiltinSkillCorrelation {
  packageId?: string;
  pluginId?: string;
  skillId?: string;
  resourceId?: string;
  conversationId?: string;
  executionId?: string;
  toolCallId?: string;
}

export interface BuiltinSkillEvent extends BuiltinSkillCorrelation {
  type: BuiltinSkillEventType;
  timestamp: number;
  mode?: string;
  source?: string;
  success?: boolean;
  detail?: Readonly<Record<string, unknown>>;
}

export interface BuiltinSkillTelemetrySummary {
  events: number;
  considered: number;
  selected: number;
  rejected: number;
  loaded: number;
  resourcesAccessed: number;
  assetsInspected: number;
  scriptsPrepared: number;
  scriptsExecuted: number;
  dependencyChecks: number;
  artifactsCreated: number;
  failures: number;
  verifiedContributions: number;
  irrelevant: number;
  missingCapabilities: number;
  tokenOverhead: number;
  /** selected / considered; a heuristic, not a ground-truth precision score. */
  selectionRate: number;
  /** verifiedContribution / selected when a selection happened. */
  verifiedRate: number;
  /** succeeded scripts / scriptsExecuted. */
  scriptSuccessRate: number;
  byReason: Readonly<Record<string, number>>;
}

const MAX_EVENTS = 500;
const events: BuiltinSkillEvent[] = [];
const listeners = new Set<(event: BuiltinSkillEvent) => void>();
const counters = {
  considered: 0,
  selected: 0,
  rejected: 0,
  loaded: 0,
  resourcesAccessed: 0,
  assetsInspected: 0,
  scriptsPrepared: 0,
  scriptsExecuted: 0,
  scriptsSucceeded: 0,
  dependencyChecks: 0,
  artifactsCreated: 0,
  failures: 0,
  verifiedContributions: 0,
  irrelevant: 0,
  missingCapabilities: 0,
  tokenOverhead: 0,
};
const reasonCounts = new Map<string, number>();

function sanitizeDetail(detail: Record<string, unknown> | undefined): Readonly<Record<string, unknown>> | undefined {
  if (!detail) return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined) continue;
    if (typeof value === 'string') {
      safe[key] = value.length > 240 ? `${value.slice(0, 237)}...` : value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      safe[key] = value;
    } else if (Array.isArray(value)) {
      safe[key] = value.slice(0, 20).map((entry) =>
        typeof entry === 'string'
          ? (entry.length > 120 ? `${entry.slice(0, 117)}...` : entry)
          : typeof entry === 'number' || typeof entry === 'boolean'
            ? entry
            : '[object]',
      );
    }
  }
  return safe;
}

export function recordSkillEvent(
  type: BuiltinSkillEventType,
  correlation: BuiltinSkillCorrelation = {},
  extra: { mode?: string; source?: string; success?: boolean; detail?: Record<string, unknown> } = {},
): BuiltinSkillEvent {
  const event: BuiltinSkillEvent = {
    type,
    timestamp: Date.now(),
    ...correlation,
    ...(extra.mode ? { mode: extra.mode } : {}),
    ...(extra.source ? { source: extra.source } : {}),
    ...(extra.success !== undefined ? { success: extra.success } : {}),
    ...(extra.detail ? { detail: sanitizeDetail(extra.detail) } : {}),
  };
  events.push(event);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Telemetry must never break execution.
    }
  }
  return event;
}

export function onSkillEvent(listener: (event: BuiltinSkillEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface SkillSelectionTelemetryInput {
  mode?: string;
  source?: string;
  conversationId?: string;
  executionId?: string;
  consideredCount: number;
  selected: ReadonlyArray<{ id: string; packageId?: string; pluginId?: string; tokens?: number }>;
  rejected?: ReadonlyArray<{ id: string; reason: string; packageId?: string }>;
  tokenEstimate?: number;
}

/** Record one selection pass without storing the full catalog in the ring. */
export function recordSkillSelection(input: SkillSelectionTelemetryInput): void {
  counters.considered += Math.max(0, input.consideredCount);
  counters.tokenOverhead += Math.max(0, Math.round(input.tokenEstimate ?? 0));
  const base = {
    mode: input.mode,
    source: input.source,
    conversationId: input.conversationId,
    executionId: input.executionId,
  };
  for (const selected of input.selected) {
    counters.selected += 1;
    recordSkillEvent(
      'skill_selected',
      { skillId: selected.id, packageId: selected.packageId, pluginId: selected.pluginId, ...base },
      { detail: selected.tokens !== undefined ? { tokens: selected.tokens } : undefined },
    );
  }
  const rejected = input.rejected ?? [];
  counters.rejected += rejected.length;
  for (const entry of rejected.slice(0, 80)) {
    const reasonKey = entry.reason.split(':')[0] || entry.reason;
    reasonCounts.set(reasonKey, (reasonCounts.get(reasonKey) ?? 0) + 1);
    recordSkillEvent('skill_rejected', { skillId: entry.id, packageId: entry.packageId, ...base }, {
      detail: { reason: entry.reason.slice(0, 120) },
    });
  }
}

export function recordSkillLoaded(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; mode?: string; detail?: Record<string, unknown> } = {},
): void {
  counters.loaded += 1;
  recordSkillEvent('skill_loaded', correlation, extra);
  recordSkillEvent('skill.activated', correlation, extra);
}

export function recordSkillInvoked(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; mode?: string; detail?: Record<string, unknown> } = {},
): void {
  recordSkillEvent('skill_invoked', correlation, extra);
}

/** Records that a loaded skill contributed output to a completed answer; never emitted on load alone. */
export function recordSkillUsed(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; mode?: string; detail?: Record<string, unknown> } = {},
): void {
  recordSkillEvent('skill_used', correlation, extra);
}

export function recordResourceAccess(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; isAsset?: boolean; detail?: Record<string, unknown> } = {},
): void {
  counters.resourcesAccessed += 1;
  if (extra.isAsset) counters.assetsInspected += 1;
  recordSkillEvent('resource_accessed', correlation, extra);
  recordSkillEvent(extra.isAsset ? 'skill.asset.inspected' : 'skill.resource.read', correlation, extra);
}

export function recordScriptPrepared(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; detail?: Record<string, unknown> } = {},
): void {
  counters.scriptsPrepared += 1;
  recordSkillEvent('skill.script.prepared', correlation, extra);
}

export function recordDependencyCheck(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; detail?: Record<string, unknown> } = {},
): void {
  counters.dependencyChecks += 1;
  recordSkillEvent('skill.dependency.checked', correlation, extra);
}

export function recordScriptExecutionStarted(
  correlation: BuiltinSkillCorrelation,
  extra: { source?: string; detail?: Record<string, unknown> } = {},
): void {
  recordSkillEvent('skill.execution.started', correlation, extra);
}

export function recordSkillArtifactCreated(
  correlation: BuiltinSkillCorrelation,
  detail?: Record<string, unknown>,
): void {
  counters.artifactsCreated += 1;
  recordSkillEvent('skill.artifact.created', correlation, { success: true, ...(detail ? { detail } : {}) });
}

export function recordScriptExecution(
  correlation: BuiltinSkillCorrelation,
  success: boolean,
  detail?: Record<string, unknown>,
): void {
  counters.scriptsExecuted += 1;
  if (success) counters.scriptsSucceeded += 1;
  else counters.failures += 1;
  recordSkillEvent('script_executed', correlation, { success, ...(detail ? { detail } : {}) });
  recordSkillEvent(
    success ? 'skill.execution.completed' : 'skill.execution.failed',
    correlation,
    { success, ...(detail ? { detail } : {}) },
  );
}

export function recordSkillOutcome(
  type: 'skill_completed' | 'skill_verified' | 'skill_failed' | 'skill_irrelevant' | 'missing_capability',
  correlation: BuiltinSkillCorrelation,
  detail?: Record<string, unknown>,
): void {
  if (type === 'skill_verified') counters.verifiedContributions += 1;
  if (type === 'skill_failed') counters.failures += 1;
  if (type === 'skill_irrelevant') counters.irrelevant += 1;
  if (type === 'missing_capability') counters.missingCapabilities += 1;
  recordSkillEvent(type, correlation, { success: type !== 'skill_failed' && type !== 'missing_capability', ...(detail ? { detail } : {}) });
  if (type === 'skill_verified') {
    recordSkillEvent('skill.verification.completed', correlation, { success: true, ...(detail ? { detail } : {}) });
  }
}

export function getRecentSkillEvents(filter?: Partial<BuiltinSkillEvent>): BuiltinSkillEvent[] {
  if (!filter) return [...events];
  return events.filter((event) =>
    Object.entries(filter).every(([key, value]) => (event as unknown as Record<string, unknown>)[key] === value),
  );
}

export function clearSkillEvents(): void {
  events.length = 0;
}

export function getSkillTelemetrySummary(): BuiltinSkillTelemetrySummary {
  const { scriptsSucceeded, ...publicCounters } = counters;
  return {
    events: events.length,
    ...publicCounters,
    selectionRate: counters.considered > 0 ? Math.round((counters.selected / counters.considered) * 1000) / 1000 : 0,
    verifiedRate: counters.selected > 0 ? Math.round((counters.verifiedContributions / counters.selected) * 1000) / 1000 : 0,
    scriptSuccessRate: counters.scriptsExecuted > 0 ? Math.round((scriptsSucceeded / counters.scriptsExecuted) * 1000) / 1000 : 0,
    byReason: Object.fromEntries([...reasonCounts.entries()].sort((a, b) => b[1] - a[1])),
  };
}

export function resetSkillTelemetry(): void {
  events.length = 0;
  listeners.clear();
  for (const key of Object.keys(counters) as Array<keyof typeof counters>) counters[key] = 0;
  reasonCounts.clear();
}
