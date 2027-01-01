/**
 * Infrastructure API: events, artifacts, turns, automations, evolution,
 * maintenance and usage attribution.
 *
 * Every route resolves the tenant from `req.user` (set by authenticateUser) and
 * never accepts a tenant from the body or query. Cross-tenant ids return 404.
 */

import { Router, type Request, type Response } from 'express';
import { ensureExecutionReady } from '../execution/runtime';
import { getInfrastructureRuntime } from './service';
import { ArtifactError } from './artifact-revisions';
import { AutomationError } from './automations';
import { EvolutionError } from './evolution-ledger';
import { MaintenanceError } from './maintenance-ledger';
import type { EventType } from '../../infrastructure/events';
import type { UsageGroupBy } from './usage-ledger';
import type { EvaluationMetrics } from '../../infrastructure/evolution';
import type { VerificationResult } from '../../infrastructure/maintenance';

export const infrastructureRouter = Router();

infrastructureRouter.use((req, res, next) => {
  if (!req.path.startsWith('/infrastructure')) return next();
  if (!ensureExecutionReady(res)) return;
  next();
});

function actor(req: Request): string {
  return req.user?.id ?? 'unauthenticated';
}

function body(req: Request): Record<string, unknown> {
  const raw = req.body;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function fail(res: Response, status: number, code: string, message: string, details: Record<string, unknown> = {}): void {
  res.status(status).json({ error: { code, message }, ...(Object.keys(details).length > 0 ? { details } : {}) });
}

function handleError(res: Response, error: unknown): void {
  if (error instanceof ArtifactError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
    fail(res, status, `ARTIFACT_${error.code.toUpperCase()}`, error.message, error.details);
    return;
  }
  if (error instanceof AutomationError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
    fail(res, status, `AUTOMATION_${error.code.toUpperCase()}`, error.message);
    return;
  }
  if (error instanceof EvolutionError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'forbidden' ? 403 : 400;
    fail(res, status, `EVOLUTION_${error.code.toUpperCase()}`, error.message, error.details);
    return;
  }
  if (error instanceof MaintenanceError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'forbidden' ? 403 : 400;
    fail(res, status, `MAINTENANCE_${error.code.toUpperCase()}`, error.message, error.details);
    return;
  }
  fail(res, 500, 'INFRASTRUCTURE_ERROR', error instanceof Error ? error.message : 'Internal error.');
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asArtifactScope(value: unknown): 'user' | 'project' | 'agent' | 'conversation' | undefined {
  return value === 'user' || value === 'project' || value === 'agent' || value === 'conversation' ? value : undefined;
}

function decodeContent(value: unknown, encoding: unknown): string | Uint8Array | null {
  if (typeof value !== 'string') return null;
  if (encoding === 'base64') {
    try {
      return new Uint8Array(Buffer.from(value, 'base64'));
    } catch {
      return null;
    }
  }
  return value;
}

// ─── Events and trace introspection ─────────────────────────────────────

infrastructureRouter.post('/infrastructure/events', (req, res) => {
  try {
    const input = body(req);
    const scope = input.scope && typeof input.scope === 'object' ? { ...(input.scope as Record<string, unknown>) } : {};
    // The authenticated tenant always owns the event; a body cannot select another.
    scope.tenantId = actor(req);
    const result = getInfrastructureRuntime().events.append({ ...input, scope });
    if (!result.ok) {
      fail(res, 400, 'EVENT_INVALID', 'Event validation failed.', { issues: [...result.issues] });
      return;
    }
    res.status(result.created ? 201 : 200).json({
      event: result.event,
      sequence: result.sequence,
      created: result.created,
    });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/events', (req, res) => {
  try {
    const types = typeof req.query.types === 'string'
      ? (req.query.types.split(',').map((value) => value.trim()).filter(Boolean) as EventType[])
      : undefined;
    const page = getInfrastructureRuntime().events.list({
      tenantId: actor(req),
      conversationId: asString(req.query.conversationId) ?? undefined,
      turnId: asString(req.query.turnId) ?? undefined,
      runId: asString(req.query.runId) ?? undefined,
      types,
      sinceSequence: asOptionalNumber(req.query.sinceSequence),
      beforeSequence: asOptionalNumber(req.query.beforeSequence),
      fromTs: asOptionalNumber(req.query.fromTs),
      toTs: asOptionalNumber(req.query.toTs),
      direction: req.query.direction === 'desc' ? 'desc' : 'asc',
      limit: asOptionalNumber(req.query.limit),
    });
    res.json(page);
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/events/:eventId', (req, res) => {
  const row = getInfrastructureRuntime().events.get(actor(req), String(req.params.eventId));
  if (!row) {
    fail(res, 404, 'EVENT_NOT_FOUND', 'Event not found.');
    return;
  }
  res.json(row);
});

infrastructureRouter.get('/infrastructure/introspection/observations', (req, res) => {
  try {
    const observation = getInfrastructureRuntime().observeTrace(actor(req), asString(req.query.conversationId) ?? undefined);
    res.json(observation);
  } catch (error) {
    handleError(res, error);
  }
});

// ─── Artifacts ──────────────────────────────────────────────────────────

infrastructureRouter.post('/infrastructure/artifacts', (req, res) => {
  try {
    const input = body(req);
    const artifactType = asString(input.artifactType);
    const logicalName = asString(input.logicalName);
    const content = decodeContent(input.content, input.encoding);
    if (!artifactType || !logicalName || content === null) {
      fail(res, 400, 'ARTIFACT_INVALID', 'artifactType, logicalName and content are required.');
      return;
    }
    const provenance = input.provenance && typeof input.provenance === 'object'
      ? (input.provenance as Record<string, unknown>)
      : {};
    const created = getInfrastructureRuntime().artifacts.createArtifact({
      tenantId: actor(req),
      artifactType,
      logicalName,
      content,
      scope: asArtifactScope(input.scope),
      scopeId: asString(input.scopeId) ?? undefined,
      author: { kind: 'user', id: actor(req) },
      provenance: {
        ...(asString(provenance.conversationId) ? { conversationId: asString(provenance.conversationId)! } : {}),
        ...(asString(provenance.runId) ? { runId: asString(provenance.runId)! } : {}),
        ...(asString(provenance.turnId) ? { turnId: asString(provenance.turnId)! } : {}),
        ...(asString(provenance.agentProfileId) ? { agentProfileId: asString(provenance.agentProfileId)! } : {}),
        ...(asString(provenance.source) ? { source: asString(provenance.source)! } : {}),
      },
      changeSetId: asString(input.changeSetId),
      metadata: input.metadata && typeof input.metadata === 'object' ? (input.metadata as Record<string, unknown>) : {},
    });
    res.status(201).json(created);
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/artifacts', (req, res) => {
  const artifacts = getInfrastructureRuntime().artifacts.listArtifacts(actor(req), {
    artifactType: asString(req.query.artifactType) ?? undefined,
    limit: asOptionalNumber(req.query.limit),
  });
  res.json({ artifacts });
});

infrastructureRouter.get('/infrastructure/artifacts/:artifactId', (req, res) => {
  const runtime = getInfrastructureRuntime();
  const artifact = runtime.artifacts.getArtifact(actor(req), String(req.params.artifactId));
  if (!artifact) {
    fail(res, 404, 'ARTIFACT_NOT_FOUND', 'Artifact not found.');
    return;
  }
  res.json({ artifact, revisions: runtime.artifacts.listRevisions(actor(req), artifact.id) });
});

infrastructureRouter.post('/infrastructure/artifacts/:artifactId/revisions', (req, res) => {
  try {
    const input = body(req);
    const content = decodeContent(input.content, input.encoding);
    const expectedRevisionId = asString(input.expectedRevisionId);
    if (content === null || !expectedRevisionId) {
      fail(res, 400, 'ARTIFACT_INVALID', 'content and expectedRevisionId are required.');
      return;
    }
    const provenance = input.provenance && typeof input.provenance === 'object'
      ? (input.provenance as Record<string, unknown>)
      : {};
    const created = getInfrastructureRuntime().artifacts.addRevision({
      tenantId: actor(req),
      artifactId: String(req.params.artifactId),
      expectedRevisionId,
      content,
      author: { kind: 'user', id: actor(req) },
      provenance: {
        ...(asString(provenance.conversationId) ? { conversationId: asString(provenance.conversationId)! } : {}),
        ...(asString(provenance.runId) ? { runId: asString(provenance.runId)! } : {}),
        ...(asString(provenance.turnId) ? { turnId: asString(provenance.turnId)! } : {}),
      },
      changeSetId: asString(input.changeSetId),
    });
    res.status(201).json(created);
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/artifacts/:artifactId/revisions/:revisionId/promote', (req, res) => {
  try {
    const expectedCurrentRevisionId = asString(body(req).expectedCurrentRevisionId);
    if (!expectedCurrentRevisionId) {
      fail(res, 400, 'ARTIFACT_INVALID', 'expectedCurrentRevisionId is required.');
      return;
    }
    const artifact = getInfrastructureRuntime().artifacts.promoteRevision({
      tenantId: actor(req),
      artifactId: String(req.params.artifactId),
      revisionId: String(req.params.revisionId),
      expectedCurrentRevisionId,
    });
    res.json({ artifact });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/artifacts/:artifactId/revisions/:revisionId', (req, res) => {
  try {
    const runtime = getInfrastructureRuntime();
    const revision = runtime.artifacts.getRevision(actor(req), String(req.params.revisionId));
    if (!revision || revision.artifactId !== String(req.params.artifactId)) {
      fail(res, 404, 'ARTIFACT_NOT_FOUND', 'Revision not found.');
      return;
    }
    if (req.query.includeContent === '1') {
      const { data } = runtime.artifacts.readRevision(actor(req), revision.id);
      res.json({ revision, contentBase64: data.toString('base64') });
      return;
    }
    res.json({ revision });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/artifacts/:artifactId/revisions/:revisionId/verify', (req, res) => {
  try {
    const revision = getInfrastructureRuntime().artifacts.verifyRevision(
      actor(req),
      String(req.params.revisionId),
      actor(req),
    );
    res.json({ revision });
  } catch (error) {
    handleError(res, error);
  }
});

// ─── Durable turns ──────────────────────────────────────────────────────

infrastructureRouter.post('/infrastructure/conversations/:conversationId/turns', (req, res) => {
  try {
    const input = body(req);
    const idempotencyKey = asString(input.idempotencyKey);
    if (!idempotencyKey) {
      fail(res, 400, 'TURN_INVALID', 'idempotencyKey is required.');
      return;
    }
    const result = getInfrastructureRuntime().turns.enqueue({
      tenantId: actor(req),
      conversationId: String(req.params.conversationId),
      principal: actor(req),
      idempotencyKey,
      input: input.input && typeof input.input === 'object' ? (input.input as Record<string, unknown>) : {},
      priority: asOptionalNumber(input.priority),
    });
    res.status(result.duplicate ? 200 : 202).json(result);
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/turns', (req, res) => {
  const statuses = typeof req.query.statuses === 'string'
    ? (req.query.statuses.split(',').map((value) => value.trim()).filter(Boolean) as never[])
    : undefined;
  const turns = getInfrastructureRuntime().turns.list(actor(req), {
    conversationId: asString(req.query.conversationId) ?? undefined,
    statuses,
    limit: asOptionalNumber(req.query.limit),
  });
  res.json({ turns });
});

infrastructureRouter.get('/infrastructure/turns/:turnId', (req, res) => {
  const turn = getInfrastructureRuntime().turns.get(actor(req), String(req.params.turnId));
  if (!turn) {
    fail(res, 404, 'TURN_NOT_FOUND', 'Turn not found.');
    return;
  }
  res.json({ turn });
});

for (const action of ['cancel', 'interrupt', 'pause', 'resume'] as const) {
  infrastructureRouter.post(`/infrastructure/turns/:turnId/${action}`, (req, res) => {
    try {
      const coordinator = getInfrastructureRuntime().turns;
      const tenantId = actor(req);
      const turnId = String(req.params.turnId);
      const reason = asString(body(req).reason) ?? undefined;
      const outcome =
        action === 'pause'
          ? coordinator.pause(tenantId, turnId, tenantId)
          : action === 'resume'
            ? coordinator.resume(tenantId, turnId, tenantId)
            : coordinator.interrupt(tenantId, turnId, tenantId, reason);
      if (outcome.outcome === 'not_found') {
        fail(res, 404, 'TURN_NOT_FOUND', 'Turn not found.');
        return;
      }
      if (outcome.outcome === 'not_allowed') {
        fail(res, 403, 'TURN_FORBIDDEN', 'Only the submitting principal can control this turn.');
        return;
      }
      res.json({ ...outcome, turn: coordinator.get(tenantId, turnId) });
    } catch (error) {
      handleError(res, error);
    }
  });
}

infrastructureRouter.post('/infrastructure/turns/claim', (req, res) => {
  try {
    const input = body(req);
    const workerId = asString(input.workerId);
    if (!workerId) {
      fail(res, 400, 'TURN_INVALID', 'workerId is required.');
      return;
    }
    const claimed = getInfrastructureRuntime().turns.claimNext({
      workerId,
      leaseMs: asOptionalNumber(input.leaseMs) ?? 60_000,
      tenantId: actor(req),
    });
    res.json({ claimed });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/turns/:turnId/heartbeat', (req, res) => {
  try {
    const input = body(req);
    const fence = asOptionalNumber(input.fence);
    if (fence === undefined) {
      fail(res, 400, 'TURN_INVALID', 'fence is required.');
      return;
    }
    const ok = getInfrastructureRuntime().turns.heartbeat(
      actor(req),
      String(req.params.turnId),
      fence,
      asOptionalNumber(input.leaseMs) ?? 60_000,
    );
    res.json({ ok });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/turns/:turnId/ack', (req, res) => {
  try {
    const input = body(req);
    const fence = asOptionalNumber(input.fence);
    const status = asString(input.status);
    if (fence === undefined || !status || !['completed', 'failed', 'cancelled'].includes(status)) {
      fail(res, 400, 'TURN_INVALID', 'fence and status (completed|failed|cancelled) are required.');
      return;
    }
    const result = getInfrastructureRuntime().turns.acknowledge({
      tenantId: actor(req),
      turnId: String(req.params.turnId),
      fence,
      status: status as 'completed' | 'failed' | 'cancelled',
      result: input.result && typeof input.result === 'object' ? (input.result as Record<string, unknown>) : null,
      error: input.error && typeof input.error === 'object' ? (input.error as Record<string, unknown>) : null,
    });
    if (!result.acknowledged) {
      res.status(409).json({ acknowledged: false, turn: result.turn });
      return;
    }
    res.json(result);
  } catch (error) {
    handleError(res, error);
  }
});

// ─── Automations ────────────────────────────────────────────────────────

infrastructureRouter.post('/infrastructure/automations', (req, res) => {
  try {
    const input = body(req);
    const name = asString(input.name);
    const schedule = asString(input.schedule);
    const objective = asString(input.objective);
    if (!name || !schedule || !objective) {
      fail(res, 400, 'AUTOMATION_INVALID', 'name, schedule and objective are required.');
      return;
    }
    const automation = getInfrastructureRuntime().automations.createAutomation({
      tenantId: actor(req),
      name,
      schedule,
      objective,
      timeZone: asString(input.timeZone) ?? undefined,
      missedPolicy: asString(input.missedPolicy) as never,
      maxCatchup: asOptionalNumber(input.maxCatchup),
      maxAttempts: asOptionalNumber(input.maxAttempts),
      agentProfileId: asString(input.agentProfileId) ?? undefined,
      conversationId: asString(input.conversationId) ?? undefined,
      input: input.input && typeof input.input === 'object' ? (input.input as Record<string, unknown>) : {},
      policy: input.policy && typeof input.policy === 'object' ? (input.policy as never) : undefined,
    });
    res.status(201).json({ automation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/automations', (req, res) => {
  const automations = getInfrastructureRuntime().automations.listAutomations(actor(req));
  res.json({ automations });
});

infrastructureRouter.get('/infrastructure/automations/:automationId', (req, res) => {
  const runtime = getInfrastructureRuntime();
  const automation = runtime.automations.getAutomation(actor(req), String(req.params.automationId));
  if (!automation) {
    fail(res, 404, 'AUTOMATION_NOT_FOUND', 'Automation not found.');
    return;
  }
  res.json({ automation, runs: runtime.automations.listRuns(actor(req), { automationId: automation.id }) });
});

for (const action of ['pause', 'resume', 'cancel'] as const) {
  infrastructureRouter.post(`/infrastructure/automations/:automationId/${action}`, (req, res) => {
    try {
      const store = getInfrastructureRuntime().automations;
      const tenantId = actor(req);
      const id = String(req.params.automationId);
      const automation =
        action === 'pause' ? store.pause(tenantId, id) : action === 'resume' ? store.resume(tenantId, id) : store.cancel(tenantId, id);
      if (!automation) {
        fail(res, 409, 'AUTOMATION_CONFLICT', `Automation cannot be ${action}d in its current state.`);
        return;
      }
      res.json({ automation });
    } catch (error) {
      handleError(res, error);
    }
  });
}

infrastructureRouter.get('/infrastructure/automations/:automationId/runs', (req, res) => {
  const runs = getInfrastructureRuntime().automations.listRuns(actor(req), {
    automationId: String(req.params.automationId),
    limit: asOptionalNumber(req.query.limit),
  });
  res.json({ runs });
});

infrastructureRouter.post('/infrastructure/automations/claim-due', (req, res) => {
  try {
    const input = body(req);
    const workerId = asString(input.workerId);
    if (!workerId) {
      fail(res, 400, 'AUTOMATION_INVALID', 'workerId is required.');
      return;
    }
    const runs = getInfrastructureRuntime().automations.claimDueRuns({
      workerId,
      leaseMs: asOptionalNumber(input.leaseMs) ?? 60_000,
      limit: asOptionalNumber(input.limit),
      tenantId: actor(req),
    });
    res.json({ runs });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/automation-runs/:runId/start', (req, res) => {
  try {
    const fence = asOptionalNumber(body(req).fence);
    if (fence === undefined) {
      fail(res, 400, 'AUTOMATION_INVALID', 'fence is required.');
      return;
    }
    const run = getInfrastructureRuntime().automations.startRun(actor(req), String(req.params.runId), fence);
    if (!run) {
      res.status(409).json({ run: null });
      return;
    }
    res.json({ run });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/automation-runs/:runId/complete', (req, res) => {
  try {
    const input = body(req);
    const fence = asOptionalNumber(input.fence);
    const status = asString(input.status);
    if (fence === undefined || !status || !['completed', 'failed'].includes(status)) {
      fail(res, 400, 'AUTOMATION_INVALID', 'fence and status (completed|failed) are required.');
      return;
    }
    const run = getInfrastructureRuntime().automations.completeRun({
      tenantId: actor(req),
      runId: String(req.params.runId),
      fence,
      status: status as 'completed' | 'failed',
      result: input.result && typeof input.result === 'object' ? (input.result as Record<string, unknown>) : undefined,
      error: input.error && typeof input.error === 'object' ? (input.error as Record<string, unknown>) : undefined,
      cost: input.cost && typeof input.cost === 'object' ? (input.cost as Record<string, unknown>) : undefined,
    });
    if (!run) {
      res.status(409).json({ run: null });
      return;
    }
    res.json({ run });
  } catch (error) {
    handleError(res, error);
  }
});

// ─── Self-improvement experiments ───────────────────────────────────────

infrastructureRouter.post('/infrastructure/evolution/hypotheses', (req, res) => {
  try {
    const hypothesis = getInfrastructureRuntime().evolution.createHypothesis({
      ...body(req),
      tenantId: actor(req),
    });
    res.status(201).json({ hypothesis });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/evolution/hypotheses', (req, res) => {
  res.json({ hypotheses: getInfrastructureRuntime().evolution.listHypotheses(actor(req)) });
});

infrastructureRouter.post('/infrastructure/evolution/candidates', (req, res) => {
  try {
    const candidate = getInfrastructureRuntime().evolution.createCandidate({
      ...body(req),
      tenantId: actor(req),
    });
    res.status(201).json({ candidate });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/evolution/candidates', (req, res) => {
  res.json({
    candidates: getInfrastructureRuntime().evolution.listCandidates(actor(req), {
      hypothesisId: asString(req.query.hypothesisId) ?? undefined,
      status: asString(req.query.status) as never,
    }),
  });
});

infrastructureRouter.get('/infrastructure/evolution/candidates/:candidateId', (req, res) => {
  const runtime = getInfrastructureRuntime();
  const candidate = runtime.evolution.getCandidate(actor(req), String(req.params.candidateId));
  if (!candidate) {
    fail(res, 404, 'CANDIDATE_NOT_FOUND', 'Candidate not found.');
    return;
  }
  res.json({
    candidate,
    experiments: runtime.evolution.listExperiments(actor(req), { candidateId: candidate.id }),
  });
});

infrastructureRouter.post('/infrastructure/evolution/candidates/:candidateId/experiments', (req, res) => {
  try {
    const input = body(req);
    if (!input.baseline || !input.candidate) {
      fail(res, 400, 'EXPERIMENT_INVALID', 'baseline and candidate metrics are required.');
      return;
    }
    const result = getInfrastructureRuntime().evolution.recordExperiment({
      tenantId: actor(req),
      candidateId: String(req.params.candidateId),
      datasetVersion: asString(input.datasetVersion) ?? undefined,
      modelConfig: input.modelConfig && typeof input.modelConfig === 'object' ? (input.modelConfig as Record<string, unknown>) : {},
      harnessConfig: input.harnessConfig && typeof input.harnessConfig === 'object' ? (input.harnessConfig as Record<string, unknown>) : {},
      baseline: input.baseline as EvaluationMetrics,
      candidate: input.candidate as EvaluationMetrics,
      costUsd: asOptionalNumber(input.costUsd) ?? null,
    });
    res.status(201).json(result);
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/evolution/experiments', (req, res) => {
  res.json({
    experiments: getInfrastructureRuntime().evolution.listExperiments(actor(req), {
      candidateId: asString(req.query.candidateId) ?? undefined,
      hypothesisId: asString(req.query.hypothesisId) ?? undefined,
    }),
  });
});

for (const action of ['canary', 'activate', 'rollback'] as const) {
  infrastructureRouter.post(`/infrastructure/evolution/candidates/:candidateId/${action}`, (req, res) => {
    try {
      const ledger = getInfrastructureRuntime().evolution;
      const tenantId = actor(req);
      const candidateId = String(req.params.candidateId);
      const candidate =
        action === 'canary'
          ? ledger.startCanary(tenantId, candidateId)
          : action === 'activate'
            ? ledger.markActivated(tenantId, candidateId, asString(body(req).operationId) ?? undefined)
            : ledger.rollback(tenantId, candidateId, asString(body(req).reason) ?? 'rolled back');
      res.json({ candidate });
    } catch (error) {
      handleError(res, error);
    }
  });
}

// ─── Guardian maintenance operations ────────────────────────────────────

infrastructureRouter.post('/infrastructure/maintenance', (req, res) => {
  try {
    const result = getInfrastructureRuntime().maintenance.requestOperation({
      ...body(req),
      tenantId: actor(req),
      requestedBy: actor(req),
    });
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/maintenance', (req, res) => {
  res.json({ operations: getInfrastructureRuntime().maintenance.listOperations(actor(req)) });
});

infrastructureRouter.get('/infrastructure/maintenance/:operationId', (req, res) => {
  const operation = getInfrastructureRuntime().maintenance.getOperation(actor(req), String(req.params.operationId));
  if (!operation) {
    fail(res, 404, 'MAINTENANCE_NOT_FOUND', 'Maintenance operation not found.');
    return;
  }
  res.json({ operation });
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/verify/start', (req, res) => {
  try {
    const operation = getInfrastructureRuntime().maintenance.beginVerification(actor(req), String(req.params.operationId));
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/verify/result', (req, res) => {
  try {
    const results = body(req).results;
    if (!Array.isArray(results)) {
      fail(res, 400, 'MAINTENANCE_INVALID', 'results array is required.');
      return;
    }
    const operation = getInfrastructureRuntime().maintenance.recordVerification(
      actor(req),
      String(req.params.operationId),
      results as VerificationResult[],
    );
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/approve', (req, res) => {
  try {
    const operation = getInfrastructureRuntime().maintenance.approve(
      actor(req),
      String(req.params.operationId),
      asString(body(req).approver) ?? actor(req),
    );
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/reject', (req, res) => {
  try {
    const operation = getInfrastructureRuntime().maintenance.reject(
      actor(req),
      String(req.params.operationId),
      actor(req),
      asString(body(req).reason) ?? 'rejected',
    );
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/activate/start', (req, res) => {
  try {
    const operation = getInfrastructureRuntime().maintenance.beginActivation(actor(req), String(req.params.operationId));
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/health', (req, res) => {
  try {
    const input = body(req);
    if (typeof input.healthy !== 'boolean') {
      fail(res, 400, 'MAINTENANCE_INVALID', 'healthy (boolean) is required.');
      return;
    }
    const operation = getInfrastructureRuntime().maintenance.recordHealth(actor(req), String(req.params.operationId), {
      healthy: input.healthy,
      detail: asString(input.detail) ?? '',
    });
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/active', (req, res) => {
  try {
    const operation = getInfrastructureRuntime().maintenance.markActive(actor(req), String(req.params.operationId));
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/rollback', (req, res) => {
  try {
    const input = body(req);
    const operation = getInfrastructureRuntime().maintenance.rollback(actor(req), String(req.params.operationId), {
      restoredRevision: asString(input.restoredRevision) ?? undefined,
      reason: asString(input.reason) ?? 'rollback requested',
      actor: actor(req),
    });
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.post('/infrastructure/maintenance/:operationId/fail', (req, res) => {
  try {
    const operation = getInfrastructureRuntime().maintenance.markFailed(
      actor(req),
      String(req.params.operationId),
      asString(body(req).error) ?? 'operation failed',
    );
    res.json({ operation });
  } catch (error) {
    handleError(res, error);
  }
});

// ─── Usage and cost attribution ─────────────────────────────────────────

infrastructureRouter.post('/infrastructure/usage', (req, res) => {
  try {
    const input = body(req);
    if (!asString(input.provider) || !asString(input.model)) {
      fail(res, 400, 'USAGE_INVALID', 'provider and model are required.');
      return;
    }
    const record = getInfrastructureRuntime().usage.recordUsage({
      ...input,
      tenantId: actor(req),
    });
    res.status(201).json({ record });
  } catch (error) {
    handleError(res, error);
  }
});

infrastructureRouter.get('/infrastructure/usage/summary', (req, res) => {
  const groupBy = (asString(req.query.groupBy) ?? 'model') as UsageGroupBy;
  const summary = getInfrastructureRuntime().usage.summarize({
    tenantId: actor(req),
    groupBy,
    sinceTs: asOptionalNumber(req.query.sinceTs),
  });
  res.json({ groupBy, summary });
});

infrastructureRouter.get('/infrastructure/usage/runs/:runId', (req, res) => {
  const ledger = getInfrastructureRuntime().usage;
  const runId = String(req.params.runId);
  res.json({
    runId,
    own: ledger.ownRunUsage(actor(req), runId),
    inclusive: ledger.rollupRun(actor(req), runId),
  });
});
