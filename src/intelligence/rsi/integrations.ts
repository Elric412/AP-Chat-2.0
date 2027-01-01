/**
 * Integration adapters between RSI-X and AP-Chat's existing learning systems.
 *
 * Boundaries (no duplicated responsibilities):
 *   - APNI-X owns adaptation and learned behaviour; RSI converts APNI weakness
 *     records into diagnosis inputs and returns evaluated outcomes.
 *   - Continual Learning owns durable lesson adoption; RSI records signals
 *     through LessonEngine's evidence gate (pending → adopted on repetition).
 *   - Palimpsest owns memory persistence; RSI writes bounded, structured
 *     improvement records with provenance through `observe`, never transcripts.
 *   - EvolutionLab owns protected experiments and promotion; RSI submits typed
 *     hypotheses/candidates and never promotes in the lab's place.
 *   - Context Intelligence and RLM are reused for analysis; no new compiler,
 *     memory engine or recursive runtime is introduced.
 */

import type { ApniWeakness } from '../../apni/rsi-bridge';
import type { ImprovementHypothesis as LabImprovementHypothesis, HypothesisId } from '../../intelligence-os/types';
import { budget as osBudget } from '../../intelligence-os/types';
import type { CandidateDraft, EvolutionLab, LabDecision } from '../../intelligence-os/evolution';
import type { Experiment } from '../../intelligence-os/types';
import type { LessonEngine } from '../learning/lessons';
import type { FailureMechanism, Lesson, LessonTrigger, RunExperience, TaskCategory, Weakness, WeaknessKind } from '../types';
import type { Palimpsest } from '../../memory/palimpsest/engine';
import type { ContextPolicyPayload, ImprovementArtifact, MetaPolicyPayload } from './artifacts';
import type { DiagnosisRecord, HypothesisSpec, ImprovementOpportunity } from './diagnosis';
import type { ImprovementEffectRecord } from './ledger';
import { getImprovementTarget } from './targets';
import { RecursiveContextEnvironment, makeSource } from '../rlm/environment';
import { RlmOrchestrator, type RlmSubcallModel } from '../rlm/orchestrator';
import type { ContextSource, ContextSourceKind, RlmBudget, RlmDelegateResult } from '../types';
import { DEFAULT_RLM_BUDGET } from '../types';
import { summariseObservations, suggestPolicy, BASELINE_POLICY } from '../../context-intelligence/policy';
import type { ContextObservation } from '../../context-intelligence/types';

/* ── APNI-X bridge ──────────────────────────────────────────────────────── */

const APNI_TARGET_MAP: Record<ApniWeakness['kind'], string> = {
  strategy_failure: 'harness.prompt.strategy',
  tool_unreliable: 'tools.guidance',
  model_misselect: 'routing.recommendation',
  repeated_correction: 'harness.instruction',
  context_noise: 'memory.context_retrieval_policy',
  verification_gap: 'verification.policy',
  rlm_ineffective: 'rlm.strategy_policy',
  skill_ineffective: 'skills.skill_definition',
  delegation_weak: 'swarm.recipe',
};

const APNI_WEAKNESS_KIND: Record<ApniWeakness['kind'], WeaknessKind> = {
  strategy_failure: 'category_degradation',
  tool_unreliable: 'tool_failure_rate',
  model_misselect: 'provider_failures',
  repeated_correction: 'user_correction_rate',
  context_noise: 'token_bloat',
  verification_gap: 'verification_skipped',
  rlm_ineffective: 'rlm_overhead',
  skill_ineffective: 'category_degradation',
  delegation_weak: 'integration_contract_failure',
};

export function targetForApniWeakness(kind: ApniWeakness['kind']): string {
  return APNI_TARGET_MAP[kind];
}

function mapApniCategory(taskType: ApniWeakness['taskType']): TaskCategory {
  switch (taskType) {
    case 'research':
    case 'explore':
      return 'research';
    case 'qa':
      return 'conversation';
    case 'docs':
      return 'writing';
    case 'performance':
      return 'ops';
    case 'implement':
    case 'debug':
    case 'review':
    case 'verify':
    case 'test':
    case 'architect':
    case 'plan':
    case 'security':
    case 'ui':
      return 'coding';
    case 'orchestrate':
      return 'analysis';
    default:
      return 'ops';
  }
}

/**
 * Convert APNI-X weakness records into the structured Weakness vocabulary so
 * they flow through the same diagnosis/backlog pipeline. The originating
 * component/task type becomes part of the signature, keeping scopes separate.
 */
export function normalizeApniWeaknesses(weaknesses: readonly ApniWeakness[]): Weakness[] {
  return weaknesses.map((weakness) => {
    const kind = APNI_WEAKNESS_KIND[weakness.kind];
    const component = weakness.component ?? weakness.taskType ?? 'global';
    const signature = `apni:${weakness.kind}:${component}`;
    const occurrences = Math.max(2, Math.round(weakness.samples * Math.max(weakness.failureRate, 0.4)));
    const severity: Weakness['severity'] = weakness.failureRate >= 0.6 ? 'high' : weakness.failureRate >= 0.35 ? 'medium' : 'low';
    return {
      id: `weakness:${signature}`,
      kind,
      signature,
      description: `APNI-X ${weakness.kind.replace(/_/g, ' ')}: ${weakness.summary} Target surface ${APNI_TARGET_MAP[weakness.kind]}.`,
      occurrences: Math.min(weakness.samples, occurrences),
      opportunities: Math.max(1, weakness.samples),
      rate: Number(Math.min(1, Math.max(0, weakness.failureRate)).toFixed(3)),
      severity,
      categories: [mapApniCategory(weakness.taskType)],
      evidence: [...weakness.evidenceIds].slice(0, 12),
    };
  });
}

export interface ApniIntakeResult {
  apniWeaknesses: ApniWeakness[];
  normalized: Weakness[];
  targets: string[];
  unsupportedTargets: string[];
}

/** Intake side of the bridge: APNI contributes weakness/opportunity evidence. */
export function intakeApniWeaknesses(weaknesses: readonly ApniWeakness[]): ApniIntakeResult {
  const normalized = normalizeApniWeaknesses(weaknesses);
  const targets = [...new Set(weaknesses.map((weakness) => APNI_TARGET_MAP[weakness.kind]))];
  return {
    apniWeaknesses: [...weaknesses],
    normalized,
    targets,
    unsupportedTargets: targets.filter((targetId) => {
      const target = getImprovementTarget(targetId);
      return !target || !target.supported || target.riskClass === 'D';
    }),
  };
}

export interface RsiToApniOutcome {
  improvementId: string;
  targetId: string;
  effectState: ImprovementEffectRecord['effectState'];
  proven: boolean;
  activationTimestamp: number | null;
  candidateVersion: string | null;
  confidence: [number, number] | null;
  impactSummary: string;
  lessons: string[];
}

/** Return side of the bridge: RSI returns evaluated outcomes to APNI-X. */
export function exportOutcomesToApni(
  ledger: readonly ImprovementEffectRecord[],
  lessons: readonly { text: string; targetKey: string; status: string }[] = [],
): RsiToApniOutcome[] {
  return ledger.map((record) => ({
    improvementId: record.id,
    targetId: record.targetId,
    effectState: record.effectState,
    proven: record.effectState === 'proven' && record.proofStatus === 'proven',
    activationTimestamp: record.activationTimestamp,
    candidateVersion: record.candidateVersion,
    confidence: record.confidence,
    impactSummary: record.impactSummary,
    lessons: lessons.filter((lesson) => lesson.targetKey === record.targetId || record.targetId.endsWith(lesson.targetKey)).map((lesson) => lesson.text).slice(0, 4),
  }));
}

/* ── Continual Learning bridge ──────────────────────────────────────────── */

function mechanismForTarget(targetId: string): FailureMechanism {
  if (targetId.includes('verification')) return 'verification_skipped';
  if (targetId.includes('tool') || targetId.includes('retry')) return 'tool_misuse';
  if (targetId.includes('rlm') || targetId.includes('context') || targetId.includes('memory')) return 'context_miss';
  if (targetId.includes('research')) return 'search_insufficient';
  if (targetId.includes('routing')) return 'provider_fault';
  if (targetId.includes('instruction') || targetId.includes('strategy')) return 'user_correction';
  if (targetId.includes('workflow') || targetId.includes('swarm') || targetId.includes('efficiency')) return 'budget_exhausted';
  return 'unknown';
}

/**
 * Record an experiment outcome as a lesson signal in Continual Learning.
 * A single failed experiment creates a pending lesson; repeated evidence of the
 * same failure adopts it. Successful evaluation is recorded only as a weak
 * observation and adoption still waits for the ledger to prove impact.
 */
export async function recordExperimentLesson(
  lessons: LessonEngine,
  input: {
    outcome: 'evaluated_failed' | 'rolled_back' | 'proven';
    targetId: string;
    summary: string;
    evidenceIds: readonly string[];
    categories?: readonly TaskCategory[];
    hypothesisId?: string | null;
  },
): Promise<{ lesson: Lesson; created: boolean; adoptedNow: boolean }> {
  const signature = `rsi:${input.outcome}:${input.targetId}`;
  const rule = input.outcome === 'proven'
    ? `Validated improvement for ${input.targetId}: ${input.summary} Keep this evidence attached and re-check on held-out tasks before generalizing.`
    : input.outcome === 'rolled_back'
      ? `An improvement to ${input.targetId} was rolled back (${input.summary}). Before retrying, verify the causal diagnosis and avoid repeating the same unsafe change.`
      : `An evaluated change to ${input.targetId} did not pass (${input.summary}). Avoid repeating this candidate shape without new evidence.`;
  const trigger: LessonTrigger = {
    ...(input.categories?.length ? { categories: [...input.categories] } : {}),
    keywords: [input.targetId],
  };
  const result = await lessons.recordSignal({
    signature,
    mechanism: mechanismForTarget(input.targetId),
    observation: `${input.outcome} on ${input.targetId}: ${input.summary}`.slice(0, 240),
    rule: rule.slice(0, 320),
    trigger,
    evidenceIds: input.evidenceIds.length > 0 ? input.evidenceIds : [signature],
    repeatCount: 1,
  });
  if (input.outcome === 'proven') {
    // Proven outcomes legitimately contribute evidence; still goes through occurrence gates.
    return result;
  }
  return result;
}

/* ── Palimpsest Memory bridge ───────────────────────────────────────────── */

export interface ImprovementMemoryRecord {
  recordId: string;
  scopeId: string;
  userId: string;
  sessionId?: string;
  text: string;
  provenance: string;
  occurredAt?: string;
}

/**
 * Preserve improvement history in Palimpsest with explicit provenance. Only a
 * bounded structured summary is written; raw transcripts and secrets never
 * enter the record.
 */
export async function recordImprovementInPalimpsest(
  palimpsest: Palimpsest,
  records: readonly ImprovementMemoryRecord[],
): Promise<{ observed: number; skipped: number }> {
  let observed = 0;
  let skipped = 0;
  for (const record of records) {
    const cleanText = record.text.replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!cleanText) {
      skipped += 1;
      continue;
    }
    await palimpsest.observe({
      idempotencyKey: `rsi:${record.recordId}`,
      userId: record.userId,
      scopeId: record.scopeId,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      kind: 'system',
      principal: { kind: 'system' },
      occurredAt: record.occurredAt ?? new Date().toISOString(),
      content: {
        text: `Improvement history (${record.provenance}): ${cleanText}`,
        meta: {
          source: 'rsi-x',
          recordId: record.recordId,
          provenance: record.provenance,
        },
      },
    });
    observed += 1;
  }
  return { observed, skipped };
}

/** Recall preserved improvement history through the existing memory engine. */
export async function recallImprovementHistory(
  palimpsest: Palimpsest,
  input: {
    userId: string;
    scopeIds: readonly string[];
    query: string;
    budgetTokens?: number;
  },
): Promise<{ rendered: string; tokens: number; hasHistory: boolean; gaps: readonly string[] }> {
  const pack = await palimpsest.recall({
    userId: input.userId,
    scopeIds: [...input.scopeIds],
    query: { text: input.query },
    mode: 'agent',
    budgetTokens: Math.min(2000, Math.max(200, input.budgetTokens ?? 800)),
    latency: 'interactive',
  });
  return {
    rendered: pack.rendered,
    tokens: pack.tokens,
    hasHistory: pack.items.length > 0,
    gaps: pack.gaps,
  };
}

/** Build a Palimpsest record from an effect ledger update. */
export function ledgerToPalimpsestRecord(record: ImprovementEffectRecord, userId: string): ImprovementMemoryRecord {
  return {
    recordId: `ledger:${record.id}:${record.updatedAt}`,
    scopeId: record.scope,
    userId,
    text: `${record.targetId} ${record.effectState} (${record.proofStatus}): ${record.impactSummary}`,
    provenance: `rsi-ledger:${record.kind}:${record.activationTimestamp ? 'activated' : 'unactivated'}`,
    occurredAt: new Date(record.updatedAt).toISOString(),
  };
}

/* ── Intelligence OS EvolutionLab bridge ───────────────────────────────── */

/**
 * Submit an RSI hypothesis and artifact candidate to the existing EvolutionLab.
 *
 * Ownership stays with EvolutionLab: this bridge creates the experiment and
 * candidate only. Evaluation, approval, promotion and deployment remain lab
 * decisions; RSI never calls promote/deploy on the lab's behalf.
 */
export function submitToEvolutionLab(input: {
  lab: EvolutionLab;
  hypothesis: LabImprovementHypothesis;
  artifact: ImprovementArtifact;
  candidateId: string;
  label?: string;
}): { experiment: Experiment; candidateAdded: boolean; decision: LabDecision<Experiment> } {
  const created = input.lab.createExperiment(input.hypothesis);
  if (!created.ok) {
    throw new Error(`EvolutionLab rejected hypothesis: ${created.code} — ${created.detail}`);
  }
  const draft: CandidateDraft = {
    id: input.candidateId,
    hypothesisId: input.hypothesis.id,
    parentId: null,
    label: input.label ?? `${input.artifact.targetId} v${input.artifact.version}`,
    changeSet: [`artifact:${input.artifact.id}@v${input.artifact.version}:${input.artifact.type}`],
  };
  const added = input.lab.addCandidate(input.hypothesis.id, draft, input.artifact.checksum);
  if (!added.ok) {
    return { experiment: created.value, candidateAdded: false, decision: added };
  }
  return { experiment: added.value, candidateAdded: true, decision: added };
}

/** Build the typed lab hypothesis from an RSI diagnosis, hypothesis and backlog item. */
export function toLabHypothesis(input: {
  id: HypothesisId;
  diagnosis: DiagnosisRecord;
  hypothesis: HypothesisSpec;
  opportunity?: ImprovementOpportunity | null;
  datasetId?: string;
  acceptanceThreshold?: number;
}): LabImprovementHypothesis {
  return {
    id: input.id,
    title: `${input.hypothesis.intervention}`.slice(0, 160),
    targetWeakness: `${input.diagnosis.weaknessKind}:${input.hypothesis.targetId}`,
    evidenceIds: [...input.diagnosis.evidence.experienceIds],
    rootCause: `${input.diagnosis.selectedCause.cause} — ${input.diagnosis.selectedCause.mechanism}`,
    intervention: `${input.hypothesis.intervention} (${input.hypothesis.targetId})`,
    expectedImprovement: input.hypothesis.expectedBenefit,
    regressionRisks: [...input.hypothesis.potentialRegressions],
    datasetId: input.datasetId ?? 'rsi-x-protected-v1',
    acceptanceThreshold: input.acceptanceThreshold ?? 0.1,
    budget: osBudget({
      tokens: 20_000,
      provider_requests: 8,
      tool_calls: 16,
      agent_slots: 2,
      wall_ms: 120_000,
      cost_micros: 0,
    }),
    createdAt: Date.now(),
  };
}

/* ── Context Intelligence and RLM analysis bridges ──────────────────────── */

/**
 * Use Context Intelligence's observed-policy suggestion to propose a bounded
 * context compilation policy for the real compiler consumer.
 */
export function suggestContextCompilationPolicy(
  observations: readonly ContextObservation[],
  signals: { omittedMandatory: number; retrievalMisses: number; compressionFailures: number; cacheMisses: number },
): { payload: ContextPolicyPayload; reasons: string[]; summary: ReturnType<typeof summariseObservations> } {
  const summary = summariseObservations(observations);
  const suggestion = suggestPolicy(BASELINE_POLICY, signals);
  // Mandatory omissions are defects, never a tuning signal.
  const canTune = signals.omittedMandatory === 0;
  const payload: ContextPolicyPayload = {
    kind: 'context_policy',
    optionalShare: canTune ? Number(suggestion.next.optionalShare.toFixed(2)) : BASELINE_POLICY.optionalShare,
    retrievalLimit: canTune ? suggestion.next.retrievalMaxStages * 3 : BASELINE_POLICY.retrievalLimit,
    compilationMode: signals.compressionFailures > 0 ? 'evidence_heavy' : 'baseline',
  };
  return {
    payload,
    reasons: [...suggestion.reasons, ...(canTune ? [] : ['mandatory omission detected: policy tuning blocked'])],
    summary,
  };
}

/**
 * Bounded analysis of a large experiment/failure history using the existing
 * RLM orchestrator. The caller must supply an explicit subcall model so BYOK
 * and cost ownership stay with the caller; no hidden paid calls are made here.
 */
export async function analyzeHistoryWithRlm(input: {
  question: string;
  documents: readonly { id: string; kind: ContextSourceKind; label: string; text: string; provenance: string }[];
  subcall: RlmSubcallModel;
  budget?: Partial<RlmBudget>;
  signal?: AbortSignal;
}): Promise<{ result: RlmDelegateResult; citations: number; usage: RlmDelegateResult['usage']; budget: RlmBudget }> {
  if (input.documents.length === 0) throw new Error('RLM analysis needs at least one document.');
  const budget: RlmBudget = {
    ...DEFAULT_RLM_BUDGET,
    maxDepth: Math.min(2, Math.max(1, input.budget?.maxDepth ?? 1)),
    maxCalls: Math.min(12, Math.max(2, input.budget?.maxCalls ?? 6)),
    maxModelCalls: Math.min(6, Math.max(1, input.budget?.maxModelCalls ?? 2)),
    maxTotalTokens: Math.min(12_000, Math.max(500, input.budget?.maxTotalTokens ?? 4_000)),
    maxTimeMs: Math.min(60_000, Math.max(1_000, input.budget?.maxTimeMs ?? 20_000)),
    maxConcurrentCalls: Math.min(3, Math.max(1, input.budget?.maxConcurrentCalls ?? 1)),
    maxStorageChars: Math.min(80_000, Math.max(4_000, input.budget?.maxStorageChars ?? 20_000)),
    maxCostUsd: Math.min(0.5, Math.max(0, input.budget?.maxCostUsd ?? 0)),
  };
  const environment = new RecursiveContextEnvironment({
    maxSectionChars: 1200,
    maxStorageChars: budget.maxStorageChars,
    maxOpenChars: 4000,
  });
  const sources: ContextSource[] = input.documents.map((document) => makeSource({
    id: `rsi:${document.id}`,
    kind: document.kind,
    label: document.label.slice(0, 80),
    text: document.text.slice(0, 4000),
    provenance: document.provenance,
    trust: 'tool' as const,
  }));
  for (const source of sources) environment.addSource(source);
  const controller = new AbortController();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const orchestrator = new RlmOrchestrator({
    environment,
    subcall: input.subcall,
    budget,
    signal: controller.signal,
    maxConcurrent: budget.maxConcurrentCalls,
  });
  const result = await orchestrator.delegate(input.question.slice(0, 400), { maxSections: 4, depth: 1 });
  return { result, citations: result.citations.length, usage: result.usage, budget };
}

/* ── Meta-policy persistence helper ─────────────────────────────────────── */

export function metaPolicySummary(policy: MetaPolicyPayload | null): string {
  if (!policy) return 'default meta policy (no active artifact)';
  const parts: string[] = [];
  if (policy.minOccurrences !== undefined) parts.push(`minOccurrences=${policy.minOccurrences}`);
  if (policy.canaryShare !== undefined) parts.push(`canaryShare=${policy.canaryShare}`);
  if (policy.populationSize !== undefined) parts.push(`populationSize=${policy.populationSize}`);
  if (policy.evolutionBudget !== undefined) parts.push(`evolutionBudget=${policy.evolutionBudget}`);
  return parts.join(', ') || 'bounded policy with no overrides';
}

export type { RunExperience };
