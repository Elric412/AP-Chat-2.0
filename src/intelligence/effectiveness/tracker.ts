/**
 * Per-run effectiveness tracker.
 *
 * `prepare()` builds the planned records; `finalize()` compares what the run
 * actually did against the planned behavior, attaches the task-aware outcome,
 * advances only records with an observed behavioral difference, and asks the
 * ledger to re-evaluate matched impact. Every store operation is fail-open:
 * measurement must never fail the user's run.
 */

import {
  advanceIntervention,
  createInterventionRecord,
  stateOrder,
  statePathTo,
  type IndependentVerificationRecord,
  type InterventionPatch,
  type InterventionRecord,
  type InterventionState,
  type OutcomeQualityAssessment,
  type QualityChannelKind,
  type ResourceConsumption,
  type UserFeedbackRecord,
} from './types';
import type { EffectivenessLedger } from './ledger';
import {
  countOrderedSubsequence,
  planRunInterventions,
  type EffectivenessPlanRecord,
  type EffectivenessRunContext,
} from './plan';

export interface ObservedRunFacts {
  /** Tool names in invocation order. */
  readonly toolSequence: readonly string[];
  readonly recallOccurred: boolean;
  readonly rlmUsed?: boolean;
  readonly rlmStrategy?: string;
  readonly rlmCalls?: number;
  readonly rlmModelCalls?: number;
  readonly rlmToolCalls?: number;
  readonly rlmDepth?: number;
  readonly planSteps?: readonly string[];
  /** Steps for recognized procedures, keyed by procedure id. */
  readonly procedureSteps?: Readonly<Record<string, readonly string[]>>;
  /** Artifact ids the runtime or executor actually consumed. */
  readonly consumedArtifacts?: readonly string[];
  readonly at?: number;
}

export interface RunOutcomeEvidence {
  readonly outcomeQuality: OutcomeQualityAssessment;
  readonly independentVerification: IndependentVerificationRecord;
  readonly userFeedback?: UserFeedbackRecord;
  readonly resourceConsumption?: ResourceConsumption | null;
}

export interface EffectivenessFinalizeReport {
  readonly planned: number;
  readonly applied: number;
  readonly behaviorChanged: number;
  readonly outcomeObserved: number;
  readonly impacts: { readonly proven: number; readonly inconclusive: number; readonly regressed: number };
  readonly persisted: boolean;
}

/** Advance a record to `target`, stepping through every intermediate state. */
function advanceTo(
  record: InterventionRecord,
  target: InterventionState,
  note: string,
  at: number,
  patch: InterventionPatch = {},
): InterventionRecord {
  if (stateOrder(record.state) >= stateOrder(target)) {
    return Object.freeze({ ...record, ...patch, updatedAt: at });
  }
  const path = statePathTo(target);
  const start = path.indexOf(record.state);
  let current = record;
  for (let index = Math.max(0, start + 1); index < path.length; index += 1) {
    const state = path[index];
    current = advanceIntervention(
      current,
      state,
      index === path.length - 1 ? note : `step toward ${target.toLowerCase()}`,
      at,
      index === path.length - 1 ? patch : {},
    );
  }
  return current;
}

function appliedState(record: InterventionRecord): boolean {
  return record.state === 'APPLIED' || stateOrder(record.state) >= stateOrder('BEHAVIOR_CHANGED');
}

function describeBehaviorChange(
  record: InterventionRecord,
  plan: EffectivenessPlanRecord,
  context: EffectivenessRunContext,
  facts: ObservedRunFacts,
): { note: string; patch: InterventionPatch } | null {
  if (!plan.behaviorObservable) return null;
  const apni = context.apni ?? null;
  const sequence = facts.toolSequence;
  const at = facts.at ?? Date.now();

  switch (record.lever) {
    case 'tool_withholding': {
      if (!apni || apni.withheldTools.length === 0 || sequence.length === 0) return null;
      return {
        note: `agent executed under a narrowed tool set; withheld: ${apni.withheldTools.join(', ')}`,
        patch: {
          behavioralDifference: `authorized tool set narrowed by removing ${apni.withheldTools.join(', ')}; the run invoked ${sequence.length} tool(s) under the narrowed set`,
          attributionConfidence: 0.5,
        },
      };
    }
    case 'tool_ordering': {
      if (!apni || apni.recommendedTools.length === 0 || sequence.length === 0) return null;
      const invokedRecommended = sequence.filter((tool) => apni.recommendedTools.includes(tool));
      if (invokedRecommended.length === 0) return null;
      const expectedOrder = apni.recommendedTools.filter((tool) => invokedRecommended.includes(tool));
      const first = invokedRecommended[0];
      const position = sequence.indexOf(first);
      const ordered = invokedRecommended.every((tool, index) => index === 0 || sequence.indexOf(tool) > sequence.indexOf(invokedRecommended[index - 1]));
      return {
        note: `invoked recommended tool ${first} at position ${position}`,
        patch: {
          behavioralDifference: `recommended order ${expectedOrder.join(' > ')}; first recommended tool ${first} invoked at position ${position}${ordered ? ' in the recommended relative order' : ''}`,
          attributionConfidence: ordered ? 0.55 : 0.4,
        },
      };
    }
    case 'memory_budget': {
      if (!apni || !facts.recallOccurred) return null;
      if (apni.memoryBudgetChars === null || apni.baselineMemoryBudgetChars === null) return null;
      if (apni.memoryBudgetChars >= apni.baselineMemoryBudgetChars) return null;
      return {
        note: `memory recall ran under narrowed budget ${apni.memoryBudgetChars} chars`,
        patch: {
          behavioralDifference: `memory recall budget narrowed from ${apni.baselineMemoryBudgetChars} to ${apni.memoryBudgetChars} chars and recall executed`,
          attributionConfidence: 0.5,
        },
      };
    }
    case 'context_retrieval': {
      if (!facts.recallOccurred || !apni?.contextNote) return null;
      return {
        note: 'context retrieval ran with the learned retrieval policy',
        patch: {
          behavioralDifference: `memory recall used the learned retrieval policy: ${apni.contextNote}`,
          attributionConfidence: 0.45,
        },
      };
    }
    case 'planning': {
      const steps = facts.planSteps ?? [];
      if (steps.length === 0) return null;
      return {
        note: `working-memory plan seeded with ${steps.length} step(s)`,
        patch: {
          behavioralDifference: `runtime seeded and reported a ${steps.length}-step working-memory plan: ${steps.join(' > ')}`,
          attributionConfidence: 0.5,
        },
      };
    }
    case 'verification': {
      const applied = record.appliedBehavior ?? plan.detail;
      return {
        note: 'contract verification policy raised and consumed by the runner',
        patch: {
          behavioralDifference: `verification policy applied to this run: ${applied}`,
          attributionConfidence: 0.45,
        },
      };
    }
    case 'delegation': {
      if (!apni?.delegation) return null;
      return {
        note: `delegation policy applied: ${apni.delegation.recommendation}`,
        patch: {
          behavioralDifference: `delegation recommendation ${apni.delegation.recommendation} was composed into the effective contract for this run`,
          attributionConfidence: 0.45,
        },
      };
    }
    case 'rlm_strategy':
    case 'rlm_activation': {
      const used = facts.rlmUsed === true || (facts.rlmToolCalls ?? 0) > 0;
      if (!used) return null;
      return {
        note: 'RLM orchestrator consumed the strategy for this run',
        patch: {
          behavioralDifference: `recursive exploration ran with strategy ${facts.rlmStrategy ?? context.rlm?.strategy ?? 'targeted_inspection'}: ${facts.rlmToolCalls ?? facts.rlmCalls ?? 0} tool call(s), depth ${facts.rlmDepth ?? 0}`,
          attributionConfidence: 0.5,
        },
      };
    }
    case 'procedure': {
      const procedureId = record.policyArtifactId;
      if (!procedureId) return null;
      const steps = facts.procedureSteps?.[procedureId];
      if (!steps || steps.length === 0) return null;
      const matched = countOrderedSubsequence(sequence, steps);
      const required = Math.min(steps.length, 2);
      if (matched < required) return null;
      return {
        note: `procedure steps observed: ${matched}/${steps.length}`,
        patch: {
          appliedBehavior: `procedure ${procedureId} executed: ${matched}/${steps.length} steps observed`,
          behavioralDifference: `observed tool sequence followed ${matched}/${steps.length} procedure steps in order: ${steps.slice(0, matched).join(' > ')}`,
          attributionConfidence: 0.55,
        },
      };
    }
    case 'research_strategy':
    case 'swarm_recipe': {
      const artifactId = record.policyArtifactId;
      if (!artifactId) return null;
      const consumed = facts.consumedArtifacts ?? [];
      if (!consumed.includes(artifactId)) return null;
      return {
        note: `executor consumed artifact ${artifactId}`,
        patch: {
          behavioralDifference: `executor consumed active artifact ${artifactId} for this run`,
          attributionConfidence: 0.45,
        },
      };
    }
    default:
      return null;
  }
}

export class RunEffectivenessTracker {
  private readonly planned: EffectivenessPlanRecord[];
  private readonly runKey: string;
  private readonly at: number;

  private readonly context: EffectivenessRunContext;

  constructor(
    private readonly ledger: EffectivenessLedger | null,
    context: EffectivenessRunContext,
    options: { readonly runKey?: string; readonly at?: number } = {},
  ) {
    const scope = context.scope ?? ledger?.scope ?? 'default';
    this.context = { ...context, scope };
    this.runKey = options.runKey ?? context.runId ?? context.logicalRunId ?? `run_${Math.round(options.at ?? Date.now()).toString(36)}`;
    this.at = options.at ?? Date.now();
    this.planned = planRunInterventions(this.context, this.runKey).map((entry) => ({
      ...entry,
      record: { ...entry.record, runId: entry.record.runId ?? context.runId ?? null, at: this.at },
    }));
  }

  get plannedCount(): number {
    return this.planned.length;
  }

  /** Persist planned exposure/applied records. Fail-open. */
  async persistPlanned(): Promise<boolean> {
    if (!this.ledger) return false;
    try {
      for (const entry of this.planned) {
        await this.ledger.record(entry.record);
      }
      return true;
    } catch (error) {
      console.warn('[intelligence] effectiveness plan persist failed', error);
      return false;
    }
  }

  private plannedRecords(): InterventionRecord[] {
    return this.planned.map((entry) => createInterventionRecord(entry.record));
  }

  private buildRlmRecord(facts: ObservedRunFacts, at: number): InterventionRecord | null {
    const snapshot = this.context.rlm ?? null;
    const used = facts.rlmUsed === true || (facts.rlmToolCalls ?? 0) > 0;
    const decisionMode = snapshot?.decisionMode ?? (used ? 'recommended' : 'off');
    if (!snapshot && !used) return null;
    if (decisionMode === 'off' && !used) return null;
    const strategy = facts.rlmStrategy ?? snapshot?.strategy ?? 'targeted_inspection';
    const base = {
      scope: this.context.scope ?? 'default',
      idempotencyKey: `${this.runKey}:rlm:activation`,
      interventionId: `rlm:activation:${decisionMode}:${strategy}`,
      comparisonKey: `rlm:activation:${this.context.surface}:${this.context.taskCategory ?? 'conversation'}`,
      source: 'rlm' as const,
      lever: 'rlm_activation' as const,
      policyArtifactId: snapshot?.policyId ?? null,
      policyVersion: null,
      decisionProvenance: {
        policyId: snapshot?.policyId ?? 'rlm/policy.ts',
        policyFingerprint: null,
        version: null,
        why: snapshot?.note ?? 'RLM activation policy evaluated for this run',
        evidenceIds: [`rlm:${decisionMode}:${strategy}`],
      },
      evidenceClass: this.context.evidenceClass ?? ('runtime' as const),
      surface: this.context.surface,
      surfaceIdentity: this.context.surfaceIdentity ?? null,
      taskCategory: this.context.taskCategory ?? ('conversation' as const),
      complexity: this.context.complexity ?? 'medium',
      runId: this.context.runId ?? null,
      logicalRunId: this.context.logicalRunId ?? null,
      at,
    };
    if (used) {
      return createInterventionRecord({
        ...base,
        idempotencyKey: `${this.runKey}:rlm:activation`,
        state: 'BEHAVIOR_CHANGED',
        arm: 'treated',
        baselineBehavior: 'direct execution (no recursive context exploration)',
        appliedBehavior: `RLM strategy ${strategy} via RlmOrchestrator`,
        runtimeConsumer: 'src/intelligence/runtime.ts: RlmOrchestrator',
        behavioralDifference: `recursive exploration executed ${facts.rlmToolCalls ?? facts.rlmCalls ?? 0} tool call(s), ${facts.rlmModelCalls ?? 0} model call(s), depth ${facts.rlmDepth ?? 0}`,
        attributionConfidence: 0.5,
        note: `RLM was consumed with strategy ${strategy}`,
      });
    }
    return createInterventionRecord({
      ...base,
      state: 'ELIGIBLE',
      arm: 'control',
      baselineBehavior: 'direct execution (no recursive context exploration)',
      appliedBehavior: null,
      runtimeConsumer: 'src/intelligence/runtime.ts: RlmOrchestrator',
      attributionConfidence: 0.1,
      note: 'RLM was available but the run used direct execution',
    });
  }

  /**
   * Observe behavior, attach outcomes, and persist. Returns the local summary
   * even when persistence is unavailable.
   */
  async finalize(facts: ObservedRunFacts, outcome: RunOutcomeEvidence): Promise<EffectivenessFinalizeReport> {
    const at = facts.at ?? outcome.outcomeQuality.resource.latencyMs > 0 ? (facts.at ?? Date.now()) : Date.now();
    const quality = outcome.outcomeQuality;
    const resource = outcome.resourceConsumption ?? quality.resource;
    const feedback: UserFeedbackRecord = outcome.userFeedback ?? {
      accepted: null,
      corrected: false,
      rating: null,
      note: null,
    };

    const records: InterventionRecord[] = [];
    for (let index = 0; index < this.planned.length; index += 1) {
      const plan = this.planned[index];
      let record = createInterventionRecord(plan.record);
      const change = describeBehaviorChange(record, plan, this.context, { ...facts, at });
      if (change && appliedState(record)) {
        record = advanceTo(record, 'BEHAVIOR_CHANGED', change.note, at, change.patch);
      } else if (change && record.lever === 'procedure' && record.state === 'ELIGIBLE') {
        record = advanceTo(record, 'BEHAVIOR_CHANGED', change.note, at, { ...change.patch, arm: 'treated' });
      }
      record = this.attachOutcome(record, quality, outcome, resource, feedback, at);
      records.push(record);
    }

    const rlmRecordBase = this.buildRlmRecord(facts, at);
    if (rlmRecordBase) {
      records.push(this.attachOutcome(rlmRecordBase, quality, outcome, resource, feedback, at));
    }

    let persisted = false;
    let evaluated: InterventionRecord[] = [];
    if (this.ledger) {
      try {
        for (const record of records) {
          await this.ledger.record(record);
        }
        persisted = true;
        evaluated = await this.ledger.evaluateImpacts({ now: at });
      } catch (error) {
        console.warn('[intelligence] effectiveness finalize failed', error);
      }
    }

    const behaviorChanged = records.filter((record) => stateOrder(record.state) >= stateOrder('BEHAVIOR_CHANGED')).length;
    const applied = records.filter((record) => stateOrder(record.state) >= stateOrder('APPLIED')).length;
    const outcomeObserved = records.filter((record) => record.outcomeQuality !== null).length;
    return {
      planned: records.length,
      applied,
      behaviorChanged,
      outcomeObserved,
      impacts: {
        proven: evaluated.filter((record) => record.state === 'PROVEN').length,
        inconclusive: evaluated.filter((record) => record.state === 'INCONCLUSIVE').length,
        regressed: evaluated.filter((record) => record.state === 'REGRESSED').length,
      },
      persisted,
    };
  }

  private attachOutcome(
    record: InterventionRecord,
    quality: OutcomeQualityAssessment,
    outcome: RunOutcomeEvidence,
    resource: ResourceConsumption,
    feedback: UserFeedbackRecord,
    at: number,
  ): InterventionRecord {
    const patch: InterventionPatch = {
      outcomeQuality: quality,
      resourceConsumption: resource,
      independentVerification: outcome.independentVerification,
      userFeedback: feedback,
    };
    if (stateOrder(record.state) >= stateOrder('BEHAVIOR_CHANGED') && stateOrder(record.state) < stateOrder('OUTCOME_OBSERVED')) {
      return advanceTo(record, 'OUTCOME_OBSERVED', 'terminal execution outcome observed', at, patch);
    }
    return Object.freeze({ ...record, ...patch, updatedAt: at });
  }
}

/**
 * Weakest-basis helper for tests and callers that want to state which evidence
 * channel supported a run. Never returns a blended score.
 */
export function strongestChannelBasis(quality: OutcomeQualityAssessment): QualityChannelKind | 'none' {
  const order: readonly QualityChannelKind[] = ['deterministic_check', 'independent_verifier', 'user_acceptance', 'model_judge'];
  for (const kind of order) {
    const channel = quality.channels.find((candidate) => candidate.kind === kind);
    if (channel && (channel.status === 'passed' || channel.status === 'failed')) return kind;
  }
  return 'none';
}
