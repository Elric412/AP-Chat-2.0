/**
 * Execution-to-effectivenes adapter.
 *
 * Maps the resolved execution contract onto the shared effectiveness context
 * and supplies the fail-open finalizer used by surfaces that do not own an
 * IntelligenceRuntime (research, swarm, jobs, missions). The contract stays
 * the authority; this module only describes what it decided.
 */

import type { ResolvedExecutionContract, ExecutionSurface } from './contract';
import type { IntelligenceStore, TaskCategory } from '../intelligence/types';
import type { ApniEffectivenessSnapshot, EffectivenessRunContext } from '../intelligence/effectiveness/plan';
import type {
  EvidenceClass,
  IndependentVerificationRecord,
  UserFeedbackRecord,
} from '../intelligence/effectiveness/types';
import { EffectivenessLedger } from '../intelligence/effectiveness/ledger';
import {
  RunEffectivenessTracker,
  type EffectivenessFinalizeReport,
  type ObservedRunFacts,
} from '../intelligence/effectiveness/tracker';
import { buildRunOutcomeEvidence } from '../intelligence/effectiveness/evidence';
import type { QualityCheckInput } from '../intelligence/effectiveness/quality';
import { planScaffoldSteps } from '../intelligence/effectiveness/plans';

/** Concrete working-memory plan scaffold for a selected APNI planning strategy. */
export function planScaffoldFor(strategy: string | null | undefined): string | null {
  const steps = planScaffoldSteps(strategy);
  return steps ? steps.map((step, index) => `${index + 1}. ${step}`).join('\n') : null;
}

export function apniSnapshotFromContract(contract: ResolvedExecutionContract): ApniEffectivenessSnapshot {
  const apni = contract.apni;
  return {
    mode: apni.mode,
    policyId: apni.policyId,
    policyFingerprint: apni.policyFingerprint,
    adaptations: apni.adaptations.map((entry) => ({ lever: entry.lever, decision: entry.decision, detail: entry.detail })),
    baselineMemoryBudgetChars: apni.baselineMemoryBudgetChars,
    memoryBudgetChars: apni.memoryBudgetChars,
    withheldTools: [...apni.withheldTools],
    recommendedTools: [...apni.recommendedTools],
    recommendedSkills: [...apni.recommendedSkills],
    recommendedModelId: apni.model.recommendedModelId,
    rlm: apni.rlm
      ? { mode: apni.rlm.mode, strategy: apni.rlm.strategy, thresholdOffset: apni.rlm.thresholdOffset }
      : null,
    planStrategy: apni.planStrategy,
    verification: apni.verificationAdaptation
      ? {
        intensity: apni.verificationAdaptation.intensity,
        preferredMethod: apni.verificationAdaptation.preferredMethod,
        requireIndependentReview: apni.verificationAdaptation.requireIndependentReview,
      }
      : null,
    delegation: apni.delegation?.applied ? { recommendation: apni.delegation.recommendation } : null,
    contextNote: apni.contextAdvice?.learned ? apni.contextAdvice.note : null,
  };
}

export interface ContractEffectivenessMeta {
  readonly surfaceIdentity?: string | null;
  readonly taskCategory?: TaskCategory;
  readonly evidenceClass?: EvidenceClass;
}

export function effectivenessContextFromContract(
  contract: ResolvedExecutionContract | null | undefined,
  meta: ContractEffectivenessMeta = {},
): EffectivenessRunContext | null {
  if (!contract) return null;
  return {
    runId: contract.identity.runId ?? null,
    logicalRunId: contract.identity.correlationId ?? contract.cancellation.groupId ?? null,
    surface: contract.surface,
    surfaceIdentity: meta.surfaceIdentity ?? contract.apni.surfaceIdentity ?? contract.identity.surface ?? null,
    ...(meta.taskCategory ? { taskCategory: meta.taskCategory } : {}),
    ...(contract.apni.complexity ? { complexity: contract.apni.complexity } : {}),
    evidenceClass: meta.evidenceClass ?? 'runtime',
    apni: apniSnapshotFromContract(contract),
  };
}

export interface ContractEffectivenessFinalizeInput {
  readonly store: IntelligenceStore;
  readonly scope: string;
  readonly contract?: ResolvedExecutionContract | null;
  readonly surface: ExecutionSurface;
  readonly surfaceIdentity?: string | null;
  readonly runId?: string | null;
  readonly logicalRunId?: string | null;
  readonly category: TaskCategory;
  readonly outcome: 'verified' | 'completed' | 'failed' | 'aborted' | 'interrupted' | 'partial' | 'unknown';
  readonly verificationPassed: boolean | null;
  readonly toolSequence: readonly string[];
  readonly toolFailures?: number;
  readonly toolAttempts?: readonly number[];
  readonly elapsedMs: number;
  readonly tokens: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
  readonly costUsd?: number;
  readonly recursiveOps?: number;
  readonly rlmUsed?: boolean;
  readonly rlmStrategy?: string | null;
  readonly planSteps?: readonly string[];
  readonly consumedArtifacts?: readonly string[];
  readonly checks?: readonly QualityCheckInput[];
  readonly independentVerification?: IndependentVerificationRecord;
  readonly userFeedback?: UserFeedbackRecord;
  readonly claimCoverage?: number | null;
  readonly citationVerified?: boolean | null;
  readonly contradictionsResolved?: boolean | null;
  readonly delegationOverheadMs?: number | null;
  readonly requirementsSatisfied?: boolean | null;
  readonly now?: () => number;
}

/**
 * Record the intervention plan and its observed outcome for a surface without
 * an IntelligenceRuntime. Fail-open: measurement never breaks the executor.
 */
export async function finalizeContractEffectiveness(
  input: ContractEffectivenessFinalizeInput,
): Promise<EffectivenessFinalizeReport | null> {
  try {
    const now = input.now ?? (() => Date.now());
    const contract = input.contract ?? null;
    const base = effectivenessContextFromContract(contract, {
      taskCategory: input.category,
      surfaceIdentity: input.surfaceIdentity ?? null,
    });
    const context: EffectivenessRunContext = {
      ...(base ?? {}),
      scope: input.scope,
      runId: input.runId ?? base?.runId ?? null,
      logicalRunId: input.logicalRunId ?? base?.logicalRunId ?? null,
      surface: contract?.surface ?? input.surface,
      surfaceIdentity: input.surfaceIdentity ?? base?.surfaceIdentity ?? null,
      taskCategory: input.category,
      evidenceClass: base?.evidenceClass ?? 'runtime',
      ...(input.rlmUsed !== undefined || input.rlmStrategy
        ? {
          rlm: {
            decisionMode: input.rlmUsed ? 'recommended' : 'available',
            strategy: input.rlmStrategy ?? 'targeted_inspection',
            policyId: 'rlm/policy.ts',
            note: input.rlmUsed ? 'executor reported recursive exploration use' : 'RLM was not reported as used',
          },
        }
        : {}),
    };
    const ledger = new EffectivenessLedger(input.store, input.scope, now);
    const at = now();
    const tracker = new RunEffectivenessTracker(ledger, context, {
      runKey: input.runId ?? input.logicalRunId ?? undefined,
      at,
    });
    await tracker.persistPlanned();
    const evidence = buildRunOutcomeEvidence({
      category: input.category,
      outcome: input.outcome,
      verificationPassed: input.verificationPassed,
      toolSequence: input.toolSequence,
      ...(input.toolFailures !== undefined ? { toolFailures: input.toolFailures } : {}),
      ...(input.toolAttempts !== undefined ? { toolAttempts: input.toolAttempts } : {}),
      elapsedMs: input.elapsedMs,
      tokens: input.tokens,
      ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
      ...(input.recursiveOps !== undefined ? { recursiveOps: input.recursiveOps } : {}),
      ...(input.checks !== undefined ? { checks: input.checks } : {}),
      ...(input.independentVerification !== undefined ? { independentVerification: input.independentVerification } : {}),
      ...(input.userFeedback !== undefined ? { userFeedback: input.userFeedback } : {}),
      ...(input.claimCoverage !== undefined ? { claimCoverage: input.claimCoverage } : {}),
      ...(input.citationVerified !== undefined ? { citationVerified: input.citationVerified } : {}),
      ...(input.contradictionsResolved !== undefined ? { contradictionsResolved: input.contradictionsResolved } : {}),
      ...(input.delegationOverheadMs !== undefined ? { delegationOverheadMs: input.delegationOverheadMs } : {}),
      ...(input.requirementsSatisfied !== undefined ? { requirementsSatisfied: input.requirementsSatisfied } : {}),
    });
    const facts: ObservedRunFacts = {
      toolSequence: input.toolSequence,
      recallOccurred: false,
      rlmUsed: input.rlmUsed === true,
      ...(input.rlmStrategy ? { rlmStrategy: input.rlmStrategy } : {}),
      planSteps: [...(input.planSteps ?? [])],
      consumedArtifacts: [...(input.consumedArtifacts ?? [])],
      at,
    };
    return await tracker.finalize(facts, evidence);
  } catch (error) {
    console.warn('[execution] effectiveness finalization failed', error);
    return null;
  }
}
