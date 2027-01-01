/**
 * Recursive Self-Improvement engine.
 *
 * The pipeline is explicit and every state transition is persisted:
 *
 *   DIAGNOSE → PROPOSE → CANARY → EVALUATE (matched) → PROMOTE | ROLLBACK
 *                                   ↑                        ↓
 *                                   └──── MONITOR ←──────────┘
 *
 * Invariants:
 *  - A candidate can only patch a catalog knob (validated on creation and again
 *    when a policy is resolved).
 *  - Nothing is promoted on an association. A candidate first runs as a canary
 *    on a bounded share of runs, and only a matched comparison between treated
 *    and control runs — inside the same task categories — can promote it.
 *  - A candidate that cannot be measured is `inconclusive`, not `passed` and not
 *    `failed`. The system is allowed to not know.
 *  - Medium- and high-risk changes need explicit approval before the canary.
 *  - Monitoring compares like with like: post-promotion outcomes are matched to
 *    pre-promotion outcomes per task category, so a change in workload mix
 *    cannot trigger a misleading rollback.
 *  - Policy versions are monotonic and never reused; rollback writes a new
 *    version rather than deleting history.
 */

import { uuidv7 } from '../../lib/uuid';
import type {
  CanaryPolicy,
  EvaluationResult,
  ExperimentRecord,
  HarnessPolicy,
  ImprovementCandidate,
  IntelligenceEvent,
  IntelligenceStore,
  PolicyPatch,
  PolicyVersionRecord,
  RunExperience,
  StrategyPatchValue,
  Weakness,
} from '../types';
import type { RsiAutonomyMode } from '../settings';
import {
  ArtifactRegistry,
  type ImprovementArtifact,
  type SourcePatchPayload,
} from './artifacts';
import {
  planImprovements,
  type DiagnosisRecord,
  type HypothesisSpec,
  type ImprovementOpportunity,
} from './diagnosis';
import { ImprovementEffectLedger } from './ledger';
import { synthesizeArtifactDrafts } from './synthesis';
import { validateAndRecordArtifact } from './validation';
import {
  activeMetaPolicy,
  applyMetaPolicy,
  computeRsiSelfMetrics,
  proposeMetaImprovements,
  type MetaPolicyOverrides,
  type MetaPolicyProposal,
} from './meta';
import { effectiveAutonomy, isRsiAutonomyMode, permissionsForMode, ExperimentQueue, type AutonomyPermissions, type ExperimentQueueItem } from './triggers';
import { targetIdForKnob } from './targets';
import {
  KNOB_SPECS,
  MAX_ACTIVE_STRATEGIES,
  resolveHarness,
  validatePatch,
  type HarnessOverrides,
} from './catalog';
import { buildDiagnosticDigest, diagnose, knobFor, type DiagnosticDigest } from './analyzer';
import { EVALUATION_SPEC, evaluateCandidate, splitValidation } from './evaluator';
import { datasetFingerprint, experimentFrom } from './experiment';
import {
  synthesizeAlternativeForWeakness,
  type ReflectedProposal,
  type RsiReflector,
} from './reflector';
import { cleanRate } from '../outcome';
import { isObservedTool } from '../learning/collector';

export interface RsiOptions {
  /** Send a passing low-risk candidate to a canary without human approval. */
  autoPromoteLowRisk?: boolean;
  /** Also allow a medium-risk candidate to enter a canary automatically. */
  autoPromoteMediumRisk?: boolean;
  minOccurrences?: number;
  now?: () => number;
  emit?: (event: IntelligenceEvent) => void;
  /** Minimum new experiences before regression monitoring judges a change. */
  monitorSamples?: number;
  /** Allowed clean-completion drop before an automatic rollback. */
  rollbackTolerance?: number;
  /** Share of runs that receive a canary patch (0..1). */
  canaryShare?: number;
  /** Optional reflective proposer (e.g. server-side Gemini analyzer). */
  reflector?: RsiReflector | null;
  /** Backend-enforced autonomy level. Defaults to controlled_adaptive. */
  autonomyMode?: RsiAutonomyMode;
  /** Optional reviewable source-patch proposer for class-C targets. */
  sourcePatchProposer?: (input: { diagnosis: DiagnosisRecord; hypothesis: HypothesisSpec; targetId: string }) => SourcePatchPayload | null;
}

export interface RsiRunReport {
  weaknesses: Weakness[];
  created: ImprovementCandidate[];
  evaluated: ImprovementCandidate[];
  canariesStarted: ImprovementCandidate[];
  promoted: ImprovementCandidate[];
  rolledBack: ImprovementCandidate[];
  expiredCanaries: ImprovementCandidate[];
  awaitingApproval: ImprovementCandidate[];
  /* ── RSI-X additive diagnostics and artifact lifecycle ── */
  diagnoses?: DiagnosisRecord[];
  backlog?: ImprovementOpportunity[];
  hypotheses?: HypothesisSpec[];
  artifactsStaged?: ImprovementArtifact[];
  artifactsActivated?: ImprovementArtifact[];
  artifactsReview?: ImprovementArtifact[];
  artifactsRejected?: ImprovementArtifact[];
  artifactsRolledBack?: ImprovementArtifact[];
  metaProposals?: MetaPolicyProposal[];
  autonomy?: {
    mode: RsiAutonomyMode;
    canPropose: boolean;
    canRunExperiments: boolean;
    canStageCanary: boolean;
    canAutoActivateLowRisk: boolean;
    maxEvaluationsPerCycle: number;
  };
  /** True when cancellation or interruption stopped the cycle early. */
  aborted?: boolean;
  stopReason?: RsiCycleStopReason;
  stage?: string;
  budget?: RsiCycleBudgetReport;
  targetIds?: string[];
  diagnosisIds?: string[];
  cancellation?: { requested: boolean; reason: string | null };
}

export type RsiCycleStopReason =
  | 'completed'
  | 'cancelled'
  | 'budget_exhausted'
  | 'interrupted'
  | 'failed';

export interface RsiReserveResult {
  ok: boolean;
  reason?: 'cancelled' | 'budget_exhausted' | 'interrupted';
}

export interface RsiCycleContract {
  /** Only propose, evaluate, stage or activate for these target ids. */
  readonly targetIds?: readonly string[];
  /** Only keep diagnoses with these ids (and their hypotheses/backlog items). */
  readonly diagnosisIds?: readonly string[];
  /** Total evaluation units allowed for this cycle. */
  readonly evaluationBudget?: number;
  /** Units already consumed before this cycle (resume/retry accounting). */
  readonly evaluationsAlreadyUsed?: number;
  /**
   * Autonomy mode requested for this cycle. It can only narrow the engine's
   * configured authority; a more permissive value is clamped to the authority.
   */
  readonly autonomyMode?: RsiAutonomyMode;
  /** Additional caller-imposed restriction; may only narrow permissions. */
  readonly canStageCanary?: boolean;
  /** Additional caller-imposed restriction; may only narrow permissions. */
  readonly canAutoActivateLowRisk?: boolean;
  readonly signal?: AbortSignal;
  /** Cooperative cancellation probe for durable queues. */
  readonly shouldCancel?: () => boolean | Promise<boolean>;
  /** Persisted pre-accounting hook; called BEFORE expensive work. */
  readonly reserveEvaluation?: (stage: string, units: number) => Promise<RsiReserveResult>;
  /** Persisted checkpoint updater without budget consumption. */
  readonly checkpointUpdate?: (checkpoint: Record<string, number | string | boolean | null>) => Promise<RsiReserveResult>;
  /** Previous checkpoint restored on resume. */
  readonly resumeCheckpoint?: Record<string, number | string | boolean | null> | null;
}

export interface RsiCycleBudgetReport {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly unit: 'evaluation';
}

const DEFAULT_CYCLE_EVALUATION_LIMIT = 32;

interface CycleState {
  readonly mode: RsiAutonomyMode;
  readonly permissions: AutonomyPermissions;
  readonly contract: RsiCycleContract;
  readonly limit: number;
  used: number;
  readonly targets: ReadonlySet<string> | null;
  readonly diagnosisIds: ReadonlySet<string> | null;
  stopReason: RsiCycleStopReason | null;
  stage: string;
  cancelReason: string | null;
  progress: Record<string, number | string | boolean | null>;
  pendingArtifactIds: string[];
}

function parseIdList(value: unknown): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export class RsiEngine {
  private readonly now: () => number;
  private metaOverrides: MetaPolicyOverrides = {};

  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly options: RsiOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  private emit(event: IntelligenceEvent): void {
    this.options.emit?.(event);
  }

  private autonomyMode(): RsiAutonomyMode {
    const mode = this.options.autonomyMode;
    // Undefined keeps the documented default; an unreadable value fails closed.
    if (mode === undefined) return 'controlled_adaptive';
    return isRsiAutonomyMode(mode) ? mode : 'observe';
  }

  /** Permissions the configured authority grants for an optional requested mode. */
  private effectivePermissions(requested?: unknown): AutonomyPermissions {
    return effectiveAutonomy(this.autonomyMode(), requested).permissions;
  }

  private effectLedger(): ImprovementEffectLedger {
    return new ImprovementEffectLedger(this.store, this.scope, this.now);
  }

  private async loadMetaOverrides(): Promise<void> {
    try {
      const registry = new ArtifactRegistry(this.store, this.scope, this.now);
      const policy = await activeMetaPolicy(await registry.activeAll());
      this.metaOverrides = applyMetaPolicy(policy);
    } catch {
      this.metaOverrides = {};
    }
  }

  /** Apply bounded meta-policy and ledger updates without hiding real errors. */
  private async ledgerBestEffort(update: (ledger: ImprovementEffectLedger) => Promise<unknown>): Promise<void> {
    try {
      await update(this.effectLedger());
    } catch (error) {
      console.warn('[rsi] ledger update skipped', error);
    }
  }

  /* ── reads ──────────────────────────────────────────────────────────── */

  async candidates(): Promise<ImprovementCandidate[]> {
    const all = await this.store.list<ImprovementCandidate>('candidates');
    return all
      .filter((candidate) => candidate.scope === this.scope)
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  async versions(): Promise<PolicyVersionRecord[]> {
    const all = await this.store.list<PolicyVersionRecord>('versions');
    return all
      .filter((record) => (record.scope
        ? record.scope === this.scope
        // Records written before scoping was explicit only carry the id prefix.
        : record.id.startsWith(`${this.scope}:v`)))
      .sort((left, right) => left.createdAt - right.createdAt || versionNumber(left) - versionNumber(right));
  }

  /** The harness the runtime should use right now. */
  async effectivePolicy(): Promise<HarnessPolicy> {
    const versions = await this.versions();
    const latest = versions[versions.length - 1];
    if (!latest) {
      return { version: 'baseline', patches: [], updatedAt: 0, canary: null };
    }
    return {
      version: latest.version,
      patches: latest.patches,
      updatedAt: latest.createdAt,
      canary: latest.canary ?? null,
    };
  }

  async overrides(): Promise<HarnessOverrides> {
    return resolveHarness(await this.effectivePolicy());
  }

  /** Persisted experiment records, newest last. */
  async experiments(candidateId?: string): Promise<ExperimentRecord[]> {
    const all = await this.store.list<ExperimentRecord>('experiments');
    return all
      .filter((record) => record.scope === this.scope)
      .filter((record) => !candidateId || record.candidateId === candidateId)
      .sort((left, right) => left.evaluatedAt - right.evaluatedAt);
  }

  /* ── diagnosis and proposal ─────────────────────────────────────────── */

  async diagnose(experiences: readonly RunExperience[]): Promise<Weakness[]> {
    const weaknesses = diagnose(experiences, {
      minOccurrences: this.options.minOccurrences ?? this.metaOverrides.minOccurrences ?? 2,
      now: this.now(),
    });
    for (const weakness of weaknesses) {
      this.emit({
        type: 'improvement',
        stage: 'diagnose',
        detail: weakness.description,
        candidateId: null,
        status: null,
        result: null,
      });
    }
    return weaknesses;
  }

  /**
   * Turn measured weaknesses and optional reflective analyses into validated
   * candidate patches. Failed/rejected patches rotate to untried alternatives,
   * and expired inconclusive patches become eligible again after new runs arrive.
   */
  async propose(
    weaknesses: readonly Weakness[],
    training: readonly RunExperience[],
    reflected: readonly ReflectedProposal[] = [],
    options: { allowedTargets?: ReadonlySet<string>; allowedWeaknesses?: ReadonlySet<string> } = {},
  ): Promise<ImprovementCandidate[]> {
    // Observe mode diagnoses only; proposals are a mutation boundary.
    if (!permissionsForMode(this.autonomyMode()).canPropose) return [];
    const existing = await this.candidates();
    const blockedSignatures = new Set<string>();
    const triedSignatures = new Set<string>();

    for (const candidate of existing) {
      if (candidate.status === 'rolled_back') continue;
      const sig = patchSignature(candidate.patch);
      triedSignatures.add(sig);

      if (['proposed', 'testing', 'approved', 'canary', 'promoted'].includes(candidate.status)) {
        blockedSignatures.add(sig);
        continue;
      }

      const newerRuns = training.filter((exp) => exp.finishedAt > candidate.updatedAt).length;
      if (candidate.status === 'inconclusive') {
        if (newerRuns < 6) blockedSignatures.add(sig);
      } else if (candidate.status === 'failed' || candidate.status === 'rejected') {
        if (newerRuns < 12) blockedSignatures.add(sig);
      } else {
        blockedSignatures.add(sig);
      }
    }

    const current = await this.effectivePolicy();
    const harness = resolveHarness(current);
    const created: ImprovementCandidate[] = [];
    const now = this.now();
    let cachedDigest: DiagnosticDigest | null = null;
    const getDigest = async (): Promise<DiagnosticDigest> => {
      if (cachedDigest) return cachedDigest;
      cachedDigest = buildDiagnosticDigest({
        experiences: training,
        weaknesses,
        policy: current,
        candidates: existing,
        experiments: await this.experiments(),
      });
      return cachedDigest;
    };

    const appendCandidate = async (input: {
      problem: string;
      hypothesis: string;
      patch: PolicyPatch;
      expectedBenefit?: string;
      risks: string[];
      weaknessId: string | null;
      origin: 'heuristic' | 'reflective';
      categories?: ImprovementCandidate['categories'];
    }): Promise<void> => {
      const { patch } = input;
      if (options.allowedTargets && !options.allowedTargets.has(targetIdForKnob(patch.knob))) return;
      if (options.allowedWeaknesses && input.weaknessId !== null && !options.allowedWeaknesses.has(input.weaknessId)) return;
      if (validatePatch(patch) !== null) return;
      const signature = patchSignature(patch);
      if (blockedSignatures.has(signature)) return;
      if (patchAlreadyActive(current.patches, patch)) return;
      if (current.canary && patchSignature(current.canary.patch) === signature) return;

      blockedSignatures.add(signature);
      triedSignatures.add(signature);
      const targetCategories = input.categories ?? patch.categories;
      const candidate: ImprovementCandidate = {
        id: uuidv7(),
        scope: this.scope,
        createdAt: now,
        updatedAt: now,
        problem: input.problem,
        hypothesis: input.hypothesis,
        knob: patch.knob,
        patch,
        expectedBenefit: input.expectedBenefit ?? KNOB_SPECS[patch.knob].effect,
        risks: input.risks,
        evaluation: `Canary then matched comparison over held-out runs: ${EVALUATION_SPEC_LABEL}`,
        rollback: rollbackFor(patch, harness, current.patches),
        risk: KNOB_SPECS[patch.knob].risk,
        status: 'proposed',
        baseline: { label: 'clean completion', value: 0, samples: training.length },
        result: null,
        approvedBy: null,
        promotedAt: null,
        rolledBackAt: null,
        version: 1,
        weaknessId: input.weaknessId,
        canaryStartedAt: null,
        canaryShare: null,
        origin: input.origin,
        ...(targetCategories && targetCategories.length > 0 ? { categories: targetCategories } : {}),
      };
      await this.store.upsert('candidates', candidate);
      await this.ledgerBestEffort((ledger) => ledger.recordCandidateProposed({
        id: candidate.id,
        knob: candidate.knob,
        baselineVersion: current.version,
        valueSummary: JSON.stringify(candidate.patch.value).slice(0, 120),
        categories: candidate.categories ?? candidate.patch.categories,
        hypothesisId: candidate.weaknessId,
      }));
      created.push(candidate);
      this.emit({
        type: 'improvement',
        stage: 'propose',
        detail: `${candidate.hypothesis} (${candidate.risk} risk)`,
        candidateId: candidate.id,
        status: candidate.status,
        result: null,
      });
    };

    for (const weakness of weaknesses) {
      if (options.allowedWeaknesses && !options.allowedWeaknesses.has(weakness.id)) continue;
      const knob = knobFor(weakness.kind);
      const primary = knob ? patchFor(knob, weakness, training, harness) : null;
      const primarySig = primary ? patchSignature(primary) : null;

      if (
        primary
        && primarySig
        && !validatePatch(primary)
        && !blockedSignatures.has(primarySig)
        && !patchAlreadyActive(current.patches, primary)
        && !(current.canary && patchSignature(current.canary.patch) === primarySig)
      ) {
        await appendCandidate({
          problem: weakness.description,
          hypothesis: hypothesisFor(weakness, primary),
          patch: primary,
          risks: risksFor(weakness, primary),
          weaknessId: weakness.id,
          origin: 'heuristic',
          categories: primary.categories,
        });
        continue;
      }

      // Rotate to an untried mode or targeted strategy rule so prior rejection/expiry never deadlocks.
      const alt = synthesizeAlternativeForWeakness({
        weakness,
        digest: await getDigest(),
        harness,
        triedSignatures,
        training,
      });
      if (alt) {
        await appendCandidate({
          problem: alt.problem,
          hypothesis: alt.hypothesis,
          patch: alt.patch,
          expectedBenefit: alt.expectedBenefit,
          risks: alt.risks,
          weaknessId: alt.weaknessId ?? weakness.id,
          origin: 'heuristic',
          categories: alt.categories ?? alt.patch.categories,
        });
      }
    }

    for (const proposal of reflected.slice(0, 3)) {
      await appendCandidate({
        problem: proposal.problem,
        hypothesis: proposal.hypothesis,
        patch: proposal.patch,
        expectedBenefit: proposal.expectedBenefit,
        risks: proposal.risks,
        weaknessId: proposal.weaknessId ?? null,
        origin: 'reflective',
        categories: proposal.categories ?? proposal.patch.categories,
      });
    }

    return created;
  }

  /* ── evaluation, approval, canary, promotion ────────────────────────── */

  /**
   * Measure a candidate against the evidence available for it. Most new
   * candidates cannot be measured yet: they have not run, so there is no
   * treated arm. That yields `inconclusive`, which is the honest result and the
   * trigger for a canary.
   */
  async evaluate(candidateId: string, validation: readonly RunExperience[]): Promise<ImprovementCandidate> {
    const candidate = await this.requireCandidate(candidateId);
    // Running an experiment is a mutation boundary gated by the effective mode.
    if (!permissionsForMode(this.autonomyMode()).canRunExperiments) return candidate;
    const evaluation = evaluateCandidate({ candidate, training: [], validation });
    const next: ImprovementCandidate = {
      ...candidate,
      status: evaluation.verdict === 'inconclusive'
        ? 'inconclusive'
        : evaluation.passed
          ? 'passed'
          : 'failed',
      result: evaluation,
      baseline: evaluation.samples > 0
        ? { label: evaluation.metric, value: evaluation.baseline, samples: evaluation.samples }
        : candidate.baseline,
      version: candidate.version + 1,
      updatedAt: this.now(),
    };
    await this.store.upsert('candidates', next);
    const experiment = await this.recordExperiment({
      candidate: next,
      evaluation,
      window: validation,
      startedAt: candidate.createdAt,
      canaryShare: candidate.canaryShare ?? 0,
    });
    await this.ledgerBestEffort((ledger) => ledger.recordCandidateEvaluated(next.id, {
      passed: evaluation.passed,
      experimentId: experiment?.id ?? `eval:${next.id}`,
      successorVersion: null,
      results: { baseline: evaluation.baseline, candidate: evaluation.candidate, lift: evaluation.lift, samples: evaluation.samples },
      summary: `${verdictLabel(evaluation)}: ${evaluation.detail}`,
      valueSummary: JSON.stringify(next.patch.value).slice(0, 120),
    }));
    this.emit({
      type: 'improvement',
      stage: 'evaluate',
      detail: `${verdictLabel(evaluation)}: ${evaluation.metric} — ${evaluation.detail}`,
      candidateId: next.id,
      status: next.status,
      result: evaluation,
    });
    return next;
  }

  /**
   * Persist the evidence behind an evaluation.
   *
   * The id is derived from the candidate and the evaluated dataset, so
   * re-evaluating the same runs updates the record (and counts the observation)
   * instead of piling up near-duplicates, while a genuinely new dataset produces
   * a new record that can be compared with the old one.
   */
  private async recordExperiment(input: {
    candidate: ImprovementCandidate;
    evaluation: EvaluationResult;
    window: readonly RunExperience[];
    startedAt: number;
    canaryShare: number;
  }): Promise<ExperimentRecord | null> {
    try {
      // "The change has never run" is not an experiment: it has no arms and no
      // interval. Recording it would fill the audit trail with empty rows.
      if (input.evaluation.method === 'insufficient-evidence') return null;
      const fingerprint = datasetFingerprint(input.window.map((experience) => experience.id));
      const policy = await this.effectivePolicy();
      const existing = (await this.experiments(input.candidate.id))
        .filter((record) => record.datasetFingerprint === fingerprint);
      const record = experimentFrom({
        id: `${this.scope}:exp:${input.candidate.id}:${fingerprint}`,
        scope: this.scope,
        candidateId: input.candidate.id,
        knob: input.candidate.knob,
        evaluation: input.evaluation,
        startedAt: input.startedAt,
        evaluatedAt: this.now(),
        canaryShare: input.canaryShare,
        baselinePolicyVersion: policy.version,
        datasetFingerprint: fingerprint,
        observations: existing.length + 1,
      });
      await this.store.upsert('experiments', record);
      return record;
    } catch (error) {
      // An audit record is valuable but never worth failing a policy decision
      // that has already been made.
      console.warn('[rsi] could not persist experiment record', error);
      return null;
    }
  }

  async approve(candidateId: string, approvedBy: string): Promise<ImprovementCandidate> {
    const candidate = await this.requireCandidate(candidateId);
    if (!['passed', 'inconclusive', 'proposed', 'approved'].includes(candidate.status)) {
      throw new Error(`Only a candidate that has not failed can be approved (current status: ${candidate.status}).`);
    }
    const next: ImprovementCandidate = {
      ...candidate,
      status: 'approved',
      approvedBy: approvedBy.trim() || 'human',
      version: candidate.version + 1,
      updatedAt: this.now(),
    };
    await this.store.upsert('candidates', next);
    await this.ledgerBestEffort((ledger) => ledger.recordCandidateApproved(next.id, next.approvedBy ?? 'human'));
    return next;
  }

  /**
   * Start a bounded experiment.
   *
   * The canary share is small by construction and every affected run records
   * that it received the patch, which is what makes the later comparison
   * possible. Risk is enforced here, not by the caller: a medium-risk change
   * without approval never reaches a run.
   */
  async startCanary(candidateId: string, share?: number, modeOverride?: RsiAutonomyMode): Promise<ImprovementCandidate> {
    const candidate = await this.requireCandidate(candidateId);
    // A caller-supplied mode can restrict staging but never grant it.
    if (!this.effectivePermissions(modeOverride).canStageCanary) return candidate;
    if (candidate.status === 'canary') return candidate;
    if (candidate.status === 'promoted') return candidate;
    if (candidate.status === 'failed' || candidate.status === 'rolled_back' || candidate.status === 'rejected') {
      throw new Error(`Refusing to canary a ${candidate.status} candidate.`);
    }
    const approved = Boolean(candidate.approvedBy);
    if (candidate.risk !== 'low' && !approved) {
      if (!(candidate.risk === 'medium' && this.options.autoPromoteMediumRisk)) {
        const awaiting: ImprovementCandidate = {
          ...candidate,
          status: 'approved',
          version: candidate.version + 1,
          updatedAt: this.now(),
        };
        await this.store.upsert('candidates', awaiting);
        this.emit({
          type: 'improvement',
          stage: 'promote',
          detail: 'Awaiting human approval before a canary run.',
          candidateId: awaiting.id,
          status: awaiting.status,
          result: awaiting.result,
        });
        return awaiting;
      }
    }

    const requested = share ?? this.options.canaryShare ?? this.metaOverrides.canaryShare ?? 0.4;
    const canaryShare = Math.min(0.5, Math.max(0.1, requested));
    const current = await this.effectivePolicy();
    // One experiment at a time so policy versions describe a single testable change.
    if (current.canary && current.canary.candidateId !== candidate.id) return candidate;
    const categories = candidate.categories ?? candidate.patch.categories;
    const canary: CanaryPolicy = {
      candidateId: candidate.id,
      patch: candidate.patch,
      share: canaryShare,
      since: this.now(),
      version: 'pending',
      ...(categories && categories.length > 0 ? { categories } : {}),
    };
    const version = await this.writeVersion({
      patches: current.patches,
      canary,
      candidateId: candidate.id,
      action: 'canary',
      note: `Canary ${Math.round(canaryShare * 100)}% of runs: ${candidate.hypothesis}`,
    });

    const next: ImprovementCandidate = {
      ...candidate,
      status: 'canary',
      canaryStartedAt: this.now(),
      canaryShare,
      version: candidate.version + 1,
      updatedAt: this.now(),
    };
    await this.store.upsert('candidates', next);
    await this.ledgerBestEffort((ledger) => ledger.recordCandidateStaged(next.id, `Canary started on ${Math.round(canaryShare * 100)}% of runs as ${version.version}.`));
    this.emit({
      type: 'improvement',
      stage: 'evaluate',
      detail: `Canary started on ${Math.round(canaryShare * 100)}% of runs as ${version.version}; promotion needs a matched comparison.`,
      candidateId: next.id,
      status: next.status,
      result: next.result,
    });
    return next;
  }

  /**
   * Promote a candidate into the effective policy at full strength. Requires a
   * passing matched evaluation; an association, an inconclusive result or a
   * caller's opinion is not enough.
   */
  async promote(candidateId: string, approvedBy?: string): Promise<ImprovementCandidate> {
    const candidate = await this.requireCandidate(candidateId);
    if (candidate.status === 'promoted') return candidate;
    if (!candidate.result?.passed) {
      throw new Error('Refusing to promote a candidate without a passing matched evaluation.');
    }
    const approval = approvedBy ?? candidate.approvedBy ?? null;
    const explicitApprover = typeof approval === 'string' && approval.trim().length > 0 ? approval : null;
    // Automatic promotion is part of canary authority; explicit human
    // approval remains a legitimate manual operation in every mode.
    if (!permissionsForMode(this.autonomyMode()).canStageCanary && explicitApprover === null) {
      return candidate;
    }
    if (candidate.risk !== 'low' && !approval && !(candidate.risk === 'medium' && this.options.autoPromoteMediumRisk)) {
      const awaiting: ImprovementCandidate = {
        ...candidate,
        status: 'approved',
        version: candidate.version + 1,
        updatedAt: this.now(),
      };
      await this.store.upsert('candidates', awaiting);
      this.emit({
        type: 'improvement',
        stage: 'promote',
        detail: 'Awaiting human approval before full promotion.',
        candidateId: awaiting.id,
        status: awaiting.status,
        result: awaiting.result,
      });
      return awaiting;
    }

    const current = await this.effectivePolicy();
    const patches = withoutOverriddenPatch(current.patches, candidate);
    patches.push(candidate.patch);
    // Keep at most MAX_ACTIVE_STRATEGIES strategy patches so prompt size stays bounded.
    const trimmedPatches = capStrategyPatches(patches);
    const version = await this.writeVersion({
      patches: trimmedPatches,
      canary: null,
      candidateId: candidate.id,
      action: 'promote',
      note: `Promoted after matched evaluation: ${candidate.result.detail}`,
    });

    const next: ImprovementCandidate = {
      ...candidate,
      status: 'promoted',
      approvedBy: approval,
      promotedAt: this.now(),
      version: candidate.version + 1,
      updatedAt: this.now(),
    };
    await this.store.upsert('candidates', next);
    await this.ledgerBestEffort((ledger) => ledger.recordCandidatePromoted(next.id, {
      version: version.version,
      versionLabel: `${next.knob}=${JSON.stringify(next.patch.value).slice(0, 80)}`,
      summary: candidate.expectedBenefit,
    }));
    this.emit({
      type: 'improvement',
      stage: 'promote',
      detail: `Promoted as ${version.version}: ${candidate.expectedBenefit}`,
      candidateId: next.id,
      status: next.status,
      result: next.result,
    });
    return next;
  }

  async reject(candidateId: string): Promise<ImprovementCandidate> {
    const candidate = await this.requireCandidate(candidateId);
    if (candidate.status === 'canary') {
      await this.endCanary('reject');
    }
    const next: ImprovementCandidate = {
      ...candidate,
      status: 'rejected',
      version: candidate.version + 1,
      updatedAt: this.now(),
    };
    await this.store.upsert('candidates', next);
    await this.ledgerBestEffort((ledger) => ledger.recordCandidateRejected(next.id, 'Rejected by reviewer; production behaviour is unchanged.'));
    this.emit({
      type: 'improvement',
      stage: 'reject',
      detail: 'Rejected by reviewer; production behaviour is unchanged.',
      candidateId: next.id,
      status: next.status,
      result: next.result,
    });
    return next;
  }

  /** Undo a promoted or canaried change by writing a new policy version without it. */
  async rollback(candidateId: string, reason = 'Rolled back'): Promise<ImprovementCandidate> {
    const candidate = await this.requireCandidate(candidateId);
    if (candidate.status !== 'promoted' && candidate.status !== 'canary') {
      throw new Error(`Only a promoted or canaried candidate can be rolled back (current status: ${candidate.status}).`);
    }
    const current = await this.effectivePolicy();
    const patches = withoutOverriddenPatch(current.patches, candidate);
    // A promotion of the same knob overwrites the earlier value. Restoring that
    // earlier patch keeps a rollback from silently dropping to baseline when the
    // change it replaced was itself in force.
    const overridden = await this.patchBefore(candidate);
    if (overridden && !patches.some((patch) => patchTargetKey(patch) === patchTargetKey(overridden))) {
      patches.push(overridden);
    }
    const version = await this.writeVersion({
      patches,
      canary: null,
      candidateId: candidate.id,
      action: 'rollback',
      note: `${reason}: ${candidate.hypothesis}`,
    });
    const next: ImprovementCandidate = {
      ...candidate,
      status: 'rolled_back',
      rolledBackAt: this.now(),
      version: candidate.version + 1,
      updatedAt: this.now(),
    };
    await this.store.upsert('candidates', next);
    await this.ledgerBestEffort((ledger) => ledger.recordCandidateRolledBack(next.id, reason));
    this.emit({
      type: 'improvement',
      stage: 'rollback',
      detail: `${reason}; policy is now ${version.version}.`,
      candidateId: next.id,
      status: next.status,
      result: next.result,
    });
    return next;
  }

  /* ── canary resolution ──────────────────────────────────────────────── */

  /**
   * Resolve every live canary against the runs it produced.
   *
   * This is the step that converts a proposal into measured evidence. A canary
   * with enough treated and control runs in a matched category is promoted or
   * rolled back; one that still cannot be resolved stays live, and one that has
   * outlived its sample or time bound ends inconclusive instead of lingering
   * forever in the policy.
   */
  async evaluateCanaries(experiences: readonly RunExperience[]): Promise<{
    promoted: ImprovementCandidate[];
    rolledBack: ImprovementCandidate[];
    expired: ImprovementCandidate[];
    waiting: ImprovementCandidate[];
  }> {
    const promoted: ImprovementCandidate[] = [];
    const rolledBack: ImprovementCandidate[] = [];
    const expired: ImprovementCandidate[] = [];
    const waiting: ImprovementCandidate[] = [];
    // Resolving a canary can promote or roll back; modes without canary
    // authority leave the experiment untouched instead of mutating the policy.
    if (!permissionsForMode(this.autonomyMode()).canStageCanary) {
      return { promoted, rolledBack, expired, waiting };
    }
    const policy = await this.effectivePolicy();
    if (!policy.canary) {
      // A candidate cannot stay "under evaluation" when no policy version
      // carries its patch (for example after version retention trimmed the
      // record). Reset it to inconclusive rather than leaving a phantom
      // experiment that can never resolve.
      const orphaned = (await this.candidates()).filter((candidate) => candidate.status === 'canary');
      for (const candidate of orphaned) {
        const reset: ImprovementCandidate = {
          ...candidate,
          status: 'inconclusive',
          version: candidate.version + 1,
          updatedAt: this.now(),
        };
        await this.store.upsert('candidates', reset);
        expired.push(reset);
      }
      return { promoted, rolledBack, expired, waiting };
    }

    const live = (await this.candidates()).filter((candidate) => candidate.status === 'canary');
    for (const candidate of live) {
      const since = candidate.canaryStartedAt ?? policy.canary.since;
      const targetCats = candidate.categories ?? candidate.patch.categories;
      const allSince = experiences.filter((experience) => experience.finishedAt >= since);
      const window = targetCats && targetCats.length > 0
        ? allSince.filter((experience) => targetCats.includes(experience.category))
        : allSince;
      const evaluation = evaluateCandidate({ candidate, training: [], validation: window });
      const updated: ImprovementCandidate = {
        ...candidate,
        result: evaluation,
        updatedAt: this.now(),
        version: candidate.version + 1,
      };
      await this.store.upsert('candidates', updated);
      await this.recordExperiment({
        candidate,
        evaluation,
        window,
        startedAt: since,
        canaryShare: candidate.canaryShare ?? policy.canary.share,
      });

      if (evaluation.verdict === 'passed') {
        promoted.push(await this.promote(candidate.id));
        continue;
      }
      if (evaluation.verdict === 'failed') {
        rolledBack.push(await this.rollback(
          candidate.id,
          'Automatic rollback: matched comparison failed in the canary',
        ));
        continue;
      }

      // Still inconclusive: bound the experiment rather than letting a change
      // sit half-applied indefinitely.
      const ageMs = this.now() - since;
      const tooOld = ageMs > EVALUATION_SPEC.maxCanaryAgeMs;
      const tooManyRuns = window.length > EVALUATION_SPEC.maxCanaryRuns;
      if (tooOld || tooManyRuns) {
        await this.endCanary('canary_end');
        const ended: ImprovementCandidate = {
          ...updated,
          status: 'inconclusive',
          version: updated.version + 1,
          updatedAt: this.now(),
        };
        await this.store.upsert('candidates', ended);
        expired.push(ended);
        this.emit({
          type: 'improvement',
          stage: 'reject',
          detail: `Canary ended without a decisive comparison after ${window.length} runs (${tooOld ? 'time limit' : 'sample limit'}); the change is not promoted.`,
          candidateId: ended.id,
          status: ended.status,
          result: evaluation,
        });
        continue;
      }
      waiting.push(updated);
    }
    return { promoted, rolledBack, expired, waiting };
  }

  /** Detach whatever canary the current policy carries. */
  private async endCanary(action: 'canary_end' | 'reject' | 'rollback' | 'promote'): Promise<void> {
    const current = await this.effectivePolicy();
    if (!current.canary) return;
    await this.writeVersion({
      patches: current.patches,
      canary: null,
      candidateId: current.canary.candidateId,
      action,
      note: `Canary ended (${action}).`,
    });
  }

  /* ── monitoring ─────────────────────────────────────────────────────── */

  /**
   * Regression monitoring for full promotions.
   *
   * Post-promotion outcomes are compared with pre-promotion outcomes *within the
   * same task category*, weighted by how many post-promotion runs each category
   * contributed. A global before/after rate would roll back a change whenever
   * the workload mix shifted toward harder tasks, which is a property of the
   * week, not of the patch.
   */
  async monitor(
    experiences: readonly RunExperience[],
  ): Promise<{ checked: number; rolledBack: ImprovementCandidate[] }> {
    const minSamples = this.options.monitorSamples ?? 5;
    const tolerance = this.options.rollbackTolerance ?? 0.15;
    const promoted = (await this.candidates()).filter(
      (candidate) => candidate.status === 'promoted' && candidate.promotedAt !== null,
    );
    const rolledBack: ImprovementCandidate[] = [];
    let checked = 0;
    // A change that a later promotion replaced is no longer part of the live
    // policy. Measuring it would attribute a current regression to an old patch.
    const policy = await this.effectivePolicy();

    for (const candidate of promoted) {
      if (!policy.patches.some((patch) => patchTargetKey(patch) === patchTargetKey(candidate.patch))) continue;
      const promotedAt = candidate.promotedAt as number;
      const after = experiences.filter((experience) => experience.finishedAt >= promotedAt);
      if (after.length < minSamples) continue;
      const before = experiences.filter((experience) => experience.finishedAt < promotedAt);
      if (before.length === 0) continue;

      const categories = [...new Set(after.map((experience) => experience.category))];
      let treatedWeight = 0;
      let weightedDelta = 0;
      const detail: string[] = [];
      for (const category of categories) {
        const afterGroup = after.filter((experience) => experience.category === category);
        const beforeGroup = before.filter((experience) => experience.category === category);
        if (afterGroup.length < 2 || beforeGroup.length < 2) continue;
        const delta = cleanRate(afterGroup) - cleanRate(beforeGroup);
        treatedWeight += afterGroup.length;
        weightedDelta += delta * afterGroup.length;
        detail.push(`${category}: ${Math.round(cleanRate(beforeGroup) * 100)}% → ${Math.round(cleanRate(afterGroup) * 100)}%`);
      }
      if (treatedWeight === 0) continue;
      checked += 1;
      const delta = weightedDelta / treatedWeight;
      const degraded = delta < -tolerance;
      this.emit({
        type: 'improvement',
        stage: 'monitor',
        detail: degraded
          ? `Matched post-promotion outcomes fell ${(Math.abs(delta) * 100).toFixed(1)} points (${detail.join('; ')}) over ${after.length} runs.`
          : `Matched post-promotion outcomes are stable (${detail.join('; ')}) over ${after.length} runs.`,
        candidateId: candidate.id,
        status: candidate.status,
        result: candidate.result,
      });
      if (degraded) {
        rolledBack.push(await this.rollback(candidate.id, 'Automatic rollback: matched outcomes regressed after promotion'));
      }
    }
    return { checked, rolledBack };
  }

  /* ── the loop ───────────────────────────────────────────────────────── */

  /**
   * One improvement cycle over the available history: resolve active canaries
   * and check regressions first so freed slots are usable immediately, then
   * diagnose, synthesize proposals, and start at most one bounded canary.
   */
  async run(experiences: readonly RunExperience[], contract: RsiCycleContract = {}): Promise<RsiRunReport> {
    const state = this.createCycleState(contract);
    return this.runCycleInternal(experiences, state);
  }

  private createCycleState(contract: RsiCycleContract): CycleState {
    const effective = effectiveAutonomy(this.autonomyMode(), contract.autonomyMode);
    const mode = effective.mode;
    const base = effective.permissions;
    // Contract flags may only narrow the effective permissions.
    const permissions: AutonomyPermissions = {
      ...base,
      canStageCanary: base.canStageCanary && contract.canStageCanary !== false,
      canAutoActivateLowRisk: base.canAutoActivateLowRisk && contract.canAutoActivateLowRisk !== false,
    };
    const limit = contract.evaluationBudget !== undefined
      ? Math.max(0, Math.floor(contract.evaluationBudget))
      : permissions.canRunExperiments
        ? DEFAULT_CYCLE_EVALUATION_LIMIT
        : 0;
    const alreadyUsed = Math.max(0, Math.min(limit, Math.floor(contract.evaluationsAlreadyUsed ?? 0)));
    const resume = contract.resumeCheckpoint ?? {};
    return {
      mode,
      permissions,
      contract,
      limit,
      used: alreadyUsed,
      targets: contract.targetIds && contract.targetIds.length > 0 ? new Set(contract.targetIds) : null,
      diagnosisIds: contract.diagnosisIds && contract.diagnosisIds.length > 0 ? new Set(contract.diagnosisIds) : null,
      stopReason: null,
      stage: 'init',
      cancelReason: null,
      progress: { ...resume },
      pendingArtifactIds: parseIdList(resume.pendingArtifactIds),
    };
  }

  private async checkCancelled(state: CycleState): Promise<boolean> {
    if (state.stopReason !== null) return true;
    if (state.contract.signal?.aborted) {
      state.stopReason = 'cancelled';
      state.cancelReason = 'cancellation signal aborted';
      return true;
    }
    if (state.contract.shouldCancel) {
      try {
        if (await state.contract.shouldCancel()) {
          state.stopReason = 'cancelled';
          state.cancelReason = 'cancellation requested';
          return true;
        }
      } catch (error) {
        state.stopReason = 'interrupted';
        state.cancelReason = error instanceof Error ? error.message : 'cancellation check failed';
        return true;
      }
    }
    return false;
  }

  private applyReserveFailure(state: CycleState, result: RsiReserveResult): void {
    if (result.ok) return;
    if (result.reason === 'cancelled') {
      state.stopReason = 'cancelled';
      state.cancelReason = state.cancelReason ?? 'cancellation requested';
    } else if (result.reason === 'interrupted') {
      state.stopReason = 'interrupted';
      state.cancelReason = state.cancelReason ?? 'execution interrupted';
    } else {
      state.stopReason = 'budget_exhausted';
      state.cancelReason = state.cancelReason ?? `evaluation budget (${state.limit}) exhausted`;
    }
  }

  private async reserveBudget(state: CycleState, stage: string, units = 1): Promise<boolean> {
    if (await this.checkCancelled(state)) return false;
    state.stage = stage;
    if (state.used + units > state.limit) {
      if (state.contract.reserveEvaluation) {
        const result = await state.contract.reserveEvaluation(stage, units);
        if (!result.ok) {
          this.applyReserveFailure(state, result);
          return false;
        }
      }
      state.stopReason = 'budget_exhausted';
      state.cancelReason = state.cancelReason ?? `evaluation budget (${state.limit}) exhausted before ${stage}`;
      return false;
    }
    if (state.contract.reserveEvaluation) {
      const result = await state.contract.reserveEvaluation(stage, units);
      if (!result.ok) {
        this.applyReserveFailure(state, result);
        return false;
      }
    }
    state.used += units;
    return true;
  }

  private async updateCheckpoint(state: CycleState, patch: Record<string, number | string | boolean | null>): Promise<void> {
    state.progress = { ...state.progress, ...patch };
    if (state.stopReason !== null) return;
    if (!state.contract.checkpointUpdate) return;
    const result = await state.contract.checkpointUpdate({ ...state.progress, stage: state.stage });
    if (!result.ok) this.applyReserveFailure(state, result);
  }

  private decorateReport(state: CycleState, report: RsiRunReport): RsiRunReport {
    const stopReason = state.stopReason ?? 'completed';
    const aborted = stopReason === 'cancelled' || stopReason === 'interrupted';
    report.aborted = aborted;
    report.stopReason = stopReason;
    report.stage = state.stage;
    report.budget = {
      limit: state.limit,
      used: state.used,
      remaining: Math.max(0, state.limit - state.used),
      unit: 'evaluation',
    };
    report.targetIds = state.targets ? [...state.targets] : [];
    report.diagnosisIds = state.diagnosisIds ? [...state.diagnosisIds] : [];
    report.cancellation = { requested: aborted, reason: state.cancelReason };
    return report;
  }

  /**
   * Wait for a reflector call, but stop waiting promptly when cancellation is
   * observed so no later stage starts on a cancelled experiment.
   */
  private async raceReflector(
    promise: Promise<ReflectedProposal[]>,
    state: CycleState,
  ): Promise<ReflectedProposal[]> {
    let timer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;
    const cancelled = new Promise<ReflectedProposal[]>((resolve) => {
      const finish = () => { resolve([]); };
      if (state.contract.signal) {
        onAbort = finish;
        if (state.contract.signal.aborted) {
          finish();
          return;
        }
        state.contract.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (state.contract.shouldCancel) {
        timer = setInterval(() => {
          void this.checkCancelled(state).then((isCancelled) => {
            if (isCancelled) finish();
          }).catch(() => finish());
        }, 25);
      }
    });
    try {
      return await Promise.race([promise, cancelled]);
    } finally {
      if (timer) clearInterval(timer);
      if (onAbort) state.contract.signal?.removeEventListener('abort', onAbort);
    }
  }

  private scopePlan(
    weaknesses: readonly Weakness[],
    plan: { diagnoses: DiagnosisRecord[]; hypotheses: HypothesisSpec[]; backlog: ImprovementOpportunity[] },
    state: CycleState,
  ): { weaknesses: Weakness[]; plan: { diagnoses: DiagnosisRecord[]; hypotheses: HypothesisSpec[]; backlog: ImprovementOpportunity[] } } {
    if (!state.targets && !state.diagnosisIds) {
      return { weaknesses: [...weaknesses], plan };
    }
    const diagnoses = plan.diagnoses.filter((diagnosis) => {
      if (state.diagnosisIds && !state.diagnosisIds.has(diagnosis.id)) return false;
      if (state.targets && !state.targets.has(diagnosis.selectedCause.targetId)) return false;
      return true;
    });
    const diagnosisIds = new Set(diagnoses.map((diagnosis) => diagnosis.id));
    const hypotheses = plan.hypotheses.filter((hypothesis) =>
      diagnosisIds.has(hypothesis.diagnosisId)
      && (!state.targets || state.targets.has(hypothesis.targetId)),
    );
    const backlog = plan.backlog.filter((opportunity) =>
      opportunity.diagnosisIds.some((id) => diagnosisIds.has(id))
      && (!state.targets || state.targets.has(opportunity.targetId)),
    );
    const weaknessIds = new Set(diagnoses.map((diagnosis) => diagnosis.weaknessId));
    const scopedWeaknesses = weaknesses.filter((weakness) => weaknessIds.has(weakness.id));
    return { weaknesses: scopedWeaknesses, plan: { diagnoses, hypotheses, backlog } };
  }

  private candidateMatchesScope(candidate: ImprovementCandidate, state: CycleState, allowedWeaknessIds: ReadonlySet<string> | null): boolean {
    if (state.targets) {
      const targetId = targetIdForKnob(candidate.knob);
      if (!state.targets.has(targetId)) return false;
    }
    if (allowedWeaknessIds && state.diagnosisIds) {
      if (candidate.weaknessId === null || !allowedWeaknessIds.has(candidate.weaknessId)) return false;
    }
    return true;
  }

  private async runCycleInternal(experiences: readonly RunExperience[], state: CycleState): Promise<RsiRunReport> {
    await this.loadMetaOverrides();
    const permissions = state.permissions;
    const scoped = state.targets !== null || state.diagnosisIds !== null;
    const autonomy: RsiRunReport['autonomy'] = {
      mode: state.mode,
      canPropose: permissions.canPropose,
      canRunExperiments: permissions.canRunExperiments,
      canStageCanary: permissions.canStageCanary,
      canAutoActivateLowRisk: permissions.canAutoActivateLowRisk,
      maxEvaluationsPerCycle: permissions.maxEvaluationsPerCycle,
    };
    const { training, validation } = splitValidation(experiences);
    if (!permissions.canPropose) {
      if (await this.checkCancelled(state)) {
        return this.decorateReport(state, {
          weaknesses: [], created: [], evaluated: [], canariesStarted: [], promoted: [],
          rolledBack: [], expiredCanaries: [], awaitingApproval: [],
          diagnoses: [], backlog: [], hypotheses: [], autonomy,
        });
      }
      state.stage = 'diagnose';
      const weaknesses = await this.diagnose(training);
      const rawPlan = planImprovements(weaknesses, training, {
        now: this.now(),
        weights: this.metaOverrides.prioritizationWeights,
        activeTargets: await this.activeArtifactTargets(),
      });
      const scopedResult = this.scopePlan(weaknesses, rawPlan, state);
      this.emit({
        type: 'improvement',
        stage: 'diagnose',
        detail: `Observe mode: ${scopedResult.weaknesses.length} weakness(es), ${scopedResult.plan.backlog.length} prioritized opportunity(ies); no experiments or behaviour changes.`,
        candidateId: null,
        status: null,
        result: null,
      });
      return this.decorateReport(state, {
        weaknesses: scopedResult.weaknesses,
        created: [],
        evaluated: [],
        canariesStarted: [],
        promoted: [],
        rolledBack: [],
        expiredCanaries: [],
        awaitingApproval: [],
        diagnoses: scopedResult.plan.diagnoses,
        backlog: scopedResult.plan.backlog,
        hypotheses: scopedResult.plan.hypotheses,
        autonomy,
      });
    }

    if (await this.checkCancelled(state)) {
      return this.decorateReport(state, {
        weaknesses: [], created: [], evaluated: [], canariesStarted: [], promoted: [],
        rolledBack: [], expiredCanaries: [], awaitingApproval: [],
        diagnoses: [], backlog: [], hypotheses: [], autonomy,
      });
    }

    let resolution: { promoted: ImprovementCandidate[]; rolledBack: ImprovementCandidate[]; expired: ImprovementCandidate[]; waiting: ImprovementCandidate[] } = { promoted: [], rolledBack: [], expired: [], waiting: [] };
    let monitoring: { checked: number; rolledBack: ImprovementCandidate[] } = { checked: 0, rolledBack: [] };
    if (permissions.canStageCanary && !scoped) {
      state.stage = 'resolve-canaries';
      resolution = await this.evaluateCanaries(experiences);
      if (await this.checkCancelled(state)) {
        return this.decorateReport(state, {
          weaknesses: [], created: [], evaluated: [], canariesStarted: [], promoted: [], rolledBack: [],
          expiredCanaries: [], awaitingApproval: [], diagnoses: [], backlog: [], hypotheses: [], autonomy,
        });
      }
      state.stage = 'monitor';
      monitoring = await this.monitor(experiences);
      if (await this.checkCancelled(state)) {
        return this.decorateReport(state, {
          weaknesses: [], created: [], evaluated: [], canariesStarted: [],
          promoted: [...resolution.promoted], rolledBack: [...resolution.rolledBack, ...monitoring.rolledBack],
          expiredCanaries: resolution.expired, awaitingApproval: [],
          diagnoses: [], backlog: [], hypotheses: [], autonomy,
        });
      }
    }

    state.stage = 'diagnose';
    const allWeaknesses = await this.diagnose(training);
    if (await this.checkCancelled(state)) {
      return this.decorateReport(state, {
        weaknesses: allWeaknesses, created: [], evaluated: [], canariesStarted: [], promoted: [],
        rolledBack: [], expiredCanaries: [], awaitingApproval: [], autonomy,
      });
    }
    const rawPlan = planImprovements(allWeaknesses, training, {
      now: this.now(),
      weights: this.metaOverrides.prioritizationWeights,
      activeTargets: await this.activeArtifactTargets(),
    });
    const scopedResult = this.scopePlan(allWeaknesses, rawPlan, state);
    const weaknesses = scopedResult.weaknesses;
    const plan = scopedResult.plan;
    if (scoped && plan.diagnoses.length === 0) {
      return this.decorateReport(state, {
        weaknesses: [],
        created: [], evaluated: [], canariesStarted: [],
        promoted: [...resolution.promoted],
        rolledBack: [...resolution.rolledBack, ...monitoring.rolledBack],
        expiredCanaries: resolution.expired, awaitingApproval: [],
        diagnoses: [], backlog: [], hypotheses: [], autonomy,
      });
    }

    const relevantIds = new Set<string>();
    for (const diagnosis of plan.diagnoses) {
      for (const id of diagnosis.evidence.experienceIds) relevantIds.add(id);
    }
    for (const weakness of weaknesses) {
      for (const id of weakness.evidence) relevantIds.add(id);
    }
    const scopedTraining = scoped && relevantIds.size > 0
      ? training.filter((experience) => relevantIds.has(experience.id))
      : training;
    const scopedValidation = scoped && relevantIds.size > 0
      ? validation.filter((experience) => relevantIds.has(experience.id))
      : validation;
    const allowedWeaknessIds = state.diagnosisIds
      ? new Set(plan.diagnoses.map((diagnosis) => diagnosis.weaknessId))
      : null;

    let reflectedProposals: ReflectedProposal[] = [];
    if (this.options.reflector && (weaknesses.length > 0 || (!scoped && training.length >= 6))) {
      if (!(await this.reserveBudget(state, 'reflector'))) {
        return this.decorateReport(state, {
          weaknesses, created: [], evaluated: [], canariesStarted: [], promoted: [],
          rolledBack: [...monitoring.rolledBack], expiredCanaries: resolution.expired, awaitingApproval: [],
          diagnoses: plan.diagnoses, backlog: plan.backlog, hypotheses: plan.hypotheses, autonomy,
        });
      }
      if (await this.checkCancelled(state)) {
        return this.decorateReport(state, {
          weaknesses, created: [], evaluated: [], canariesStarted: [], promoted: [],
          rolledBack: [...monitoring.rolledBack], expiredCanaries: resolution.expired, awaitingApproval: [],
          diagnoses: plan.diagnoses, backlog: plan.backlog, hypotheses: plan.hypotheses, autonomy,
        });
      }
      try {
        const digest = buildDiagnosticDigest({
          experiences: scopedTraining,
          weaknesses,
          policy: await this.effectivePolicy(),
          candidates: await this.candidates(),
          experiments: await this.experiments(),
        });
        const reflectionPromise = Promise.resolve(this.options.reflector(digest, { signal: state.contract.signal }));
        const proposals = await this.raceReflector(reflectionPromise, state);
        if (state.stopReason === null) reflectedProposals = proposals;
      } catch (error) {
        if (state.stopReason === null) console.warn('[rsi] reflector failed; falling back to heuristics', error);
      }
      if (await this.checkCancelled(state)) {
        return this.decorateReport(state, {
          weaknesses, created: [], evaluated: [], canariesStarted: [], promoted: [],
          rolledBack: [...monitoring.rolledBack], expiredCanaries: resolution.expired, awaitingApproval: [],
          diagnoses: plan.diagnoses, backlog: plan.backlog, hypotheses: plan.hypotheses, autonomy,
        });
      }
      if (state.stopReason === 'budget_exhausted') {
        return this.decorateReport(state, {
          weaknesses, created: [], evaluated: [], canariesStarted: [], promoted: [],
          rolledBack: [...monitoring.rolledBack], expiredCanaries: resolution.expired, awaitingApproval: [],
          diagnoses: plan.diagnoses, backlog: plan.backlog, hypotheses: plan.hypotheses, autonomy,
        });
      }
    }

    state.stage = 'propose';
    if (await this.checkCancelled(state)) {
      return this.decorateReport(state, {
        weaknesses, created: [], evaluated: [], canariesStarted: [], promoted: [],
        rolledBack: [...monitoring.rolledBack], expiredCanaries: resolution.expired, awaitingApproval: [],
        diagnoses: plan.diagnoses, backlog: plan.backlog, hypotheses: plan.hypotheses, autonomy,
      });
    }
    const created = await this.propose(weaknesses, scopedTraining, reflectedProposals, {
      ...(state.targets ? { allowedTargets: state.targets } : {}),
      ...(allowedWeaknessIds ? { allowedWeaknesses: allowedWeaknessIds } : {}),
    });
    const createdIds = new Set(created.map((item) => item.id));
    await this.updateCheckpoint(state, { createdCandidateIds: JSON.stringify([...new Set([...parseIdList(state.progress.createdCandidateIds), ...createdIds])]) });

    // Resume previously created, not-yet-evaluated candidates from a checkpoint.
    const resumedCandidateIds = parseIdList(state.progress.createdCandidateIds).filter((id) => !createdIds.has(id));
    const evaluatedIds = new Set(parseIdList(state.progress.evaluatedCandidateIds));
    const workCandidates: ImprovementCandidate[] = [...created];
    if (resumedCandidateIds.length > 0) {
      const all = await this.candidates();
      for (const id of resumedCandidateIds) {
        const candidate = all.find((item) => item.id === id);
        if (candidate && (candidate.status === 'proposed' || candidate.status === 'inconclusive') && this.candidateMatchesScope(candidate, state, allowedWeaknessIds)) {
          workCandidates.push(candidate);
        }
      }
    }

    const evaluated: ImprovementCandidate[] = [];
    const canariesStarted: ImprovementCandidate[] = [];
    const awaitingApproval: ImprovementCandidate[] = [];

    const alreadyRunning = Boolean((await this.effectivePolicy()).canary)
      || (await this.candidates()).some((candidate) => candidate.status === 'canary');
    let canaryBudget = alreadyRunning ? 0 : 1;

    for (const candidate of workCandidates) {
      if (await this.checkCancelled(state)) break;
      if (evaluatedIds.has(candidate.id)) {
        evaluated.push(candidate);
        continue;
      }
      if (!(await this.reserveBudget(state, 'candidate-evaluate'))) break;
      if (await this.checkCancelled(state)) break;
      const measured = await this.evaluate(candidate.id, scopedValidation);
      evaluated.push(measured);
      evaluatedIds.add(measured.id);
      await this.updateCheckpoint(state, {
        evaluatedCandidateIds: JSON.stringify([...evaluatedIds]),
        lastEvaluatedCandidateId: measured.id,
      });
      if (await this.checkCancelled(state)) break;
      if (measured.status === 'failed') continue;
      if (!permissions.canStageCanary) {
        if (measured.status === 'passed') awaitingApproval.push(measured);
        continue;
      }
      if (canaryBudget <= 0) continue;
      if (!(await this.reserveBudget(state, 'canary-start'))) break;
      if (await this.checkCancelled(state)) break;
      const canary = await this.startCanary(measured.id, undefined, state.mode);
      if (canary.status === 'canary') {
        canariesStarted.push(canary);
        canaryBudget -= 1;
      } else if (canary.status === 'approved') {
        awaitingApproval.push(canary);
      }
    }

    // If no brand-new candidate consumed the canary slot, advance an existing eligible candidate.
    if (permissions.canStageCanary && canaryBudget > 0 && state.stopReason === null) {
      const queued = (await this.candidates())
        .filter((candidate) => !createdIds.has(candidate.id))
        .filter((candidate) => this.candidateMatchesScope(candidate, state, allowedWeaknessIds))
        .filter((candidate) =>
          candidate.status === 'proposed'
          || candidate.status === 'inconclusive'
          || (candidate.status === 'approved' && Boolean(candidate.approvedBy)),
        )
        .sort((left, right) => right.updatedAt - left.updatedAt);

      for (const candidate of queued) {
        if (canaryBudget <= 0) break;
        if (await this.checkCancelled(state)) break;
        if (!(await this.reserveBudget(state, 'canary-start'))) break;
        if (await this.checkCancelled(state)) break;
        const canary = await this.startCanary(candidate.id, undefined, state.mode);
        if (canary.status === 'canary') {
          canariesStarted.push(canary);
          canaryBudget -= 1;
        } else if (canary.status === 'approved') {
          awaitingApproval.push(canary);
        }
      }
    }

    if (state.stopReason === null) {
      await this.ledgerBestEffort((ledger) => ledger.observe(scoped ? scopedTraining : experiences, { now: this.now() }));
    }

    return this.decorateReport(state, {
      weaknesses,
      created,
      evaluated,
      canariesStarted,
      promoted: [...resolution.promoted],
      rolledBack: [...resolution.rolledBack, ...monitoring.rolledBack],
      expiredCanaries: resolution.expired,
      awaitingApproval,
      diagnoses: plan.diagnoses,
      backlog: plan.backlog,
      hypotheses: plan.hypotheses,
      autonomy,
    });
  }

  /** Target ids that already have an active artifact (used to avoid duplicate backlog work). */
  private async activeArtifactTargets(): Promise<string[]> {
    try {
      const registry = new ArtifactRegistry(this.store, this.scope, this.now);
      return (await registry.activeAll()).map((artifact) => artifact.targetId);
    } catch {
      return [];
    }
  }

  /** Attribute runtime executions to activated improvements and update proof status. */
  async observeEffects(experiences: readonly RunExperience[]): Promise<void> {
    await this.ledgerBestEffort((ledger) => ledger.observe(experiences, { now: this.now() }));
  }

  /**
   * Extended cycle: the existing harness lifecycle plus structured diagnosis,
   * competing hypotheses, artifact staging, independent contract validation,
   * gated class-A activation, reviewable class-C patches and bounded
   * meta-improvement proposals. Autonomy mode permissions are enforced here.
   */
  async runFullCycle(experiences: readonly RunExperience[], contract: RsiCycleContract = {}): Promise<RsiRunReport> {
    const state = this.createCycleState(contract);
    await this.loadMetaOverrides();
    const permissions = state.permissions;
    const scoped = state.targets !== null || state.diagnosisIds !== null;
    const base = await this.runCycleInternal(experiences, state);
    const report: RsiRunReport = {
      ...base,
      artifactsStaged: [],
      artifactsActivated: [],
      artifactsReview: [],
      artifactsRejected: [],
      artifactsRolledBack: [],
      metaProposals: [],
    };
    if (!permissions.canPropose || !permissions.canRunExperiments) return this.decorateReport(state, report);
    if (state.stopReason !== null) return this.decorateReport(state, report);

    const { training } = splitValidation(experiences);
    const rawPlan = base.diagnoses && base.backlog && base.hypotheses
      ? { diagnoses: base.diagnoses, backlog: base.backlog, hypotheses: base.hypotheses }
      : planImprovements(base.weaknesses, training, {
        now: this.now(),
        weights: this.metaOverrides.prioritizationWeights,
        activeTargets: await this.activeArtifactTargets(),
      });
    const scopedResult = this.scopePlan(base.weaknesses, rawPlan, state);
    const plan = scopedResult.plan;
    report.weaknesses = scopedResult.weaknesses;
    report.diagnoses = plan.diagnoses;
    report.backlog = plan.backlog;
    report.hypotheses = plan.hypotheses;

    const relevantIds = new Set<string>();
    for (const diagnosis of plan.diagnoses) for (const id of diagnosis.evidence.experienceIds) relevantIds.add(id);
    for (const weakness of scopedResult.weaknesses) for (const id of weakness.evidence) relevantIds.add(id);
    const scopedTraining = scoped && relevantIds.size > 0
      ? training.filter((experience) => relevantIds.has(experience.id))
      : training;
    const scopedValidation = scoped && relevantIds.size > 0
      ? splitValidation(experiences).validation.filter((experience) => relevantIds.has(experience.id))
      : splitValidation(experiences).validation;
    void scopedValidation;

    const registry = new ArtifactRegistry(this.store, this.scope, this.now);
    const existing = await registry.list();
    const activeTargets = existing.filter((artifact) => artifact.status === 'active').map((artifact) => artifact.targetId);
    const stagedTargets = existing
      .filter((artifact) => artifact.status === 'staged' || artifact.status === 'review_required' || artifact.status === 'evaluation_failed')
      .map((artifact) => artifact.targetId);
    const drafts = synthesizeArtifactDrafts({
      diagnoses: plan.diagnoses,
      hypotheses: plan.hypotheses,
      backlog: plan.backlog,
      weaknesses: report.weaknesses,
      activeTargets,
      stagedTargets,
      sourcePatchProposer: this.options.sourcePatchProposer,
      maxDrafts: Math.max(1, permissions.maxEvaluationsPerCycle),
    }).filter((draft) => {
      if (state.targets && !state.targets.has(draft.targetId)) return false;
      if (state.diagnosisIds) {
        const hypothesisId = draft.provenance?.hypothesisId ?? null;
        if (hypothesisId !== null && !plan.hypotheses.some((hypothesis) => hypothesis.id === hypothesisId)) return false;
      }
      return true;
    });

    const clearPending = async (artifactId: string): Promise<void> => {
      state.pendingArtifactIds = state.pendingArtifactIds.filter((id) => id !== artifactId);
      await this.updateCheckpoint(state, { pendingArtifactIds: JSON.stringify(state.pendingArtifactIds) });
    };
    const addPending = async (artifactId: string): Promise<void> => {
      if (!state.pendingArtifactIds.includes(artifactId)) state.pendingArtifactIds.push(artifactId);
      await this.updateCheckpoint(state, { pendingArtifactIds: JSON.stringify(state.pendingArtifactIds) });
    };

    const processArtifact = async (artifact: ImprovementArtifact, alreadyReserved: boolean): Promise<void> => {
      if (await this.checkCancelled(state)) return;
      state.stage = 'artifact-validate';
      let current = artifact;
      if (current.status === 'review_required') {
        if (!report.artifactsReview!.some((item) => item.id === current.id)) report.artifactsReview!.push(current);
        await clearPending(current.id);
        return;
      }
      if (current.status === 'staged' || current.status === 'evaluation_failed') {
        if (!alreadyReserved && !(await this.reserveBudget(state, 'artifact-validation'))) return;
        if (await this.checkCancelled(state)) return;
        const validated = await validateAndRecordArtifact({
          store: this.store,
          scope: this.scope,
          artifact: current,
          now: this.now,
        });
        current = validated.artifact;
        const evaluation = validated.validation;
        await this.ledgerBestEffort((ledger) => ledger.recordArtifactEvaluated(current, {
          passed: evaluation.passed,
          evaluationId: evaluation.evaluationId ?? `validation:${current.id}`,
          summary: evaluation.reason,
          results: { checksPassed: evaluation.checks.length, score: evaluation.score ?? 0 },
        }));
        if (await this.checkCancelled(state)) return;
        if (!evaluation.passed) {
          if (!report.artifactsRejected!.some((item) => item.id === current.id)) report.artifactsRejected!.push(current);
          await clearPending(current.id);
          return;
        }
      }
      if (permissions.canAutoActivateLowRisk && current.riskClass === 'A' && current.status === 'staged' && current.validation?.passed) {
        if (await this.checkCancelled(state)) return;
        await addPending(current.id);
        if (await this.checkCancelled(state)) return;
        try {
          const outcome = await registry.activate(current.id, {
            allowAuto: true,
            reason: 'Auto-activated after contract and consumer validation under the autonomy mode.',
          });
          if (await this.checkCancelled(state)) {
            // Cancellation was observed immediately after activation: undo it.
            const rollback = await registry.rollback(current.targetId, 'Rolled back: cancellation observed immediately after activation.');
            await this.ledgerBestEffort((ledger) => ledger.recordArtifactRolledBack(rollback.rolledBack, rollback.activation, rollback.restored));
            report.artifactsRolledBack!.push(rollback.rolledBack);
            await clearPending(current.id);
            return;
          }
          report.artifactsActivated!.push(outcome.artifact);
          await this.ledgerBestEffort((ledger) => ledger.recordArtifactActivated(outcome.artifact, outcome.activation));
          await clearPending(current.id);
        } catch (error) {
          if (state.stopReason === null) console.warn('[rsi] artifact auto-activation skipped', error);
          await clearPending(current.id);
        }
      } else {
        await clearPending(current.id);
      }
    };

    // Resume artifacts that were staged/reserved before an interruption without reserving again.
    const resumedPending = [...state.pendingArtifactIds];
    for (const artifactId of resumedPending) {
      if (await this.checkCancelled(state)) break;
      const artifact = await registry.get(artifactId);
      if (!artifact) {
        await clearPending(artifactId);
        continue;
      }
      if (state.targets && !state.targets.has(artifact.targetId)) {
        await clearPending(artifactId);
        continue;
      }
      if (!report.artifactsStaged!.some((item) => item.id === artifact.id)) report.artifactsStaged!.push(artifact);
      await processArtifact(artifact, true);
    }
    if (state.stopReason !== null) return this.decorateReport(state, report);

    for (const draft of drafts) {
      if (await this.checkCancelled(state)) break;
      // One unit covers staging + validation + optional activation for this artifact.
      if (!(await this.reserveBudget(state, 'artifact-stage'))) break;
      if (await this.checkCancelled(state)) break;
      let artifact: ImprovementArtifact;
      state.stage = 'artifact-stage';
      try {
        artifact = await registry.stage(draft);
      } catch (error) {
        if (state.stopReason === null) console.warn('[rsi] artifact stage skipped', error);
        continue;
      }
      report.artifactsStaged!.push(artifact);
      await addPending(artifact.id);
      await this.ledgerBestEffort((ledger) => ledger.recordArtifactStaged(artifact));
      if (await this.checkCancelled(state)) break;
      await processArtifact(artifact, true);
    }

    // Meta-improvement is skipped for narrowly scoped experiments.
    if (!scoped && state.stopReason === null) {
      state.stage = 'meta';
      try {
        const artifactsNow = await registry.list();
        const candidatesNow = await this.candidates();
        const experimentsNow = await this.experiments();
        const ledgerNow = await this.effectLedger().list();
        const metrics = computeRsiSelfMetrics({
          candidates: candidatesNow,
          experiments: experimentsNow,
          artifacts: artifactsNow,
          ledger: ledgerNow,
          weaknessesDetected: report.weaknesses.length,
          diagnosesCreated: plan.diagnoses.length,
          hypothesesGenerated: plan.hypotheses.length,
          now: this.now(),
        });
        const currentMeta = await activeMetaPolicy(artifactsNow);
        const proposals = proposeMetaImprovements(metrics, currentMeta, { now: this.now() })
          .slice(0, Math.max(1, permissions.maxEvaluationsPerCycle));
        report.metaProposals = proposals;
        let metaPending = artifactsNow.some((artifact) => artifact.targetId === 'meta.rsi_policy' && (artifact.status === 'active' || artifact.status === 'staged' || artifact.status === 'review_required'));
        for (const proposal of proposals) {
          if (metaPending) break;
          if (await this.checkCancelled(state)) break;
          if (!(await this.reserveBudget(state, 'meta-proposal'))) break;
          if (await this.checkCancelled(state)) break;
          try {
            const artifact = await registry.stage({
              targetId: 'meta.rsi_policy',
              type: 'meta_policy',
              payload: proposal.payload,
              note: proposal.title,
              provenance: {
                candidateId: null,
                hypothesisId: null,
                origin: 'meta',
                parentIds: [],
                generation: 0,
                weaknessId: null,
                evidenceIds: proposal.evidence,
              },
            });
            report.artifactsStaged!.push(artifact);
            await this.ledgerBestEffort((ledger) => ledger.recordArtifactStaged(artifact));
            if (await this.checkCancelled(state)) break;
            const validated = await validateAndRecordArtifact({ store: this.store, scope: this.scope, artifact, now: this.now });
            await this.ledgerBestEffort((ledger) => ledger.recordArtifactEvaluated(validated.artifact, {
              passed: validated.validation.passed,
              evaluationId: validated.validation.evaluationId ?? `meta-validation:${artifact.id}`,
              summary: validated.validation.reason,
              results: { score: validated.validation.score ?? 0 },
            }));
            if (!validated.validation.passed) report.artifactsRejected!.push(validated.artifact);
            metaPending = true;
          } catch (error) {
            if (state.stopReason === null) console.warn('[rsi] meta proposal skipped', error);
          }
        }
      } catch (error) {
        if (state.stopReason === null) console.warn('[rsi] meta metrics failed', error);
      }
    }

    if (state.stopReason === null) {
      await this.ledgerBestEffort((ledger) => ledger.observe(scoped ? scopedTraining : experiences, { now: this.now() }));
    }
    return this.decorateReport(state, report);
  }

  /**
   * Execute at most one queued experiment with lease/checkpoint/cancel/budget
   * semantics from the durable queue. Used by background maintenance workers.
   */
  async runQueuedExperiment(
    workerId: string,
    experiences: readonly RunExperience[],
  ): Promise<{ item: ExperimentQueueItem; report: RsiRunReport | null } | null> {
    await this.loadMetaOverrides();
    const permissions = permissionsForMode(this.autonomyMode());
    if (!permissions.canRunExperiments) return null;
    const queue = new ExperimentQueue(this.store, this.scope, this.now);
    const item = await queue.claimNext({
      workerId,
      maxConcurrent: permissions.maxConcurrentExperiments,
    });
    if (!item) return null;
    if (item.cancelRequested || item.status === 'cancelled') {
      const final = item.status === 'cancelled'
        ? item
        : await queue.complete(item.id, { verdict: 'cancelled', summary: 'Cancelled before starting.' });
      return { item: final, report: null };
    }
    // A stale or more permissive job record cannot raise the authority that is
    // configured now: the declared mode is clamped against the engine's mode.
    const authorityMode = this.autonomyMode();
    const declaredMode = item.policyConstraints.autonomyMode;
    const effective = effectiveAutonomy(authorityMode, declaredMode);
    if (!effective.permissions.canRunExperiments) {
      const failed = await queue.fail(
        item.id,
        `Autonomy mode ${effective.mode} does not permit experiments (job declared ${declaredMode ?? authorityMode}).`,
        false,
      );
      return { item: failed, report: null };
    }
    const targetIds = item.policyConstraints.targetIds && item.policyConstraints.targetIds.length > 0
      ? item.policyConstraints.targetIds
      : item.targetId
        ? [item.targetId]
        : undefined;
    const diagnosisIds = item.diagnosisIds.length > 0
      ? item.diagnosisIds
      : item.policyConstraints.diagnosisIds;
    try {
      await queue.checkpoint(item.id, { checkpoint: { ...(item.checkpoint ?? {}), stage: 'running' }, evaluationsDelta: 0 });
      const contract: RsiCycleContract = {
        ...(targetIds ? { targetIds } : {}),
        ...(diagnosisIds && diagnosisIds.length > 0 ? { diagnosisIds } : {}),
        evaluationBudget: item.evaluationBudget,
        evaluationsAlreadyUsed: item.evaluationsUsed,
        autonomyMode: effective.mode,
        ...(item.policyConstraints.canStageCanary === false ? { canStageCanary: false } : {}),
        ...(item.policyConstraints.canAutoActivateLowRisk === false ? { canAutoActivateLowRisk: false } : {}),
        shouldCancel: async () => {
          const current = await queue.get(item.id);
          return current === null
            || current.cancelRequested
            || current.status === 'cancelling'
            || current.status === 'cancelled'
            || current.status === 'budget_exhausted';
        },
        reserveEvaluation: async (stage, units) => {
          const updated = await queue.reserveEvaluation(item.id, { units, stage });
          if (updated.status === 'cancelled') return { ok: false, reason: 'cancelled' };
          if (updated.status === 'budget_exhausted') return { ok: false, reason: 'budget_exhausted' };
          if (updated.status === 'interrupted') return { ok: false, reason: 'interrupted' };
          return { ok: true };
        },
        checkpointUpdate: async (checkpoint) => {
          const updated = await queue.checkpoint(item.id, { checkpoint, evaluationsDelta: 0 });
          if (updated.status === 'cancelled') return { ok: false, reason: 'cancelled' };
          if (updated.status === 'budget_exhausted') return { ok: false, reason: 'budget_exhausted' };
          return { ok: true };
        },
        resumeCheckpoint: item.checkpoint,
      };
      const report = await this.runFullCycle(experiences, contract);
      const current = await queue.get(item.id);
      if (report.aborted || report.stopReason === 'cancelled' || report.stopReason === 'interrupted') {
        if (current === null) return { item, report };
        if (current.status === 'running' || current.status === 'cancelling') {
          await queue.cancel(item.id, report.cancellation?.reason ?? 'cancelled');
          const final = await queue.complete(item.id, { verdict: 'cancelled', summary: report.cancellation?.reason ?? 'Cancelled.' });
          return { item: final, report };
        }
        return { item: current, report };
      }
      if (report.stopReason === 'budget_exhausted') {
        if (current === null) return { item, report };
        if (current.status === 'running' || current.status === 'cancelling') {
          const exhausted = await queue.reserveEvaluation(item.id, { units: 1, stage: 'budget_exhausted' });
          return { item: exhausted, report };
        }
        return { item: current, report };
      }
      const checkpoint: Record<string, number | string | boolean | null> = {
        stage: 'validated',
        candidatesCreated: report.created.length,
        candidatesEvaluated: report.evaluated.length,
        artifactsStaged: report.artifactsStaged?.length ?? 0,
        artifactsActivated: report.artifactsActivated?.length ?? 0,
        artifactsRolledBack: report.artifactsRolledBack?.length ?? 0,
        budgetUsed: report.budget?.used ?? 0,
        budgetLimit: report.budget?.limit ?? item.evaluationBudget,
        ...(targetIds ? { targetIds: targetIds.join(',') } : {}),
      };
      const validated = await queue.markValidated(item.id, checkpoint);
      if (validated.status !== 'validated') return { item: validated, report };
      const finished = await queue.complete(item.id, {
        verdict: (report.artifactsActivated?.length ?? 0) > 0
          ? 'activated'
          : report.created.length > 0 || (report.artifactsStaged?.length ?? 0) > 0
            ? 'staged'
            : 'no-change',
        summary: `${report.created.length} candidate(s), ${report.artifactsStaged?.length ?? 0} artifact(s) staged, ${report.artifactsActivated?.length ?? 0} activated, budget ${report.budget?.used ?? 0}/${report.budget?.limit ?? item.evaluationBudget}.`,
      });
      return { item: finished, report };
    } catch (error) {
      const failed = await queue.fail(item.id, error instanceof Error ? error.message : 'queued experiment failed');
      return { item: failed, report: null };
    }
  }

  /* ── internals ──────────────────────────────────────────────────────── */

  /**
   * The patch this candidate replaced, read from policy history.
   *
   * The version written by this candidate's own promotion (or canary) carries
   * the patch; the version just before it carries what that patch overrode.
   * Retention can trim the record, so a recorded rollback value is the fallback.
   */
  private async patchBefore(candidate: ImprovementCandidate): Promise<PolicyPatch | null> {
    const versions = await this.versions();
    let index = -1;
    for (let cursor = versions.length - 1; cursor >= 0; cursor -= 1) {
      const record = versions[cursor];
      if (record.candidateId !== candidate.id) continue;
      if (record.action !== 'promote' && record.action !== 'canary') continue;
      index = cursor;
      break;
    }
    const prior = index > 0
      ? versions[index - 1].patches.find(
        (patch) => patchTargetKey(patch) === patchTargetKey(candidate.patch),
      )
      : undefined;
    if (prior) return prior;
    if (
      candidate.rollback
      && validatePatch(candidate.rollback) === null
      && patchTargetKey(candidate.rollback) === patchTargetKey(candidate.patch)
    ) {
      return candidate.rollback;
    }
    return null;
  }

  private async requireCandidate(candidateId: string): Promise<ImprovementCandidate> {
    const candidate = (await this.candidates()).find((item) => item.id === candidateId);
    if (!candidate) throw new Error(`Unknown improvement candidate: ${candidateId}`);
    return candidate;
  }

  private async writeVersion(input: {
    patches: PolicyPatch[];
    canary: CanaryPolicy | null;
    candidateId: string | null;
    action: PolicyVersionRecord['action'];
    note: string;
  }): Promise<PolicyVersionRecord> {
    const versions = await this.versions();
    /*
     * Versions used to be numbered by `versions.length + 1`. Once the store hit
     * its retention cap the oldest record was trimmed on every write, so the
     * length — and therefore the number — stopped advancing and each new policy
     * overwrote the previous record's id. Deriving the next number from the
     * highest existing version keeps numbering monotonic across retention.
     */
    let nextNumber = versions.reduce((max, record) => Math.max(max, versionNumber(record)), 0) + 1;
    const taken = new Set(versions.map((record) => record.version));
    while (taken.has(`v${nextNumber}`)) nextNumber += 1;

    const record: PolicyVersionRecord = {
      id: `${this.scope}:v${nextNumber}`,
      version: `v${nextNumber}`,
      scope: this.scope,
      createdAt: this.now(),
      candidateId: input.candidateId,
      action: input.action,
      patches: input.patches,
      canary: input.canary,
      note: input.note,
    };
    await this.store.upsert('versions', record);
    return record;
  }
}

function versionNumber(record: PolicyVersionRecord): number {
  const parsed = Number(record.version.replace(/^v/, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

const EVALUATION_SPEC_LABEL = 'matched treated/control runs per task category, with sample counts, cost regression and a categorical regression guard';

function verdictLabel(result: EvaluationResult): string {
  if (result.verdict === 'inconclusive') return 'Inconclusive';
  return result.passed ? 'Passed' : 'Failed';
}

/** Identify the policy slot a patch writes to, not its value. */
function patchTargetKey(patch: PolicyPatch): string {
  if (patch.knob === 'prompt.strategy') {
    return `${patch.knob}:${(patch.value as StrategyPatchValue).id}`;
  }
  return patch.knob;
}

function patchSignature(patch: PolicyPatch): string {
  if (patch.knob === 'prompt.strategy' && patch.value && typeof patch.value === 'object') {
    const strat = patch.value as StrategyPatchValue;
    return `${patch.knob}:${strat.id}:${strat.rule}`;
  }
  return `${patch.knob}:${JSON.stringify(patch.value)}`;
}

function patchAlreadyActive(patches: readonly PolicyPatch[], patch: PolicyPatch): boolean {
  if (patch.knob === 'prompt.strategy') {
    const next = patch.value as StrategyPatchValue;
    return patches.some((item) => {
      if (item.knob !== 'prompt.strategy') return false;
      const active = item.value as StrategyPatchValue;
      return active.id === next.id && active.rule === next.rule;
    });
  }
  const active = patches.find((item) => item.knob === patch.knob);
  if (!active) return false;
  return JSON.stringify(active.value) === JSON.stringify(patch.value);
}

function withoutOverriddenPatch(patches: readonly PolicyPatch[], candidate: ImprovementCandidate): PolicyPatch[] {
  if (candidate.knob === 'prompt.strategy') {
    const targetId = (candidate.patch.value as StrategyPatchValue).id;
    return patches.filter(
      (patch) => patch.knob !== 'prompt.strategy' || (patch.value as StrategyPatchValue).id !== targetId,
    );
  }
  return patches.filter((patch) => patch.knob !== candidate.knob);
}

function capStrategyPatches(patches: readonly PolicyPatch[]): PolicyPatch[] {
  const strategies = patches.filter((patch) => patch.knob === 'prompt.strategy');
  if (strategies.length <= MAX_ACTIVE_STRATEGIES) return [...patches];
  const dropCount = strategies.length - MAX_ACTIVE_STRATEGIES;
  const dropped = new Set(strategies.slice(0, dropCount));
  return patches.filter((patch) => !dropped.has(patch));
}

function hypothesisFor(weakness: Weakness, patch: PolicyPatch): string {
  switch (patch.knob) {
    case 'prompt.verification':
      return `If the harness requires a passing check after file changes, the ${weakness.kind.replace(/_/g, ' ')} rate will fall.`;
    case 'prompt.tool_use':
      return 'If the agent is told to change approach after a failure, repeated tool failures will fall.';
    case 'prompt.context':
      return 'If long tasks inspect external context first, fewer runs will fail from missing context.';
    case 'prompt.strategy':
      return `If the harness enforces "${(patch.value as StrategyPatchValue).rule}", matched outcomes will improve.`;
    case 'retry.repeat_advice':
      return 'If the runtime warns about an identical call earlier, wasted repeated calls will fall.';
    case 'rlm.threshold':
      return typeof patch.value === 'number' && patch.value < 0.85
        ? 'If recursive exploration activates earlier on context-heavy tasks, failure rates will drop.'
        : 'If recursive exploration is recommended later, unproductive recursive calls will fall without losing useful ones.';
    case 'tool.preference':
      return 'If tools with a reliable record here are named, tool failures will fall.';
    default:
      return `A change to ${patch.knob} will address: ${weakness.description}`;
  }
}

function risksFor(weakness: Weakness, patch: PolicyPatch): string[] {
  const risks = ['Adds prompt tokens to every affected run.'];
  if (patch.knob === 'prompt.verification') risks.push('May add an extra verification step and latency.');
  if (patch.knob === 'tool.preference') risks.push('Could bias tool choice away from a better alternative on a different task.');
  if (patch.knob === 'rlm.threshold') risks.push('May shift when recursive exploration activates across borderline context sizes.');
  if (patch.knob === 'retry.repeat_advice') risks.push('Could stop a legitimate retry that would have succeeded.');
  if (patch.knob === 'prompt.strategy') risks.push('Adds one targeted instruction line to matching turns.');
  if (weakness.occurrences < 4) risks.push('Evidence is thin; the association may not hold on unseen tasks.');
  return risks;
}

function rollbackFor(
  patch: PolicyPatch,
  harness: HarnessOverrides,
  patches: readonly PolicyPatch[] = [],
): PolicyPatch | null {
  // Prefer the value this slot held when the candidate was proposed.
  const overridden = patches.find((item) => patchTargetKey(item) === patchTargetKey(patch));
  if (overridden) return { ...overridden };
  switch (patch.knob) {
    case 'rlm.threshold':
      return { knob: 'rlm.threshold', value: harness.rlmThreshold };
    case 'retry.repeat_advice':
      return { knob: 'retry.repeat_advice', value: harness.repeatAdviceAt };
    case 'tool.preference':
      return harness.preferredTools.length > 0
        ? { knob: 'tool.preference', value: harness.preferredTools }
        : null;
    default:
      // Removing a flag or strategy patch restores the baseline.
      return null;
  }
}

/** Build the concrete patch for a knob from measured evidence. */
function patchFor(
  knob: PolicyPatch['knob'],
  weakness: Weakness,
  training: readonly RunExperience[],
  harness: HarnessOverrides,
): PolicyPatch | null {
  switch (knob) {
    case 'prompt.verification':
      return { knob, value: 'strict' };
    case 'prompt.tool_use':
      return {
        knob,
        value: weakness.kind === 'invalid_arguments' ? 'schema_first' : 'inspect_before_retry',
      };
    case 'prompt.context':
      return {
        knob,
        value: weakness.kind === 'search_thin' ? 'search_before_open' : 'outline_first',
        ...(weakness.kind === 'search_thin' && weakness.categories.length > 0
          ? { categories: weakness.categories }
          : {}),
      };
    case 'retry.repeat_advice':
      return { knob, value: Math.max(1, harness.repeatAdviceAt - 1) };
    case 'rlm.threshold': {
      const next = weakness.kind === 'rlm_underused'
        ? Math.max(0.5, harness.rlmThreshold - 0.15)
        : Math.min(1.2, harness.rlmThreshold + 0.15);
      return { knob, value: Number(next.toFixed(2)) };
    }
    case 'prompt.strategy': {
      const cat = weakness.categories[0];
      if (!cat) return null;
      const reliable = reliableTools(training, cat);
      const id = `strat-${weakness.kind}-${cat}`.slice(0, 64);
      const rule = weakness.kind === 'token_bloat'
        ? `For ${cat} tasks, keep tool calls concise and verify incremental progress early before expanding scope.`
        : weakness.kind === 'user_correction_rate'
          ? `Restate stated constraints and verify output assumptions against the user prompt before finalizing.`
          : `For ${cat} tasks, inspect existing state first${reliable.length ? ` (preferring ${reliable.join(', ')})` : ''} and verify results before finishing.`;
      return {
        knob,
        value: {
          id,
          rule,
          categories: weakness.categories,
        },
        categories: weakness.categories,
      };
    }
    case 'tool.preference': {
      const reliable = reliableTools(training, weakness.categories[0], weakness.signature, 3);
      if (reliable.length === 0) return null;
      return { knob, value: reliable };
    }
    default:
      return null;
  }
}

function reliableTools(
  training: readonly RunExperience[],
  category?: Weakness['categories'][number],
  excludeTool?: string,
  minCalls = 2,
): string[] {
  const stats = new Map<string, { ok: number; total: number }>();
  for (const experience of training) {
    if (category && experience.category !== category) continue;
    for (const tool of experience.tools) {
      if (!isObservedTool(tool)) continue;
      const entry = stats.get(tool.name) ?? { ok: 0, total: 0 };
      entry.total += 1;
      if (tool.status === 'success') entry.ok += 1;
      stats.set(tool.name, entry);
    }
  }
  return [...stats.entries()]
    .filter(([name, entry]) => name !== excludeTool && entry.total >= minCalls && entry.ok / entry.total >= 0.8)
    .sort((left, right) => right[1].ok / right[1].total - left[1].ok / left[1].total)
    .map(([name]) => name)
    .slice(0, 3);
}
