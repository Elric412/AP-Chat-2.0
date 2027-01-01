/**
 * Mission orchestration controller.
 *
 * The mission owns the objective graph, budgets and completion gate. This
 * controller advances that graph; it never executes tools. Every objective
 * leaves through the execution kernel, and every decision is derived from the
 * kernel's durable run state — never from a model claim or a process-local
 * callback.
 *
 * Durable guarantees:
 * - dispatch is an intent row with a unique idempotency key and a deterministic
 *   kernel run id, so a retry after a crash reuses the same run;
 * - mission transition + intent + outbox row commit in one SQLite transaction;
 * - a scheduler lease with a fencing token stops two workers advancing the same
 *   database concurrently;
 * - outbox rows are the durable delivery path when the in-process call fails.
 */

import type { IntelligenceOS } from '../../intelligence-os/orchestrator';
import type { DispatchIntent, SqliteIntelligenceStore } from './sqlite-store';
import { dispatchIdempotencyKey, deterministicRunId } from './intent-service';
import { objectiveReadiness, transitionObjective } from '../../intelligence-os/mission';
import { journalEvent } from '../../intelligence-os/store';
import type { Mission, MissionRunLink, Objective } from '../../intelligence-os/types';
import type { StartRun, StartRunInput, StartRunResult } from './dispatch';
import { objectiveRequest } from './dispatch';
import type { TaskFeatures } from '../../intelligence-os/cognition';
import type { CapabilityInventory } from '../../intelligence-os/capability';

export interface KernelRunView {
  readonly id: string;
  readonly status: string;
  readonly verdict: string | null;
  readonly error: string | null;
}

export interface KernelPort {
  getRun(runId: string): KernelRunView | null;
  pump?(workerId: string, options?: { maxSteps?: number }): Promise<unknown> | unknown;
}

export interface OrchestratorOptions {
  readonly os: IntelligenceOS;
  readonly store: SqliteIntelligenceStore;
  readonly kernel: KernelPort;
  readonly startRun: StartRun;
  readonly now?: () => number;
  readonly hostId: string;
  readonly maxConcurrentObjectives?: number;
  readonly maxDispatchPerTick?: number;
  readonly inventory?: () => CapabilityInventory;
  readonly leaseTtlMs?: number;
  readonly onApniOutcome?: (correlation: { readonly runId: string; readonly missionId: string; readonly objectiveId: string }) => void;
}

export interface DispatchOutcome {
  readonly missionId: string;
  readonly objectiveId: string;
  readonly runId: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface TickReport {
  readonly ready: boolean;
  readonly reason: string;
  readonly reconciled: readonly string[];
  readonly dispatched: readonly DispatchOutcome[];
  readonly completed: readonly string[];
  readonly failed: readonly string[];
  readonly outboxProcessed: number;
  readonly skipped: boolean;
}

export interface DeliveryResult {
  readonly ok: boolean;
  readonly detail: string;
}

const LEASE_ID = 'mission-orchestrator';
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

export class MissionOrchestrator {
  private readonly now: () => number;
  private readonly maxConcurrent: number;
  private readonly maxPerTick: number;
  private readonly leaseTtlMs: number;
  private tearingDown = false;

  constructor(private readonly options: OrchestratorOptions) {
    this.now = options.now ?? (() => Date.now());
    this.maxConcurrent = Math.max(1, options.maxConcurrentObjectives ?? 2);
    this.maxPerTick = Math.max(1, options.maxDispatchPerTick ?? 2);
    this.leaseTtlMs = Math.max(5_000, options.leaseTtlMs ?? 30_000);
  }

  /** Stop accepting new orchestration work; callers should not start a tick. */
  public stop(): void {
    this.tearingDown = true;
  }

  public schedulerState(): { readonly owner: string | null; readonly fence: number | null; readonly expiresAt: number | null } {
    const lease = this.options.store.leaseHolder(LEASE_ID);
    return {
      owner: lease?.owner ?? null,
      fence: lease?.fence ?? null,
      expiresAt: lease?.expiresAt ?? null,
    };
  }

  public async tick(tenantId?: string): Promise<TickReport> {
    if (this.tearingDown) {
      return { ready: false, reason: 'orchestrator is shutting down', reconciled: [], dispatched: [], completed: [], failed: [], outboxProcessed: 0, skipped: true };
    }
    const lease = this.options.store.claimLease(LEASE_ID, this.options.hostId, this.leaseTtlMs);
    if (!lease) {
      return { ready: false, reason: 'another worker holds the orchestration lease', reconciled: [], dispatched: [], completed: [], failed: [], outboxProcessed: 0, skipped: true };
    }
    const reconciled: string[] = [];
    const dispatched: DispatchOutcome[] = [];
    const completed: string[] = [];
    const failed: string[] = [];
    let fenced = true;
    try {
      const outboxProcessed = await this.processOutbox();
      const missions = this.options.store
        .list('missions')
        .filter((mission) => (tenantId ? mission.tenantId === tenantId : true))
        .filter((mission) => ['ready', 'running', 'waiting_external'].includes(mission.status));

      for (const mission of missions) {
        fenced = this.options.store.renewLease(LEASE_ID, this.options.hostId, lease.fence, this.leaseTtlMs);
        if (!fenced) break;
        const current = this.freshMission(mission.id);
        if (!current) continue;
        await this.reconcileMission(current, reconciled, completed, failed);
        const after = this.freshMission(mission.id);
        if (!after) continue;
        if (!['ready', 'running'].includes(after.status)) continue;
        const outcomes = await this.dispatchEligible(after);
        dispatched.push(...outcomes);
      }
      return {
        ready: true,
        reason: fenced ? 'tick complete' : 'lease lost during tick',
        reconciled,
        dispatched,
        completed,
        failed,
        outboxProcessed,
        skipped: false,
      };
    } finally {
      if (fenced) this.options.store.releaseLease(LEASE_ID, this.options.hostId, lease.fence);
    }
  }

  // ── Reconciliation ──────────────────────────────────────────────────

  private freshMission(missionId: string): Mission | null {
    return this.options.store.get('missions', missionId);
  }

  private async reconcileMission(
    mission: Mission,
    reconciled: string[],
    completed: string[],
    failed: string[],
  ): Promise<void> {
    const runningObjectives = mission.objectives.filter((item) => item.state === 'running');
    for (const objective of runningObjectives) {
      const current = this.freshMission(mission.id);
      if (!current) return;
      const liveObjective = current.objectives.find((item) => item.id === objective.id);
      if (!liveObjective || liveObjective.state !== 'running') continue;

      const link = this.activeLink(current, objective.id);
      if (!link) {
        const pending = this.options.store
          .listDispatchIntents({ missionId: current.id, state: 'pending' })
          .find((intent) => intent.objectiveId === objective.id);
        if (pending) {
          await this.deliverDispatch(pending);
          continue;
        }
        const marked = this.markReconciliation(current, objective.id, 'objective is running with no linked run');
        if (marked) reconciled.push(`${current.id}:${objective.id}`);
        continue;
      }

      const run = this.options.kernel.getRun(link.runId);
      if (!run) {
        const intent = this.options.store.findDispatchIntentByKey(
          dispatchIdempotencyKey(current.id, objective.id, liveObjective.attempts),
        );
        if (intent && intent.state === 'pending') {
          await this.deliverDispatch(intent);
          continue;
        }
        const marked = this.markReconciliation(current, objective.id, `no kernel run for linked run ${link.runId}`);
        if (marked) reconciled.push(`${current.id}:${objective.id}`);
        continue;
      }

      if (!TERMINAL.has(run.status)) {
        this.options.onApniOutcome?.({ runId: run.id, missionId: current.id, objectiveId: objective.id });
        continue;
      }

      this.closeRunLink(current.id, objective.id, link.runId);
      if (run.status === 'SUCCEEDED' && run.verdict === 'VERIFIED') {
        const evidenceId = this.recordVerifiedEvidence(current, liveObjective, link.runId);
        const updated = this.options.os.missions.completeObjective(current.id, current.tenantId, objective.id, [evidenceId]);
        if (!updated.ok) {
          failed.push(`${current.id}:${objective.id}:${updated.detail}`);
        } else if (updated.value.status === 'completed') {
          completed.push(current.id);
        }
      } else if (run.status === 'SUCCEEDED') {
        const reason = `run verdict ${run.verdict ?? 'UNVERIFIED'} does not meet the objective evidence gate`;
        const updated = this.options.os.missions.failObjective(current.id, current.tenantId, objective.id, reason);
        if (!updated.ok) failed.push(`${current.id}:${objective.id}:${updated.detail}`);
        else failed.push(`${current.id}:${objective.id}:${reason}`);
      } else if (run.status === 'CANCELLED') {
        this.options.os.missions.setStatus(
          current.id,
          current.tenantId,
          'blocked',
          `run ${run.id} was cancelled; external effects may have occurred and are not claimed as reversed`,
        );
        failed.push(`${current.id}:${objective.id}:run cancelled`);
      } else {
        const reason = run.error ?? 'the execution kernel reported failure';
        const updated = this.options.os.missions.failObjective(current.id, current.tenantId, objective.id, reason);
        if (!updated.ok) failed.push(`${current.id}:${objective.id}:${updated.detail}`);
        else if (updated.value.status === 'blocked') failed.push(`${current.id}:${objective.id}:${reason}`);
      }
      this.finalizeApni(run.id);
    }
  }

  private activeLink(mission: Mission, objectiveId: string): MissionRunLink | null {
    const links = this.options.store.listRunLinks(mission.id).filter((link) => link.objectiveId === objectiveId);
    const live = links.filter((link) => link.endedAt === null);
    return live[live.length - 1] ?? null;
  }

  private closeRunLink(missionId: string, objectiveId: string, runId: string): void {
    const key = `${missionId}:${objectiveId}:${runId}`;
    const link = this.options.store.get('runs', key);
    if (!link) return;
    this.options.store.putRunLink({ ...link, endedAt: this.now() });
  }

  private markReconciliation(mission: Mission, objectiveId: string, detail: string): Mission | null {
    const marked = this.options.os.missions.markReconciliation(mission.id, mission.tenantId, `${objectiveId}: ${detail}`);
    if (!marked.ok) return null;
    const link = this.activeLink(marked.value, objectiveId);
    if (link) this.closeRunLink(mission.id, objectiveId, link.runId);
    return marked.value;
  }

  /**
   * Record kernel verification as mission evidence. Only a VERIFIED run can
   * produce a trusted deterministic record.
   */
  private recordVerifiedEvidence(mission: Mission, objective: Objective, runId: string): string {
    const evidenceId = `ev_${runId}`;
    const conditionIds = objective.acceptanceConditionIds.length > 0
      ? objective.acceptanceConditionIds
      : mission.outcome.successConditions.filter((condition) => condition.mandatory).map((condition) => condition.id);
    if (this.options.store.get('evidence', evidenceId)) return evidenceId;
    this.options.store.transaction(() => {
      this.options.store.put('evidence', evidenceId, {
        id: evidenceId,
        missionId: mission.id,
        objectiveId: objective.id,
        actionId: null,
        kind: 'verification',
        trust: 'trusted',
        method: 'execution-kernel',
        expected: objective.acceptance.join('; ') || objective.title,
        observed: `run ${runId} reached VERIFIED`,
        result: 'pass',
        strength: 'deterministic',
        conditionIds,
        at: this.now(),
        derivedFrom: [],
      });
    });
    return evidenceId;
  }

  private finalizeApni(runId: string): void {
    if (!this.options.onApniOutcome) return;
    const correlation = this.options.store
      .listApniCorrelations({ pendingOnly: true, limit: 500 })
      .find((item) => item.runId === runId);
    if (!correlation) return;
    try {
      this.options.onApniOutcome({ runId, missionId: correlation.missionId, objectiveId: correlation.objectiveId });
    } catch {
      // The callback is best-effort; the durable correlation stays pending so a
      // later tick retries it instead of losing the learning event.
    }
  }

  // ── Dispatch ────────────────────────────────────────────────────────

  private async dispatchEligible(mission: Mission): Promise<DispatchOutcome[]> {
    const outcomes: DispatchOutcome[] = [];
    const running = mission.objectives.filter((objective) => objective.state === 'running').length;
    const capacity = this.maxConcurrent - running;
    if (capacity <= 0) return outcomes;
    const allocation = this.options.os.allocation(mission.id);
    if (allocation) {
      const root = allocation.scopes.find((scope) => scope.parentId === null);
      if (root && root.available.tokens <= 0 && root.available.tool_calls <= 0) {
        this.options.os.missions.setStatus(mission.id, mission.tenantId, 'paused', 'mission budget exhausted');
        return outcomes;
      }
    }
    const ready = objectiveReadiness(mission).slice(0, Math.max(0, Math.min(capacity, this.maxPerTick)));
    for (const objectiveId of ready) {
      const outcome = await this.dispatchObjective(mission, objectiveId);
      outcomes.push(outcome);
      if (!outcome.ok) break;
    }
    return outcomes;
  }

  private async dispatchObjective(mission: Mission, objectiveId: string): Promise<DispatchOutcome> {
    const objective = mission.objectives.find((item) => item.id === objectiveId);
    if (!objective) {
      return { missionId: mission.id, objectiveId, runId: '', ok: false, detail: 'unknown objective' };
    }
    const attempt = objective.attempts + 1;
    const key = dispatchIdempotencyKey(mission.id, objectiveId, attempt);
    const existing = this.options.store.findDispatchIntentByKey(key);
    if (existing && existing.state !== 'failed') {
      if (existing.state === 'pending') {
        const delivered = await this.deliverDispatch(existing);
        return { missionId: mission.id, objectiveId, runId: existing.runId, ok: delivered.ok, detail: delivered.detail };
      }
      return { missionId: mission.id, objectiveId, runId: existing.runId, ok: true, detail: `reused ${existing.state} dispatch intent` };
    }

    const runId = deterministicRunId(key);
    const topology = this.planObjective(mission, objective);
    const runtime = runtimeForTopology(topology);
    let intent: DispatchIntent;
    try {
      intent = this.options.store.transaction(() => {
        const latest = this.freshMission(mission.id);
        if (!latest) throw new Error('mission disappeared before dispatch');
        if (!['ready', 'running'].includes(latest.status)) throw new Error(`mission is ${latest.status}`);
        if (!objectiveReadiness(latest).includes(objectiveId)) throw new Error(`${objectiveId} is not ready`);
        const inserted = this.options.store.insertDispatchIntent({
          id: `dsp_${deterministicRunId(key).slice(5, 29)}`,
          idempotencyKey: key,
          missionId: latest.id,
          tenantId: latest.tenantId,
          objectiveId,
          attempt,
          runId,
          state: 'pending',
          detail: null,
          createdAt: this.now(),
          updatedAt: this.now(),
        });
        if (!inserted.created) return inserted.intent;
        const begun = this.options.os.missions.beginObjective(latest.id, latest.tenantId, objectiveId, {
          runId,
          runtime,
          correlationId: key,
        });
        if (!begun.ok) throw new Error(begun.detail);
        this.options.store.enqueueOutbox('mission_dispatch', { intentId: inserted.intent.id, runId });
        return inserted.intent;
      });
    } catch (error) {
      return {
        missionId: mission.id,
        objectiveId,
        runId,
        ok: false,
        detail: error instanceof Error ? error.message : 'dispatch transaction failed',
      };
    }

    const delivered = await this.deliverDispatch(intent);
    return { missionId: mission.id, objectiveId, runId: intent.runId, ok: delivered.ok, detail: delivered.detail };
  }

  /**
   * Deliver a committed dispatch intent. Idempotent by deterministic run id: a
   * run that already exists is linked, never created twice.
   */
  private async deliverDispatch(intent: DispatchIntent): Promise<DeliveryResult> {
    if (intent.state === 'linked') return { ok: true, detail: 'already linked' };
    const run = this.options.kernel.getRun(intent.runId);
    if (run) {
      this.options.store.updateDispatchIntent(intent.id, { state: 'linked', detail: 'run already exists' });
      return { ok: true, detail: 'reused existing kernel run' };
    }
    const mission = this.freshMission(intent.missionId);
    const objective = mission?.objectives.find((item) => item.id === intent.objectiveId);
    if (!mission || !objective) {
      this.options.store.updateDispatchIntent(intent.id, { state: 'failed', detail: 'objective no longer exists' });
      return { ok: false, detail: 'objective no longer exists' };
    }
    let result: StartRunResult;
    try {
      result = await this.options.startRun({
        userId: mission.ownerId,
        tenantId: mission.tenantId,
        missionId: mission.id,
        objectiveId: objective.id,
        request: objectiveRequest(objective),
        runId: intent.runId,
        correlationId: intent.idempotencyKey,
      });
    } catch (error) {
      result = { ok: false, code: 'dispatch_threw', detail: error instanceof Error ? error.message : 'dispatch threw' };
    }
    if (result.ok) {
      this.options.store.updateDispatchIntent(intent.id, { state: 'linked', detail: `run ${result.runId}` });
      return { ok: true, detail: `run ${result.runId}` };
    }
    this.options.store.transaction(() => {
      this.options.store.updateDispatchIntent(intent.id, { state: 'failed', detail: `${result.ok ? '' : `${result.code}: ${result.detail}`}` });
      const current = this.freshMission(intent.missionId);
      if (!current) return;
      const moved = transitionObjective(current, intent.objectiveId, 'ready', this.now(), `dispatch failed: ${result.detail}`);
      if (moved.ok) {
        this.options.store.put('missions', moved.value.id, moved.value);
        journalEvent(this.options.store, this.now(), 'objective_status', `Objective ${intent.objectiveId} returned to ready`, {
          missionId: moved.value.id,
          payload: { code: result.code },
        });
      }
    });
    return { ok: false, detail: `${result.code}: ${result.detail}` };
  }

  /** Compile and reserve the objective's cognitive topology. Never fatal. */
  private planObjective(mission: Mission, objective: Objective): string {
    try {
      const inventory = this.options.inventory?.() ?? {
        tools: [],
        apxCapabilities: [],
        skills: [],
        mcpIntegrations: [],
        projectSymbols: [],
      };
      const planned = this.options.os.planObjective({
        missionId: mission.id,
        tenantId: mission.tenantId,
        objectiveId: objective.id,
        projectId: 'mission',
        environmentRevision: '0',
        inventory,
        features: this.featuresFor(mission),
      });
      return planned.plan?.topology ?? 'direct';
    } catch {
      return 'direct';
    }
  }

  private featuresFor(mission: Mission): TaskFeatures {
    const objectives = mission.objectives.length;
    const dependencies = mission.objectives.reduce((sum, objective) => sum + objective.dependsOn.length, 0);
    const readOnly = mission.outcome.authorization.maxEffect === 'read_only';
    return {
      objectiveCount: objectives,
      unknownCount: mission.outcome.constraints.length,
      risk: mission.outcome.risks.length / 4,
      reversibility: readOnly ? 1 : 0.5,
      dependencyDensity: objectives === 0 ? 0 : dependencies / Math.max(1, objectives * 3),
      evidenceCoverage: 0,
      capabilityCoverage: 0.6,
      novelty: 0.5,
      competingStrategies: 0,
      verificationDemand: mission.outcome.verification.minimumEvidence === 'human' ? 1 : 0.6,
      budgetPressure: 0,
      requiresApproval: mission.pendingApprovals.length > 0,
      isReadOnly: readOnly,
    };
  }

  // ── Outbox ──────────────────────────────────────────────────────────

  private async processOutbox(): Promise<number> {
    const items = this.options.store.claimOutbox(this.options.hostId, 25, this.leaseTtlMs);
    let processed = 0;
    for (const item of items) {
      try {
        if (item.kind === 'mission_dispatch') {
          const intentId = typeof item.payload.intentId === 'string' ? item.payload.intentId : null;
          if (intentId) {
            const intent = this.options.store.getDispatchIntent(intentId);
            if (intent && intent.state === 'pending') await this.deliverDispatch(intent);
          }
        } else if (item.kind === 'mission_reconcile') {
          const missionId = typeof item.payload.missionId === 'string' ? item.payload.missionId : null;
          if (missionId) {
            const mission = this.freshMission(missionId);
            if (mission) await this.reconcileMission(mission, [], [], []);
          }
        } else if (item.kind === 'apni_outcome') {
          const runId = typeof item.payload.runId === 'string' ? item.payload.runId : null;
          if (runId) this.finalizeApni(runId);
        }
        this.options.store.completeOutbox(item.id);
        processed += 1;
      } catch {
        const retryAt = this.now() + Math.min(60_000, 1_000 * Math.max(1, item.attempts));
        this.options.store.releaseOutbox(item.id, retryAt);
      }
    }
    return processed;
  }

  // ── Mission control (manual and UI) ─────────────────────────────────

  public pause(missionId: string, tenantId: string, reason = 'paused by user'): DeliveryResult {
    const found = this.options.os.missions.get(missionId, tenantId);
    if (!found.ok) return { ok: false, detail: found.detail };
    const paused = this.options.os.missions.setStatus(missionId, tenantId, 'paused', reason);
    if (!paused.ok) return { ok: false, detail: paused.detail };
    return { ok: true, detail: 'mission paused; no new objectives will be dispatched' };
  }

  public resume(missionId: string, tenantId: string): DeliveryResult {
    const found = this.options.os.missions.get(missionId, tenantId);
    if (!found.ok) return { ok: false, detail: found.detail };
    if (found.value.status !== 'paused') return { ok: false, detail: `mission is ${found.value.status}, not paused` };
    const resumed = this.options.os.missions.setStatus(missionId, tenantId, 'running', 'resumed by user');
    if (!resumed.ok) return { ok: false, detail: resumed.detail };
    return { ok: true, detail: 'mission resumed' };
  }

  public cancel(missionId: string, tenantId: string, reason = 'cancelled by user'): DeliveryResult {
    const found = this.options.os.missions.get(missionId, tenantId);
    if (!found.ok) return { ok: false, detail: found.detail };
    const cancelled = this.options.os.missions.setStatus(missionId, tenantId, 'cancelled', reason);
    if (!cancelled.ok) return { ok: false, detail: cancelled.detail };
    return { ok: true, detail: 'mission cancelled; already-dispatched external effects are not reported as reversed' };
  }

  public retryObjective(missionId: string, tenantId: string, objectiveId: string): DeliveryResult {
    const found = this.options.os.missions.get(missionId, tenantId);
    if (!found.ok) return { ok: false, detail: found.detail };
    const objective = found.value.objectives.find((item) => item.id === objectiveId);
    if (!objective) return { ok: false, detail: `unknown objective ${objectiveId}` };
    if (objective.state !== 'failed' && objective.state !== 'blocked') {
      return { ok: false, detail: `objective is ${objective.state}; only a failed or blocked objective can be retried` };
    }
    const moved = transitionObjective(found.value, objectiveId, 'ready', this.now(), 'retry requested by user');
    if (!moved.ok) return { ok: false, detail: moved.detail };
    this.options.store.put('missions', missionId, moved.value);
    if (moved.value.status === 'blocked') {
      this.options.os.missions.setStatus(missionId, tenantId, 'ready', 'retry requested');
    }
    return { ok: true, detail: 'objective returned to ready' };
  }

  public approve(missionId: string, tenantId: string, approval: string): DeliveryResult {
    const approved = this.options.os.missions.approve(missionId, tenantId, approval);
    return approved.ok ? { ok: true, detail: 'approval recorded' } : { ok: false, detail: approved.detail };
  }

  public replan(missionId: string, tenantId: string, objectives: readonly Objective[], reason: string): DeliveryResult {
    const replanned = this.options.os.missions.replan(missionId, tenantId, objectives, reason);
    return replanned.ok ? { ok: true, detail: `plan version ${replanned.value.planVersion}` } : { ok: false, detail: replanned.detail };
  }

  public metrics(tenantId: string): Record<string, number | null> {
    const missions = this.options.store.list('missions').filter((mission) => mission.tenantId === tenantId);
    const objectiveStates = missions.flatMap((mission) => mission.objectives.map((objective) => objective.state));
    const storeMetrics = this.options.store.orchestrationMetrics();
    const lease = this.options.store.leaseHolder(LEASE_ID);
    return {
      missions: missions.length,
      missionsRunning: missions.filter((mission) => mission.status === 'running').length,
      objectivesRunning: objectiveStates.filter((state) => state === 'running').length,
      objectivesSucceeded: objectiveStates.filter((state) => state === 'succeeded').length,
      objectivesFailed: objectiveStates.filter((state) => state === 'failed').length,
      pendingDispatchIntents: storeMetrics.pendingDispatchIntents,
      linkedDispatchIntents: storeMetrics.linkedDispatchIntents,
      failedDispatchIntents: storeMetrics.failedDispatchIntents,
      pendingApni: storeMetrics.pendingApni,
      outboxPending: storeMetrics.outboxPending,
      outboxOldestAgeMs: storeMetrics.outboxOldestAgeMs,
      leaseExpiresAt: lease?.expiresAt ?? null,
      schedulerFence: lease?.fence ?? null,
    };
  }
}

/** The runtime profile an objective is dispatched with. */
export function runtimeForTopology(topology: string): 'chat' | 'agent' | 'research' | 'swarm' | 'job' {
  switch (topology) {
    case 'research_synthesize':
    case 'parallel_investigation':
      return 'research';
    case 'hierarchical':
    case 'specialist_delegation':
    case 'counterfactual_rehearsal':
      return 'swarm';
    default:
      return 'agent';
  }
}

export type { StartRunInput };
