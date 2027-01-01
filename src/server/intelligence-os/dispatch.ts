/**
 * Objective dispatch.
 *
 * This is the one bridge from an Intelligence OS objective to a real execution
 * run. The mission never pretends to have executed anything: the run is started
 * by the existing execution kernel, and only after the objective is recorded as
 * running is the run linked to the mission. A run that starts but cannot be
 * linked is reported, never hidden.
 */

import type { IntelligenceOS } from '../../intelligence-os/orchestrator';
import { objectiveReadiness } from '../../intelligence-os/mission';
import type { Mission, Objective } from '../../intelligence-os/types';

export interface StartRunInput {
  readonly userId: string;
  readonly tenantId: string;
  readonly missionId: string;
  readonly objectiveId: string;
  /** Objective title, description and acceptance criteria, as one request. */
  readonly request: string;
  /** Optional operator-supplied deliverables, validated by the caller. */
  readonly deliverables?: ReadonlyArray<{ readonly path: string; readonly content: string; readonly criterion?: string }>;
  /**
   * Deterministic run id from the dispatch intent. When present, a retry after
   * a crash creates at most one kernel run for the objective attempt.
   */
  readonly runId?: string;
  /** Stable correlation id for this objective attempt. */
  readonly correlationId?: string;
}

export type StartRunResult =
  | { readonly ok: true; readonly runId: string }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export type StartRun = (input: StartRunInput) => Promise<StartRunResult>;

export type DispatchResult =
  | { readonly ok: true; readonly mission: Mission; readonly runId: string }
  | { readonly ok: false; readonly code: string; readonly detail: string; readonly runId?: string };

/** Build the run request from the objective, so no client text is trusted later. */
export function objectiveRequest(objective: Objective): string {
  const lines = [objective.title.trim()];
  if (objective.description.trim()) lines.push(objective.description.trim());
  if (objective.acceptance.length > 0) {
    lines.push('Acceptance criteria:');
    for (const criterion of objective.acceptance) lines.push(`- ${criterion}`);
  }
  return lines.join('\n');
}

/**
 * Start an objective's run and link it to the mission.
 *
 * The readiness check runs before the kernel is asked to start anything, so a
 * blocked or running objective never creates a run. If linking fails after the
 * run exists, the run id is returned with the error: the caller can show the
 * orphan instead of losing it.
 */
export async function dispatchObjective(
  os: IntelligenceOS,
  startRun: StartRun,
  input: {
    readonly missionId: string;
    readonly tenantId: string;
    readonly objectiveId: string;
    readonly deliverables?: ReadonlyArray<{ readonly path: string; readonly content: string; readonly criterion?: string }>;
  },
): Promise<DispatchResult> {
  const found = os.missions.get(input.missionId, input.tenantId);
  if (!found.ok) return { ok: false, code: found.code, detail: found.detail };
  const objective = found.value.objectives.find((item) => item.id === input.objectiveId);
  if (!objective) {
    return { ok: false, code: 'unknown_objective', detail: `unknown objective ${input.objectiveId}` };
  }
  if (!objectiveReadiness(found.value).includes(input.objectiveId)) {
    return {
      ok: false,
      code: 'objective_not_ready',
      detail: `${input.objectiveId} is blocked, already running or already done`,
    };
  }

  // Idempotent dispatch: if this objective already has a live (unended) run
  // link, return it instead of creating a duplicate run. A stable correlation
  // id derived from mission+objective keeps retries aligned.
  const correlationId = `mission:${input.missionId}:${input.objectiveId}`;
  const existingLinks = os.missions.listRuns(input.missionId);
  const activeLink = existingLinks.find(
    (link) => link.objectiveId === input.objectiveId && link.endedAt === null,
  );
  if (activeLink) {
    return { ok: true, mission: found.value, runId: activeLink.runId };
  }

  const started = await startRun({
    userId: found.value.ownerId,
    tenantId: input.tenantId,
    missionId: input.missionId,
    objectiveId: input.objectiveId,
    request: objectiveRequest(objective),
    deliverables: input.deliverables,
  });
  if (!started.ok) return { ok: false, code: started.code, detail: started.detail };

  const begun = os.missions.beginObjective(input.missionId, input.tenantId, input.objectiveId, {
    runId: started.runId,
    runtime: 'chat',
    correlationId,
  });
  if (!begun.ok) {
    // If beginObjective refused because the objective is already running (race),
    // treat the existing active link as the result rather than an orphan.
    const afterLinks = os.missions.listRuns(input.missionId);
    const raced = afterLinks.find((link) => link.objectiveId === input.objectiveId && link.endedAt === null);
    if (raced) {
      return { ok: true, mission: found.value, runId: raced.runId };
    }
    return {
      ok: false,
      code: 'run_link_failed',
      detail: `${begun.detail}; run ${started.runId} exists but is not linked to the mission`,
      runId: started.runId,
    };
  }
  return { ok: true, mission: begun.value, runId: started.runId };
}

/**
 * Find objectives that claim to be running without a live run.
 *
 * A restart can leave such a mission. It is moved to `requires_reconciliation`
 * instead of being failed: an unknown outcome must stay unknown until a person
 * or a recovery pass settles it.
 */
export function reconcileMissions(
  os: IntelligenceOS,
  tenantId: string,
  runExists: (runId: string) => boolean,
): Array<{ readonly missionId: string; readonly detail: string }> {
  const reconciled: Array<{ missionId: string; detail: string }> = [];
  for (const mission of os.missions.list(tenantId)) {
    if (mission.status !== 'running' && mission.status !== 'waiting_external') continue;
    const running = mission.objectives.filter((objective) => objective.state === 'running');
    if (running.length === 0) continue;
    const links = os.missions.listRuns(mission.id);
    const missing: string[] = [];
    for (const objective of running) {
      const link = links.find((item) => item.objectiveId === objective.id && item.endedAt === null);
      if (!link || !runExists(link.runId)) missing.push(objective.id);
    }
    if (missing.length === 0) continue;
    const detail = `no live run for objective(s) ${missing.join(', ')}`;
    const marked = os.missions.markReconciliation(mission.id, tenantId, detail);
    if (marked.ok) reconciled.push({ missionId: mission.id, detail });
  }
  return reconciled;
}
