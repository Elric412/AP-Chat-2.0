/**
 * Model Passport and routing API.
 *
 * Read-mostly by design. The only writes are:
 * - the user's telemetry switch (which also deletes what was already measured);
 * - a recorded capability verification from a controlled test.
 *
 * A route *preview* is deliberately separate from a decision that a run made: it
 * shows the candidates, the exclusions and the reason without claiming a model was
 * used, and it never persists anything.
 */

import { Router, type Request, type Response } from 'express';
import { getBackgroundJobRuntime } from '../jobs/runtime';
import { buildModelPassport, buildPassportCatalogue } from '../../models/passport';
import {
  extractRoutingRequirements,
  resolveRoute,
  summarizeExclusions,
  type ProviderHealthState,
} from '../../models/router';
import { migrateRoutingPreference } from '../../models/routing-migration';
import { MODEL_REGISTRY, findModel } from '../../constants/model-registry';
import { modelProfileFor } from '../../engine/model-profile';
import { isKeylessProvider } from '../../lib/model-availability';
import { parseRoutingPolicy } from '../../jobs/create';
import { PROVIDER_IDS, type ProviderId } from '../../types/models';
import { serverCredentials } from '../security/credentials';

export const modelsRouter = Router();

const actor = (req: Request): string => req.user?.id ?? 'unauthenticated';

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_IDS, value);
}

function keyedProvidersFor(userId: string): Set<ProviderId> {
  const available = new Set<ProviderId>();
  for (const providerId of Object.values(PROVIDER_IDS)) {
    if (isKeylessProvider(providerId)) continue;
    if (serverCredentials.resolveApiKey(providerId, userId)) available.add(providerId);
  }
  return available;
}

// ── Passports ─────────────────────────────────────────────────────────────

modelsRouter.get('/models/passports', (req: Request, res: Response) => {
  const userId = actor(req);
  const runtime = getBackgroundJobRuntime();
  const observations = runtime.observations.listForCatalogue(userId);
  const verifications = runtime.observations.listVerifications(userId);
  const passports = buildPassportCatalogue({
    observations,
    verifications,
    providerIds: isProviderId(req.query.providerId) ? [req.query.providerId as ProviderId] : undefined,
  });
  res.json({
    passports,
    telemetry: runtime.observations.getSettings(userId),
    observedInvocations: observations.length,
  });
});

modelsRouter.get('/models/passports/:providerId/:modelId', (req: Request, res: Response) => {
  const providerId = String(req.params.providerId);
  if (!isProviderId(providerId)) {
    fail(res, 400, 'UNKNOWN_PROVIDER', `"${providerId}" is not a supported provider.`);
    return;
  }
  const modelId = String(req.params.modelId);
  const userId = actor(req);
  const runtime = getBackgroundJobRuntime();
  const profile = modelProfileFor(providerId, modelId);

  const passport = buildModelPassport({
    providerId,
    modelId,
    observations: runtime.observations.list({ userId, providerId }),
    verifications: runtime.observations.listVerifications(userId),
  });

  res.json({
    passport,
    registryId: findModel(modelId)?.id ?? null,
    wireId: profile.wireId,
    telemetryEnabled: runtime.observations.getSettings(userId).enabled,
  });
});

// ── Telemetry settings ────────────────────────────────────────────────────

modelsRouter.get('/models/telemetry', (req: Request, res: Response) => {
  const runtime = getBackgroundJobRuntime();
  res.json({
    settings: runtime.observations.getSettings(actor(req)),
    observationCount: runtime.observations.count(actor(req)),
  });
});

modelsRouter.put('/models/telemetry', (req: Request, res: Response) => {
  const runtime = getBackgroundJobRuntime();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
  const retentionDays = typeof body.retentionDays === 'number' ? body.retentionDays : undefined;
  const settings = runtime.observations.setSettings(actor(req), { enabled, retentionDays });
  res.json({ settings, observationCount: runtime.observations.count(actor(req)) });
});

// ── Capability verification ───────────────────────────────────────────────

/**
 * Record proof that a capability works for this provider + wire model.
 *
 * Only meaningful when a caller actually ran a controlled test; this endpoint
 * records the result, it does not perform one.
 */
modelsRouter.post('/models/verifications', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const providerId = body.providerId;
  if (!isProviderId(providerId)) {
    fail(res, 400, 'UNKNOWN_PROVIDER', 'providerId must be a supported provider.');
    return;
  }
  const modelId = typeof body.modelId === 'string' ? body.modelId : '';
  if (!modelId) {
    fail(res, 400, 'MODEL_REQUIRED', 'modelId is required.');
    return;
  }
  const capability = typeof body.capability === 'string' ? body.capability : '';
  if (!capability) {
    fail(res, 400, 'CAPABILITY_REQUIRED', 'capability is required.');
    return;
  }
  if (typeof body.result !== 'boolean') {
    fail(res, 400, 'RESULT_REQUIRED', 'result must be true or false.');
    return;
  }

  const runtime = getBackgroundJobRuntime();
  const wireId = modelProfileFor(providerId, modelId).wireId;
  const recorded = runtime.observations.recordVerification(actor(req), {
    providerId,
    wireId,
    capability: capability as never,
    result: body.result,
    verifiedAt: Date.now(),
    method: typeof body.method === 'string' ? body.method : 'controlled test',
    sampleCount: typeof body.sampleCount === 'number' ? Math.max(1, body.sampleCount) : 1,
    sourceId: typeof body.sourceId === 'string' ? body.sourceId : 'api',
  });
  res.status(recorded ? 201 : 409).json({ recorded, wireId });
});

// ── Route decisions ───────────────────────────────────────────────────────

modelsRouter.get('/models/route-decisions', (req: Request, res: Response) => {
  const runtime = getBackgroundJobRuntime();
  const limit = Number(req.query.limit ?? 25);
  const decisions = runtime.observations.listRouteDecisions(
    actor(req),
    Number.isFinite(limit) ? limit : 25,
  );
  res.json({
    decisions: decisions.map((decision) => ({
      ...decision,
      exclusions: summarizeExclusions(decision),
    })),
  });
});

modelsRouter.get('/models/route-decisions/:id', (req: Request, res: Response) => {
  const runtime = getBackgroundJobRuntime();
  const decision = runtime.observations.getRouteDecision(actor(req), String(req.params.id));
  if (!decision) {
    fail(res, 404, 'DECISION_NOT_FOUND', 'No such route decision.');
    return;
  }
  res.json({ decision, exclusions: summarizeExclusions(decision) });
});

// ── Routing preview ───────────────────────────────────────────────────────

/**
 * Show what the active policy would choose for this request, without running it.
 *
 * Never persists a decision: a preview is not a use.
 */
modelsRouter.post('/models/routing/preview', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  const policy = parseRoutingPolicy(body.policy, problems);
  if (problems.length > 0) {
    fail(res, 400, 'INVALID_POLICY', problems.join('; '));
    return;
  }
  if (policy.mode === 'manual') {
    res.json({
      decision: null,
      candidates: [],
      explanation: 'Manual selection is active, so no model is routed. The selected model is used exactly as chosen.',
    });
    return;
  }

  const userId = actor(req);
  const runtime = getBackgroundJobRuntime();
  const keyed = keyedProvidersFor(userId);
  const health: { state(providerId: ProviderId): ProviderHealthState } = {
    state(providerId) {
      if (isKeylessProvider(providerId)) return 'unknown';
      return keyed.has(providerId) ? 'unknown' : 'unavailable';
    },
  };
  const requirements = extractRoutingRequirements({
    text: typeof body.text === 'string' ? body.text : '',
    mode: body.mode === 'agent' || body.mode === 'job' || body.mode === 'research' || body.mode === 'swarm'
      ? body.mode
      : 'chat',
    toolCount: typeof body.toolCount === 'number' ? body.toolCount : 0,
    agentMode: body.agentMode === true,
    hasImages: body.hasImages === true,
    historyTokens: typeof body.historyTokens === 'number' ? body.historyTokens : 0,
    outputTokens: typeof body.outputTokens === 'number' ? body.outputTokens : undefined,
    policy,
  });

  const result = resolveRoute({
    userId,
    models: MODEL_REGISTRY.map((entry) => ({ providerId: entry.providerId, modelId: entry.id })),
    requirements,
    policy,
    credentials: { keyedProviders: keyed },
    health,
    observations: runtime.observations.list({ userId, limit: 5_000 }),
    verifications: runtime.observations.listVerifications(userId),
  });

  res.json({
    decision: result.decision ? { ...result.decision, exclusions: summarizeExclusions(result.decision) } : null,
    requirements,
    selected: result.selected,
    explanation: result.decision?.reason ?? 'No model is eligible under this policy.',
    candidates: result.candidates
      .filter((candidate) => candidate.eligible)
      .slice(0, 12)
      .map((candidate) => ({
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        displayName: candidate.displayName,
        total: Number(candidate.scores.total.toFixed(4)),
        scores: candidate.scores,
        evidence: candidate.evidence,
        estimatedRequestCostUsd: candidate.estimatedRequestCostUsd,
      })),
    excluded: result.candidates
      .filter((candidate) => !candidate.eligible)
      .slice(0, 20)
      .map((candidate) => ({
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        reasons: candidate.exclusions,
      })),
  });
});

// ── Preference migration ──────────────────────────────────────────────────

/**
 * Explain what a stored model preference becomes under the new policy model.
 *
 * The client calls this before switching a workspace over, so an old literal
 * "Auto" is disclosed rather than silently reinterpreted.
 */
modelsRouter.post('/models/routing/migrate', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const migrated = migrateRoutingPreference({
    selectedModelId: typeof body.selectedModelId === 'string' ? body.selectedModelId : null,
    routingMode: body.routingMode,
    routingPolicy: (body.routingPolicy ?? null) as never,
  });
  res.json(migrated);
});
