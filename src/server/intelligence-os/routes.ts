/**
 * Intelligence OS API.
 *
 * The tenant is always `req.user.id`, set by `authenticateUser`. A mission id
 * from the URL is looked up inside that tenant, so one tenant cannot read or
 * dispatch another tenant's mission. Dispatch needs a ready execution host and
 * creates a real kernel run; the mission records the run link only after the
 * run exists.
 */

import { Router, type Request, type Response } from 'express';
import type { GamingSignal, MissionDraft, ObjectiveDraft, SuccessCondition } from '../../intelligence-os/types';
import { ensureExecutionReady } from '../execution/runtime';
import { getServerIntelligence } from './runtime';
import { compileMission } from '../../intelligence-os/mission';
import { createPorts } from '../../intelligence-os/util';

export const intelligenceOsRouter = Router();

const MAX_OBJECTIVES = 32;
const MAX_CONDITIONS = 24;
const MAX_TEXT = 4_000;

function actor(req: Request): string {
  return req.user?.id ?? 'unauthenticated';
}

function fail(res: Response, status: number, message: string, code: string): void {
  res.status(status).json({ error: { message, code } });
}

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} is required`);
  if (trimmed.length > max) throw new Error(`${field} is limited to ${max} characters`);
  return trimmed;
}

function textOf(value: unknown, field: string, max = MAX_TEXT): string {
  return text(value, field, max);
}

function optionalText(value: unknown, field: string, max = MAX_TEXT): string | undefined {
  if (value === undefined || value === null) return undefined;
  return text(value, field, max);
}

function stringList(value: unknown, field: string, max = 24): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length > max) throw new Error(`${field} is limited to ${max} entries`);
  return value.map((item, index) => text(item, `${field}[${index}]`, 500));
}

function parseDeliverables(value: unknown): Array<{ path: string; content: string; criterion?: string }> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error('deliverables must be an array');
  if (value.length > 24) throw new Error('deliverables is limited to 24 entries');
  return value.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`deliverables[${index}] must be an object`);
    const record = item as Record<string, unknown>;
    const filePath = text(record.path, `deliverables[${index}].path`, 240);
    if (filePath.includes('..') || filePath.startsWith('/') || filePath.startsWith('\\')) {
      throw new Error(`deliverables[${index}].path escapes the workspace`);
    }
    if (typeof record.content !== 'string') throw new Error(`deliverables[${index}].content must be a string`);
    const criterion = optionalText(record.criterion, `deliverables[${index}].criterion`, 500);
    return { path: filePath, content: record.content.slice(0, 200_000), ...(criterion ? { criterion } : {}) };
  });
}

function limitsOf(value: unknown): MissionDraft['limits'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const limits: Record<string, number> = {};
  for (const key of ['tokens', 'provider_requests', 'tool_calls', 'agent_slots', 'wall_ms', 'cost_micros']) {
    const raw = record[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new Error(`limits.${key} must be a non-negative number`);
    }
    limits[key] = raw;
  }
  return limits as MissionDraft['limits'];
}

function parseDraft(body: Record<string, unknown>): MissionDraft {
  const conditions = body.successConditions;
  if (!Array.isArray(conditions) || conditions.length === 0) {
    throw new Error('successConditions must be a non-empty array');
  }
  if (conditions.length > MAX_CONDITIONS) throw new Error(`successConditions is limited to ${MAX_CONDITIONS}`);
  const successConditions: Array<Omit<SuccessCondition, 'id'>> = conditions.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`successConditions[${index}] must be an object`);
    const record = item as Record<string, unknown>;
    const kind = record.kind;
    if (kind !== 'artifact' && kind !== 'check' && kind !== 'observation' && kind !== 'human_confirm') {
      throw new Error(`successConditions[${index}].kind is invalid`);
    }
    const minimumEvidence = record.minimumEvidence;
    if (
      minimumEvidence !== undefined &&
      minimumEvidence !== 'observed' &&
      minimumEvidence !== 'deterministic' &&
      minimumEvidence !== 'independent' &&
      minimumEvidence !== 'human'
    ) {
      throw new Error(`successConditions[${index}].minimumEvidence is invalid`);
    }
    return {
      description: text(record.description, `successConditions[${index}].description`, 800),
      kind,
      minimumEvidence: minimumEvidence ?? 'observed',
      mandatory: record.mandatory !== false,
    };
  });

  const objectives = body.objectives;
  if (!Array.isArray(objectives) || objectives.length === 0) {
    throw new Error('objectives must be a non-empty array');
  }
  if (objectives.length > MAX_OBJECTIVES) throw new Error(`objectives is limited to ${MAX_OBJECTIVES}`);
  const parsedObjectives: ObjectiveDraft[] = objectives.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`objectives[${index}] must be an object`);
    const record = item as Record<string, unknown>;
    const maxAttempts = record.maxAttempts;
    if (maxAttempts !== undefined && (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1)) {
      throw new Error(`objectives[${index}].maxAttempts must be a positive integer`);
    }
    return {
      key: text(record.key, `objectives[${index}].key`, 80),
      title: text(record.title, `objectives[${index}].title`, 400),
      description: optionalText(record.description, `objectives[${index}].description`, 2_000),
      dependsOn: stringList(record.dependsOn, `objectives[${index}].dependsOn`),
      acceptance: stringList(record.acceptance, `objectives[${index}].acceptance`),
      acceptanceConditionIds: stringList(record.acceptanceConditionIds, `objectives[${index}].acceptanceConditionIds`),
      maxAttempts: maxAttempts as number | undefined,
    };
  });

  const maxEffect = body.maxEffect;
  if (
    maxEffect !== undefined &&
    maxEffect !== 'read_only' &&
    maxEffect !== 'idempotent_write' &&
    maxEffect !== 'deduplicated_write' &&
    maxEffect !== 'non_idempotent_write' &&
    maxEffect !== 'compensatable'
  ) {
    throw new Error('maxEffect is invalid');
  }

  return {
    title: text(body.title, 'title', 200),
    desiredOutcome: text(body.desiredOutcome, 'desiredOutcome'),
    initialState: optionalText(body.initialState, 'initialState'),
    successConditions,
    objectives: parsedObjectives,
    constraints: stringList(body.constraints, 'constraints'),
    invariants: stringList(body.invariants, 'invariants'),
    risks: stringList(body.risks, 'risks'),
    requiredApprovals: stringList(body.requiredApprovals, 'requiredApprovals'),
    maxEffect,
    limits: limitsOf(body.limits),
  };
}

function param(req: Request, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function tenantMission(req: Request, missionId: string) {
  const runtime = getServerIntelligence();
  const found = runtime.os.missions.get(missionId, actor(req));
  return found;
}

intelligenceOsRouter.get('/intelligence-os/overview', async (req: Request, res: Response) => {
  const runtime = getServerIntelligence();
  const tenantId = actor(req);
  // Reconciliation is derived from durable kernel state; a stale run is
  // surfaced, never assumed.
  runtime.reconcile(tenantId);
  const overview = runtime.os.overview(tenantId);
  res.json({
    tenantId,
    missions: overview.missions,
    missionMeta: runtime.store.listMissionMeta(tenantId),
    environments: overview.environments,
    stewards: overview.stewards,
    capabilities: overview.capabilities,
    sandbox: runtime.isolation(),
    execution: runtime.readiness(),
    metrics: runtime.metrics(tenantId),
  });
});

/**
 * Route one conversation turn. This is the entry automatic missions use from
 * both the browser and the server chat paths; it never executes work itself.
 */
intelligenceOsRouter.post('/intelligence-os/intent', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let text: string;
  try {
    text = textOf(body.text, 'text', 12_000);
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : 'invalid intent', 'INVALID_INTENT');
    return;
  }
  const tenantId = actor(req);
  const runtime = getServerIntelligence();
  const conversationId = typeof body.conversationId === 'string' ? body.conversationId.slice(0, 200) : null;
  const messageId = typeof body.messageId === 'string' ? body.messageId.slice(0, 200) : null;
  const recentTurns = Array.isArray(body.recentTurns)
    ? body.recentTurns
        .filter((turn): turn is { role: 'user' | 'assistant'; text: string } =>
          Boolean(turn) &&
          typeof turn === 'object' &&
          ((turn as Record<string, unknown>).role === 'user' || (turn as Record<string, unknown>).role === 'assistant') &&
          typeof (turn as Record<string, unknown>).text === 'string',
        )
        .slice(-8)
        .map((turn) => ({ role: turn.role, text: turn.text.slice(0, 4_000) }))
    : [];
  const context = {
    tenantId,
    userId: tenantId,
    conversationId,
    messageId,
    text,
    recentTurns,
    missions: runtime.store
      .list('missions')
      .filter((mission) => mission.tenantId === tenantId)
      .map((mission) => ({
        missionId: mission.id,
        title: mission.title,
        desiredOutcome: mission.outcome.desiredOutcome,
        status: mission.status,
        lastInteractionAt: runtime.store.getMissionMeta(mission.id)?.updatedAt ?? mission.updatedAt,
      })),
    hasDurableHost: runtime.readiness().ready,
  };
  let result;
  try {
    result = runtime.intent(context);
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : 'intent routing failed', 'INTENT_FAILED');
    return;
  }
  // Eligible work starts on the next orchestration tick. The response reports
  // what is durable now, not what might happen later.
  res.status(result.created ? 201 : 200).json({
    decision: result.decision,
    missionId: result.mission?.id ?? null,
    created: result.created,
    detail: result.detail,
  });
});

intelligenceOsRouter.post('/intelligence-os/missions/:missionId/pause', (req: Request, res: Response) => {
  const found = tenantMission(req, param(req, 'missionId'));
  if (!found.ok) {
    fail(res, 404, found.detail, found.code);
    return;
  }
  const runtime = getServerIntelligence();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 400) : 'paused by user';
  const result = runtime.orchestrator.pause(found.value.id, actor(req), reason);
  if (!result.ok) {
    fail(res, 409, result.detail, 'MISSION_PAUSE_REFUSED');
    return;
  }
  res.json({ mission: runtime.os.missions.get(found.value.id, actor(req)) });
});

intelligenceOsRouter.post('/intelligence-os/missions/:missionId/resume', (req: Request, res: Response) => {
  const found = tenantMission(req, param(req, 'missionId'));
  if (!found.ok) {
    fail(res, 404, found.detail, found.code);
    return;
  }
  const runtime = getServerIntelligence();
  const result = runtime.orchestrator.resume(found.value.id, actor(req));
  if (!result.ok) {
    fail(res, 409, result.detail, 'MISSION_RESUME_REFUSED');
    return;
  }
  res.json({ mission: runtime.os.missions.get(found.value.id, actor(req)) });
});

intelligenceOsRouter.post('/intelligence-os/missions/:missionId/cancel', (req: Request, res: Response) => {
  const found = tenantMission(req, param(req, 'missionId'));
  if (!found.ok) {
    fail(res, 404, found.detail, found.code);
    return;
  }
  const runtime = getServerIntelligence();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 400) : 'cancelled by user';
  const result = runtime.orchestrator.cancel(found.value.id, actor(req), reason);
  if (!result.ok) {
    fail(res, 409, result.detail, 'MISSION_CANCEL_REFUSED');
    return;
  }
  res.json({ mission: runtime.os.missions.get(found.value.id, actor(req)), detail: result.detail });
});

intelligenceOsRouter.post(
  '/intelligence-os/missions/:missionId/objectives/:objectiveId/retry',
  (req: Request, res: Response) => {
    const found = tenantMission(req, param(req, 'missionId'));
    if (!found.ok) {
      fail(res, 404, found.detail, found.code);
      return;
    }
    const runtime = getServerIntelligence();
    const result = runtime.orchestrator.retryObjective(found.value.id, actor(req), param(req, 'objectiveId'));
    if (!result.ok) {
      fail(res, 409, result.detail, 'OBJECTIVE_RETRY_REFUSED');
      return;
    }
    res.json({ mission: runtime.os.missions.get(found.value.id, actor(req)) });
  },
);

intelligenceOsRouter.post('/intelligence-os/missions/:missionId/approve', (req: Request, res: Response) => {
  const found = tenantMission(req, param(req, 'missionId'));
  if (!found.ok) {
    fail(res, 404, found.detail, found.code);
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  let approval: string;
  try {
    approval = textOf(body.approval, 'approval', 200);
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : 'approval is required', 'INVALID_APPROVAL');
    return;
  }
  const runtime = getServerIntelligence();
  const result = runtime.orchestrator.approve(found.value.id, actor(req), approval);
  if (!result.ok) {
    fail(res, 409, result.detail, 'APPROVAL_REFUSED');
    return;
  }
  res.json({ mission: runtime.os.missions.get(found.value.id, actor(req)) });
});

intelligenceOsRouter.post('/intelligence-os/missions/:missionId/replan', (req: Request, res: Response) => {
  const found = tenantMission(req, param(req, 'missionId'));
  if (!found.ok) {
    fail(res, 404, found.detail, found.code);
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  let draft: MissionDraft;
  try {
    draft = parseDraft(body);
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : 'invalid plan', 'INVALID_REPLAN');
    return;
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 600) : '';
  if (!reason) {
    fail(res, 400, 'reason is required', 'INVALID_REPLAN');
    return;
  }
  const compiled = compileMission(draft, createPorts(), { ownerId: found.value.ownerId, tenantId: found.value.tenantId });
  if (!compiled.ok) {
    fail(res, 422, `${compiled.code}: ${compiled.detail}`, 'REPLAN_REFUSED');
    return;
  }
  const runtime = getServerIntelligence();
  const result = runtime.orchestrator.replan(found.value.id, actor(req), compiled.value.objectives, reason);
  if (!result.ok) {
    fail(res, 409, result.detail, 'REPLAN_REFUSED');
    return;
  }
  res.json({ mission: runtime.os.missions.get(found.value.id, actor(req)), detail: result.detail });
});

intelligenceOsRouter.post('/intelligence-os/missions', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let draft: MissionDraft;
  try {
    draft = parseDraft(body);
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : 'invalid mission', 'INVALID_MISSION');
    return;
  }
  const runtime = getServerIntelligence();
  const created = runtime.os.createMission(draft, { ownerId: actor(req), tenantId: actor(req) });
  if (!created.ok) {
    fail(res, 422, `${created.code}: ${created.detail}`, 'MISSION_REFUSED');
    return;
  }
  res.status(201).json({ mission: created.value });
});

intelligenceOsRouter.get('/intelligence-os/missions/:missionId', (req: Request, res: Response) => {
  const found = tenantMission(req, param(req, 'missionId'));
  if (!found.ok) {
    fail(res, 404, found.detail, found.code);
    return;
  }
  const runtime = getServerIntelligence();
  const overview = runtime.os.missionOverview(found.value.id, actor(req));
  res.json({
    overview,
    origin: runtime.store.getMissionMeta(found.value.id),
    runs: runtime.os.missions.listRuns(found.value.id),
    dispatchIntents: runtime.store.listDispatchIntents({ missionId: found.value.id, limit: 100 }),
    budget: runtime.os.allocation(found.value.id),
    metrics: runtime.orchestrator.metrics(actor(req)),
  });
});

intelligenceOsRouter.post(
  '/intelligence-os/missions/:missionId/objectives/:objectiveId/dispatch',
  async (req: Request, res: Response) => {
    if (!ensureExecutionReady(res)) return;
    const found = tenantMission(req, param(req, 'missionId'));
    if (!found.ok) {
      fail(res, 404, found.detail, found.code);
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    let deliverables;
    try {
      deliverables = parseDeliverables(body.deliverables);
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : 'invalid deliverables', 'INVALID_DELIVERABLES');
      return;
    }
    const runtime = getServerIntelligence();
    const result = await runtime.dispatch(found.value.id, actor(req), param(req, 'objectiveId'), deliverables);
    if (!result.ok) {
      res.status(409).json({
        error: { message: result.detail, code: result.code },
        runId: result.runId ?? null,
      });
      return;
    }
    res.status(202).json({ mission: result.mission, runId: result.runId });
  },
);

intelligenceOsRouter.post('/intelligence-os/reconcile', (req: Request, res: Response) => {
  const runtime = getServerIntelligence();
  res.json({ reconciled: runtime.reconcile(actor(req)) });
});

intelligenceOsRouter.get('/intelligence-os/metrics', (req: Request, res: Response) => {
  const runtime = getServerIntelligence();
  res.json({ metrics: runtime.metrics(actor(req)) });
});

intelligenceOsRouter.post('/intelligence-os/experiments/:experimentId/deploy', (req: Request, res: Response) => {
  if (!ensureExecutionReady(res)) return;
  const runtime = getServerIntelligence();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const activatedBy = typeof body.activatedBy === 'string' ? body.activatedBy.trim() : actor(req);
  const scope = typeof body.scope === 'string' ? body.scope.trim() : null;
  const result = runtime.os.evolution.deploy(param(req, 'experimentId'), activatedBy, scope);
  if (!result.ok) {
    fail(res, 409, result.detail, result.code);
    return;
  }
  res.json({ experiment: result.value });
});

intelligenceOsRouter.post('/intelligence-os/experiments/:experimentId/rollback', (req: Request, res: Response) => {
  if (!ensureExecutionReady(res)) return;
  const runtime = getServerIntelligence();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) {
    fail(res, 400, 'reason is required', 'INVALID_ROLLBACK');
    return;
  }
  const rolledBackBy = typeof body.rolledBackBy === 'string' ? body.rolledBackBy.trim() : actor(req);
  const result = runtime.os.evolution.rollback(param(req, 'experimentId'), reason, rolledBackBy);
  if (!result.ok) {
    fail(res, 409, result.detail, result.code);
    return;
  }
  res.json({ experiment: result.value });
});

intelligenceOsRouter.post('/intelligence-os/experiments/:experimentId/auto-rollback', (req: Request, res: Response) => {
  if (!ensureExecutionReady(res)) return;
  const runtime = getServerIntelligence();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const policy = body.policy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    fail(res, 400, 'policy is required', 'INVALID_POLICY');
    return;
  }
  const record = policy as Record<string, unknown>;
  const rollbackPolicy = {
    minVerifiedSuccessRate: Number(record.minVerifiedSuccessRate ?? 0),
    minCoverage: Number(record.minCoverage ?? 0),
    maxRegressionRate: Number(record.maxRegressionRate ?? 1),
    gamingSignalsTrigger: Array.isArray(record.gamingSignalsTrigger)
      ? (record.gamingSignalsTrigger.filter((item): item is string => typeof item === 'string') as GamingSignal[])
      : [],
  };
  const rolledBackBy = typeof body.rolledBackBy === 'string' ? body.rolledBackBy.trim() : actor(req);
  const result = runtime.os.evolution.autoRollback(param(req, 'experimentId'), rollbackPolicy, rolledBackBy);
  if (!result.ok) {
    fail(res, 409, result.detail, result.code);
    return;
  }
  res.json({ experiment: result.value });
});

intelligenceOsRouter.post('/intelligence-os/capabilities/:capabilityId/validate', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const artifact = body.artifact;
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    fail(res, 400, 'artifact is required', 'INVALID_ARTIFACT');
    return;
  }
  const record = artifact as Record<string, unknown>;
  if (typeof record.source !== 'string' || !record.source.trim()) {
    fail(res, 400, 'artifact.source is required', 'INVALID_ARTIFACT');
    return;
  }
  const runtime = getServerIntelligence();
  const tenantId = actor(req);
  const capability = runtime.os.overview(tenantId).capabilities.find(
    (item) => item.spec.id === param(req, 'capabilityId'),
  );
  if (!capability) {
    fail(res, 404, 'capability not found in this tenant', 'UNKNOWN_CAPABILITY');
    return;
  }
  const decision = await runtime.os.validateCapability(
    capability.spec.id,
    {
      source: record.source.slice(0, 20_000),
      declaredInputs: Array.isArray(record.declaredInputs)
        ? record.declaredInputs.filter((item): item is string => typeof item === 'string').slice(0, 32)
        : [...capability.spec.inputs],
      declaredOutputs: Array.isArray(record.declaredOutputs)
        ? record.declaredOutputs.filter((item): item is string => typeof item === 'string').slice(0, 32)
        : [...capability.spec.outputs],
    },
    { maxEffect: capability.spec.effect, permissions: capability.spec.permissions },
  );
  if (!decision.ok) {
    fail(res, 409, `${decision.code}: ${decision.detail}`, 'VALIDATION_REFUSED');
    return;
  }
  res.json({ capability: decision.value });
});
