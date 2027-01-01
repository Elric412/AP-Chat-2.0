/**
 * Intelligence OS facade.
 *
 * The nine pillars compose here through one store, one budget and one event
 * journal. This is a composition root, not a tenth subsystem and not a second
 * execution engine: mission objectives still run in the existing Chat, Agent,
 * Research, Swarm and Job runtimes through a caller-supplied link.
 */

import type {
  ActionContract,
  ActionOutcome,
  BudgetLimits,
  CapabilityRecord,
  CapabilitySpec,
  CognitivePlan,
  EnvironmentGraph,
  Episode,
  EvidenceRecord,
  EvidenceStrength,
  Experiment,
  FindingSeverity,
  ImprovementHypothesis,
  Mission,
  MissionDraft,
  ObservationSet,
  OutcomeContract,
  RehearsalResult,
  RehearsalSpec,
  StewardConfig,
  StewardEvent,
  StewardFinding,
  TaskSignals,
} from './types';
import type { CapabilityInventory } from './capability';
import type { TaskFeatures } from './cognition';
import { budget } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { clamp01, refusal } from './util';
import { BudgetAllocator } from './allocator';
import { MissionEngine, objectiveReadiness } from './mission';
import { EnvironmentTwin, predictImpact } from './environment';
import { ActionEngine, EvidenceGraph, type Authorizer } from './proof';
import { RehearsalEngine } from './rehearsal';
import { CausalMemory, type MemoryConsent } from './memory';
import { CapabilityForge, analyzeGap, type CapabilityNeed, type CapabilityPromotionGate, type SandboxRunner } from './capability';
import { StewardEngine } from './steward';
import { EvolutionLab, type ExperimentRunner } from './evolution';
import {
  TOPOLOGIES,
  compileCognitivePlan,
  decideNext,
  deriveSignals,
  planFingerprint,
  signalsFromMission,
  type ProgressState,
} from './cognition';
import type { CapabilityArtifact } from './capability';
import type { StewardContext } from './steward';

export interface OsDependencies {
  readonly store: IntelligenceStore;
  readonly ports: Ports;
  readonly authorizer: Authorizer;
  readonly sandbox: SandboxRunner;
  readonly experimentRunner: ExperimentRunner;
  /** Digest of the protected evaluator; changing it invalidates live experiments. */
  readonly evaluatorDigest: string;
}

export interface PlanResult {
  readonly plan: CognitivePlan;
  readonly reservationId: string | null;
  readonly detail: string;
}

export interface MissionOverview {
  readonly mission: Mission;
  readonly readyObjectives: readonly string[];
  readonly evidence: readonly EvidenceRecord[];
  readonly budget: ReturnType<BudgetAllocator['snapshot']> | null;
  readonly environment: EnvironmentGraph | null;
}

export interface OsOverview {
  readonly missions: readonly Mission[];
  readonly environments: readonly EnvironmentGraph[];
  readonly stewards: readonly StewardConfig[];
  readonly findings: readonly StewardFinding[];
  readonly capabilities: readonly CapabilityRecord[];
  readonly procedures: readonly import('./types').Procedure[];
  readonly experiments: readonly Experiment[];
  readonly events: readonly import('./types').OsEvent[];
}

export class IntelligenceOS {
  readonly missions: MissionEngine;
  readonly environments: EnvironmentTwin;
  readonly actions: ActionEngine;
  readonly evidence: EvidenceGraph;
  readonly rehearsals: RehearsalEngine;
  readonly memory: CausalMemory;
  readonly capabilities: CapabilityForge;
  readonly stewards: StewardEngine;
  readonly evolution: EvolutionLab;

  constructor(private readonly deps: OsDependencies) {
    const { store, ports } = deps;
    this.missions = new MissionEngine(store, ports);
    this.environments = new EnvironmentTwin(store, ports);
    this.actions = new ActionEngine(store, ports, deps.authorizer);
    this.evidence = new EvidenceGraph(store, ports);
    this.rehearsals = new RehearsalEngine(store, ports);
    this.memory = new CausalMemory(store, ports);
    this.capabilities = new CapabilityForge(store, ports);
    this.stewards = new StewardEngine(store, ports, this.missions);
    this.evolution = new EvolutionLab(store, ports, deps.experimentRunner, deps.evaluatorDigest);
  }

  // ── Pillar 1 ───────────────────────────────────────────────────────────

  createMission(draft: MissionDraft, identity: { ownerId: string; tenantId: string }) {
    return this.missions.create(draft, identity);
  }

  /** Derive task signals from the mission and the observed environment. */
  signals(mission: Mission, environment: EnvironmentGraph | null, inventory: CapabilityInventory, budgetPressure: number, competingStrategies: number): TaskSignals {
    const evidenceCoverage = mission.objectives.length === 0
      ? 0
      : mission.objectives.filter((objective) => objective.state === 'succeeded').length / mission.objectives.length;
    const requiredCapabilities = mission.objectives.length;
    const capabilityCoverage = requiredCapabilities === 0 ? 1 : clamp01(inventory.tools.length > 0 ? 0.8 : 0.2);
    if (environment) {
      const stale = environment.nodes.filter((node) => node.provenance.sourceRevision !== environment.revision).length;
      return signalsFromMission(
        { ...mission },
        {
          evidenceCoverage: evidenceCoverage * (stale === 0 ? 1 : 0.7),
          capabilityCoverage,
          budgetPressure,
          competingStrategies,
        },
      );
    }
    return signalsFromMission(mission, { evidenceCoverage, capabilityCoverage, budgetPressure, competingStrategies });
  }

  /**
   * Compile a cognitive plan for one objective, reserve its compute from the
   * mission's shared budget, persist the decision and update the mission.
   */
  planObjective(input: {
    readonly missionId: string;
    readonly tenantId: string;
    readonly objectiveId: string;
    readonly features: TaskFeatures;
    readonly projectId: string;
    readonly inventory: CapabilityInventory;
    readonly competingStrategies?: number;
    readonly environmentRevision: string;
    readonly changedPaths?: readonly string[];
  }): PlanResult | { readonly plan: null; readonly reservationId: null; readonly detail: string } {
    const found = this.missions.get(input.missionId, input.tenantId);
    if (!found.ok) return { plan: null, reservationId: null, detail: found.detail };
    const objective = found.value.objectives.find((item) => item.id === input.objectiveId);
    if (!objective) return { plan: null, reservationId: null, detail: `unknown objective ${input.objectiveId}` };
    const environment = this.environments.latest(input.projectId, input.tenantId);
    const impact = environment && input.changedPaths ? predictImpact(environment, input.changedPaths) : null;
    const allocator = this.allocatorFor(found.value);
    const available = allocator.available(found.value.id);
    const atmosphere = preparation(
      allocator,
      found.value.id,
      found.value.outcome.limits,
    );
    const signals = this.signals(found.value, environment, input.inventory, atmosphere, input.competingStrategies ?? 0);
    const effectiveSignals: TaskSignals = impact && impact.affected.length > 0
      ? { ...signals, dependencyDensity: clamp01(signals.dependencyDensity + Math.min(0.3, impact.affected.length / 50)) }
      : signals;
    const plan = compileCognitivePlan(
      effectiveSignals,
      input.features,
      { objectiveKey: input.objectiveId, requiresApproval: found.value.pendingApprovals.length > 0, isReadOnly: input.features.isReadOnly, availableBudget: available },
      this.deps.ports.clock.now(),
      this.deps.ports.nextId,
    );
    // Reserve, but never fail the plan because the pool is tight: the plan's
    // request is a ceiling, and an empty pool is reported honestly.
    const reserved = allocator.reserve(found.value.id, plan.budgetRequest);
    if (reserved.ok) {
      this.persistAllocator(found.value.id, allocator);
      this.deps.store.put('plans', plan.id, plan);
      const decision = {
        id: this.deps.ports.nextId('dec'),
        at: plan.createdAt,
        kind: 'topology' as const,
        summary: `${plan.topology} · ${plan.verification} verification`,
        detail: plan.reasons.join('; '),
        evidenceIds: [],
      };
      this.deps.store.put('missions', found.value.id, {
        ...found.value,
        updatedAt: plan.createdAt,
        decisions: [...found.value.decisions, decision],
      });
      journalEvent(this.deps.store, plan.createdAt, 'cognitive_plan', `Plan ${input.objectiveId}: ${plan.topology}`, {
        missionId: found.value.id,
        payload: { topology: plan.topology, verification: plan.verification, fingerprint: planFingerprint(plan), reserved: reserved.reservation.id },
      });
      return { plan, reservationId: reserved.reservation.id, detail: plan.reasons.join('; ') };
    }
    journalEvent(this.deps.store, this.deps.ports.clock.now(), 'refusal', `Plan ${input.objectiveId} could not reserve compute`, {
      missionId: found.value.id,
      payload: { code: reserved.code, detail: reserved.detail },
    });
    this.deps.store.put('plans', plan.id, plan);
    return { plan, reservationId: null, detail: `${reserved.detail} (${reserved.code})` };
  }

  consumeBudget(missionId: string, reservationId: string, actual: Partial<BudgetLimits>): { readonly ok: boolean; readonly detail: string } {
    const mission = this.deps.store.get('missions', missionId);
    if (!mission) return { ok: false, detail: 'unknown mission' };
    const allocator = this.allocatorFor(mission);
    const consumed = allocator.consume(reservationId, actual);
    if (!consumed.ok) return { ok: false, detail: consumed.detail };
    this.persistAllocator(missionId, allocator);
    journalEvent(this.deps.store, this.deps.ports.clock.now(), 'budget', `Charged ${reservationId}`, {
      missionId,
      payload: { tokens: consumed.charged.tokens, toolCalls: consumed.charged.tool_calls },
    });
    return { ok: true, detail: 'charged' };
  }

  allocation(missionId: string): ReturnType<BudgetAllocator['snapshot']> | null {
    const mission = this.deps.store.get('missions', missionId);
    if (!mission) return null;
    return this.allocatorFor(mission).snapshot();
  }

  private allocatorFor(mission: Mission): BudgetAllocator {
    const saved = this.deps.store.get('allocations', mission.id);
    if (saved) return BudgetAllocator.hydrate(saved, this.deps.ports.nextId, () => this.deps.ports.clock.now());
    return new BudgetAllocator(mission.id, mission.outcome.limits, this.deps.ports.nextId, () => this.deps.ports.clock.now());
  }

  private persistAllocator(missionId: string, allocator: BudgetAllocator): void {
    this.deps.store.put('allocations', missionId, allocator.snapshot());
  }

  // ── Pillar 2 ───────────────────────────────────────────────────────────

  observeEnvironment(input: Parameters<EnvironmentTwin['record']>[0]): EnvironmentGraph {
    return this.environments.record(input);
  }

  // ── Pillar 3 ───────────────────────────────────────────────────────────

  async executeAction(input: {
    readonly contract: ActionContract;
    readonly run: () => Promise<{ readonly ok: boolean; readonly detail: string; readonly externalRef?: string | null }>;
    readonly observe: () => Promise<ObservationSet>;
    readonly authorization: Parameters<ActionEngine['execute']>[1]['authorization'];
  }): Promise<{ readonly outcome: ActionOutcome; readonly evidence: readonly EvidenceRecord[] }> {
    return this.actions.execute(input.contract, {
      run: input.run,
      observe: input.observe,
      authorization: input.authorization,
    });
  }

  supported(conditionId: string, required: EvidenceStrength) {
    return this.evidence.supports(conditionId, required);
  }

  // ── Pillar 4 ───────────────────────────────────────────────────────────

  defineRehearsal(candidate: Parameters<RehearsalEngine['define']>[0]) {
    return this.rehearsals.define(candidate);
  }

  evaluateRehearsal(spec: RehearsalSpec, evaluations: Parameters<RehearsalEngine['evaluate']>[1]): RehearsalResult {
    return this.rehearsals.evaluate(spec, evaluations);
  }

  // ── Pillar 5 ───────────────────────────────────────────────────────────

  nextStep(plan: CognitivePlan, state: ProgressState) {
    return decideNext(plan, state);
  }

  topologies() {
    return TOPOLOGIES;
  }

  // ── Pillar 6 ───────────────────────────────────────────────────────────

  assessCapability(need: CapabilityNeed, inventory: CapabilityInventory) {
    return analyzeGap(need, inventory);
  }

  proposeCapability(spec: CapabilitySpec, missionId: string | null, tenantId: string) {
    return this.capabilities.propose(spec, missionId, tenantId);
  }

  async validateCapability(id: string, artifact: CapabilityArtifact, caller: { readonly maxEffect: import('./types').EffectKind; readonly permissions: readonly string[] }) {
    return this.capabilities.validate(id, artifact, this.deps.sandbox, caller);
  }

  promoteCapability(id: string, gate: CapabilityPromotionGate) {
    return this.capabilities.promote(id, gate);
  }

  // ── Pillar 7 ───────────────────────────────────────────────────────────

  recordEpisode(input: Parameters<CausalMemory['recordEpisode']>[0], consent: MemoryConsent) {
    return this.memory.recordEpisode(input, consent);
  }

  deriveProcedures(consent: MemoryConsent) {
    return this.memory.deriveProcedures(consent);
  }

  // ── Pillar 8 ───────────────────────────────────────────────────────────

  handleStewardEvent(configId: string, event: StewardEvent, context: StewardContext) {
    return this.stewards.handle(configId, event, context);
  }

  // ── Pillar 9 ───────────────────────────────────────────────────────────

  createExperiment(hypothesis: ImprovementHypothesis) {
    return this.evolution.createExperiment(hypothesis);
  }

  // ── Cross-pillar read model for the workspace ──────────────────────────

  missionOverview(missionId: string, tenantId: string): MissionOverview | null {
    const found = this.missions.get(missionId, tenantId);
    if (!found.ok) return null;
    const evidence = this.evidence.forMission(missionId);
    return {
      mission: found.value,
      readyObjectives: objectiveReadiness(found.value),
      evidence,
      budget: this.allocation(missionId),
      environment: null,
    };
  }

  outcomeOf(mission: Mission): OutcomeContract {
    return mission.outcome;
  }

  overview(tenantId: string): OsOverview {
    const missions = this.missions.list(tenantId);
    const missionIds = missions.map((mission) => mission.id);
    const stewards = this.stewards.list(tenantId);
    return {
      missions,
      environments: this.deps.store.list('environments').filter((graph) => graph.tenantId === tenantId),
      stewards,
      findings: stewards.flatMap((steward) => this.stewards.findings(steward.id)),
      capabilities: this.capabilities.list(tenantId, missionIds),
      procedures: this.memory.procedures(),
      experiments: this.evolution.list(),
      events: this.deps.store.events(60),
    };
  }

  /** Explicit, honest refusal for a capability the environment cannot support. */
  refuseUnsupported(feature: string): { readonly ok: false; readonly code: string; readonly detail: string } {
    return refusal('unsupported_environment', `${feature} requires an isolated runtime that this host has not verified`);
  }

  findingsBySeverity(tenantId: string): Record<FindingSeverity, number> {
    const counts: Record<FindingSeverity, number> = { info: 0, warning: 0, high: 0, critical: 0 };
    for (const steward of this.stewards.list(tenantId)) {
      for (const finding of this.stewards.findings(steward.id)) counts[finding.severity] += 1;
    }
    return counts;
  }

  episodeCount(): number {
    return this.deps.store.list('episodes').length;
  }

  static emptyBudget(): BudgetLimits {
    return budget({});
  }

  /** Convenience for tests and demos: a budget with sensible non-zero ceilings. */
  static defaultBudget(): BudgetLimits {
    return budget({ tokens: 100_000, provider_requests: 50, tool_calls: 50, agent_slots: 2, wall_ms: 1_800_000, cost_micros: 5_000_000 });
  }
}

function preparation(allocator: BudgetAllocator, missionId: string, limits: BudgetLimits): number {
  const available = allocator.available(missionId);
  const total = Math.max(1, limits.tokens);
  return clamp01(1 - available.tokens / total);
}

export type { Episode };
