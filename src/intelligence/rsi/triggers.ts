/**
 * Automatic improvement triggers, autonomy-mode permissions and the durable
 * experiment queue.
 *
 * This module adds no timer, scheduler or execution kernel. It persists
 * trigger windows (`trigger_state`) and queued experiments (`experiment_queue`)
 * in the existing IntelligenceStore; the existing BackgroundJobRuntime
 * maintenance interval and the existing run-finish path call into it.
 */

import { uuidv7 } from '../../lib/uuid';
import type { RsiAutonomyMode } from '../settings';
import type { IntelligenceStore, RunExperience, TaskCategory } from '../types';
import { isObservedTool } from '../learning/collector';
import { getImprovementTarget } from './targets';
import type { ImprovementEffectRecord } from './ledger';
import { targetIdForKnob } from './targets';

/* ── Autonomy modes ─────────────────────────────────────────────────────── */

export interface AutonomyPermissions {
  mode: RsiAutonomyMode;
  label: string;
  description: string;
  canCollectSignals: boolean;
  canDiagnose: boolean;
  canPropose: boolean;
  canRunExperiments: boolean;
  canStageCanary: boolean;
  canAutoActivateLowRisk: boolean;
  canAutoActivateBehaviorConfig: boolean;
  canGenerateReviewPatches: boolean;
  maxConcurrentExperiments: number;
  maxEvaluationsPerCycle: number;
  allowedTriggerKinds: readonly TriggerKind[];
}

export const ALL_TRIGGER_KINDS: readonly TriggerKind[] = [
  'repeated_task_failures',
  'tool_errors',
  'regression_detected',
  'performance_drift',
  'repeated_corrections',
  'low_verification',
  'search_irrelevance',
  'high_retries',
  'inefficient_routing',
  'skill_failures',
  'memory_degradation',
  'swarm_coordination',
  'workflow_underperformance',
];

export const AUTONOMY_PERMISSIONS: Readonly<Record<RsiAutonomyMode, AutonomyPermissions>> = Object.freeze({
  observe: {
    mode: 'observe',
    label: 'Observe',
    description: 'Collects signals, diagnoses weaknesses and builds the backlog. Runs no experiments and changes no runtime behaviour.',
    canCollectSignals: true,
    canDiagnose: true,
    canPropose: false,
    canRunExperiments: false,
    canStageCanary: false,
    canAutoActivateLowRisk: false,
    canAutoActivateBehaviorConfig: false,
    canGenerateReviewPatches: false,
    maxConcurrentExperiments: 0,
    maxEvaluationsPerCycle: 0,
    allowedTriggerKinds: [],
  },
  suggest: {
    mode: 'suggest',
    label: 'Suggest',
    description: 'Runs bounded offline experiments and queues proposals for human review. Never stages canaries or activates artifacts.',
    canCollectSignals: true,
    canDiagnose: true,
    canPropose: true,
    canRunExperiments: true,
    canStageCanary: false,
    canAutoActivateLowRisk: false,
    canAutoActivateBehaviorConfig: false,
    canGenerateReviewPatches: true,
    maxConcurrentExperiments: 1,
    maxEvaluationsPerCycle: 1,
    allowedTriggerKinds: ALL_TRIGGER_KINDS,
  },
  controlled_adaptive: {
    mode: 'controlled_adaptive',
    label: 'Controlled Adaptive',
    description: 'Runs protected experiments and canary rollouts, and automatically activates only eligible class-A artifacts that pass every required test and guardrail. Class B needs approval; class C patches need CI and human review.',
    canCollectSignals: true,
    canDiagnose: true,
    canPropose: true,
    canRunExperiments: true,
    canStageCanary: true,
    canAutoActivateLowRisk: true,
    canAutoActivateBehaviorConfig: false,
    canGenerateReviewPatches: true,
    maxConcurrentExperiments: 2,
    maxEvaluationsPerCycle: 3,
    allowedTriggerKinds: ALL_TRIGGER_KINDS,
  },
  research: {
    mode: 'research',
    label: 'Research',
    description: 'Runs deeper bounded experiments and produces reviewable results and patches. Does not auto-activate artifacts; activation follows the mode that grants it.',
    canCollectSignals: true,
    canDiagnose: true,
    canPropose: true,
    canRunExperiments: true,
    canStageCanary: false,
    canAutoActivateLowRisk: false,
    canAutoActivateBehaviorConfig: false,
    canGenerateReviewPatches: true,
    maxConcurrentExperiments: 2,
    maxEvaluationsPerCycle: 6,
    allowedTriggerKinds: ALL_TRIGGER_KINDS,
  },
});

export function permissionsForMode(mode: RsiAutonomyMode): AutonomyPermissions {
  return AUTONOMY_PERMISSIONS[mode] ?? AUTONOMY_PERMISSIONS.observe;
}

/**
 * Autonomy ordering used to clamp a requested mode against the configured one.
 * Least authority first; controlled_adaptive is the only mode that may stage
 * canaries and auto-activate eligible artifacts.
 */
const AUTONOMY_RANK: Readonly<Record<RsiAutonomyMode, number>> = Object.freeze({
  observe: 0,
  suggest: 1,
  research: 2,
  controlled_adaptive: 3,
});

export function isRsiAutonomyMode(value: unknown): value is RsiAutonomyMode {
  return value === 'observe'
    || value === 'suggest'
    || value === 'research'
    || value === 'controlled_adaptive';
}

/**
 * Resolve a persisted or caller-supplied mode value. Unknown values fall back
 * to the least authority rather than to a permissive default.
 */
export function resolveConfiguredAutonomyMode(value: unknown): RsiAutonomyMode {
  return isRsiAutonomyMode(value) ? value : 'observe';
}

/**
 * The effective mode can only narrow the configured authority. A requested
 * mode that outranks the configured one is replaced by the configured one; a
 * missing or unknown request leaves the configured mode in force.
 */
export function clampAutonomyMode(configured: RsiAutonomyMode, requested: unknown): RsiAutonomyMode {
  if (!isRsiAutonomyMode(requested)) return configured;
  return AUTONOMY_RANK[requested] <= AUTONOMY_RANK[configured] ? requested : configured;
}

/** Intersect two permission sets so neither mode's limits can be exceeded. */
export function intersectAutonomyPermissions(
  left: AutonomyPermissions,
  right: AutonomyPermissions,
  mode: RsiAutonomyMode,
): AutonomyPermissions {
  const allowedTriggerKinds = left.allowedTriggerKinds.filter((kind) => right.allowedTriggerKinds.includes(kind));
  return {
    mode,
    label: left.label,
    description: left.description,
    canCollectSignals: left.canCollectSignals && right.canCollectSignals,
    canDiagnose: left.canDiagnose && right.canDiagnose,
    canPropose: left.canPropose && right.canPropose,
    canRunExperiments: left.canRunExperiments && right.canRunExperiments,
    canStageCanary: left.canStageCanary && right.canStageCanary,
    canAutoActivateLowRisk: left.canAutoActivateLowRisk && right.canAutoActivateLowRisk,
    canAutoActivateBehaviorConfig: left.canAutoActivateBehaviorConfig && right.canAutoActivateBehaviorConfig,
    canGenerateReviewPatches: left.canGenerateReviewPatches && right.canGenerateReviewPatches,
    maxConcurrentExperiments: Math.min(left.maxConcurrentExperiments, right.maxConcurrentExperiments),
    maxEvaluationsPerCycle: Math.min(left.maxEvaluationsPerCycle, right.maxEvaluationsPerCycle),
    allowedTriggerKinds,
  };
}

export interface EffectiveAutonomy {
  readonly mode: RsiAutonomyMode;
  readonly permissions: AutonomyPermissions;
}

/**
 * The single authority resolver for every execution surface. `configured` is
 * the authoritative policy for the current scope; `requested` is an optional
 * narrower constraint from a contract, job record, or caller. The result never
 * grants more than either input.
 */
export function effectiveAutonomy(configured: RsiAutonomyMode, requested?: unknown): EffectiveAutonomy {
  const mode = clampAutonomyMode(configured, requested);
  const base = permissionsForMode(mode);
  const permissions = isRsiAutonomyMode(requested) && requested !== mode
    ? intersectAutonomyPermissions(base, permissionsForMode(requested), mode)
    : base;
  return { mode, permissions };
}

/* ── Trigger evaluation ─────────────────────────────────────────────────── */

export type TriggerKind =
  | 'repeated_task_failures'
  | 'tool_errors'
  | 'regression_detected'
  | 'performance_drift'
  | 'repeated_corrections'
  | 'low_verification'
  | 'search_irrelevance'
  | 'high_retries'
  | 'inefficient_routing'
  | 'skill_failures'
  | 'memory_degradation'
  | 'swarm_coordination'
  | 'workflow_underperformance';

export interface TriggerEvaluation {
  kind: TriggerKind;
  fired: boolean;
  value: number;
  threshold: number;
  sampleSize: number;
  reason: string;
  targetIdHint: string | null;
  windowStart: number;
  windowEnd: number;
}

export interface TriggerConfig {
  windowMs: number;
  cooldownMs: number;
  minSamples: number;
  thresholds: {
    failureCount: number;
    failureRate: number;
    toolErrorCount: number;
    toolErrorRate: number;
    correctionCount: number;
    verificationMinRuns: number;
    verificationMaxRate: number;
    verificationMisses: number;
    researchMinRuns: number;
    researchMaxVerifiedRate: number;
    repeatCount: number;
    repeatRate: number;
    providerMinRuns: number;
    providerCount: number;
    providerRate: number;
    driftRatio: number;
    driftMinRuns: number;
    signatureCount: number;
  };
}

export const DEFAULT_TRIGGER_CONFIG: TriggerConfig = {
  windowMs: 24 * 60 * 60 * 1000,
  cooldownMs: 6 * 60 * 60 * 1000,
  minSamples: 4,
  thresholds: {
    failureCount: 3,
    failureRate: 0.4,
    toolErrorCount: 4,
    toolErrorRate: 0.3,
    correctionCount: 3,
    verificationMinRuns: 4,
    verificationMaxRate: 0.5,
    verificationMisses: 3,
    researchMinRuns: 3,
    researchMaxVerifiedRate: 0.4,
    repeatCount: 3,
    repeatRate: 0.3,
    providerMinRuns: 3,
    providerCount: 2,
    providerRate: 0.35,
    driftRatio: 1.5,
    driftMinRuns: 4,
    signatureCount: 2,
  },
};

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function signatureMatches(experiences: readonly RunExperience[], pattern: RegExp): RunExperience[] {
  return experiences.filter((experience) => experience.failureSignature && pattern.test(experience.failureSignature));
}

function isVerified(experience: RunExperience): boolean {
  return experience.verificationPassed === true || experience.outcome === 'verified';
}

function isFailed(experience: RunExperience): boolean {
  return experience.outcome === 'failed' || experience.outcome === 'aborted';
}

/** Evaluate all trigger families over one aggregated window. */
export function evaluateTriggers(input: {
  experiences: readonly RunExperience[];
  ledger?: readonly ImprovementEffectRecord[];
  now: number;
  config?: Partial<TriggerConfig> & { thresholds?: Partial<TriggerConfig['thresholds']> };
}): TriggerEvaluation[] {
  const config: TriggerConfig = {
    ...DEFAULT_TRIGGER_CONFIG,
    ...(input.config ?? {}),
    thresholds: { ...DEFAULT_TRIGGER_CONFIG.thresholds, ...(input.config?.thresholds ?? {}) },
  };
  const now = input.now;
  const windowStart = now - config.windowMs;
  const windowEnd = now;
  const scoped = input.experiences.filter((experience) => experience.finishedAt <= now && experience.finishedAt >= windowStart);
  const previous = input.experiences.filter((experience) => experience.finishedAt < windowStart && experience.finishedAt >= windowStart - config.windowMs);
  const total = scoped.length;
  const t = config.thresholds;
  const out: TriggerEvaluation[] = [];
  const push = (kind: TriggerKind, fired: boolean, value: number, threshold: number, sampleSize: number, reason: string, targetIdHint: string | null): void => {
    out.push({
      kind,
      fired,
      value: Number(value.toFixed(3)),
      threshold,
      sampleSize,
      reason,
      targetIdHint,
      windowStart,
      windowEnd,
    });
  };

  const failed = scoped.filter(isFailed);
  const failureRate = total === 0 ? 0 : failed.length / total;
  push(
    'repeated_task_failures',
    total >= config.minSamples && failed.length >= t.failureCount && failureRate >= t.failureRate,
    failureRate,
    t.failureRate,
    total,
    `${failed.length}/${total} runs failed (${(failureRate * 100).toFixed(0)}%) in the trigger window.`,
    failed.some((experience) => experience.verificationPassed !== true && experience.outcome !== 'verified') ? 'harness.prompt.verification' : 'harness.prompt.strategy',
  );

  const observedTools = scoped.flatMap((experience) => experience.tools.filter(isObservedTool));
  const toolCalls = observedTools.length;
  const toolErrors = observedTools.filter((tool) => tool.status === 'error' || tool.status === 'timeout').length;
  const toolErrorRate = toolCalls === 0 ? 0 : toolErrors / toolCalls;
  const validationErrors = scoped.reduce((sum, experience) => sum + experience.tools.filter((tool) => tool.errorCategory === 'validation').length, 0);
  push(
    'tool_errors',
    toolCalls >= config.minSamples && toolErrors >= t.toolErrorCount && toolErrorRate >= t.toolErrorRate,
    toolErrorRate,
    t.toolErrorRate,
    toolCalls,
    `${toolErrors}/${toolCalls} tool calls failed (${validationErrors} validation errors).`,
    validationErrors >= toolErrors / 2 ? 'tools.guidance' : 'harness.prompt.tool_use',
  );

  const regressions = (input.ledger ?? []).filter((record) =>
    record.proofStatus === 'regressed'
    || record.rollbackHistory.some((event) => event.at >= windowStart && event.at <= now),
  );
  const lastRegressions = (input.ledger ?? []).filter((record) =>
    record.updatedAt >= windowStart || record.rollbackHistory.some((event) => event.at >= windowStart && event.at <= now),
  );
  push(
    'regression_detected',
    regressions.length > 0,
    regressions.length,
    1,
    lastRegressions.length,
    `${regressions.length} improvement(s) show regression indicators or rollbacks in the window.`,
    regressions[0]?.targetId ?? null,
  );

  const recentLatency = medianOf(scoped.map((experience) => experience.durationMs));
  const previousLatency = medianOf(previous.map((experience) => experience.durationMs));
  const driftRatio = previousLatency > 0 ? recentLatency / previousLatency : 1;
  push(
    'performance_drift',
    scoped.length >= t.driftMinRuns && previous.length >= t.driftMinRuns && driftRatio >= t.driftRatio,
    driftRatio,
    t.driftRatio,
    scoped.length + previous.length,
    `Median latency ${recentLatency}ms vs ${previousLatency}ms in the previous window (ratio ${driftRatio.toFixed(2)}).`,
    'efficiency.context_budget',
  );

  const corrections = scoped.filter((experience) => experience.feedback === 'correction' || experience.feedback === 'rejection');
  push(
    'repeated_corrections',
    corrections.length >= t.correctionCount,
    corrections.length,
    t.correctionCount,
    total,
    `${corrections.length} runs received a user correction or rejection.`,
    'harness.instruction',
  );

  const verified = scoped.filter(isVerified).length;
  const verificationRate = total === 0 ? 0 : verified / total;
  const verificationMisses = scoped.filter((experience) =>
    experience.outcome !== 'verified' && experience.verificationPassed !== true,
  ).length;
  push(
    'low_verification',
    total >= t.verificationMinRuns && verificationRate <= t.verificationMaxRate && verificationMisses >= t.verificationMisses,
    verificationRate,
    t.verificationMaxRate,
    total,
    `Only ${verified}/${total} runs were verified (${verificationMisses} finished without a passing check).`,
    'verification.policy',
  );

  const researchRuns = scoped.filter((experience) => experience.category === 'research' || signatureMatches([experience], /^(research|search)[:/]/i).length > 0);
  const researchVerified = researchRuns.filter(isVerified).length;
  const researchRate = researchRuns.length === 0 ? 0 : researchVerified / researchRuns.length;
  push(
    'search_irrelevance',
    researchRuns.length >= t.researchMinRuns && researchRate <= t.researchMaxVerifiedRate,
    researchRate,
    t.researchMaxVerifiedRate,
    researchRuns.length,
    `${researchRuns.length} research/search runs, only ${researchVerified} produced verified evidence.`,
    'research.strategy',
  );

  const repeatRuns = scoped.filter((experience) =>
    experience.sequence.some((tool, index) => index > 0 && tool === experience.sequence[index - 1]),
  );
  const repeatRate = total === 0 ? 0 : repeatRuns.length / total;
  push(
    'high_retries',
    repeatRuns.length >= t.repeatCount && repeatRate >= t.repeatRate,
    repeatRate,
    t.repeatRate,
    total,
    `${repeatRuns.length}/${total} runs repeated adjacent tool calls.`,
    'harness.retry.repeat_advice',
  );

  const providerRuns = scoped.filter((experience) =>
    signatureMatches([experience], /^provider[:/]/i).length > 0
    || experience.tools.some((tool) => tool.errorCategory === 'provider'),
  );
  const providerFailed = providerRuns.filter(isFailed).length;
  const providerRate = providerRuns.length === 0 ? 0 : providerFailed / providerRuns.length;
  push(
    'inefficient_routing',
    providerRuns.length >= t.providerMinRuns && providerFailed >= t.providerCount && providerRate >= t.providerRate,
    providerRate,
    t.providerRate,
    providerRuns.length,
    `${providerFailed}/${providerRuns.length} provider-facing runs failed.`,
    'routing.recommendation',
  );

  const signatureTrigger = (kind: TriggerKind, pattern: RegExp, targetIdHint: string, label: string): void => {
    const matches = signatureMatches(scoped, pattern);
    push(
      kind,
      matches.length >= t.signatureCount,
      matches.length,
      t.signatureCount,
      total,
      `${matches.length} run(s) reported ${label}.`,
      targetIdHint,
    );
  };
  signatureTrigger('skill_failures', /^skill[:/]/i, 'skills.skill_definition', 'skill failures');
  signatureTrigger('memory_degradation', /^(memory|recall)[:/]/i, 'memory.context_retrieval_policy', 'memory/recall degradation');
  signatureTrigger('swarm_coordination', /^swarm[:/]/i, 'swarm.recipe', 'swarm coordination problems');
  signatureTrigger('workflow_underperformance', /^workflow[:/]/i, 'skills.workflow_recipe', 'workflow underperformance');

  return out;
}

/* ── Trigger state persistence ──────────────────────────────────────────── */

export interface TriggerStateRecord {
  id: string;
  scope: string;
  triggerKind: TriggerKind;
  lastFiredAt: number | null;
  cooldownUntil: number;
  lastWindowEnd: number | null;
  aggregatedCount: number;
  consecutiveWindows: number;
  lastValue: number | null;
  lastReason: string;
  updatedAt: number;
}

export type ExperimentQueueStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'budget_exhausted'
  | 'cancelling'
  | 'interrupted'
  | 'validated';

export const VALID_EXPERIMENT_QUEUE_TRANSITIONS: Readonly<Record<ExperimentQueueStatus, readonly ExperimentQueueStatus[]>> = {
  queued: ['running', 'paused', 'cancelling', 'cancelled', 'interrupted', 'failed'],
  running: ['queued', 'paused', 'validated', 'completed', 'failed', 'cancelling', 'cancelled', 'budget_exhausted', 'interrupted'],
  paused: ['queued', 'running', 'cancelling', 'cancelled', 'budget_exhausted', 'failed'],
  validated: ['queued', 'running', 'completed', 'failed', 'cancelling', 'cancelled', 'paused', 'budget_exhausted'],
  cancelling: ['cancelled', 'completed', 'failed', 'interrupted'],
  interrupted: ['queued', 'running', 'paused', 'cancelled', 'failed'],
  completed: [],
  failed: ['queued', 'running'],
  budget_exhausted: [],
  cancelled: [],
};

export function canTransitionExperimentQueue(
  from: ExperimentQueueStatus,
  to: ExperimentQueueStatus,
): boolean {
  if (from === to) return true;
  return VALID_EXPERIMENT_QUEUE_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface ExperimentQueuePolicyConstraints {
  autonomyMode?: RsiAutonomyMode;
  targetIds?: string[];
  diagnosisIds?: string[];
  canStageCanary?: boolean;
  canAutoActivateLowRisk?: boolean;
}

export interface ExperimentQueueHistoryEntry {
  at: number;
  status: ExperimentQueueStatus;
  stage: string;
  note: string;
}

export interface ExperimentQueueItem {
  id: string;
  scope: string;
  triggerKind: TriggerKind | 'manual' | 'scheduled';
  targetId: string | null;
  priority: number;
  score: number;
  status: ExperimentQueueStatus;
  attempts: number;
  maxAttempts: number;
  evaluationsUsed: number;
  evaluationBudget: number;
  checkpoint: Record<string, number | string | boolean | null> | null;
  leaseUntil: number | null;
  workerId: string | null;
  cancelRequested: boolean;
  diagnosisIds: string[];
  artifactId: string | null;
  result: { verdict: string; summary: string } | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Current lifecycle stage for observability. */
  stage: string;
  cancelReason: string | null;
  resumable: boolean;
  recoveryCount: number;
  policyConstraints: ExperimentQueuePolicyConstraints;
  history: ExperimentQueueHistoryEntry[];
}

const TERMINAL_STATUSES: ReadonlySet<ExperimentQueueStatus> = new Set([
  'completed', 'failed', 'cancelled', 'budget_exhausted',
]);

const queueLocks = new WeakMap<object, Map<string, Promise<void>>>();

async function withQueueLock<T>(store: object, scope: string, fn: () => Promise<T>): Promise<T> {
  let byScope = queueLocks.get(store);
  if (!byScope) {
    byScope = new Map();
    queueLocks.set(store, byScope);
  }
  const previous = byScope.get(scope) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  byScope.set(scope, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (byScope.get(scope) === tail) byScope.delete(scope);
  }
}

function normalizeQueueItem(raw: ExperimentQueueItem): ExperimentQueueItem {
  const status: ExperimentQueueStatus = [
    'queued', 'running', 'paused', 'completed', 'failed', 'cancelled',
    'budget_exhausted', 'cancelling', 'interrupted', 'validated',
  ].includes(raw.status)
    ? raw.status
    : 'failed';
  return {
    ...raw,
    status,
    stage: typeof raw.stage === 'string' ? raw.stage : status === 'running' ? 'running' : status,
    cancelReason: raw.cancelReason ?? null,
    resumable: raw.resumable ?? false,
    recoveryCount: Number.isFinite(raw.recoveryCount) ? raw.recoveryCount : 0,
    policyConstraints: raw.policyConstraints ?? {},
    history: Array.isArray(raw.history) ? raw.history.slice(-24) : [],
  };
}

function withHistory(item: ExperimentQueueItem, at: number, note: string): ExperimentQueueHistoryEntry[] {
  return [...item.history, { at, status: item.status, stage: item.stage, note }].slice(-24);
}

export class ExperimentQueue {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async list(): Promise<ExperimentQueueItem[]> {
    const rows = await this.store.list<ExperimentQueueItem>('experiment_queue');
    return rows
      .filter((row) => row.scope === this.scope)
      .map(normalizeQueueItem)
      .sort((left, right) => right.priority - left.priority || right.score - left.score || left.createdAt - right.createdAt);
  }

  async get(id: string): Promise<ExperimentQueueItem | null> {
    return (await this.list()).find((item) => item.id === id) ?? null;
  }

  async enqueue(input: {
    triggerKind: ExperimentQueueItem['triggerKind'];
    targetId: string | null;
    score: number;
    priority?: number;
    diagnosisIds?: string[];
    evaluationBudget?: number;
    maxAttempts?: number;
    dedupe?: boolean;
    policyConstraints?: ExperimentQueuePolicyConstraints;
    autonomyMode?: RsiAutonomyMode;
  }): Promise<{ item: ExperimentQueueItem; deduped: boolean }> {
    return withQueueLock(this.store, this.scope, async () => {
      if (input.targetId) {
        const target = getImprovementTarget(input.targetId);
        if (target && (target.riskClass === 'D' || !target.supported)) {
          throw new Error(`Refusing to queue an experiment for protected or unsupported target ${input.targetId}.`);
        }
      }
      const existing = await this.list();
      const activeStatuses: ReadonlySet<ExperimentQueueStatus> = new Set(['queued', 'running', 'cancelling', 'paused', 'interrupted', 'validated']);
      if (input.dedupe !== false) {
        const duplicate = existing.find((item) =>
          activeStatuses.has(item.status)
          && item.triggerKind === input.triggerKind
          && item.targetId === (input.targetId ?? null),
        );
        if (duplicate) return { item: duplicate, deduped: true };
      }
      const now = this.now();
      const policyConstraints: ExperimentQueuePolicyConstraints = {
        ...(input.policyConstraints ?? {}),
        ...(input.targetId ? { targetIds: [input.targetId] } : {}),
        ...(input.diagnosisIds && input.diagnosisIds.length > 0 ? { diagnosisIds: [...input.diagnosisIds].slice(0, 12) } : {}),
        ...(input.autonomyMode ? { autonomyMode: input.autonomyMode } : {}),
      };
      const item: ExperimentQueueItem = {
        id: uuidv7(),
        scope: this.scope,
        triggerKind: input.triggerKind,
        targetId: input.targetId,
        priority: Math.max(0, Math.min(10, input.priority ?? 5)),
        score: Number(input.score.toFixed(3)),
        status: 'queued',
        attempts: 0,
        maxAttempts: Math.max(1, Math.min(5, input.maxAttempts ?? 2)),
        evaluationsUsed: 0,
        evaluationBudget: Math.max(1, Math.min(64, input.evaluationBudget ?? 4)),
        checkpoint: null,
        leaseUntil: null,
        workerId: null,
        cancelRequested: false,
        diagnosisIds: [...(input.diagnosisIds ?? [])].slice(0, 12),
        artifactId: null,
        result: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        stage: 'queued',
        cancelReason: null,
        resumable: false,
        recoveryCount: 0,
        policyConstraints,
        history: [{ at: now, status: 'queued', stage: 'queued', note: 'Experiment queued.' }],
      };
      await this.store.upsert('experiment_queue', item);
      return { item, deduped: false };
    });
  }

  /** Recover running/cancelling items whose lease expired. */
  async recoverStale(leaseMs = 15 * 60 * 1000): Promise<ExperimentQueueItem[]> {
    return withQueueLock(this.store, this.scope, () => this.recoverStaleUnlocked(leaseMs));
  }

  private async recoverStaleUnlocked(leaseMs: number): Promise<ExperimentQueueItem[]> {
    const now = this.now();
    const items = await this.list();
    const recovered: ExperimentQueueItem[] = [];
    for (const item of items) {
      if (item.status !== 'running' && item.status !== 'cancelling' && item.status !== 'validated') continue;
      if (item.leaseUntil !== null && item.leaseUntil > now) continue;
      const exhausted = item.attempts >= item.maxAttempts;
      const cancelled = item.cancelRequested || item.status === 'cancelling';
      const hasCheckpoint = item.checkpoint !== null && Object.keys(item.checkpoint).length > 0;
      let next: ExperimentQueueItem;
      if (cancelled) {
        next = {
          ...item,
          status: 'cancelled',
          resumable: false,
          leaseUntil: null,
          workerId: null,
          finishedAt: now,
          updatedAt: now,
          lastError: item.lastError ?? `Cancelled after lease expiry (${item.cancelReason ?? 'cancellation requested'}).`,
          recoveryCount: item.recoveryCount + 1,
        };
        next.history = withHistory(next, now, 'Cancelled after lease expiry.');
      } else if (exhausted) {
        next = {
          ...item,
          status: 'failed',
          resumable: false,
          leaseUntil: null,
          workerId: null,
          finishedAt: now,
          updatedAt: now,
          lastError: 'Experiment lease expired after maximum attempts.',
          recoveryCount: item.recoveryCount + 1,
        };
        next.history = withHistory(next, now, 'Lease expired; retry attempts exhausted.');
      } else if (hasCheckpoint) {
        next = {
          ...item,
          status: 'interrupted',
          resumable: true,
          leaseUntil: null,
          workerId: null,
          finishedAt: null,
          updatedAt: now,
          lastError: 'Recovered after an expired lease; resumable from checkpoint.',
          recoveryCount: item.recoveryCount + 1,
        };
        next.history = withHistory(next, now, 'Lease expired; marked interrupted and resumable from checkpoint.');
      } else {
        // No checkpoint yet: the existing contract expects this to return to queued.
        next = {
          ...item,
          status: 'queued',
          resumable: false,
          leaseUntil: null,
          workerId: null,
          finishedAt: null,
          updatedAt: now,
          lastError: 'Recovered after an expired lease.',
          recoveryCount: item.recoveryCount + 1,
        };
        next.history = withHistory(next, now, 'Lease expired before checkpoint; returned to queue.');
      }
      await this.store.upsert('experiment_queue', next);
      recovered.push(next);
    }
    return recovered;
  }

  async claimNext(input: { workerId: string; leaseMs?: number; maxConcurrent?: number }): Promise<ExperimentQueueItem | null> {
    return withQueueLock(this.store, this.scope, async () => {
      const leaseMs = input.leaseMs ?? 15 * 60 * 1000;
      await this.recoverStaleUnlocked(leaseMs);
      const items = await this.list();
      if (input.maxConcurrent !== undefined) {
        const active = items.filter((item) => item.status === 'running' || item.status === 'cancelling' || item.status === 'validated').length;
        if (active >= input.maxConcurrent) return null;
      }
      const next = items.find((item) =>
        item.status === 'queued'
        || item.status === 'interrupted'
        || (item.status === 'paused' && !item.cancelRequested),
      );
      if (!next) return null;
      if (next.cancelRequested) return this.finalizeCancelUnlocked(next, next.cancelReason ?? 'cancelled before claim');
      const now = this.now();
      const claimed: ExperimentQueueItem = {
        ...next,
        status: 'running',
        stage: next.stage && next.stage !== 'queued' && next.stage !== 'interrupted' ? next.stage : 'claimed',
        attempts: next.attempts + 1,
        leaseUntil: now + leaseMs,
        workerId: input.workerId,
        startedAt: next.startedAt ?? now,
        resumable: false,
        updatedAt: now,
      };
      claimed.history = withHistory(claimed, now, `Claimed by ${input.workerId} (attempt ${claimed.attempts}).`);
      await this.store.upsert('experiment_queue', claimed);
      return claimed;
    });
  }

  /** Record a budgeted unit of work; exceeding budget is terminal, not success. */
  async checkpoint(id: string, input: {
    checkpoint: Record<string, number | string | boolean | null>;
    evaluationsDelta?: number;
    leaseMs?: number;
    artifactId?: string | null;
  }): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      if (item.status !== 'running' && item.status !== 'cancelling') {
        throw new Error(`Cannot checkpoint item ${id} while ${item.status}.`);
      }
      const now = this.now();
      if (item.cancelRequested || item.status === 'cancelling') {
        return this.finalizeCancelUnlocked({
          ...item,
          checkpoint: { ...(input.checkpoint ?? {}) },
          ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
        }, item.cancelReason ?? 'cancelled at checkpoint');
      }
      const attempted = item.evaluationsUsed + Math.max(0, input.evaluationsDelta ?? 0);
      if (attempted > item.evaluationBudget) {
        const exhausted: ExperimentQueueItem = {
          ...item,
          evaluationsUsed: item.evaluationBudget,
          status: 'budget_exhausted',
          stage: 'budget_exhausted',
          checkpoint: { ...input.checkpoint, budgetLimit: item.evaluationBudget, budgetUsed: item.evaluationsUsed },
          artifactId: input.artifactId ?? item.artifactId,
          lastError: `Evaluation budget exceeded (${attempted}/${item.evaluationBudget}); incomplete results are not success.`,
          leaseUntil: null,
          resumable: false,
          finishedAt: now,
          updatedAt: now,
        };
        exhausted.history = withHistory(exhausted, now, 'Budget exhausted at checkpoint; no further work may run.');
        await this.store.upsert('experiment_queue', exhausted);
        return exhausted;
      }
      const next: ExperimentQueueItem = {
        ...item,
        evaluationsUsed: attempted,
        checkpoint: { ...input.checkpoint },
        artifactId: input.artifactId ?? item.artifactId,
        leaseUntil: now + (input.leaseMs ?? 15 * 60 * 1000),
        updatedAt: now,
      };
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  /**
   * Reserve one or more evaluation units BEFORE starting work. Persisted so
   * concurrent workers see the spent budget and cannot overspend.
   */
  async reserveEvaluation(id: string, input: { units?: number; stage: string; leaseMs?: number }): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      const units = Math.max(1, Math.floor(input.units ?? 1));
      const now = this.now();
      if (TERMINAL_STATUSES.has(item.status)) return item;
      if (item.cancelRequested || item.status === 'cancelling') {
        return this.finalizeCancelUnlocked({ ...item, stage: input.stage }, item.cancelReason ?? 'cancelled before evaluation');
      }
      const attempted = item.evaluationsUsed + units;
      if (attempted > item.evaluationBudget) {
        const exhausted: ExperimentQueueItem = {
          ...item,
          status: 'budget_exhausted',
          stage: 'budget_exhausted',
          checkpoint: { ...(item.checkpoint ?? {}), stage: 'budget_exhausted', budgetLimit: item.evaluationBudget, budgetUsed: item.evaluationsUsed },
          lastError: `Evaluation budget exhausted (${item.evaluationsUsed}/${item.evaluationBudget}); the next unit (${units}) was not started and incomplete results are not success.`,
          leaseUntil: null,
          resumable: false,
          finishedAt: now,
          updatedAt: now,
        };
        exhausted.history = withHistory(exhausted, now, `Budget refused ${units} unit(s) at stage ${input.stage}.`);
        await this.store.upsert('experiment_queue', exhausted);
        return exhausted;
      }
      const next: ExperimentQueueItem = {
        ...item,
        evaluationsUsed: attempted,
        stage: input.stage,
        checkpoint: { ...(item.checkpoint ?? {}), stage: input.stage, evaluationsUsed: attempted },
        leaseUntil: now + (input.leaseMs ?? 15 * 60 * 1000),
        updatedAt: now,
      };
      next.history = withHistory(next, now, `Reserved ${units} evaluation unit(s) for ${input.stage}.`);
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  /** Mark a running experiment as validated and ready for finalization. */
  async markValidated(id: string, checkpoint: Record<string, number | string | boolean | null>): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      const now = this.now();
      if (item.cancelRequested || item.status === 'cancelling') {
        return this.finalizeCancelUnlocked({ ...item, checkpoint: { ...checkpoint } }, item.cancelReason ?? 'cancelled before validation completed');
      }
      if (TERMINAL_STATUSES.has(item.status)) return item;
      const next: ExperimentQueueItem = {
        ...item,
        status: 'validated',
        stage: 'validated',
        checkpoint: { ...checkpoint },
        // Keep a lease so a worker that dies between validation and final
        // disposition is recoverable instead of leaving the item stuck.
        leaseUntil: now + 15 * 60 * 1000,
        resumable: false,
        updatedAt: now,
      };
      next.history = withHistory(next, now, 'Validated; awaiting disposition.');
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  async complete(id: string, result: { verdict: string; summary: string }): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      const now = this.now();
      if (item.cancelRequested || item.status === 'cancelling') {
        const cancelled: ExperimentQueueItem = {
          ...item,
          status: 'cancelled',
          stage: 'cancelled',
          // A cancelled item never records a promotion verdict, even if a caller
          // raced completion with cancellation.
          result: { verdict: 'cancelled', summary: item.result?.summary ?? result.summary },
          leaseUntil: null,
          resumable: false,
          finishedAt: now,
          updatedAt: now,
          lastError: item.lastError ?? `Cancelled (${item.cancelReason ?? 'cancellation requested'}); completed work was not promoted.`,
        };
        cancelled.history = withHistory(cancelled, now, 'Finalized cancelled instead of completing.');
        await this.store.upsert('experiment_queue', cancelled);
        return cancelled;
      }
      if (item.status === 'budget_exhausted' || item.status === 'failed' || item.status === 'cancelled') return item;
      if (item.status === 'completed') return item;
      const next: ExperimentQueueItem = {
        ...item,
        status: 'completed',
        stage: 'completed',
        result,
        leaseUntil: null,
        resumable: false,
        lastError: null,
        finishedAt: now,
        updatedAt: now,
      };
      next.history = withHistory(next, now, `Completed: ${result.verdict}.`);
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  async fail(id: string, error: string, retryable = true): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      const now = this.now();
      if (item.cancelRequested || item.status === 'cancelling') {
        return this.finalizeCancelUnlocked({ ...item, lastError: error.slice(0, 400) }, item.cancelReason ?? 'cancellation requested');
      }
      if (item.status === 'completed' || item.status === 'cancelled' || item.status === 'failed' || item.status === 'budget_exhausted') return item;
      const canRetry = retryable && item.attempts < item.maxAttempts;
      const next: ExperimentQueueItem = {
        ...item,
        status: canRetry ? 'queued' : 'failed',
        stage: canRetry ? 'queued' : 'failed',
        resumable: false,
        lastError: error.slice(0, 400),
        leaseUntil: null,
        workerId: null,
        finishedAt: canRetry ? null : now,
        updatedAt: now,
      };
      next.history = withHistory(next, now, canRetry ? 'Failed; requeued for retry.' : 'Failed terminally.');
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  async cancel(id: string, reason?: string): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      const now = this.now();
      const cancelReason = reason ?? 'cancellation requested';
      if (TERMINAL_STATUSES.has(item.status)) return item;
      if (item.status === 'running' || item.status === 'cancelling') {
        const next: ExperimentQueueItem = {
          ...item,
          status: 'cancelling',
          cancelRequested: true,
          // Preserve the first cancellation reason so later lifecycle calls
          // cannot overwrite the operator's explanation.
          cancelReason: item.cancelReason ?? cancelReason,
          updatedAt: now,
        };
        next.history = withHistory(next, now, `Cancellation requested: ${cancelReason}.`);
        await this.store.upsert('experiment_queue', next);
        return next;
      }
      return this.finalizeCancelUnlocked({ ...item, cancelRequested: true, cancelReason }, cancelReason);
    });
  }

  private async finalizeCancelUnlocked(item: ExperimentQueueItem, reason: string): Promise<ExperimentQueueItem> {
    const now = this.now();
    const next: ExperimentQueueItem = {
      ...item,
      status: 'cancelled',
      stage: 'cancelled',
      cancelRequested: true,
      cancelReason: item.cancelReason ?? reason,
      leaseUntil: null,
      workerId: null,
      resumable: false,
      finishedAt: now,
      updatedAt: now,
      lastError: item.lastError ?? `Cancelled: ${reason}`,
    };
    next.history = withHistory(next, now, `Cancelled: ${reason}.`);
    await this.store.upsert('experiment_queue', next);
    return next;
  }

  async retry(id: string): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      if (item.attempts >= item.maxAttempts) throw new Error(`Experiment ${id} exhausted its retry limit (${item.maxAttempts}).`);
      if (item.status === 'cancelled') throw new Error(`Experiment ${id} was cancelled and cannot be retried.`);
      if (item.status === 'completed') throw new Error(`Experiment ${id} is already completed.`);
      if (item.status === 'budget_exhausted' || item.evaluationsUsed >= item.evaluationBudget) {
        throw new Error(`Experiment ${id} exhausted its evaluation budget; retry cannot restore consumed budget.`);
      }
      const now = this.now();
      const next: ExperimentQueueItem = {
        ...item,
        status: 'queued',
        stage: 'queued',
        cancelRequested: false,
        cancelReason: null,
        resumable: false,
        leaseUntil: null,
        workerId: null,
        lastError: null,
        finishedAt: null,
        updatedAt: now,
      };
      next.history = withHistory(next, now, 'Retried from persisted checkpoint within remaining budget.');
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  async pause(id: string): Promise<ExperimentQueueItem> {
    return withQueueLock(this.store, this.scope, async () => {
      const item = await this.get(id);
      if (!item) throw new Error(`Unknown experiment queue item: ${id}`);
      if (item.status !== 'queued' && item.status !== 'running' && item.status !== 'interrupted') {
        throw new Error(`Cannot pause experiment ${id} while ${item.status}.`);
      }
      const now = this.now();
      const next: ExperimentQueueItem = { ...item, status: 'paused', stage: 'paused', resumable: true, leaseUntil: null, workerId: null, updatedAt: now };
      next.history = withHistory(next, now, 'Paused; resumable from checkpoint.');
      await this.store.upsert('experiment_queue', next);
      return next;
    });
  }

  async stats(): Promise<{
    total: number;
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    budgetExhausted: number;
    paused: number;
    cancelling: number;
    interrupted: number;
    resumable: number;
    validated: number;
  }> {
    const items = await this.list();
    return {
      total: items.length,
      queued: items.filter((item) => item.status === 'queued').length,
      running: items.filter((item) => item.status === 'running').length,
      completed: items.filter((item) => item.status === 'completed').length,
      failed: items.filter((item) => item.status === 'failed').length,
      cancelled: items.filter((item) => item.status === 'cancelled').length,
      budgetExhausted: items.filter((item) => item.status === 'budget_exhausted').length,
      paused: items.filter((item) => item.status === 'paused').length,
      cancelling: items.filter((item) => item.status === 'cancelling').length,
      interrupted: items.filter((item) => item.status === 'interrupted').length,
      resumable: items.filter((item) => item.resumable).length,
      validated: items.filter((item) => item.status === 'validated').length,
    };
  }
}

export class TriggerController {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async states(): Promise<TriggerStateRecord[]> {
    const rows = await this.store.list<TriggerStateRecord>('trigger_state');
    return rows.filter((row) => row.scope === this.scope);
  }

  async evaluateAndEnqueue(input: {
    experiences: readonly RunExperience[];
    ledger?: readonly ImprovementEffectRecord[];
    mode: RsiAutonomyMode;
    config?: Partial<TriggerConfig> & { thresholds?: Partial<TriggerConfig['thresholds']> };
    now?: number;
  }): Promise<{ evaluations: TriggerEvaluation[]; fired: TriggerEvaluation[]; enqueued: ExperimentQueueItem[]; skippedByMode: TriggerEvaluation[] }> {
    const now = input.now ?? this.now();
    const permissions = permissionsForMode(input.mode);
    const config: TriggerConfig = {
      ...DEFAULT_TRIGGER_CONFIG,
      ...(input.config ?? {}),
      thresholds: { ...DEFAULT_TRIGGER_CONFIG.thresholds, ...(input.config?.thresholds ?? {}) },
    };
    const evaluations = evaluateTriggers({
      experiences: input.experiences,
      ledger: input.ledger,
      now,
      config,
    });
    const states = new Map((await this.states()).map((state) => [state.triggerKind, state] as const));
    const queue = new ExperimentQueue(this.store, this.scope, this.now);
    const fired = evaluations.filter((evaluation) => evaluation.fired);
    const skippedByMode: TriggerEvaluation[] = [];
    const enqueued: ExperimentQueueItem[] = [];
    if (!permissions.canRunExperiments) {
      skippedByMode.push(...fired);
      return { evaluations, fired, enqueued, skippedByMode };
    }
    for (const evaluation of fired) {
      if (!permissions.allowedTriggerKinds.includes(evaluation.kind)) {
        skippedByMode.push(evaluation);
        continue;
      }
      const state = states.get(evaluation.kind);
      if (state && state.cooldownUntil > now) continue;
      if (state && state.lastWindowEnd === evaluation.windowEnd) continue;
      const target = evaluation.targetIdHint ? getImprovementTarget(evaluation.targetIdHint) : null;
      if (target && (target.riskClass === 'D' || !target.supported)) {
        skippedByMode.push(evaluation);
        continue;
      }
      const priority = Math.min(10, 4 + evaluation.value * 4);
      const result = await queue.enqueue({
        triggerKind: evaluation.kind,
        targetId: evaluation.targetIdHint,
        score: evaluation.value,
        priority,
        evaluationBudget: Math.max(1, permissions.maxEvaluationsPerCycle),
        maxAttempts: 2,
        autonomyMode: input.mode,
        policyConstraints: {
          autonomyMode: input.mode,
          canStageCanary: permissions.canStageCanary,
          canAutoActivateLowRisk: permissions.canAutoActivateLowRisk,
          ...(evaluation.targetIdHint ? { targetIds: [evaluation.targetIdHint] } : {}),
        },
      });
      const nextState: TriggerStateRecord = {
        id: state?.id ?? uuidv7(),
        scope: this.scope,
        triggerKind: evaluation.kind,
        lastFiredAt: state?.lastFiredAt ?? null,
        cooldownUntil: state && state.cooldownUntil > now ? state.cooldownUntil : now + config.cooldownMs,
        lastWindowEnd: evaluation.windowEnd,
        aggregatedCount: (state?.aggregatedCount ?? 0) + evaluation.sampleSize,
        consecutiveWindows: (state?.consecutiveWindows ?? 0) + 1,
        lastValue: evaluation.value,
        lastReason: evaluation.reason,
        updatedAt: now,
      };
      if (evaluation.fired) {
        nextState.lastFiredAt = now;
        nextState.cooldownUntil = now + config.cooldownMs;
      }
      await this.store.upsert('trigger_state', nextState);
      states.set(evaluation.kind, nextState);
      if (!result.deduped) enqueued.push(result.item);
    }
    return { evaluations, fired, enqueued, skippedByMode };
  }
}

export interface MaintenanceResult {
  recovered: ExperimentQueueItem[];
  triggerEvaluations: TriggerEvaluation[];
  fired: TriggerEvaluation[];
  enqueued: ExperimentQueueItem[];
  skippedByMode: TriggerEvaluation[];
  queueStats: Awaited<ReturnType<ExperimentQueue['stats']>>;
}

/**
 * One bounded maintenance pass. Safe to call from the existing background job
 * maintenance interval or after a run; it never loops or sleeps.
 */
export async function runRsiMaintenance(input: {
  store: IntelligenceStore;
  scope: string;
  experiences: readonly RunExperience[];
  ledger?: readonly ImprovementEffectRecord[];
  mode: RsiAutonomyMode;
  now?: number;
  leaseMs?: number;
  config?: Partial<TriggerConfig> & { thresholds?: Partial<TriggerConfig['thresholds']> };
}): Promise<MaintenanceResult> {
  const now = input.now ?? Date.now();
  const queue = new ExperimentQueue(input.store, input.scope, () => now);
  const recovered = await queue.recoverStale(input.leaseMs ?? 15 * 60 * 1000);
  const controller = new TriggerController(input.store, input.scope, () => now);
  const triggerResult = await controller.evaluateAndEnqueue({
    experiences: input.experiences,
    ledger: input.ledger,
    mode: input.mode,
    config: input.config,
    now,
  });
  return {
    recovered,
    triggerEvaluations: triggerResult.evaluations,
    fired: triggerResult.fired,
    enqueued: triggerResult.enqueued,
    skippedByMode: triggerResult.skippedByMode,
    queueStats: await queue.stats(),
  };
}

/** Map a harness weakness kind to the queue's target hint for manual use. */
export function targetHintForKnob(knob: string): string | null {
  const id = targetIdForKnob(knob);
  return getImprovementTarget(id)?.supported ? id : null;
}

export type { TaskCategory };
