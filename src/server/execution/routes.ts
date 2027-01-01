/**
 * Execution API.
 *
 * Every route resolves the tenant from `req.user` (set by authenticateUser) and
 * refuses to expose another tenant's run. Nothing here lets a caller choose its
 * own identity, approve with a forged principal, or force a dispatch.
 */

import { Router, type Request, type Response } from 'express';
import { uuidv7 } from '../../lib/uuid';
import { compileTask, type CompileInput } from '../../execution/compiler';
import { compileWithSynthesis } from '../../execution/synthesis';
import {
  buildCapability,
  canTransitionCapability,
  runCapabilityContractTests,
  validateCapability,
  type CapabilityDraft,
} from '../../execution/capabilities';
import { checkHealth } from '../../execution/health';
import { forkRun, reconstructRun, renderTimeline, simulateRun } from '../../execution/replay';
import { qualifyVerifiers } from '../../execution/verification';
import type { CapabilityDefinition, CapabilityStatus, EffectKind, RunStatus } from '../../execution/types';
import {
  diagnoseAndPersistRun,
  diagnosePatterns,
  failureCategory,
  FAILURE_CATEGORIES,
  FAILURE_TAXONOMY_VERSION,
  type FailureDiagnosis,
} from '../../execution/failure-diagnosis';
import { promoteDiagnosisLearning } from '../../execution/diagnosis-learning';
import type { WorkspaceChangeSet } from '../../execution/workspace-changes';
import type { PromotionPolicy } from './change-set-service';
import { durableStore } from '../storage/durable-store';
import { ensureExecutionReady, getExecutionRuntime } from './runtime';
import { createModelDeliverableSynthesizer } from './synthesis';

export const executionRouter = Router();

// Readiness gate: no execution-dependent work is accepted before recovery.
// Health checks remain available (see the path guard below).
executionRouter.use((req, res, next) => {
  // Only execution-owned paths are gated; this router is mounted at /api and
  // its middleware otherwise runs for every request that passes through.
  if (!req.path.startsWith('/execution')) return next();
  if (req.path === '/execution/health' || req.path.endsWith('/health')) return next();
  if (!ensureExecutionReady(res)) return;
  next();
});

function actor(req: Request): string {
  return req.user?.id ?? 'unauthenticated';
}

function fail(res: Response, status: number, message: string, code = 'EXECUTION_ERROR'): void {
  res.status(status).json({ error: { message, code } });
}

function parseDeliverables(value: unknown): Array<{ path: string; content: string; criterion?: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('deliverables must be an array');
  if (value.length > 24) throw new Error('deliverables is limited to 24 entries');
  return value.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`deliverables[${index}] must be an object`);
    const record = item as Record<string, unknown>;
    if (typeof record.path !== 'string' || !record.path.trim()) {
      throw new Error(`deliverables[${index}].path is required`);
    }
    if (typeof record.content !== 'string') {
      throw new Error(`deliverables[${index}].content must be a string`);
    }
    if (record.path.includes('..') || record.path.startsWith('/')) {
      throw new Error(`deliverables[${index}].path escapes the workspace`);
    }
    return {
      path: record.path.trim(),
      content: record.content,
      ...(typeof record.criterion === 'string' ? { criterion: record.criterion } : {}),
    };
  });
}

// ── Compile and create a run ──────────────────────────────────────────

executionRouter.post('/execution/runs', async (req: Request, res: Response) => {
  if (!ensureExecutionReady(res)) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const request = typeof body.request === 'string' ? body.request.trim() : '';
    if (!request) {
      fail(res, 400, 'request is required', 'INVALID_REQUEST');
      return;
    }
    const runtime = getExecutionRuntime();
    const input: CompileInput = {
      userId: actor(req),
      request: {
        request,
        deliverables: parseDeliverables(body.deliverables),
        constraints: Array.isArray(body.constraints)
          ? body.constraints
              .filter((item): item is { text: string } => Boolean(item) && typeof (item as { text?: unknown }).text === 'string')
              .slice(0, 12)
          : undefined,
        approvalsRequired: body.approvalsRequired === true,
        riskClass:
          body.riskClass === 'low' || body.riskClass === 'moderate' || body.riskClass === 'high' || body.riskClass === 'critical'
            ? body.riskClass
            : undefined,
      },
      tools: runtime.tools.descriptors(),
      capabilities: runtime.capabilities,
    };
    // Synthesis is opt-in and only fills content the deterministic compiler
    // already flagged as missing. The proposal is recompiled through the same
    // validation before a run can exist.
    const compiled = body.synthesize === true
      ? await compileWithSynthesis(input, createModelDeliverableSynthesizer(actor(req)))
      : compileTask(input);

    if (compiled.status === 'needs_clarification') {
      res.status(409).json({
        status: compiled.status,
        questions: compiled.problems,
        warnings: compiled.warnings,
        synthesis: compiled.synthesis ?? null,
        intent: compiled.intent,
        discovered: compiled.discovered,
      });
      return;
    }
    if (compiled.status === 'infeasible' || !compiled.graph) {
      res.status(422).json({
        status: 'infeasible',
        problems: compiled.problems,
        warnings: compiled.warnings,
        synthesis: compiled.synthesis ?? null,
        intent: compiled.intent,
      });
      return;
    }

    const created = runtime.kernel.createRun(compiled);
    await runtime.kernel.pump(`http-${uuidv7().slice(0, 6)}`);
    const snapshot = runtime.kernel.snapshot(created.runId, actor(req));
    res.status(201).json({
      runId: created.runId,
      revisionId: created.revisionId,
      status: snapshot?.run.status ?? created.status,
      verdict: snapshot?.run.verdict ?? null,
      intent: compiled.intent,
      spec: compiled.spec,
      revision: compiled.revision,
      graph: compiled.graph,
      warnings: compiled.warnings,
      synthesis: compiled.synthesis ?? null,
      discovered: compiled.discovered,
      snapshot,
    });
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : String(error), 'COMPILE_FAILED');
  }
});

executionRouter.get('/execution/runs', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const status: RunStatus[] | undefined =
      typeof req.query.status === 'string'
        ? (req.query.status.split(',').filter(Boolean) as RunStatus[])
        : undefined;
    const runs = runtime.kernel
      .listRuns(actor(req))
      .filter((run) => (status && status.length > 0 ? status.includes(run.status) : true))
      .slice(0, Math.min(100, Number(req.query.limit) || 50))
      .map((run) => ({
        id: run.id,
        status: run.status,
        verdict: run.verdict,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        objective: run.intent.normalizedObjective,
        parentRunId: run.parentRunId,
        error: run.error,
      }));
    res.json({ runs });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const snapshot = runtime.kernel.snapshot(String(req.params.runId), actor(req));
    if (!snapshot) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    res.json({ snapshot });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId/events', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    const run = runtime.kernel.getRun(runId, actor(req));
    if (!run) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const since = Number(req.query.since) || 0;
    res.json({
      runId,
      status: run.status,
      verdict: run.verdict,
      events: runtime.store.listJournal(runId, since),
    });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId/trace', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    const reconstruction = reconstructRun(runtime.store, runId);
    if (!reconstruction || reconstruction.run.userId !== actor(req)) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    res.json({
      compatibility: reconstruction.compatibility,
      timeline: reconstruction.timeline,
      spans: reconstruction.spans,
      attempts: reconstruction.attempts,
      text: renderTimeline(reconstruction),
    });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/advance', async (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    await runtime.kernel.pump(`http-${uuidv7().slice(0, 6)}`);
    res.json({ snapshot: runtime.kernel.snapshot(runId, actor(req)) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/approvals/:approvalId', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const decision = (req.body as { decision?: unknown } | undefined)?.decision;
    if (decision !== 'approved' && decision !== 'denied') {
      fail(res, 400, 'decision must be approved or denied', 'INVALID_DECISION');
      return;
    }
    const result = runtime.kernel.approve(runId, String(req.params.approvalId), actor(req), decision);
    res.status(result.ok ? 200 : 409).json({
      ok: result.ok,
      reason: result.reason ?? null,
      snapshot: result.run ? runtime.kernel.snapshot(runId, actor(req)) : null,
    });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/cancel', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    res.json({ ok: runtime.kernel.cancel(runId, actor(req)), snapshot: runtime.kernel.snapshot(runId, actor(req)) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/pause', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    res.json({ ok: runtime.kernel.pause(runId), snapshot: runtime.kernel.snapshot(runId, actor(req)) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/resume', async (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const ok = runtime.kernel.resume(runId);
    if (ok) await runtime.kernel.pump(`http-${uuidv7().slice(0, 6)}`);
    res.json({ ok, snapshot: runtime.kernel.snapshot(runId, actor(req)) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/reconcile', async (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const result = await runtime.kernel.reconcileRun(runId);
    await runtime.kernel.pump(`http-${uuidv7().slice(0, 6)}`);
    res.json({ ...result, snapshot: runtime.kernel.snapshot(runId, actor(req)) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/simulate', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const result = simulateRun(runtime.store, runId, { verifiers: runtime.verifiers });
    res.json({ simulation: result });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/fork', async (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const reason = typeof (req.body as { reason?: unknown } | undefined)?.reason === 'string'
      ? String((req.body as { reason: string }).reason).slice(0, 200)
      : 'forked from history';
    const fork = forkRun(runtime.store, runtime.kernel, runId, reason);
    await runtime.kernel.pump(`http-${uuidv7().slice(0, 6)}`);
    res.status(201).json({ fork, snapshot: runtime.kernel.snapshot(fork.runId, actor(req)) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId/artifacts', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const requestedPath = typeof req.query.path === 'string' ? req.query.path : null;
    if (requestedPath) {
      const content = runtime.kernel.readRunArtifact(runId, requestedPath);
      if (content === null) {
        fail(res, 404, 'artifact not found or failed integrity verification', 'ARTIFACT_UNAVAILABLE');
        return;
      }
      res.json({ path: requestedPath, content });
      return;
    }
    res.json({ artifacts: runtime.store.listArtifacts(runId) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

// ── Verification and health ───────────────────────────────────────────

executionRouter.get('/execution/verifiers', (_req: Request, res: Response) => {
  try {
    res.json(qualifyVerifiers(getExecutionRuntime().verifiers));
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/health', (_req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    res.json(checkHealth(runtime.store, { dataDir: runtime.dataDir }));
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

// ── Capability factory ────────────────────────────────────────────────

function effectForTools(runtime: ReturnType<typeof getExecutionRuntime>, toolIds: string[]): CapabilityDefinition['effect'] {
  const tools = toolIds
    .map((toolId) => runtime.tools.get(toolId)?.descriptor)
    .filter((descriptor): descriptor is NonNullable<typeof descriptor> => Boolean(descriptor));
  const strongest = tools.reduce<EffectKind>(
    (acc, tool) =>
      ['read_only', 'idempotent_write', 'deduplicated_write', 'compensatable', 'non_idempotent_write'].indexOf(tool.effect.kind) >
      ['read_only', 'idempotent_write', 'deduplicated_write', 'compensatable', 'non_idempotent_write'].indexOf(acc)
        ? tool.effect.kind
        : acc,
    'read_only',
  );
  const base = tools.find((tool) => tool.effect.kind === strongest)?.effect;
  return (
    base ?? {
      kind: strongest,
      nativeIdempotencyKey: strongest === 'read_only' || strongest === 'idempotent_write',
      canQueryStatus: false,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: strongest === 'read_only' ? 'always' : 'never',
      timeoutMeaning: 'no_effect',
    }
  );
}

executionRouter.get('/execution/capabilities', (_req: Request, res: Response) => {
  try {
    res.json({ capabilities: getExecutionRuntime().capabilities.list() });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/capabilities/discover', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    res.json({ matches: runtime.capabilities.discover(query, runtime.tools.descriptors()) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/capabilities', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.id !== 'string' || typeof body.version !== 'string' || typeof body.description !== 'string') {
      fail(res, 400, 'id, version and description are required', 'INVALID_CAPABILITY');
      return;
    }
    if (!Array.isArray(body.steps) || body.steps.length === 0) {
      fail(res, 400, 'steps are required', 'INVALID_CAPABILITY');
      return;
    }
    const steps = body.steps as CapabilityDraft['steps'];
    const toolIds = [...new Set(steps.map((step) => step.tool).filter((tool): tool is string => Boolean(tool)))];
    const discovered = runtime.capabilities.discover(body.description, runtime.tools.descriptors());
    const draft: CapabilityDraft = {
      id: body.id,
      version: body.version,
      description: body.description,
      createdBy: actor(req),
      reason: typeof body.reason === 'string' ? body.reason : 'proposed through the capability API',
      discoveredFrom: discovered.map((match) => `${match.kind}:${match.id}`),
      steps,
      requires: {
        tools: toolIds,
        capabilities: Array.isArray(body.requires)
          ? (body.requires as string[])
          : [],
        maxEffect: (typeof body.maxEffect === 'string' ? body.maxEffect : effectForTools(runtime, toolIds).kind) as EffectKind,
      },
      effect: effectForTools(runtime, toolIds),
      risk: body.risk === 'high' || body.risk === 'critical' ? body.risk : 'moderate',
      verifierIds: Array.isArray(body.verifierIds)
        ? (body.verifierIds as string[])
        : [...new Set(steps.flatMap((step) => step.acceptance))].map(() => 'artifact.file_exists'),
      inputs: Array.isArray(body.inputs) ? (body.inputs as string[]) : ['request'],
      outputs: Array.isArray(body.outputs) ? (body.outputs as string[]) : ['artifacts'],
      tests: Array.isArray(body.tests) ? (body.tests as CapabilityDraft['tests']) : [],
    };
    const capability = buildCapability(draft, 'GENERATED');
    const validation = validateCapability(capability, {
      tools: runtime.tools.descriptorMap(),
      verifierIds: new Set(runtime.verifiers.list().map((verifier) => verifier.id)),
      capabilities: new Map(),
      limits: { maxSteps: 16 },
    });
    if (!validation.ok) {
      res.status(422).json({ capability, validation, discovered });
      return;
    }
    const registered = runtime.capabilities.register(capability);
    res.status(201).json({ capability: registered, validation, discovered });
  } catch (error) {
    fail(res, 400, error instanceof Error ? error.message : String(error), 'INVALID_CAPABILITY');
  }
});

executionRouter.post('/execution/capabilities/:id/:version/validate', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const capability = runtime.capabilities.get(String(req.params.id), String(req.params.version));
    if (!capability) {
      fail(res, 404, 'capability not found', 'CAPABILITY_NOT_FOUND');
      return;
    }
    const ctx = {
      tools: runtime.tools.descriptorMap(),
      verifierIds: new Set(runtime.verifiers.list().map((verifier) => verifier.id)),
      capabilities: new Map(runtime.capabilities.list().map((definition) => [definition.id, definition])),
      limits: { maxSteps: 16 },
    };
    const validation = validateCapability(capability, ctx);
    if (!validation.ok) {
      res.status(422).json({ validation, capability });
      return;
    }
    const transitioned = canTransitionCapability(capability.status, 'VALIDATED')
      ? runtime.capabilities.transition(capability.id, capability.version, 'VALIDATED')
      : capability;
    res.json({ validation, capability: transitioned });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/capabilities/:id/:version/contract-test', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const capability = runtime.capabilities.get(String(req.params.id), String(req.params.version));
    if (!capability) {
      fail(res, 404, 'capability not found', 'CAPABILITY_NOT_FOUND');
      return;
    }
    const ctx = {
      tools: runtime.tools.descriptorMap(),
      verifierIds: new Set(runtime.verifiers.list().map((verifier) => verifier.id)),
      capabilities: new Map(runtime.capabilities.list().map((definition) => [definition.id, definition])),
      limits: { maxSteps: 16 },
    };
    const tests = runCapabilityContractTests(capability, ctx);
    if (!tests.ok) {
      res.status(422).json({ tests, capability });
      return;
    }
    const transitioned = canTransitionCapability(capability.status, 'CONTRACT_TESTED')
      ? runtime.capabilities.transition(capability.id, capability.version, 'CONTRACT_TESTED')
      : capability;
    res.json({ tests, capability: transitioned });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/capabilities/:id/:version/transition', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const id = String(req.params.id);
    const version = String(req.params.version);
    const capability = runtime.capabilities.get(id, version);
    if (!capability) {
      fail(res, 404, 'capability not found', 'CAPABILITY_NOT_FOUND');
      return;
    }
    const status = (req.body as { status?: unknown } | undefined)?.status;
    const allowed: CapabilityStatus[] = ['STAGED', 'APPROVED', 'ACTIVE', 'DISABLED', 'DEPRECATED'];
    if (typeof status !== 'string' || !allowed.includes(status as CapabilityStatus)) {
      fail(res, 400, `status must be one of ${allowed.join(', ')}`, 'INVALID_TRANSITION');
      return;
    }
    if (status === 'ACTIVE' && !['APPROVED', 'MONITORED'].includes(capability.status)) {
      fail(res, 409, 'only an approved capability can be activated', 'INVALID_TRANSITION');
      return;
    }
    try {
      const transitioned = runtime.capabilities.transition(id, version, status as CapabilityStatus);
      res.json({ capability: transitioned });
    } catch (error) {
      fail(res, 409, error instanceof Error ? error.message : String(error), 'INVALID_TRANSITION');
    }
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/capabilities/:id/quarantine', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const reason = typeof (req.body as { reason?: unknown } | undefined)?.reason === 'string'
      ? String((req.body as { reason: string }).reason).slice(0, 500)
      : 'quarantined by operator';
    try {
      res.json({ capability: runtime.capabilities.quarantine(String(req.params.id), reason) });
    } catch (error) {
      fail(res, 409, error instanceof Error ? error.message : String(error), 'INVALID_TRANSITION');
    }
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/capabilities/:id/rollback', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const version = (req.body as { version?: unknown } | undefined)?.version;
    if (typeof version !== 'string') {
      fail(res, 400, 'version is required', 'INVALID_ROLLBACK');
      return;
    }
    try {
      res.json({ capability: runtime.capabilities.rollback(String(req.params.id), version) });
    } catch (error) {
      fail(res, 409, error instanceof Error ? error.message : String(error), 'INVALID_ROLLBACK');
    }
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

// ── Operational Intelligence: diagnosis, context manifests, changes ────

type Runtime = ReturnType<typeof getExecutionRuntime>;

function ownsChangeSet(req: Request, runtime: Runtime, changeSet: WorkspaceChangeSet): boolean {
  const conversationId =
    runtime.operational.conversationIdForChangeSet(changeSet.id)
    ?? (typeof changeSet.metadata.conversationId === 'string' ? changeSet.metadata.conversationId : null);
  if (conversationId) return durableStore.isConversationOwner(conversationId, actor(req));
  const run = runtime.store.getRun(changeSet.runId);
  return Boolean(run && run.userId === actor(req));
}

executionRouter.get('/execution/diagnosis/taxonomy', (_req: Request, res: Response) => {
  res.json({ version: FAILURE_TAXONOMY_VERSION, categories: FAILURE_CATEGORIES });
});

executionRouter.get('/execution/diagnosis/patterns', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    res.json(diagnosePatterns(runtime.store, runtime.operational, { userId: actor(req), limit: 100 }));
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId/diagnosis', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    const run = runtime.kernel.getRun(runId, actor(req));
    if (!run) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    let diagnoses = runtime.operational.listDiagnoses<FailureDiagnosis>(runId, 20);
    if (diagnoses.length === 0 && ['SUCCEEDED', 'FAILED', 'CANCELLED', 'NEEDS_ATTENTION'].includes(run.status)) {
      try {
        diagnoseAndPersistRun(runtime.store, runtime.operational, runId);
        diagnoses = runtime.operational.listDiagnoses<FailureDiagnosis>(runId, 20);
      } catch (error) {
        console.warn('[FailureIntelligence] on-demand diagnosis failed:', error);
      }
    }
    res.json({
      runId,
      taxonomyVersion: FAILURE_TAXONOMY_VERSION,
      latest: diagnoses[0] ?? null,
      diagnoses,
    });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/runs/:runId/diagnosis/:diagnosisId/confirm', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    const diagnosisId = String(req.params.diagnosisId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.confirmed !== 'boolean') {
      fail(res, 400, 'confirmed must be a boolean', 'INVALID_CONFIRMATION');
      return;
    }
    const stored = runtime.operational.getDiagnosis<FailureDiagnosis>(diagnosisId);
    if (!stored || stored.runId !== runId) {
      fail(res, 404, 'diagnosis not found', 'DIAGNOSIS_NOT_FOUND');
      return;
    }
    const corrected = typeof body.correctedPrimaryCategory === 'string' && body.correctedPrimaryCategory.length > 0
      ? body.correctedPrimaryCategory
      : null;
    if (corrected && !failureCategory(corrected)) {
      fail(res, 400, 'correctedPrimaryCategory is not a known taxonomy category', 'UNKNOWN_CATEGORY');
      return;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) || null : null;
    const updated = runtime.operational.confirmDiagnosis(diagnosisId, {
      confirmed: body.confirmed,
      correctedPrimaryCategory: corrected,
      note,
      confirmedBy: actor(req),
      confirmedAt: Date.now(),
    });
    let learning: Record<string, unknown> = { promoted: false, reason: 'confirmation_rejected' };
    if (body.confirmed) {
      const recordExperience = body.recordExperience === true;
      const promotion = promoteDiagnosisLearning(runtime.operational, diagnosisId, {
        eligibility: {
          observe: true,
          retrieve: false,
          recordExperience,
          extractLessons: false,
          personalizedRsi: false,
        },
        userCorrected: corrected !== null,
      });
      learning = promotion.promoted
        ? { promoted: true, recordId: promotion.record.id, idempotencyKey: promotion.record.idempotencyKey }
        : { promoted: false, reason: promotion.reason, detail: promotion.detail };
    }
    res.json({ diagnosis: updated, learning });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId/context-requests', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const requests = runtime.observatory.list(runId);
    const compareId = typeof req.query.compare === 'string' ? req.query.compare : undefined;
    res.json({
      runId,
      requests,
      compare: runtime.observatory.compareRequests(runId, compareId),
    });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/conversations/:conversationId/context-requests', (req: Request, res: Response) => {
  try {
    const conversationId = String(req.params.conversationId);
    if (!durableStore.isConversationOwner(conversationId, actor(req))) {
      fail(res, 404, 'conversation not found', 'CONVERSATION_NOT_FOUND');
      return;
    }
    res.json({ conversationId, requests: getExecutionRuntime().observatory.listByConversation(conversationId) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/runs/:runId/change-sets', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const runId = String(req.params.runId);
    if (!runtime.kernel.getRun(runId, actor(req))) {
      fail(res, 404, 'run not found', 'RUN_NOT_FOUND');
      return;
    }
    const views = runtime.changes
      .listChangeSets({ runId, limit: 100 })
      .map((changeSet) => runtime.changes.inspect(changeSet.id))
      .filter((view): view is NonNullable<typeof view> => view !== null);
    res.json({ runId, changeSets: views });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/conversations/:conversationId/change-sets', (req: Request, res: Response) => {
  try {
    const conversationId = String(req.params.conversationId);
    if (!durableStore.isConversationOwner(conversationId, actor(req))) {
      fail(res, 404, 'conversation not found', 'CONVERSATION_NOT_FOUND');
      return;
    }
    res.json({ conversationId, changeSets: getExecutionRuntime().changes.listForConversation(conversationId, 100) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.get('/execution/change-sets/:id', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const view = runtime.changes.inspect(String(req.params.id));
    if (!view || !ownsChangeSet(req, runtime, view.changeSet)) {
      fail(res, 404, 'change set not found', 'CHANGE_SET_NOT_FOUND');
      return;
    }
    res.json(view);
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/change-sets/:id/verify', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const id = String(req.params.id);
    const existing = runtime.operational.getChangeSet(id);
    if (!existing || !ownsChangeSet(req, runtime, existing)) {
      fail(res, 404, 'change set not found', 'CHANGE_SET_NOT_FOUND');
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const states = ['passed', 'failed', 'not_run'] as const;
    const build = states.includes(body.build as (typeof states)[number]) ? (body.build as (typeof states)[number]) : null;
    const tests = states.includes(body.tests as (typeof states)[number]) ? (body.tests as (typeof states)[number]) : null;
    if (!build || !tests || typeof body.mandatoryPassed !== 'boolean') {
      fail(res, 400, 'build and tests must be passed|failed|not_run and mandatoryPassed a boolean', 'INVALID_VERIFICATION');
      return;
    }
    runtime.changes.updateVerification(id, { build, tests, mandatoryPassed: body.mandatoryPassed });
    res.json(runtime.changes.inspect(id));
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/change-sets/:id/promote', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const id = String(req.params.id);
    const existing = runtime.operational.getChangeSet(id);
    if (!existing || !ownsChangeSet(req, runtime, existing)) {
      fail(res, 404, 'change set not found', 'CHANGE_SET_NOT_FOUND');
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const policies: PromotionPolicy[] = ['require_verification', 'immediate_staged', 'manual_approved'];
    if (body.policy !== undefined && !policies.includes(body.policy as PromotionPolicy)) {
      fail(res, 400, 'unknown promotion policy', 'INVALID_POLICY');
      return;
    }
    const policy = body.policy as PromotionPolicy | undefined;
    const result = runtime.changes.promote(id, policy ? { policy } : {});
    res.json({ ...result, view: runtime.changes.inspect(id) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

executionRouter.post('/execution/change-sets/:id/rollback', (req: Request, res: Response) => {
  try {
    const runtime = getExecutionRuntime();
    const id = String(req.params.id);
    const existing = runtime.operational.getChangeSet(id);
    if (!existing || !ownsChangeSet(req, runtime, existing)) {
      fail(res, 404, 'change set not found', 'CHANGE_SET_NOT_FOUND');
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = runtime.changes.rollback(id, {
      allowThreeWayMerge: body.allowThreeWayMerge !== false,
    });
    res.json({ ...result, view: runtime.changes.inspect(id) });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});
