/**
 * Structured subtask result contract.
 *
 * Execution completion and verification are separate facts. A worker that
 * produced text but could not be verified is never reported as verified.
 */
import type { TaskNode, SerializedGraph } from '../../types/swarm/task-graph';
import type { ReviewVerdict } from '../../types/swarm/verification';
import type { SwarmArtifact } from '../../types/swarm/artifacts';
import type {
  SubtaskAggregate,
  SubtaskExecutionStatus,
  SubtaskOverallState,
  SubtaskResult,
  SubtaskVerificationStatus,
} from '../../types/swarm/reliability';
import type { TaskId } from '../../types/swarm/ids';
import type { ProviderId } from '../../types/models';
import { isVerifiedAccept } from '../../types/swarm/verification';

function executionStatusOf(node: TaskNode): SubtaskExecutionStatus {
  if (node.status === 'done' || node.status === 'succeeded') {
    return node.result && node.result.trim().length > 0 ? 'completed' : 'partially_completed';
  }
  if (node.status === 'failed') return 'failed';
  if (node.status === 'blocked') return 'blocked';
  if (node.status === 'skipped') return 'skipped';
  if (node.status === 'cancelled') return 'cancelled';
  return 'failed';
}

function verificationStatusOf(node: TaskNode, verdict: ReviewVerdict | null): SubtaskVerificationStatus {
  if (verdict) {
    if (isVerifiedAccept(verdict)) return 'verified';
    if (verdict.unverified === true) return 'unverified';
    return verdict.status;
  }
  if (node.verificationState === 'accepted') return 'verified';
  if (node.verificationState) return node.verificationState;
  return 'not_run';
}

function extractFindings(output: string | null): string[] {
  if (!output) return [];
  const findings: string[] = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/^[-*•\d.)\s]+/, '').trim();
    if (line.length < 12) continue;
    if (/^(#|```|import |const |let |def |function |class )/.test(line)) continue;
    findings.push(line.slice(0, 400));
    if (findings.length >= 12) break;
  }
  return findings;
}

function extractDeliverables(output: string | null): string[] {
  if (!output) return [];
  const blocks = Array.from(output.matchAll(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g));
  const names = blocks.map((m, i) => `${(m[1] || 'code').trim() || 'code'} block ${i + 1}`);
  const sections = Array.from(output.matchAll(/^#{1,3}\s+(.+)$/gm)).map((m) => m[1]!.trim());
  return [...new Set([...sections, ...names])].slice(0, 12);
}

function extractAssumptions(output: string | null): string[] {
  if (!output) return [];
  return output
    .split('\n')
    .filter((line) => /\b(assum(?:e|ption|ing)|for example|proposed|recommended default)\b/i.test(line))
    .map((line) => line.trim().slice(0, 300))
    .slice(0, 8);
}

function extractUncertainties(output: string | null, verificationStatus: SubtaskVerificationStatus): string[] {
  const out: string[] = [];
  if (verificationStatus !== 'verified') out.push(`Verification status: ${verificationStatus}`);
  if (!output) return out;
  for (const line of output.split('\n')) {
    if (/\b(uncertain|unknown|not sure|cannot verify|unverified|tbd|todo)\b/i.test(line)) {
      out.push(line.trim().slice(0, 300));
      if (out.length >= 8) break;
    }
  }
  return out;
}

export function buildSubtaskResult(args: {
  node: TaskNode;
  verdict?: ReviewVerdict | null;
  artifacts?: Array<Pick<SwarmArtifact, 'id' | 'type' | 'validationState' | 'citations'>>;
  model?: { provider: ProviderId; model: string };
  consumedByFinalizer?: boolean;
}): SubtaskResult {
  const { node } = args;
  const verdict = args.verdict ?? null;
  const executionStatus = executionStatusOf(node);
  const verificationStatus = verificationStatusOf(node, verdict);
  const output = node.result;
  const artifacts = args.artifacts ?? [];
  const sources: Array<{ title?: string; url: string }> = [];
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    for (const citation of artifact.citations ?? []) {
      if (!citation.url || seen.has(citation.url)) continue;
      seen.add(citation.url);
      sources.push({ title: citation.title, url: citation.url });
    }
  }

  let overallState: SubtaskOverallState;
  if (executionStatus === 'completed') {
    overallState = verificationStatus === 'verified' ? 'completed_verified' : 'completed_unverified';
  } else if (executionStatus === 'failed') overallState = 'failed';
  else if (executionStatus === 'blocked') overallState = 'blocked';
  else if (executionStatus === 'skipped') overallState = 'skipped';
  else if (executionStatus === 'cancelled') overallState = 'cancelled';
  else overallState = 'partially_completed';

  const classified = node.error?.kind === 'provider_error'
    ? (node.error as { classified?: { message?: string; retryable?: boolean; failureKind?: string; httpStatus?: number } }).classified
    : undefined;
  const error = node.error
    ? {
        kind: node.error.kind,
        message: 'message' in node.error && typeof node.error.message === 'string'
          ? node.error.message
          : classified?.message ?? node.error.kind,
        ...(classified
          ? {
              retryable: classified.retryable,
              failureKind: classified.failureKind,
              httpStatus: classified.httpStatus,
            }
          : {}),
      }
    : undefined;

  let completionReason: string;
  if (executionStatus === 'completed') {
    completionReason = verificationStatus === 'verified'
      ? 'Worker completed and verification accepted the output.'
      : `Worker completed; verification is ${verificationStatus}${verdict?.feedback ? `: ${verdict.feedback}` : ''}`;
  } else if (executionStatus === 'failed') {
    completionReason = error ? `Worker failed: ${error.message}` : 'Worker failed.';
  } else if (executionStatus === 'skipped') {
    completionReason = 'Task was skipped because an ancestor dependency did not complete.';
  } else if (executionStatus === 'blocked') {
    completionReason = 'Task was blocked by an incomplete dependency.';
  } else if (executionStatus === 'cancelled') {
    completionReason = 'Task was cancelled.';
  } else {
    completionReason = 'Worker returned no substantive output.';
  }

  return {
    taskId: node.id,
    title: node.title,
    objective: node.contract?.objective || node.instruction || node.title,
    executionStatus,
    verificationStatus,
    ...(verdict ? { verificationReason: verdict.gaps.length > 0 ? verdict.gaps.join('; ') : verdict.feedback } : {}),
    findings: executionStatus === 'completed' ? extractFindings(output) : [],
    deliverables: executionStatus === 'completed' ? extractDeliverables(output) : [],
    evidenceRefs: artifacts.map((a) => a.id),
    sources,
    assumptions: extractAssumptions(output),
    uncertainties: extractUncertainties(output, verificationStatus),
    ...(error ? { error } : {}),
    artifacts: artifacts.map((a) => ({ id: a.id, type: a.type, validationState: a.validationState })),
    ...(args.model ? { model: args.model } : {}),
    consumedByFinalizer: args.consumedByFinalizer ?? false,
    completionReason,
    overallState,
  };
}

export function buildSubtaskResults(
  nodes: TaskNode[],
  verdicts: Map<string, ReviewVerdict | null>,
  artifactsByTask?: (taskId: TaskId) => Array<Pick<SwarmArtifact, 'id' | 'type' | 'validationState' | 'citations'>>,
): SubtaskResult[] {
  return nodes
    .filter((node) => node.contract?.provenance?.createdBy !== 'replanner' || node.status !== 'pending')
    .map((node) => buildSubtaskResult({
      node,
      verdict: verdicts.get(String(node.id)) ?? null,
      artifacts: artifactsByTask?.(node.id) ?? [],
    }));
}

export function aggregateSubtaskResults(results: SubtaskResult[]): SubtaskAggregate {
  const verified = results.filter((r) => r.overallState === 'completed_verified');
  const completed = results.filter((r) => r.executionStatus === 'completed');
  const failed = results.filter((r) => r.executionStatus === 'failed');
  const skipped = results.filter((r) => r.executionStatus === 'skipped' || r.executionStatus === 'blocked');
  const rejected = results.filter((r) => r.verificationStatus === 'rejected' || r.verificationStatus === 'needs_replan');
  const unverified = completed.filter((r) => r.verificationStatus !== 'verified');
  const missingDeliverables = results
    .filter((r) => r.executionStatus !== 'completed')
    .map((r) => `${r.title} (${r.executionStatus})`);

  const verificationRank: Record<string, number> = { verified: 4, provisional: 3, needs_followup: 2, unverified: 1, not_run: 1 };
  const byDeliverable = new Map<string, SubtaskResult>();
  const conflicts: string[] = [];
  for (const result of completed) {
    const key = result.deliverables[0]?.toLowerCase();
    if (!key) continue;
    const prior = byDeliverable.get(key);
    if (prior && prior.taskId !== result.taskId) {
      const priorFindings = new Set(prior.findings.map((f) => f.toLowerCase()));
      const overlap = result.findings.some((f) => priorFindings.has(f.toLowerCase()));
      if (!overlap && (verificationRank[prior.verificationStatus] ?? 0) === (verificationRank[result.verificationStatus] ?? 0)) {
        conflicts.push(`${prior.title} and ${result.title} both produced the same deliverable without matching findings.`);
      }
    } else {
      byDeliverable.set(key, result);
    }
  }

  return {
    total: results.length,
    completed: completed.length,
    failed: failed.length,
    skipped: skipped.length,
    verified: verified.length,
    unverified: unverified.length,
    rejected: rejected.length,
    results,
    verifiedFindings: verified.flatMap((r) => r.findings),
    provisionalFindings: results
      .filter((r) => r.executionStatus === 'completed' && r.verificationStatus !== 'verified')
      .flatMap((r) => r.findings.map((f) => `[provisional] ${f}`)),
    missingDeliverables,
    conflicts,
    failedTasks: failed.map((r) => `${r.title} (failed)`),
    skippedTasks: skipped.map((r) => `${r.title} (${r.executionStatus})`),
    hasUnverified: unverified.length > 0 || rejected.length > 0 || completed.length < results.length,
    allRequiredVerified: results.length > 0
      && results.every((r) => r.executionStatus === 'completed' && r.verificationStatus === 'verified'),
  };
}

/** Human-readable summary persisted next to a graph snapshot. */
export function summarizeSubtaskResults(results: SubtaskResult[]): string {
  return results.map((r) => `${r.title}: execution=${r.executionStatus} verification=${r.verificationStatus}`).join('; ');
}

export function graphNodeStatuses(graph: SerializedGraph | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const node of graph?.nodes ?? []) out[String(node.id)] = `${node.status}/${node.verificationState ?? 'unverified'}`;
  return out;
}
