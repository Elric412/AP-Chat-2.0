/**
 * APX capability fabric API.
 *
 * Read routes expose the registry generation, installed inventory and
 * diagnostics. Lifecycle mutations are host-operator actions: this repository
 * has authenticated tenants but no operator role, so remote mutations stay
 * disabled unless the deployment explicitly sets APX_ALLOW_REMOTE_ADMIN=true.
 */

import { Router, type Request, type Response } from 'express';
import type { ApxSupervisor } from '../../apx/supervisor';
import { getExecutionRuntime } from '../execution/runtime';

export const apxRouter = Router();

function actor(req: Request): string {
  return req.user?.id ?? 'unauthenticated';
}

function supervisor(): ApxSupervisor {
  return getExecutionRuntime().apx.supervisor;
}

function mayAdminister(): boolean {
  return process.env.APX_ALLOW_REMOTE_ADMIN === 'true';
}

function fail(res: Response, status: number, message: string, code = 'APX_ERROR'): void {
  res.status(status).json({ error: { message, code } });
}

function publicInstance(instance: ReturnType<ApxSupervisor['listInstances']>[number]) {
  return {
    id: instance.id,
    pluginId: instance.pluginId,
    version: instance.version,
    profile: instance.profile,
    scopePath: instance.scopePath,
    status: instance.status,
    enabled: instance.enabled,
    services: instance.services,
    activatedAt: instance.activatedAt,
    error: instance.error,
  };
}

function statePayload() {
  const service = supervisor();
  return {
    administered: mayAdminister(),
    generation: service.generationSummary(),
    generations: service.listGenerations().map((generation) => ({
      id: generation.id,
      sequence: generation.sequence,
      createdAt: generation.createdAt,
      reason: generation.reason,
      providers: generation.providers.length,
      services: generation.services.map((entry) => entry.name),
    })),
    instances: service.listInstances().map(publicInstance),
    artifacts: service.listArtifacts().map((artifact) => ({
      artifactId: artifact.artifactId,
      pluginId: artifact.pluginId,
      version: artifact.version,
      digest: artifact.digest,
      trust: artifact.trust,
      runtime: artifact.runtime,
      status: artifact.status,
      provenance: { source: artifact.provenance.source, sourceRef: artifact.provenance.sourceRef ?? null },
      installedAt: artifact.installedAt,
    })),
    workflows: service.workflows().map((entry) => ({
      instanceId: entry.instanceId,
      pluginId: entry.pluginId,
      version: entry.version,
      workflowId: entry.workflow.id,
      workflowVersion: entry.workflow.version,
      profiles: entry.workflow.profiles,
      steps: entry.workflow.steps.length,
      scopePath: entry.scopePath,
    })),
    diagnostics: service.diagnostics().slice(-25),
  };
}

apxRouter.get('/apx/state', (_req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(statePayload());
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

apxRouter.post('/apx/recover', async (_req: Request, res: Response) => {
  try {
    const report = await getExecutionRuntime().apx.recover();
    res.json({ ...report, state: statePayload() });
  } catch (error) {
    fail(res, 500, error instanceof Error ? error.message : String(error));
  }
});

function lifecycle(action: 'enable' | 'disable') {
  return async (req: Request, res: Response): Promise<void> => {
    if (!mayAdminister()) {
      fail(res, 403, 'APX lifecycle changes require a host operator (APX_ALLOW_REMOTE_ADMIN=true)', 'APX_FORBIDDEN');
      return;
    }
    const instanceId = String(req.params.instanceId);
    const instance = supervisor()
      .listInstances()
      .find((candidate) => candidate.id === instanceId);
    if (!instance) {
      fail(res, 404, 'instance not found', 'APX_NOT_FOUND');
      return;
    }
    const result = action === 'enable' ? await supervisor().enable(instanceId) : await supervisor().disable(instanceId);
    console.info(`[APX] ${action} ${instanceId} by ${actor(req)}: ${result.ok ? 'ok' : result.reasons.join('; ')}`);
    res.status(result.ok ? 200 : 409).json({ result, state: statePayload() });
  };
}

apxRouter.post('/apx/instances/:instanceId/enable', lifecycle('enable'));
apxRouter.post('/apx/instances/:instanceId/disable', lifecycle('disable'));
