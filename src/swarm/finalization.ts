/**
 * Finalization state machine and evidence-aware synthesis gate.
 *
 * A review/finalize node is a real quality gate. It is not skipped because a
 * sibling was unverified or failed; it consumes those outputs as provisional
 * and produces an honest partial answer. If the finalizer itself cannot run,
 * the deterministic assembly is labelled partial and the run is not reported
 * as fully finalized.
 */
import type { TaskNode, ITaskGraph } from '../types/swarm/task-graph';
import type {
  FinalizationState,
  FinalizationSummary,
  OverallRunStatus,
  SubtaskAggregate,
} from '../types/swarm/reliability';

const FINALIZER_ROLE = /^(?:lead\s+)?(?:finalizer|synthesizer|editor|integrator)$/i;
const FINALIZER_TITLE = /\b(review\s*(?:&|and)\s*finaliz\w*|final\s+review|final\s+synthes\w*|synthesi[sz]\w*|finaliz\w*)\b/i;
const REVIEWER_ROLE = /^reviewer$/i;
const REVIEW_TITLE = /\b(review\s*(?:&|and)\s*finaliz\w*|final\s+review|final\s+synthes\w*|synthesi[sz]\w*|finaliz\w*)\b/i;

export function isFinalizerNode(node: Pick<TaskNode, 'title' | 'agentRole' | 'contract' | 'agentSystemPrompt'>): boolean {
  const role = node.agentRole ?? node.contract?.role ?? '';
  if (FINALIZER_ROLE.test(role) || FINALIZER_TITLE.test(node.title)) return true;
  // A plain "Reviewer" role only marks finalization when the title also says
  // it is the review/finalize stage; ordinary dependent reviewer tasks keep
  // strict dependency gating.
  if (REVIEWER_ROLE.test(role) && REVIEW_TITLE.test(node.title)) return true;
  if (node.contract?.provenance?.reason === 'finalization') return true;
  return false;
}

export function findFinalizerNode(graph: Pick<ITaskGraph, 'getAllNodes'>): TaskNode | undefined {
  const nodes = graph.getAllNodes();
  return nodes.find((node) => isFinalizerNode(node) && node.status !== 'skipped')
    ?? nodes.find((node) => isFinalizerNode(node));
}

export function isFinalizationRequired(graph: Pick<ITaskGraph, 'getAllNodes'>, enableVerification = true): boolean {
  const nodes = graph.getAllNodes();
  if (nodes.length <= 1) return false;
  return Boolean(findFinalizerNode(graph)) || enableVerification;
}

export function evaluateFinalization(args: {
  graph: Pick<ITaskGraph, 'getAllNodes'>;
  required?: boolean;
  synthesisSucceeded: boolean;
  deterministicOnly?: boolean;
  warnings?: string[];
}): FinalizationSummary {
  const nodes = args.graph.getAllNodes();
  const finalizer = findFinalizerNode(args.graph);
  const warnings = [...(args.warnings ?? [])];

  if (finalizer) {
    if (finalizer.status === 'skipped' || finalizer.status === 'pending' || finalizer.status === 'ready') {
      return {
        state: 'unavailable',
        required: true,
        finalizerTaskId: finalizer.id,
        finalizerTitle: finalizer.title,
        reason: `Required finalization task "${finalizer.title}" did not run (status ${finalizer.status}).`,
        partial: true,
        warnings: [...warnings, `Finalizer "${finalizer.title}" was not executed.`],
      };
    }
    if (finalizer.status === 'failed' || finalizer.status === 'cancelled' || finalizer.status === 'blocked') {
      return {
        state: 'failed',
        required: true,
        finalizerTaskId: finalizer.id,
        finalizerTitle: finalizer.title,
        reason: `Required finalization task "${finalizer.title}" ended with status ${finalizer.status}.`,
        partial: true,
        warnings: [...warnings, `Finalizer "${finalizer.title}" failed.`],
      };
    }
    if ((finalizer.status === 'done' || finalizer.status === 'succeeded') && !finalizer.result?.trim()) {
      return {
        state: 'failed',
        required: true,
        finalizerTaskId: finalizer.id,
        finalizerTitle: finalizer.title,
        reason: `Finalization task "${finalizer.title}" completed without output.`,
        partial: true,
        warnings,
      };
    }
  }

  if (args.deterministicOnly) {
    return {
      state: 'unavailable',
      required: args.required ?? Boolean(finalizer),
      ...(finalizer ? { finalizerTaskId: finalizer.id, finalizerTitle: finalizer.title } : {}),
      reason: 'The synthesis model was unavailable; a deterministic partial assembly was produced without a full review.',
      partial: true,
      warnings: [...warnings, 'Synthesis model unavailable; no model review was performed.'],
    };
  }

  if (!args.synthesisSucceeded) {
    return {
      state: 'failed',
      required: args.required ?? Boolean(finalizer),
      ...(finalizer ? { finalizerTaskId: finalizer.id, finalizerTitle: finalizer.title } : {}),
      reason: 'Finalization did not complete.',
      partial: true,
      warnings,
    };
  }

  const warningCount = warnings.length;
  const finalizerUnverified = finalizer && finalizer.verificationState && finalizer.verificationState !== 'accepted';
  return {
    state: warningCount > 0 || finalizerUnverified ? 'completed_with_warnings' : 'completed',
    required: args.required ?? Boolean(finalizer),
    ...(finalizer ? { finalizerTaskId: finalizer.id, finalizerTitle: finalizer.title } : {}),
    reason: warningCount > 0
      ? `Finalization completed with ${warningCount} warning(s).`
      : 'Finalization completed.',
    partial: warningCount > 0,
    warnings: [
      ...warnings,
      ...(finalizerUnverified ? [`Finalizer output verification is ${finalizerUnverified}.`] : []),
    ],
  };
}

export function computeOverallRunStatus(args: {
  finalization: FinalizationSummary;
  aggregate: SubtaskAggregate;
  aborted?: boolean;
  failed?: boolean;
}): OverallRunStatus {
  if (args.aborted) return 'ABORTED';
  if (args.failed) return 'FAILED';
  if (args.finalization.state === 'failed' || args.finalization.state === 'unavailable' || args.finalization.state === 'pending' || args.finalization.state === 'skipped_by_policy') {
    return 'INCOMPLETE';
  }
  if (!args.aggregate.allRequiredVerified || args.finalization.partial || args.finalization.state === 'completed_with_warnings') {
    return 'COMPLETE_WITH_WARNINGS';
  }
  return 'COMPLETE';
}

interface CompletionClaimRule {
  pattern: RegExp;
  replacement: string;
}

const UNVERIFIED_CLAIM_RULES: CompletionClaimRule[] = [
  { pattern: /\b(?:complete|full|production-ready)\s+implementation\b/gi, replacement: 'partial implementation (provisional)' },
  { pattern: /\ball\s+(?:tasks?|sub-?tasks?|requirements?)\s+(?:were\s+|are\s+|have\s+been\s+)?completed\b/gi, replacement: 'completed sub-tasks are listed below; some work is incomplete or unverified' },
  { pattern: /\bevery\s+sub-?task\s+(?:was\s+|is\s+|has\s+been\s+)?verified\b/gi, replacement: 'not every sub-task was verified' },
  { pattern: /\b(?:fully|completely)\s+verified\b/gi, replacement: 'partially verified' },
  { pattern: /\bmeets\s+(?:the|all|your)\s+requested\s+performance\s+targets?\b/gi, replacement: 'has no established evidence of meeting a performance target' },
];

/**
 * Rewrite unsupported completion claims when the run evidence does not
 * establish them. Returns the rewritten answer and whether a change occurred.
 */
export function enforceCompletionHonesty(
  answer: string,
  args: {
    allRequiredVerified: boolean;
    finalizationState: FinalizationState;
    inventedConstraints?: number;
  },
): { text: string; rewritten: boolean } {
  if (args.allRequiredVerified && args.finalizationState === 'completed' && !args.inventedConstraints) {
    return { text: answer, rewritten: false };
  }
  let text = answer;
  let rewritten = false;
  for (const rule of UNVERIFIED_CLAIM_RULES) {
    if (rule.pattern.test(text)) {
      text = text.replace(rule.pattern, rule.replacement);
      rewritten = true;
    }
  }
  return { text, rewritten };
}

export function buildFinalizationFooter(args: {
  finalization: FinalizationSummary;
  aggregate: SubtaskAggregate;
  rewrittenClaims?: boolean;
}): string {
  const lines: string[] = [];
  if (args.finalization.state === 'completed') return '';
  lines.push(`**Finalization:** ${args.finalization.state.replace(/_/g, ' ')} — ${args.finalization.reason}`);
  if (args.aggregate.completed > 0 && args.aggregate.unverified > 0) {
    lines.push(`**Verification:** ${args.aggregate.verified}/${args.aggregate.total} sub-tasks verified; ${args.aggregate.unverified} completed but unverified (treated as provisional).`);
  }
  if (args.aggregate.failedTasks.length > 0 || args.aggregate.skippedTasks.length > 0) {
    lines.push(`**Incomplete work:** ${[...args.aggregate.failedTasks, ...args.aggregate.skippedTasks].join('; ')}.`);
  }
  if (args.rewrittenClaims) {
    lines.push('**Claim integrity:** unsupported completion claims in the draft were qualified because the execution evidence does not establish them.');
  }
  for (const warning of args.finalization.warnings) {
    if (!lines.some((l) => l.includes(warning))) lines.push(`- ${warning}`);
  }
  return `\n\n---\n${lines.join('\n')}`;
}
