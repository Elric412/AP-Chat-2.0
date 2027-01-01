import { RecoveryController, type FailureEvidence, type RecoveryDecision } from '../agent/recovery';
import { hashContent } from '../execution/graph';
import type { EffectKind } from '../execution/types';
import type { DiagnosticCollector } from './collector';
import { classifyErrorCategory } from './classify';
import { computeFingerprint } from './fingerprint';
import type { ProgressClassification, RunProgressRecord, TraceContext } from './types';

export type ProgressStage =
  | 'idle'
  | 'context_assembly'
  | 'model_stream'
  | 'tool_fast'
  | 'tool_sandbox'
  | 'tool_external'
  | 'approval_wait'
  | 'external_service'
  | 'worker'
  | 'continuation'
  | 'plan_update'
  | 'verification'
  | 'completed';

export interface StageDeadlines {
  model_stream: number;
  tool_fast: number;
  tool_sandbox: number;
  tool_external: number;
  approval_wait: number;
  external_service: number;
  worker: number;
  continuation: number;
  default: number;
}

export const DEFAULT_STAGE_DEADLINES: StageDeadlines = {
  model_stream: 120_000,
  tool_fast: 30_000,
  tool_sandbox: 60_000,
  tool_external: 90_000,
  approval_wait: 300_000,
  external_service: 90_000,
  worker: 180_000,
  continuation: 30_000,
  default: 60_000,
};

export function stageDeadlineFor(stage: ProgressStage, deadlines: StageDeadlines = DEFAULT_STAGE_DEADLINES): number {
  switch (stage) {
    case 'model_stream':
      return deadlines.model_stream;
    case 'tool_fast':
      return deadlines.tool_fast;
    case 'tool_sandbox':
      return deadlines.tool_sandbox;
    case 'tool_external':
      return deadlines.tool_external;
    case 'approval_wait':
      return deadlines.approval_wait;
    case 'external_service':
      return deadlines.external_service;
    case 'worker':
      return deadlines.worker;
    case 'continuation':
      return deadlines.continuation;
    default:
      return deadlines.default;
  }
}

export function classifyToolStageKind(toolName: string): 'tool_fast' | 'tool_sandbox' | 'tool_external' {
  if (toolName === 'run_code' || toolName === 'run_shell' || toolName === 'ptc_run') {
    return 'tool_sandbox';
  }
  if (
    toolName === 'web_search' ||
    toolName === 'web_fetch' ||
    toolName === 'web_research' ||
    toolName === 'web_plan' ||
    toolName.startsWith('mcp_')
  ) {
    return 'tool_external';
  }
  return 'tool_fast';
}

/**
 * The level a stall record is written at.
 *
 * Only a genuine stall — nothing moved and nothing can move — is an error.
 * A run that is slow but progressing, or waiting on a model, tool, external
 * service or approval, is a warning: recording it at error level turned every
 * long-but-healthy run into an incident that buried the real ones.
 */
export function stallRecordLevel(classification: ProgressClassification): 'error' | 'warn' {
  switch (classification) {
    case 'heartbeat_lost':
    case 'repeating_operation':
    case 'deadlocked':
    case 'missing_continuation':
      return 'error';
    default:
      return 'warn';
  }
}

export interface ProgressMonitorOptions {
  traceContext: TraceContext;
  collector?: DiagnosticCollector | null;
  recovery?: RecoveryController;
  deadlines?: Partial<StageDeadlines>;
  now?: () => number;
}

export interface StallHandlingResult {
  progress: RunProgressRecord;
  decision: RecoveryDecision | null;
  blockedNonIdempotent: boolean;
}

export class ProgressMonitor {
  private readonly traceContext: TraceContext;
  private readonly collector: DiagnosticCollector | null;
  private readonly recovery: RecoveryController;
  private readonly deadlines: StageDeadlines;
  private readonly now: () => number;

  private lastMeaningfulTransitionAt: number;
  private lastMeaningfulTransition = 'run.initialized';
  private lastSuccessfulToolOpAt: number | null = null;
  private lastSuccessfulToolName: string | null = null;
  private lastModelContinuationAt: number | null = null;
  private currentActiveOperation: string | null = null;
  private currentStage: ProgressStage = 'idle';
  private currentToolName: string | null = null;
  private currentToolEffect: EffectKind | 'unknown' | null = null;
  private currentArgsHash: string | null = null;
  private heartbeats = 0;
  private deadlineAt: number | null = null;
  private pendingContinuationSince: number | null = null;

  private readonly recentToolSignatures: string[] = [];
  private readonly recentFailureSignatures: string[] = [];
  private emptyTurnsCount = 0;
  private stalled = false;
  private stalledAt: number | null = null;
  private stallReported = false;

  constructor(options: ProgressMonitorOptions) {
    this.traceContext = options.traceContext;
    this.collector = options.collector ?? null;
    this.recovery = options.recovery ?? new RecoveryController();
    this.deadlines = { ...DEFAULT_STAGE_DEADLINES, ...(options.deadlines ?? {}) };
    this.now = options.now ?? Date.now;
    this.lastMeaningfulTransitionAt = this.now();
  }

  /** Record a meaningful lifecycle transition (never call on raw token deltas). */
  public recordTransition(
    transition: string,
    stage: ProgressStage,
    meta: {
      operation?: string | null;
      toolName?: string | null;
      toolEffect?: EffectKind | 'unknown' | null;
      argsHash?: string | null;
      deadlineMs?: number;
      success?: boolean;
      at?: number;
    } = {},
  ): void {
    const at = meta.at ?? this.now();
    this.lastMeaningfulTransitionAt = at;
    this.lastMeaningfulTransition = transition;
    this.currentStage = stage;
    if (meta.operation !== undefined) this.currentActiveOperation = meta.operation;
    if (meta.toolName !== undefined) this.currentToolName = meta.toolName;
    if (meta.toolEffect !== undefined) this.currentToolEffect = meta.toolEffect;
    if (meta.argsHash !== undefined) this.currentArgsHash = meta.argsHash;
    this.heartbeats += 1;

    if (stage === 'completed') {
      this.deadlineAt = null;
      this.pendingContinuationSince = null;
    } else {
      const ttl = meta.deadlineMs ?? stageDeadlineFor(stage, this.deadlines);
      this.deadlineAt = at + ttl;
    }

    if (meta.success && meta.toolName) {
      this.lastSuccessfulToolOpAt = at;
      this.lastSuccessfulToolName = meta.toolName;
      this.recentFailureSignatures.length = 0;
      this.emptyTurnsCount = 0;
    }
  }

  public recordToolCallSignature(toolName: string, argsHash: string): void {
    const sig = `${toolName}:${argsHash}`;
    this.recentToolSignatures.push(sig);
    if (this.recentToolSignatures.length > 10) this.recentToolSignatures.shift();
    this.currentToolName = toolName;
    this.currentArgsHash = argsHash;
  }

  public recordToolFailure(toolName: string, errorSummary: string, effect: EffectKind | 'unknown' = 'unknown'): void {
    const sig = `${toolName}:${hashContent(errorSummary.slice(0, 120))}`;
    this.recentFailureSignatures.push(sig);
    if (this.recentFailureSignatures.length > 10) this.recentFailureSignatures.shift();
    this.currentToolName = toolName;
    this.currentToolEffect = effect;
  }

  public recordModelTurnOutcome(hasActionableOutput: boolean, at = this.now()): void {
    if (hasActionableOutput) {
      this.emptyTurnsCount = 0;
    } else {
      this.emptyTurnsCount += 1;
    }
    this.lastModelContinuationAt = at;
    this.pendingContinuationSince = null;
  }

  public markResultAddedToContext(at = this.now()): void {
    this.pendingContinuationSince = at;
    this.recordTransition('tool.added_to_context', 'continuation', {
      operation: 'awaiting_model_continuation',
      at,
    });
  }

  public markContinuationStarted(at = this.now()): void {
    this.pendingContinuationSince = null;
    this.lastModelContinuationAt = at;
    this.recordTransition('continuation.started', 'model_stream', {
      operation: 'model_continuation',
      at,
    });
  }

  private countTrailingIdentical(list: readonly string[]): number {
    if (list.length === 0) return 0;
    const last = list[list.length - 1]!;
    let count = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] === last) count += 1;
      else break;
    }
    return count;
  }

  public evaluate(at = this.now()): RunProgressRecord {
    const evidence: string[] = [];
    let classification: ProgressClassification = 'unknown';

    const repeatedCalls = this.countTrailingIdentical(this.recentToolSignatures);
    const repeatedFailures = this.countTrailingIdentical(this.recentFailureSignatures);
    const elapsedSinceTransition = Math.max(0, at - this.lastMeaningfulTransitionAt);
    const pastDeadline = this.deadlineAt !== null && at > this.deadlineAt;

    if (repeatedCalls >= 3) {
      classification = 'repeating_operation';
      evidence.push(`Identical tool call repeated ${repeatedCalls} consecutive times (${this.recentToolSignatures[this.recentToolSignatures.length - 1]}).`);
    } else if (repeatedFailures >= 3) {
      classification = 'repeating_operation';
      evidence.push(`Identical failure repeated ${repeatedFailures} consecutive times (${this.currentToolName ?? 'unknown'}).`);
    } else if (
      this.pendingContinuationSince !== null &&
      at - this.pendingContinuationSince >= this.deadlines.continuation
    ) {
      classification = 'missing_continuation';
      evidence.push(
        `Tool result was added to context ${at - this.pendingContinuationSince}ms ago without model continuation.`,
      );
    } else if (this.emptyTurnsCount >= 3) {
      classification = 'deadlocked';
      evidence.push(`Model produced ${this.emptyTurnsCount} consecutive turns with no actionable output.`);
    } else if (this.currentStage === 'approval_wait') {
      classification = 'waiting_approval';
      evidence.push(`Waiting for operator approval (${elapsedSinceTransition}ms elapsed).`);
      if (pastDeadline) evidence.push('Approval deadline expired.');
    } else if (this.currentStage === 'worker') {
      classification = pastDeadline ? 'heartbeat_lost' : 'waiting_external';
      evidence.push(`Swarm worker active for ${elapsedSinceTransition}ms (${this.currentActiveOperation ?? 'worker'}).`);
    } else if (this.currentStage === 'external_service' || this.currentStage === 'tool_external') {
      classification = pastDeadline ? 'heartbeat_lost' : 'waiting_external';
      evidence.push(`External service/tool "${this.currentToolName ?? this.currentActiveOperation ?? 'external'}" active for ${elapsedSinceTransition}ms.`);
    } else if (this.currentStage === 'tool_fast' || this.currentStage === 'tool_sandbox') {
      classification = pastDeadline ? 'heartbeat_lost' : 'waiting_tool';
      evidence.push(`Tool "${this.currentToolName ?? 'tool'}" in stage ${this.currentStage} for ${elapsedSinceTransition}ms.`);
    } else if (this.currentStage === 'model_stream') {
      if (pastDeadline) {
        classification = 'heartbeat_lost';
        evidence.push(`Model stream silent past deadline (${elapsedSinceTransition}ms since last meaningful transition).`);
      } else {
        const deadlineWindow = this.deadlines.model_stream;
        classification = elapsedSinceTransition > deadlineWindow * 0.5 ? 'slow_but_progressing' : 'waiting_model';
        evidence.push(`Model stream active (${elapsedSinceTransition}ms since "${this.lastMeaningfulTransition}").`);
      }
    } else if (pastDeadline) {
      classification = 'heartbeat_lost';
      evidence.push(`Stage "${this.currentStage}" exceeded deadline by ${at - (this.deadlineAt ?? at)}ms.`);
    } else if (this.currentStage !== 'idle' && this.currentStage !== 'completed') {
      classification = 'slow_but_progressing';
      evidence.push(`Progressing in stage "${this.currentStage}" (${this.heartbeats} meaningful transitions).`);
    } else {
      evidence.push(`Stage "${this.currentStage}", ${this.heartbeats} transition(s) observed.`);
    }

    const isStallClassification =
      classification === 'repeating_operation' ||
      classification === 'deadlocked' ||
      classification === 'missing_continuation' ||
      classification === 'heartbeat_lost' ||
      pastDeadline;

    if (isStallClassification && !this.stalled) {
      this.stalled = true;
      this.stalledAt = at;
    }

    return {
      runId: this.traceContext.runId ?? this.traceContext.traceId,
      traceId: this.traceContext.traceId,
      lastMeaningfulTransitionAt: this.lastMeaningfulTransitionAt,
      lastMeaningfulTransition: this.lastMeaningfulTransition,
      lastSuccessfulToolOpAt: this.lastSuccessfulToolOpAt,
      lastSuccessfulToolName: this.lastSuccessfulToolName,
      lastModelContinuationAt: this.lastModelContinuationAt,
      currentActiveOperation: this.currentActiveOperation,
      currentStage: this.currentStage,
      heartbeats: this.heartbeats,
      deadlineAt: this.deadlineAt,
      classification,
      evidence,
      stalled: this.stalled,
      stalledAt: this.stalledAt,
    };
  }

  public handleStall(at = this.now()): StallHandlingResult {
    const progress = this.evaluate(at);
    this.stalled = true;
    this.stalledAt = this.stalledAt ?? at;
    progress.stalled = true;
    progress.stalledAt = this.stalledAt;

    // Never blindly retry operations whose side-effect is non-idempotent or unknown.
    const effect = this.currentToolEffect;
    const isUnsafeToRetry =
      effect === 'unknown' ||
      effect === 'non_idempotent_write' ||
      effect === 'compensatable';

    const evidenceForRecovery: FailureEvidence = {
      toolName: this.currentToolName ?? this.currentActiveOperation ?? 'run',
      contractHash: '',
      effect: effect && effect !== 'unknown' ? effect : 'read_only',
      error: progress.evidence.join(' '),
      timedOut: progress.classification === 'heartbeat_lost',
      outcomeUnknown: isUnsafeToRetry,
    };

    const decision = this.recovery.next(evidenceForRecovery, {
      toolName: evidenceForRecovery.toolName,
      contractHash: '',
      protocol: 'agent',
      argsHash: this.currentArgsHash ?? 'none',
    });

    const blockedNonIdempotent = isUnsafeToRetry && decision.action !== 'recover';

    if (!this.stallReported && this.collector) {
      this.stallReported = true;
      const category = classifyErrorCategory({
        branch:
          progress.classification === 'missing_continuation'
            ? 'continuation'
            : progress.classification === 'waiting_approval'
              ? 'permission'
              : 'runtime',
        timedOut: progress.classification === 'heartbeat_lost',
        message: progress.evidence.join(' '),
      });

      const message = `Run stalled (${progress.classification}): ${progress.evidence.join(' ')}`;
      const fingerprint = computeFingerprint({
        category,
        component: 'progress-monitor',
        operation: progress.classification,
        message,
        toolName: this.currentToolName,
      });

      this.collector.record({
        level: stallRecordLevel(progress.classification),
        category,
        event: 'run.stalled',
        message,
        traceId: this.traceContext.traceId,
        spanId: this.traceContext.spanId,
        parentSpanId: this.traceContext.parentSpanId ?? null,
        runId: this.traceContext.runId ?? null,
        taskId: this.traceContext.taskId ?? null,
        stepId: this.traceContext.stepId ?? null,
        conversationId: this.traceContext.conversationId ?? null,
        parentTraceId: this.traceContext.parentTraceId ?? null,
        kernelRunId: this.traceContext.kernelRunId ?? null,
        userId: this.traceContext.userId ?? null,
        source: this.traceContext.source ?? 'browser',
        component: 'progress-monitor',
        operation: progress.classification,
        toolName: this.currentToolName,
        fingerprint,
        recoveryAttempt: {
          at,
          strategy: decision.action === 'recover' ? decision.strategy.kind : decision.action,
          fingerprint: 'fingerprint' in decision ? decision.fingerprint : undefined,
          outcome:
            decision.action === 'recover'
              ? 'recovered'
              : decision.action === 'suspend'
                ? 'suspended'
                : 'stopped',
          reason:
            decision.action === 'recover'
              ? decision.strategy.reason
              : decision.action === 'reconcile'
                ? 'non-idempotent/unknown effect requires reconciliation'
                : decision.reason,
        },
        metadata: {
          classification: progress.classification,
          stage: progress.currentStage,
          heartbeats: progress.heartbeats,
          evidence: progress.evidence,
          recoveryAction: decision.action,
          blockedNonIdempotent,
        },
      });
    }

    return { progress, decision, blockedNonIdempotent };
  }
}
