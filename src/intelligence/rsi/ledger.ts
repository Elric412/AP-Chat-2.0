/**
 * Improvement Effect Ledger.
 *
 * One durable record per improvement, from hypothesis to proven (or rolled
 * back). Activation is recorded, never equated with proven impact: "proven"
 * requires attributed post-activation executions, sufficient paired samples, a
 * statistically positive lift and no guardrail/regression flags.
 */

import { uuidv7 } from '../../lib/uuid';
import type {
  ExperimentRecord,
  HarnessKnob,
  IntelligenceStore,
  RunExperience,
  TaskCategory,
} from '../types';
import { isCleanCompletion, isVerifiedSuccess } from '../outcome';
import { differenceInterval } from './statistics';
import { targetIdForKnob, requireImprovementTarget } from './targets';
import type { ImprovementArtifact, ActivationRecord, ArtifactStatus } from './artifacts';

export type EffectState =
  | 'proposed'
  | 'evaluated'
  | 'accepted'
  | 'approved'
  | 'staged'
  | 'activated'
  | 'consumed'
  | 'observed'
  | 'proven'
  | 'inconclusive'
  | 'rejected'
  | 'rolled_back';

export type EffectProofStatus = 'not_yet_proven' | 'proven' | 'inconclusive' | 'regressed';

export interface EffectMetrics {
  runs: number;
  cleanCompletionRate: number;
  verifiedRate: number;
  failureRate: number;
  verificationSkipRate: number;
  repeatCallRate: number;
  medianDurationMs: number;
  medianTokens: number;
  medianToolCalls: number;
  rlmUseRate: number;
  citationRate: number;
}

export interface EffectRollbackEvent {
  at: number;
  reason: string;
  rolledBackBy: string | null;
  artifactId: string | null;
}

export interface ImprovementEffectRecord {
  id: string;
  scope: string;
  candidateId: string | null;
  hypothesisId: string | null;
  artifactId: string | null;
  skillName: string | null;
  kind: 'harness_candidate' | 'artifact';
  targetId: string;
  knobs: HarnessKnob[];
  baselineVersion: string;
  candidateVersion: string | null;
  activatedVersion: number | null;
  activationTimestamp: number | null;
  activeConsumers: string[];
  executionIds: string[];
  evaluationId: string | null;
  evaluationDataset: string;
  evaluationResults: Record<string, number>;
  preMetrics: EffectMetrics | null;
  postMetrics: EffectMetrics | null;
  sampleSize: number;
  preSampleSize: number;
  confidence: [number, number] | null;
  effectEstimate: number | null;
  regressionIndicators: string[];
  rollbackHistory: EffectRollbackEvent[];
  effectState: EffectState;
  proofStatus: EffectProofStatus;
  impactSummary: string;
  categories: TaskCategory[];
  createdAt: number;
  updatedAt: number;
}

const TERMINAL: ReadonlySet<EffectState> = new Set(['rejected', 'rolled_back']);

const TRANSITIONS: Record<EffectState, readonly EffectState[]> = {
  proposed: ['evaluated', 'accepted', 'approved', 'staged', 'rejected', 'rolled_back'],
  evaluated: ['accepted', 'approved', 'staged', 'rejected', 'evaluated', 'rolled_back'],
  accepted: ['approved', 'staged', 'rejected', 'rolled_back'],
  approved: ['staged', 'activated', 'rejected', 'rolled_back'],
  staged: ['activated', 'rejected', 'staged', 'rolled_back'],
  activated: ['consumed', 'rolled_back'],
  consumed: ['observed', 'rolled_back'],
  observed: ['proven', 'inconclusive', 'observed', 'rolled_back'],
  inconclusive: ['observed', 'proven', 'rolled_back'],
  proven: ['rolled_back', 'observed'],
  rejected: [],
  rolled_back: [],
};

function canTransition(from: EffectState, to: EffectState): boolean {
  if (from === to) return true;
  if (TERMINAL.has(from)) return false;
  if (to === 'rolled_back') return from !== 'rolled_back';
  if (from === 'proven' && to === 'observed') return true;
  if (from === 'inconclusive' && (to === 'observed' || to === 'proven')) return true;
  return TRANSITIONS[from].includes(to);
}

export function computeEffectMetrics(experiences: readonly RunExperience[]): EffectMetrics {
  const total = experiences.length;
  const durations: number[] = [];
  const tokens: number[] = [];
  const toolCalls: number[] = [];
  let clean = 0;
  let verified = 0;
  let failed = 0;
  let skipped = 0;
  let repeated = 0;
  let rlm = 0;
  let research = 0;
  let researchCited = 0;
  for (const experience of experiences) {
    durations.push(experience.durationMs);
    tokens.push(experience.usage.inputTokens + experience.usage.outputTokens);
    toolCalls.push(experience.toolCalls);
    if (isCleanCompletion(experience)) clean += 1;
    if (isVerifiedSuccess(experience)) verified += 1;
    if (experience.outcome === 'failed' || experience.outcome === 'aborted') failed += 1;
    if (experience.verificationPassed !== true && experience.outcome !== 'verified') skipped += 1;
    if (experience.sequence.some((tool, index) => index > 0 && tool === experience.sequence[index - 1])) repeated += 1;
    if (experience.rlm.used) rlm += 1;
    if (experience.category === 'research') {
      research += 1;
      if (experience.verificationPassed === true || experience.outcome === 'verified') researchCited += 1;
    }
  }
  const sorted = (input: number[]): number[] => [...input].sort((left, right) => left - right);
  const med = (input: number[]): number => {
    if (input.length === 0) return 0;
    const list = sorted(input);
    const middle = Math.floor(list.length / 2);
    return list.length % 2 === 0 ? (list[middle - 1] + list[middle]) / 2 : list[middle];
  };
  return {
    runs: total,
    cleanCompletionRate: total === 0 ? 0 : clean / total,
    verifiedRate: total === 0 ? 0 : verified / total,
    failureRate: total === 0 ? 0 : failed / total,
    verificationSkipRate: total === 0 ? 0 : skipped / total,
    repeatCallRate: total === 0 ? 0 : repeated / total,
    medianDurationMs: med(durations),
    medianTokens: med(tokens),
    medianToolCalls: med(toolCalls),
    rlmUseRate: total === 0 ? 0 : rlm / total,
    citationRate: research === 0 ? 0 : researchCited / research,
  };
}

export interface LedgerObservationOptions {
  now?: number;
  minPreSamples?: number;
  minPostSamples?: number;
  preWindowMs?: number;
  maxExecutionIds?: number;
}

function artifactRefMatches(experience: RunExperience, record: ImprovementEffectRecord): boolean {
  const refs = experience.policy?.artifacts ?? [];
  if (record.kind === 'artifact') {
    return refs.some((ref) =>
      (record.artifactId !== null && ref.artifactId === record.artifactId)
      || (ref.targetId === record.targetId && record.activatedVersion !== null && ref.version === record.activatedVersion),
    );
  }
  return record.knobs.some((knob) => experience.policy?.applied.includes(knob));
}

function categoryMatches(record: ImprovementEffectRecord, experience: RunExperience): boolean {
  if (record.categories.length === 0) return true;
  return record.categories.includes(experience.category);
}

function medianOfMetric(experiences: readonly RunExperience[]): EffectMetrics {
  return computeEffectMetrics(experiences);
}

export class ImprovementEffectLedger {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async list(): Promise<ImprovementEffectRecord[]> {
    const rows = await this.store.list<ImprovementEffectRecord>('improvements');
    return rows
      .filter((row) => row.scope === this.scope)
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  async get(id: string): Promise<ImprovementEffectRecord | null> {
    return (await this.list()).find((row) => row.id === id) ?? null;
  }

  async forCandidate(candidateId: string): Promise<ImprovementEffectRecord | null> {
    return (await this.list()).find((row) => row.candidateId === candidateId) ?? null;
  }

  async forArtifact(artifactId: string): Promise<ImprovementEffectRecord | null> {
    return (await this.list()).find((row) => row.artifactId === artifactId) ?? null;
  }

  async forTarget(targetId: string): Promise<ImprovementEffectRecord[]> {
    return (await this.list()).filter((row) => row.targetId === targetId);
  }

  async save(record: ImprovementEffectRecord): Promise<ImprovementEffectRecord> {
    await this.store.upsert('improvements', record);
    return record;
  }

  private async transition(
    record: ImprovementEffectRecord,
    to: EffectState,
    summary?: string,
  ): Promise<ImprovementEffectRecord> {
    if (!canTransition(record.effectState, to)) {
      if (record.effectState === to) return record;
      throw new Error(`Invalid effect state transition ${record.effectState} → ${to} for improvement ${record.id}.`);
    }
    const updated: ImprovementEffectRecord = {
      ...record,
      effectState: to,
      updatedAt: this.now(),
      impactSummary: summary ?? record.impactSummary,
    };
    return this.save(updated);
  }

  private baseRecord(input: {
    candidateId?: string | null;
    hypothesisId?: string | null;
    artifactId?: string | null;
    skillName?: string | null;
    kind: 'harness_candidate' | 'artifact';
    targetId: string;
    knobs?: HarnessKnob[];
    baselineVersion: string;
    candidateVersion?: string | null;
    categories?: TaskCategory[];
    evaluationDataset?: string;
  }): ImprovementEffectRecord {
    const target = requireImprovementTarget(input.targetId);
    const now = this.now();
    const artifactId = input.artifactId ?? null;
    const candidateId = input.candidateId ?? null;
    if (!artifactId && !candidateId) {
      throw new Error('An improvement ledger record needs a candidateId or artifactId.');
    }
    return {
      id: uuidv7(),
      scope: this.scope,
      candidateId,
      hypothesisId: input.hypothesisId ?? null,
      artifactId,
      skillName: input.skillName ?? null,
      kind: input.kind,
      targetId: input.targetId,
      knobs: [...(input.knobs ?? [])],
      baselineVersion: input.baselineVersion,
      candidateVersion: input.candidateVersion ?? null,
      activatedVersion: null,
      activationTimestamp: null,
      activeConsumers: [...target.runtimeConsumers],
      executionIds: [],
      evaluationId: null,
      evaluationDataset: input.evaluationDataset ?? 'rsi-eval-v2',
      evaluationResults: {},
      preMetrics: null,
      postMetrics: null,
      sampleSize: 0,
      preSampleSize: 0,
      confidence: null,
      effectEstimate: null,
      regressionIndicators: [],
      rollbackHistory: [],
      effectState: 'proposed',
      proofStatus: 'not_yet_proven',
      impactSummary: 'Proposed; not yet evaluated.',
      categories: [...(input.categories ?? [])],
      createdAt: now,
      updatedAt: now,
    };
  }

  /* ── Candidate lifecycle hooks (called by RsiEngine) ─────────────────── */

  async recordCandidateProposed(candidate: {
    id: string;
    knob: HarnessKnob;
    baselineVersion: string;
    valueSummary: string;
    categories?: TaskCategory[];
    hypothesisId?: string | null;
  }): Promise<ImprovementEffectRecord> {
    const existing = await this.forCandidate(candidate.id);
    const targetId = targetIdForKnob(candidate.knob);
    const target = requireImprovementTarget(targetId);
    const record: ImprovementEffectRecord = existing ?? this.baseRecord({
      candidateId: candidate.id,
      hypothesisId: candidate.hypothesisId ?? null,
      kind: 'harness_candidate',
      targetId,
      knobs: [candidate.knob],
      baselineVersion: candidate.baselineVersion,
      candidateVersion: candidate.valueSummary,
      categories: candidate.categories ?? [],
    });
    if (target.riskClass === 'D') {
      throw new Error(`Candidate ${candidate.id} targets protected infrastructure ${targetId}.`);
    }
    return this.save({ ...record, updatedAt: this.now() });
  }

  async recordCandidateEvaluated(
    candidateId: string,
    input: {
      passed: boolean;
      experimentId: string;
      successorVersion: string | null;
      results: Record<string, number>;
      summary: string;
      valueSummary?: string;
    },
  ): Promise<ImprovementEffectRecord> {
    let record = await this.forCandidate(candidateId);
    if (!record) throw new Error(`No ledger record for candidate ${candidateId}.`);
    if (input.valueSummary) record = { ...record, candidateVersion: input.valueSummary };
    record = {
      ...record,
      evaluationId: input.experimentId,
      evaluationResults: { ...input.results },
      candidateVersion: input.successorVersion ?? record.candidateVersion,
      updatedAt: this.now(),
    };
    if (record.effectState === 'proposed') {
      record = await this.transition(record, 'evaluated', input.summary);
    } else {
      record = await this.save({ ...record, impactSummary: input.summary });
    }
    if (input.passed && record.effectState === 'evaluated') {
      record = await this.transition(record, 'accepted', `Accepted by evaluation: ${input.summary}`);
    }
    return record;
  }

  async recordCandidateApproved(candidateId: string, approvedBy: string): Promise<ImprovementEffectRecord> {
    let record = await this.forCandidate(candidateId);
    if (!record) throw new Error(`No ledger record for candidate ${candidateId}.`);
    if (record.effectState === 'evaluated') record = await this.transition(record, 'accepted');
    record = await this.transition(record, 'approved', `Approved by ${approvedBy}.`);
    return record;
  }

  async recordCandidateStaged(candidateId: string, summary: string): Promise<ImprovementEffectRecord> {
    let record = await this.forCandidate(candidateId);
    if (!record) throw new Error(`No ledger record for candidate ${candidateId}.`);
    if (record.effectState === 'proposed' || record.effectState === 'evaluated') {
      record = await this.transition(record, 'accepted');
    }
    record = await this.transition(record, 'staged', summary);
    return record;
  }

  async recordCandidatePromoted(candidateId: string, input: {
    version: string;
    versionLabel: string;
    summary: string;
  }): Promise<ImprovementEffectRecord> {
    let record = await this.forCandidate(candidateId);
    if (!record) throw new Error(`No ledger record for candidate ${candidateId}.`);
    if (record.effectState === 'proposed' || record.effectState === 'evaluated') {
      record = await this.transition(record, 'accepted');
    }
    if (record.effectState === 'accepted') record = await this.transition(record, 'approved', 'Promotion gate passed.');
    if (record.effectState === 'approved') record = await this.transition(record, 'staged', 'Entered canary rollout.');
    if (record.effectState !== 'staged') {
      record = await this.transition(record, 'staged', 'Staged for activation.');
    }
    record = {
      ...record,
      activationTimestamp: this.now(),
      activatedVersion: parseVersionNumber(input.version),
      candidateVersion: input.versionLabel,
      updatedAt: this.now(),
    };
    return this.transition(record, 'activated', `Activated version ${input.versionLabel}. ${input.summary}`);
  }

  async recordCandidateRejected(candidateId: string, reason: string): Promise<ImprovementEffectRecord> {
    const record = await this.forCandidate(candidateId);
    if (!record) throw new Error(`No ledger record for candidate ${candidateId}.`);
    return this.transition(record, 'rejected', reason);
  }

  async recordCandidateRolledBack(candidateId: string, reason: string, rolledBackBy: string | null = null): Promise<ImprovementEffectRecord> {
    const record = await this.forCandidate(candidateId);
    if (!record) throw new Error(`No ledger record for candidate ${candidateId}.`);
    const now = this.now();
    const updated: ImprovementEffectRecord = {
      ...record,
      rollbackHistory: [...record.rollbackHistory, { at: now, reason, rolledBackBy, artifactId: null }],
      regressionIndicators: [...new Set([...record.regressionIndicators, `Rolled back: ${reason}`])],
      updatedAt: now,
    };
    return this.transition(updated, 'rolled_back', `Rolled back: ${reason}`);
  }

  /* ── Artifact lifecycle hooks (called by the activation service) ─────── */

  async recordArtifactStaged(artifact: ImprovementArtifact): Promise<ImprovementEffectRecord> {
    const existing = await this.forArtifact(artifact.id);
    if (existing) return existing;
    const target = requireImprovementTarget(artifact.targetId);
    const skillName = artifact.payload.kind === 'skill_definition' ? artifact.payload.name : null;
    const categories = artifact.payload.kind === 'behavior_patch'
      ? [...(artifact.payload.patch.categories ?? [])]
      : artifact.payload.kind === 'instruction' || artifact.payload.kind === 'workflow_recipe'
        || artifact.payload.kind === 'verification_policy' || artifact.payload.kind === 'research_strategy'
        || artifact.payload.kind === 'swarm_recipe' || artifact.payload.kind === 'skill_definition'
        ? [...(artifact.payload.categories ?? [])]
        : [];
    const record = this.baseRecord({
      artifactId: artifact.id,
      hypothesisId: artifact.provenance.hypothesisId,
      candidateId: artifact.provenance.candidateId,
      skillName,
      kind: 'artifact',
      targetId: artifact.targetId,
      knobs: artifact.payload.kind === 'behavior_patch' ? [artifact.payload.patch.knob] : [],
      baselineVersion: `v${Math.max(0, artifact.version - 1)}`,
      candidateVersion: `artifact v${artifact.version}`,
      categories,
      evaluationDataset: 'protected-benchmark-v1',
    });
    const now = this.now();
    const staged: ImprovementEffectRecord = {
      ...record,
      activeConsumers: [...target.runtimeConsumers],
      impactSummary: `${target.riskClass}-class artifact staged (v${artifact.version}); activated but not yet proven.`,
      updatedAt: now,
    };
    await this.save(staged);
    return this.transition(staged, 'staged', `Staged artifact version ${artifact.version} for ${artifact.targetId}.`);
  }

  async recordArtifactEvaluated(
    artifact: ImprovementArtifact,
    input: { passed: boolean; evaluationId: string; summary: string; results: Record<string, number> },
  ): Promise<ImprovementEffectRecord> {
    let record = await this.forArtifact(artifact.id);
    if (!record) record = await this.recordArtifactStaged(artifact);
    record = {
      ...record,
      evaluationId: input.evaluationId,
      evaluationResults: { ...input.results },
      updatedAt: this.now(),
    };
    if (input.passed) {
      if (record.effectState === 'proposed') record = await this.transition(record, 'evaluated', input.summary);
      if (record.effectState === 'evaluated') record = await this.transition(record, 'accepted', `Accepted: ${input.summary}`);
    } else {
      record = await this.save({ ...record, impactSummary: `Evaluation failed: ${input.summary}` });
    }
    return record;
  }

  async recordArtifactActivated(
    artifact: ImprovementArtifact,
    activation: ActivationRecord,
  ): Promise<ImprovementEffectRecord> {
    let record = await this.forArtifact(artifact.id);
    if (!record) record = await this.recordArtifactStaged(artifact);
    const now = this.now();
    const normalized: ImprovementEffectRecord = {
      ...record,
      activatedVersion: artifact.version,
      activationTimestamp: activation.at,
      activeConsumers: [...activation.consumers],
      evaluationId: activation.evaluationId ?? record.evaluationId,
      updatedAt: now,
    };
    const state = normalized.effectState;
    let current = normalized;
    if (state === 'staged' || state === 'proven' || state === 'observed' || state === 'inconclusive' || state === 'consumed') {
      // Re-activation (e.g. restoring a previous version) resets proof tracking.
      current = { ...current, effectState: 'staged', proofStatus: 'not_yet_proven', confidence: null, effectEstimate: null, regressionIndicators: [] };
    }
    if (current.effectState === 'proposed') current = await this.transition(current, 'evaluated');
    if (current.effectState === 'evaluated') current = await this.transition(current, 'accepted');
    if (current.effectState === 'accepted') current = await this.transition(current, 'approved', `Activated by ${activation.activatedBy ?? 'policy'} at ${new Date(activation.at).toISOString()}.`);
    if (current.effectState === 'approved') current = await this.transition(current, 'staged');
    current = await this.transition(current, 'activated', `Activated version ${artifact.version} for ${artifact.targetId}; not yet proven. Awaiting attributed runtime executions.`);
    return current;
  }

  async recordArtifactRolledBack(
    artifact: ImprovementArtifact,
    activation: ActivationRecord,
    restored: ImprovementArtifact | null,
  ): Promise<ImprovementEffectRecord> {
    let record = await this.forArtifact(artifact.id);
    if (!record) record = await this.recordArtifactStaged(artifact);
    const now = this.now();
    const updated: ImprovementEffectRecord = {
      ...record,
      rollbackHistory: [...record.rollbackHistory, { at: activation.at, reason: activation.reason, rolledBackBy: activation.activatedBy, artifactId: artifact.id }],
      regressionIndicators: [...new Set([...record.regressionIndicators, `Rolled back: ${activation.reason}`])],
      updatedAt: now,
    };
    const rolled = await this.transition(updated, 'rolled_back', `Rolled back ${artifact.targetId} v${artifact.version}: ${activation.reason}${restored ? `; restored v${restored.version}` : ''}.`);
    if (restored) {
      const prior = await this.forArtifact(restored.id);
      if (prior) {
        await this.save({ ...prior, updatedAt: now });
      }
    }
    return rolled;
  }

  /* ── Attribution and actual impact observation ───────────────────────── */

  /**
   * Recompute attributed pre/post metrics for every activated improvement in
   * this scope. Safe to call repeatedly; updates only records with new data.
   */
  async observe(
    experiences: readonly RunExperience[],
    options: LedgerObservationOptions = {},
  ): Promise<ImprovementEffectRecord[]> {
    const now = options.now ?? this.now();
    const minPre = options.minPreSamples ?? 4;
    const minPost = options.minPostSamples ?? 4;
    const maxIds = options.maxExecutionIds ?? 40;
    const preWindowMs = options.preWindowMs ?? 30 * 24 * 60 * 60 * 1000;
    const records = await this.list();
    const updated: ImprovementEffectRecord[] = [];
    for (const record of records) {
      if (record.kind === 'artifact' && !record.activationTimestamp) continue;
      if (record.kind === 'harness_candidate' && !record.activationTimestamp) continue;
      if (TERMINAL.has(record.effectState) && record.effectState === 'rolled_back') continue;
      if (record.effectState === 'rejected') continue;
      if (record.activationTimestamp === null) continue;
      const activationAt = record.activationTimestamp;
      const applicable = experiences.filter((experience) => categoryMatches(record, experience));
      const post = applicable
        .filter((experience) => (experience.finishedAt ?? experience.createdAt) >= activationAt && artifactRefMatches(experience, record))
        .sort((left, right) => left.finishedAt - right.finishedAt);
      const pre = applicable
        .filter((experience) => (experience.finishedAt ?? experience.createdAt) < activationAt && (experience.finishedAt ?? experience.createdAt) >= activationAt - preWindowMs)
        .sort((left, right) => left.finishedAt - right.finishedAt);
      const nextExecutions = post.slice(-maxIds).map((experience) => experience.id);
      const changedExecutions = nextExecutions.length !== record.executionIds.length
        || nextExecutions.some((id, index) => record.executionIds[index] !== id);
      const changedMetrics = post.length !== record.sampleSize || pre.length !== record.preSampleSize;
      if (!changedExecutions && !changedMetrics) continue;

      let next: ImprovementEffectRecord = {
        ...record,
        executionIds: nextExecutions,
        sampleSize: post.length,
        preSampleSize: pre.length,
        postMetrics: post.length > 0 ? medianOfMetric(post) : record.postMetrics,
        preMetrics: pre.length > 0 ? medianOfMetric(pre) : record.preMetrics,
        updatedAt: now,
      };
      let summary = `Activated but not proven: ${post.length} attributed execution(s) since activation; need at least ${minPost} post-activation samples${pre.length < minPre ? ` and ${minPre} pre-activation baseline samples` : ''}.`;

      if (post.length > 0 && (next.effectState === 'activated' || next.effectState === 'staged' || next.effectState === 'approved')) {
        next = await this.transition(next, 'consumed', `Consumed by ${post.length} attributed execution(s); activated but not yet proven.`);
      }
      if (post.length >= 2 && (next.effectState === 'consumed' || next.effectState === 'activated')) {
        next = await this.transition(next, 'observed', `Observed in ${post.length} attributed execution(s); collecting evidence before proving impact.`);
      }

      if (post.length >= minPost && pre.length >= minPre) {
        const preMetrics = medianOfMetric(pre);
        const postMetrics = medianOfMetric(post);
        const preRate = pre.filter(isVerifiedSuccess).length / pre.length;
        const postRate = post.filter(isVerifiedSuccess).length / post.length;
        const cleanPre = pre.filter(isCleanCompletion).length / pre.length;
        const cleanPost = post.filter(isCleanCompletion).length / post.length;
        const primary = postRate - preRate + (cleanPost - cleanPre) * 0.25;
        const interval = differenceInterval(
          post.filter(isVerifiedSuccess).length,
          post.length,
          pre.filter(isVerifiedSuccess).length,
          pre.length,
        );
        const indicators: string[] = [];
        if (interval[1] < -0.1) indicators.push(`verified success fell (${(postRate * 100).toFixed(0)}% vs ${(preRate * 100).toFixed(0)}%)`);
        if (preMetrics.medianTokens > 0 && postMetrics.medianTokens > preMetrics.medianTokens * 1.25) {
          indicators.push(`token cost rose ${Math.round((postMetrics.medianTokens / preMetrics.medianTokens - 1) * 100)}%`);
        }
        if (preMetrics.medianDurationMs > 0 && postMetrics.medianDurationMs > preMetrics.medianDurationMs * 1.6) {
          indicators.push(`latency rose ${Math.round((postMetrics.medianDurationMs / preMetrics.medianDurationMs - 1) * 100)}%`);
        }
        if (postMetrics.failureRate > preMetrics.failureRate + 0.15) {
          indicators.push(`failure rate rose to ${(postMetrics.failureRate * 100).toFixed(0)}%`);
        }
        if (postMetrics.verificationSkipRate > preMetrics.verificationSkipRate + 0.15) {
          indicators.push(`verification skips rose to ${(postMetrics.verificationSkipRate * 100).toFixed(0)}%`);
        }
        next = {
          ...next,
          preMetrics,
          postMetrics,
          confidence: interval,
          effectEstimate: Number(primary.toFixed(3)),
          regressionIndicators: [...new Set([...next.regressionIndicators, ...indicators])],
        };
        if (indicators.length > 0 || interval[1] < 0) {
          next.proofStatus = 'regressed';
          summary = `Activated but regressed: ${indicators.join('; ') || 'confidence interval is negative'}.`;
          if (next.effectState !== 'observed' && next.effectState !== 'inconclusive' && next.effectState !== 'proven') {
            next = await this.transition(next, 'observed', summary);
          } else {
            next = await this.save({ ...next, impactSummary: summary });
          }
        } else if (interval[0] > 0 && primary >= 0.1) {
          next.proofStatus = 'proven';
          summary = `Proven: verified success ${(preRate * 100).toFixed(0)}% → ${(postRate * 100).toFixed(0)}% over ${post.length} attributed execution(s); interval [${interval[0].toFixed(2)}, ${interval[1].toFixed(2)}].`;
          if (next.effectState === 'proven') {
            next = await this.save({ ...next, impactSummary: summary, proofStatus: 'proven' });
          } else {
            next = await this.transition(next, 'proven', summary);
          }
        } else {
          next.proofStatus = 'inconclusive';
          summary = `Activated but not proven (inconclusive): ${post.length} attributed execution(s); interval [${interval[0].toFixed(2)}, ${interval[1].toFixed(2)}] does not clear zero with lift ≥ 0.1.`;
          if (next.effectState === 'inconclusive') {
            next = await this.save({ ...next, impactSummary: summary });
          } else {
            next = await this.transition(next, 'inconclusive', summary);
          }
        }
      } else {
        next = await this.save({ ...next, impactSummary: summary, proofStatus: next.proofStatus === 'proven' ? 'not_yet_proven' : next.proofStatus });
      }
      updated.push(next);
    }
    return updated;
  }

  async summary(): Promise<{
    total: number;
    byState: Record<string, number>;
    activatedNotProven: number;
    proven: number;
    regressed: number;
    rolledBack: number;
  }> {
    const records = await this.list();
    const byState: Record<string, number> = {};
    for (const record of records) byState[record.effectState] = (byState[record.effectState] ?? 0) + 1;
    return {
      total: records.length,
      byState,
      activatedNotProven: records.filter((record) =>
        record.activationTimestamp !== null && record.effectState !== 'proven' && record.effectState !== 'rolled_back' && record.effectState !== 'rejected',
      ).length,
      proven: records.filter((record) => record.effectState === 'proven').length,
      regressed: records.filter((record) => record.proofStatus === 'regressed').length,
      rolledBack: records.filter((record) => record.effectState === 'rolled_back').length,
    };
  }
}

function parseVersionNumber(version: string): number | null {
  const match = /^v(\d+)$/i.exec(version.trim());
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Presentation helper used by the API and UI to describe an effect honestly. */
export function describeEffect(record: ImprovementEffectRecord): string {
  if (record.effectState === 'proven' && record.proofStatus === 'proven') return 'proven';
  if (record.effectState === 'rolled_back') return 'rolled back';
  if (record.effectState === 'rejected') return 'rejected';
  if (record.activationTimestamp !== null) {
    if (record.proofStatus === 'regressed') return 'activated, regression observed';
    if (record.proofStatus === 'inconclusive') return 'activated, inconclusive';
    return 'activated, not yet proven';
  }
  return `not activated (${record.effectState})`;
}

export interface LedgerExperimentLink {
  experiment: ExperimentRecord;
  candidateId: string;
  artifactStatus: ArtifactStatus | null;
}
