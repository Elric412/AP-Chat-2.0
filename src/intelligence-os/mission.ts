/**
 * Pillar 1 — Mission Engine.
 *
 * A mission is a durable, outcome-oriented parent of execution runs. It owns
 * the outcome contract, the objective graph and the completion gate. It does
 * not execute tools: objectives create runs in the existing runtimes.
 *
 * The compiler is deterministic. It validates what a model proposed instead of
 * trusting it: cycles, missing dependencies, duplicate work, missing acceptance
 * criteria, unbounded graphs and silent scope changes are refused with reasons.
 */

import type {
  BudgetLimits,
  EvidenceStrength,
  Mission,
  MissionDraft,
  MissionStatus,
  Objective,
  ObjectiveState,
  OutcomeContract,
  PlanValidation,
  SuccessCondition,
} from './types';
import { MISSION_TRANSITIONS, OBJECTIVE_TRANSITIONS, budget, evidenceMeets } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { clamp01, hashJson, refusal, unique } from './util';

export const MAX_OBJECTIVES = 64;
export const MAX_OBJECTIVE_DEPTH = 10;

export interface CompiledMission {
  readonly mission: Mission;
}

export type MissionResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly detail: string };

function objectiveAcceptanceSatisfied(objective: Objective, outcome: OutcomeContract): boolean {
  const declared = objective.acceptanceConditionIds;
  if (declared.length === 0) return objective.acceptance.length > 0;
  const ids = new Set(outcome.successConditions.map((condition) => condition.id));
  return declared.every((id) => ids.has(id));
}

export function validateObjectiveGraph(objectives: readonly Objective[], outcome: OutcomeContract): PlanValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (objectives.length === 0) errors.push('a mission needs at least one objective');
  if (objectives.length > MAX_OBJECTIVES) errors.push(`objective count ${objectives.length} exceeds ${MAX_OBJECTIVES}`);
  const ids = new Set<string>();
  for (const objective of objectives) {
    if (!objective.id.trim()) errors.push('objective without an id');
    if (ids.has(objective.id)) errors.push(`duplicate objective id ${objective.id}`);
    ids.add(objective.id);
  }
  for (const objective of objectives) {
    for (const dep of objective.dependsOn) {
      if (dep === objective.id) errors.push(`objective ${objective.id} depends on itself`);
      else if (!ids.has(dep)) errors.push(`objective ${objective.id} depends on missing objective ${dep}`);
    }
    if (!objectiveAcceptanceSatisfied(objective, outcome)) {
      errors.push(`objective ${objective.id} has no acceptance criteria`);
    }
    if (objective.maxAttempts < 1) errors.push(`objective ${objective.id} has no attempts`);
  }
  const visit = (id: string, path: string[]): void => {
    if (path.includes(id)) {
      errors.push(`dependency cycle: ${[...path, id].join(' -> ')}`);
      return;
    }
    const objective = objectives.find((item) => item.id === id);
    if (!objective) return;
    for (const dep of objective.dependsOn) visit(dep, [...path, id]);
  };
  for (const objective of objectives) visit(objective.id, []);
  const depth = (id: string, seen: Set<string>): number => {
    if (seen.has(id)) return MAX_OBJECTIVE_DEPTH + 1;
    const objective = objectives.find((item) => item.id === id);
    if (!objective || objective.dependsOn.length === 0) return 1;
    const nextSeen = new Set(seen);
    nextSeen.add(id);
    return 1 + Math.max(...objective.dependsOn.map((dep) => depth(dep, nextSeen)));
  };
  for (const objective of objectives) {
    if (depth(objective.id, new Set()) > MAX_OBJECTIVE_DEPTH) {
      errors.push(`objective ${objective.id} exceeds maximum dependency depth ${MAX_OBJECTIVE_DEPTH}`);
    }
  }
  const fingerprints = new Map<string, string>();
  for (const objective of objectives) {
    const fingerprint = hashJson({ title: objective.title.trim().toLowerCase(), description: objective.description.trim().toLowerCase() });
    const previous = fingerprints.get(fingerprint);
    if (previous) errors.push(`objectives ${previous} and ${objective.id} describe the same work`);
    else fingerprints.set(fingerprint, objective.id);
  }
  for (const condition of outcome.successConditions) {
    if (condition.mandatory && !condition.description.trim()) errors.push(`success condition ${condition.id} has no description`);
  }
  const referenced = new Set(objectives.flatMap((objective) => objective.acceptanceConditionIds));
  for (const condition of outcome.successConditions) {
    if (!referenced.has(condition.id)) warnings.push(`success condition ${condition.id} is not bound to any objective`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'objective';
}

export function compileMission(
  draft: MissionDraft,
  ports: Ports,
  identity: { ownerId: string; tenantId: string },
): MissionResult<Mission> {
  const at = ports.clock.now();
  if (!draft.title.trim()) return refusal('invalid_draft', 'mission title is required');
  if (!draft.desiredOutcome.trim()) return refusal('invalid_draft', 'desired outcome is required');
  if (!identity.ownerId || !identity.tenantId) return refusal('invalid_identity', 'owner and tenant are required');

  const conditions: SuccessCondition[] = draft.successConditions.map((condition, index) => ({
    ...condition,
    id: `cond_${index + 1}_${slug(condition.description)}`,
  }));
  if (conditions.length === 0) return refusal('invalid_draft', 'at least one success condition is required');

  const objectives: Objective[] = draft.objectives.map((item) => ({
    id: item.key || `obj_${slug(item.title)}`,
    title: item.title,
    description: item.description ?? '',
    dependsOn: [...item.dependsOn ?? []],
    preconditions: [...item.preconditions ?? []],
    expectedEffects: [...item.expectedEffects ?? []],
    acceptance: [...item.acceptance ?? []],
    minimumEvidence: item.minimumEvidence ?? 'deterministic',
    state: item.dependsOn && item.dependsOn.length > 0 ? 'pending' : 'ready',
    attempts: 0,
    maxAttempts: Math.max(1, item.maxAttempts ?? 2),
    budget: budget(item.budget ?? {}),
    acceptanceConditionIds: [...item.acceptanceConditionIds ?? []],
  }));

  if (unique(objectives.map((objective) => objective.id)).length !== objectives.length) {
    return refusal('invalid_graph', 'objective keys must be unique');
  }

  const limits = budget({ tokens: 200_000, provider_requests: 200, tool_calls: 200, agent_slots: 4, wall_ms: 3_600_000, ...draft.limits });
  const outcome: OutcomeContract = {
    desiredOutcome: draft.desiredOutcome,
    initialState: draft.initialState ?? 'unknown',
    successConditions: conditions,
    deliverables: unique(conditions.filter((condition) => condition.kind === 'artifact').map((condition) => condition.description)),
    constraints: [...draft.constraints ?? []],
    invariants: [...draft.invariants ?? []],
    risks: [...draft.risks ?? []],
    authorization: {
      requiredApprovals: [...draft.requiredApprovals ?? []],
      maxEffect: draft.maxEffect ?? 'read_only',
    },
    verification: { minimumEvidence: draft.minimumEvidence ?? 'deterministic' },
    limits,
  };

  const validation = validateObjectiveGraph(objectives, outcome);
  if (!validation.ok) {
    return refusal('invalid_graph', validation.errors.join('; '));
  }

  const mission: Mission = {
    id: ports.nextId('msn'),
    schemaVersion: 1,
    ownerId: identity.ownerId,
    tenantId: identity.tenantId,
    title: draft.title.trim(),
    planVersion: 1,
    createdAt: at,
    updatedAt: at,
    status: outcome.authorization.requiredApprovals.length > 0 ? 'awaiting_approval' : 'ready',
    outcome,
    objectives,
    decisions: [
      {
        id: ports.nextId('dec'),
        at,
        kind: 'compiled',
        summary: `Compiled ${objectives.length} objectives`,
        detail: validation.warnings.length > 0 ? validation.warnings.join('; ') : 'No warnings',
        evidenceIds: [],
      },
    ],
    runIds: [],
    evidenceIds: [],
    artifacts: [],
    parentMissionId: draft.parentMissionId ?? null,
    pendingApprovals: [...outcome.authorization.requiredApprovals],
  };
  return { ok: true, value: mission };
}

export function transitionMission(mission: Mission, to: MissionStatus, at: number, reason: string): MissionResult<Mission> {
  if (mission.status === to) return { ok: true, value: mission };
  if (!MISSION_TRANSITIONS[mission.status].includes(to)) {
    return refusal('illegal_transition', `mission ${mission.id} cannot move ${mission.status} -> ${to}`);
  }
  return {
    ok: true,
    value: {
      ...mission,
      status: to,
      updatedAt: at,
      decisions: [
        ...mission.decisions,
        { id: `${mission.id}_dec_${mission.decisions.length + 1}`, at, kind: 'note', summary: `Status ${mission.status} -> ${to}`, detail: reason, evidenceIds: [] },
      ],
    },
  };
}

export function transitionObjective(mission: Mission, objectiveId: string, to: ObjectiveState, at: number, note: string): MissionResult<Mission> {
  const objective = mission.objectives.find((item) => item.id === objectiveId);
  if (!objective) return refusal('unknown_objective', objectiveId);
  if (objective.state === to) return { ok: true, value: mission };
  if (!OBJECTIVE_TRANSITIONS[objective.state].includes(to)) {
    return refusal('illegal_transition', `objective ${objectiveId} cannot move ${objective.state} -> ${to}`);
  }
  return {
    ok: true,
    value: {
      ...mission,
      updatedAt: at,
      objectives: mission.objectives.map((item) =>
        item.id === objectiveId ? { ...item, state: to, attempts: to === 'running' ? item.attempts + 1 : item.attempts } : item,
      ),
      decisions: [
        ...mission.decisions,
        { id: `${mission.id}_dec_${mission.decisions.length + 1}`, at, kind: 'note', summary: `Objective ${objectiveId} -> ${to}`, detail: note, evidenceIds: [] },
      ],
    },
  };
}

/** An objective is runnable when every dependency has succeeded. */
export function objectiveReadiness(mission: Mission): readonly string[] {
  const byId = new Map(mission.objectives.map((objective) => [objective.id, objective]));
  return mission.objectives
    .filter((objective) => objective.state === 'pending' || objective.state === 'ready')
    .filter((objective) => objective.dependsOn.every((dep) => byId.get(dep)?.state === 'succeeded'))
    .map((objective) => objective.id);
}

export function missionEvidenceGate(mission: Mission, evidence: readonly import('./types').EvidenceRecord[]): { readonly ok: boolean; readonly missing: readonly string[]; readonly reasons: readonly string[] } {
  const missing: string[] = [];
  const reasons: string[] = [];
  const passing = evidence.filter((record) => record.missionId === mission.id && record.result === 'pass' && record.trust === 'trusted');
  for (const condition of mission.outcome.successConditions) {
    if (!condition.mandatory) continue;
    const supporting = passing.filter((record) => record.conditionIds.includes(condition.id));
    if (supporting.length === 0) {
      missing.push(condition.id);
      reasons.push(`no evidence for ${condition.id}`);
      continue;
    }
    const best = supporting.reduce<EvidenceStrength>((current, record) =>
      evidenceMeets(record.strength, current) ? record.strength : current, 'observed');
    if (!evidenceMeets(best, condition.minimumEvidence)) {
      missing.push(condition.id);
      reasons.push(`${condition.id} needs ${condition.minimumEvidence} evidence, has ${best}`);
    }
  }
  const unfinished = mission.objectives.filter((objective) => objective.state !== 'succeeded' && objective.state !== 'skipped');
  if (unfinished.length > 0) reasons.push(`objectives unfinished: ${unfinished.map((objective) => objective.id).join(', ')}`);
  return { ok: missing.length === 0 && unfinished.length === 0, missing, reasons };
}

export class MissionEngine {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
  ) {}

  create(draft: MissionDraft, identity: { ownerId: string; tenantId: string }): MissionResult<Mission> {
    const compiled = compileMission(draft, this.ports, identity);
    if (!compiled.ok) return compiled;
    this.store.put('missions', compiled.value.id, compiled.value);
    journalEvent(this.store, compiled.value.createdAt, 'mission_created', `Mission ${compiled.value.title}`, {
      missionId: compiled.value.id,
      payload: { objectives: compiled.value.objectives.length, status: compiled.value.status },
    });
    return compiled;
  }

  get(id: string, tenantId: string): MissionResult<Mission> {
    const mission = this.store.get('missions', id);
    if (!mission) return refusal('unknown_mission', id);
    if (mission.tenantId !== tenantId) return refusal('tenant_scope_violation', 'mission belongs to another tenant');
    return { ok: true, value: mission };
  }

  list(tenantId: string): Mission[] {
    return this.store.list('missions').filter((mission) => mission.tenantId === tenantId);
  }

  /** Run links recorded for one mission; used by dispatch and recovery. */
  listRuns(missionId: string): import('./types').MissionRunLink[] {
    return this.store.list('runs').filter((link) => link.missionId === missionId);
  }

  approve(id: string, tenantId: string, approval: string): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    const mission = found.value;
    const pending = mission.pendingApprovals.filter((item) => item !== approval);
    if (mission.pendingApprovals.length === pending.length) return refusal('unknown_approval', approval);
    const next: Mission = { ...mission, pendingApprovals: pending, updatedAt: this.ports.clock.now() };
    if (pending.length === 0) {
      const moved = transitionMission(next, 'ready', this.ports.clock.now(), `approval ${approval} granted`);
      if (!moved.ok) return moved;
      this.store.put('missions', id, moved.value);
      return moved;
    }
    this.store.put('missions', id, next);
    return { ok: true, value: next };
  }

  setStatus(id: string, tenantId: string, to: MissionStatus, reason: string): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    const moved = transitionMission(found.value, to, this.ports.clock.now(), reason);
    if (!moved.ok) return moved;
    this.store.put('missions', id, moved.value);
    journalEvent(this.store, moved.value.updatedAt, 'mission_status', `Mission ${id} -> ${to}`, {
      missionId: id,
      payload: { reason },
    });
    return moved;
  }

  /**
   * Start a runnable objective. The caller owns dispatch through an existing
   * runtime; this records the link so recovery can find the run again.
   */
  beginObjective(
    id: string,
    tenantId: string,
    objectiveId: string,
    run: { runId: string; runtime: 'chat' | 'agent' | 'research' | 'swarm' | 'job'; correlationId: string },
  ): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    if (!objectiveReadiness(found.value).includes(objectiveId)) {
      return refusal('objective_not_ready', `${objectiveId} is blocked or already running`);
    }
    let mission = found.value;
    if (mission.status === 'ready') {
      const running = this.setStatus(id, tenantId, 'running', 'objective started');
      if (!running.ok) return running;
      mission = running.value;
    }
    // A pending objective becomes runnable first; the state machine does not
    // allow pending -> running because readiness is a separate fact.
    if (mission.objectives.find((item) => item.id === objectiveId)?.state === 'pending') {
      const ready = transitionObjective(mission, objectiveId, 'ready', this.ports.clock.now(), 'dependencies satisfied');
      if (!ready.ok) return ready;
      mission = ready.value;
    }
    const moved = transitionObjective(mission, objectiveId, 'running', this.ports.clock.now(), 'started');
    if (!moved.ok) return moved;
    const link = {
      missionId: id,
      objectiveId,
      runId: run.runId,
      runtime: run.runtime,
      correlationId: run.correlationId,
      startedAt: this.ports.clock.now(),
      endedAt: null,
    };
    this.store.put('runs', `${id}:${objectiveId}:${run.runId}`, link);
    const next: Mission = { ...moved.value, runIds: unique([...moved.value.runIds, run.runId]) };
    this.store.put('missions', id, next);
    journalEvent(this.store, next.updatedAt, 'objective_status', `Objective ${objectiveId} running`, {
      missionId: id,
      correlationId: run.correlationId,
      payload: { runId: run.runId, runtime: run.runtime },
    });
    return { ok: true, value: next };
  }

  /**
   * Complete an objective only when the evidence gate for it passes. An
   * unverified claim is recorded as `partial`, never as success.
   */
  completeObjective(id: string, tenantId: string, objectiveId: string, evidenceIds: readonly string[]): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    const objective = found.value.objectives.find((item) => item.id === objectiveId);
    if (!objective) return refusal('unknown_objective', objectiveId);
    const evidence = this.store.list('evidence');
    const usable = evidence.filter((record) => evidenceIds.includes(record.id) && record.result === 'pass' && record.trust === 'trusted');
    const best = usable.reduce<EvidenceStrength>((current, record) => (evidenceMeets(record.strength, current) ? record.strength : current), 'observed');
    if (usable.length === 0 || !evidenceMeets(best, objective.minimumEvidence)) {
      return refusal('insufficient_evidence', `objective ${objectiveId} needs ${objective.minimumEvidence}; usable evidence is ${usable.length === 0 ? 'none' : best}`);
    }
    const moved = transitionObjective(found.value, objectiveId, 'succeeded', this.ports.clock.now(), `verified with ${usable.length} records`);
    if (!moved.ok) return moved;
    const next: Mission = {
      ...moved.value,
      evidenceIds: unique([...moved.value.evidenceIds, ...usable.map((record) => record.id)]),
      artifacts: unique([...moved.value.artifacts, ...usable.filter((record) => record.kind === 'artifact').map((record) => record.observed)]),
    };
    this.store.put('missions', id, next);
    journalEvent(this.store, next.updatedAt, 'objective_status', `Objective ${objectiveId} verified`, {
      missionId: id,
      payload: { strength: best },
    });
    const gate = missionEvidenceGate(next, evidence);
    if (gate.ok) {
      const completed = transitionMission(next, 'completed', this.ports.clock.now(), 'all mandatory conditions verified');
      if (completed.ok) {
        this.store.put('missions', id, completed.value);
        return completed;
      }
    }
    return { ok: true, value: next };
  }

  failObjective(id: string, tenantId: string, objectiveId: string, reason: string): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    const objective = found.value.objectives.find((item) => item.id === objectiveId);
    if (!objective) return refusal('unknown_objective', objectiveId);
    if (objective.attempts >= objective.maxAttempts) {
      const failed = this.setStatus(id, tenantId, 'blocked', `objective ${objectiveId} exhausted ${objective.maxAttempts} attempts`);
      if (!failed.ok) return failed;
      const moved = transitionObjective(failed.value, objectiveId, 'failed', this.ports.clock.now(), reason);
      if (!moved.ok) return moved;
      this.store.put('missions', id, moved.value);
      return moved;
    }
    const moved = transitionObjective(found.value, objectiveId, 'ready', this.ports.clock.now(), `${reason} — retry ${objective.attempts + 1}/${objective.maxAttempts}`);
    if (!moved.ok) return moved;
    this.store.put('missions', id, moved.value);
    return moved;
  }

  /** After a crash, unknown outcome: require reconciliation, never assume failure. */
  markReconciliation(id: string, tenantId: string, detail: string): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    const moved = transitionMission(found.value, 'requires_reconciliation', this.ports.clock.now(), detail);
    if (!moved.ok) return moved;
    this.store.put('missions', id, moved.value);
    journalEvent(this.store, moved.value.updatedAt, 'refusal', `Mission ${id} needs reconciliation`, { missionId: id, payload: { detail } });
    return moved;
  }

  /**
   * Replan without rewriting the desired outcome. The objective delta is
   * validated, the plan version increments, and the change is recorded with
   * its reason. A silent scope change is impossible because `desiredOutcome`
   * is copied, not accepted as input.
   */
  replan(id: string, tenantId: string, objectives: readonly Objective[], reason: string): MissionResult<Mission> {
    const found = this.get(id, tenantId);
    if (!found.ok) return found;
    if (!reason.trim()) return refusal('missing_reason', 'a replan needs a stated reason');
    const keptKeys = new Set(objectives.map((objective) => objective.id));
    const preserved = found.value.objectives.filter((objective) => keptKeys.has(objective.id));
    const merged = objectives.map((objective) => {
      const existing = found.value.objectives.find((item) => item.id === objective.id);
      if (existing && (existing.state === 'succeeded' || existing.state === 'running')) return existing;
      return objective;
    });
    const validation = validateObjectiveGraph(merged, found.value.outcome);
    if (!validation.ok) return refusal('invalid_graph', validation.errors.join('; '));
    const next: Mission = {
      ...found.value,
      planVersion: found.value.planVersion + 1,
      updatedAt: this.ports.clock.now(),
      objectives: merged,
      decisions: [
        ...found.value.decisions,
        {
          id: this.ports.nextId('dec'),
          at: this.ports.clock.now(),
          kind: 'replanned',
          summary: `Plan v${found.value.planVersion + 1}`,
          detail: `${reason}; preserved ${preserved.length} objectives`,
          evidenceIds: [],
        },
      ],
    };
    this.store.put('missions', id, next);
    journalEvent(this.store, next.updatedAt, 'mission_status', `Mission ${id} replanned`, {
      missionId: id,
      payload: { version: next.planVersion, reason },
    });
    return { ok: true, value: next };
  }

  progress(id: string, tenantId: string): { readonly total: number; readonly done: number; readonly ratio: number } | null {
    const found = this.get(id, tenantId);
    if (!found.ok) return null;
    const total = found.value.objectives.length;
    const done = found.value.objectives.filter((objective) => objective.state === 'succeeded' || objective.state === 'skipped').length;
    return { total, done, ratio: total === 0 ? 1 : clamp01(done / total) };
  }
}

export function baseBudget(mission: Mission): BudgetLimits {
  return mission.outcome.limits;
}
