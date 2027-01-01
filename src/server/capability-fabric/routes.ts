import { Router, type Request, type Response } from 'express';
import type { CapabilityFabricService } from './service';
import { indexCapabilityGraph, nodeId } from '../../capability-fabric';
import { buildUnifiedToolCatalog, searchToolCatalog } from './tool-factory';

export interface CapabilityFabricRouterDeps {
  readonly actor: (req: Request) => string;
}

function parseBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function createCapabilityFabricRouter(
  service: CapabilityFabricService,
  deps: CapabilityFabricRouterDeps,
): Router {
  const router = Router();

  router.get('/capability-fabric/overview', async (req: Request, res: Response, next) => {
    try {
      const refresh = req.query.refresh === '1';
      if (refresh) await service.getSnapshot({ userId: deps.actor(req), refresh: true });
      res.json(await service.overview(deps.actor(req)));
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/environment', async (_req: Request, res: Response, next) => {
    try {
      res.json({ environment: await service.getEnvironment() });
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/doctor', async (req: Request, res: Response, next) => {
    try {
      const report = await service.getDoctor({ userId: deps.actor(req) });
      res.json({ report });
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/tools', async (req: Request, res: Response, next) => {
    try {
      const snapshot = await service.getSnapshot({ userId: deps.actor(req) });
      const unified = buildUnifiedToolCatalog(snapshot.tools);
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const limit = Math.max(1, Math.min(50, Number.parseInt(String(req.query.limit ?? '12'), 10) || 12));
      res.json({
        tools: snapshot.tools,
        unified,
        ...(q
          ? {
              query: q,
              results: searchToolCatalog(unified, q, { limit }),
            }
          : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/skills/:skillId', async (req: Request, res: Response, next) => {
    try {
      const detail = await service.skillDetail(String(req.params.skillId), deps.actor(req));
      if (!detail) {
        res.status(404).json({ error: 'Skill not found in the capability fabric.' });
        return;
      }
      res.json({
        skill: {
          skillId: detail.skill.skillId,
          name: detail.skill.name,
          description: detail.skill.description,
          version: detail.skill.version,
          pluginId: detail.skill.pluginId,
          manifest: detail.skill.manifest ?? null,
          manifestParseErrors: detail.skill.manifestParseErrors,
          manifestWarnings: detail.skill.manifestWarnings,
        },
        requirements: detail.skill.analysis.requirements,
        commands: detail.skill.analysis.commands,
        workflows: detail.workflows,
        doctor: detail.doctor ?? null,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/capability-fabric/plan', async (req: Request, res: Response, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const task = typeof body.task === 'string' ? body.task.trim() : '';
      if (!task || task.length > 6000) {
        res.status(400).json({ error: 'task must be a non-empty string (max 6000 characters)' });
        return;
      }
      const skill = typeof body.skill === 'string' && body.skill.trim() ? body.skill.trim().slice(0, 200) : undefined;
      const workflow = typeof body.workflow === 'string' && body.workflow.trim() ? body.workflow.trim().slice(0, 200) : undefined;
      const rawPolicy = typeof body.policy === 'object' && body.policy !== null ? (body.policy as Record<string, unknown>) : {};
      const allowDependencyInstall = parseBoolean(rawPolicy.allowDependencyInstall);
      const allowNetwork = parseBoolean(rawPolicy.allowNetwork);
      const allowSystemPackages = parseBoolean(rawPolicy.allowSystemPackages);
      const authorizedCredentials = Array.isArray(rawPolicy.authorizedCredentials)
        ? rawPolicy.authorizedCredentials
            .filter((entry): entry is string => typeof entry === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(entry))
            .slice(0, 20)
        : undefined;
      const approvalThresholdPackages = typeof rawPolicy.approvalThresholdPackages === 'number' && Number.isFinite(rawPolicy.approvalThresholdPackages)
        ? Math.max(1, Math.min(100, Math.round(rawPolicy.approvalThresholdPackages)))
        : undefined;
      const plan = await service.plan({
        task,
        ...(skill ? { skill } : {}),
        ...(workflow ? { workflow } : {}),
        userId: deps.actor(req),
        policy: {
          ...(allowDependencyInstall !== undefined ? { allowDependencyInstall } : {}),
          ...(allowNetwork !== undefined ? { allowNetwork } : {}),
          ...(allowSystemPackages !== undefined ? { allowSystemPackages } : {}),
          ...(authorizedCredentials ? { authorizedCredentials } : {}),
          ...(approvalThresholdPackages !== undefined ? { approvalThresholdPackages } : {}),
        },
      });
      res.json({ plan });
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/graph/nodes', async (req: Request, res: Response, next) => {
    try {
      const snapshot = await service.getSnapshot({ userId: deps.actor(req) });
      const index = indexCapabilityGraph(snapshot.graph);
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const kind = typeof req.query.kind === 'string' ? req.query.kind.trim() : '';
      const limit = Math.max(1, Math.min(100, Number.parseInt(String(req.query.limit ?? '25'), 10) || 25));
      const nodes = query
        ? index.findByText(query, { ...(kind ? { kinds: [kind as never] } : {}), limit })
        : index
            .allNodes()
            .filter((node) => !kind || node.kind === kind)
            .slice(0, limit);
      res.json({
        total: snapshot.graph.nodeOrder.length,
        nodes: nodes.map((node) => ({
          id: node.id,
          kind: node.kind,
          label: node.label,
          ...(node.description ? { description: node.description.slice(0, 240) } : {}),
          owner: node.owner ?? null,
          metadata: node.kind === 'workflow' ? { intent: node.metadata.intent, source: node.metadata.source } : {},
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/graph/node', async (req: Request, res: Response, next) => {
    try {
      const id = typeof req.query.id === 'string' ? req.query.id : '';
      if (!id) {
        res.status(400).json({ error: 'id query parameter is required' });
        return;
      }
      const snapshot = await service.getSnapshot({ userId: deps.actor(req) });
      const index = indexCapabilityGraph(snapshot.graph);
      const node = index.node(id);
      if (!node) {
        res.status(404).json({ error: 'Capability node not found.' });
        return;
      }
      const summarize = (edge: { id: string; kind: string; required: boolean; note?: string; from: string; to: string }) => {
        const otherId = edge.from === id ? edge.to : edge.from;
        const other = index.node(otherId);
        return {
          edgeId: edge.id,
          kind: edge.kind,
          direction: edge.from === id ? 'outgoing' : 'incoming',
          required: edge.required,
          ...(edge.note ? { note: edge.note } : {}),
          other: other ? { id: other.id, kind: other.kind, label: other.label } : { id: otherId, kind: 'missing', label: otherId },
        };
      };
      res.json({
        node,
        edges: [
          ...index.outgoing(id, { includeOptional: true }).map(summarize),
          ...index.incoming(id, { includeOptional: true }).map(summarize),
        ],
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/capability-fabric/graph/subgraph', async (req: Request, res: Response, next) => {
    try {
      const skillId = typeof req.query.skillId === 'string' ? req.query.skillId : '';
      if (!skillId) {
        res.status(400).json({ error: 'skillId query parameter is required' });
        return;
      }
      const depth = Math.max(1, Math.min(4, Number.parseInt(String(req.query.depth ?? '2'), 10) || 2));
      const snapshot = await service.getSnapshot({ userId: deps.actor(req) });
      const index = indexCapabilityGraph(snapshot.graph);
      const root = nodeId.skill(skillId);
      if (!index.node(root)) {
        res.status(404).json({ error: 'Skill node not found.' });
        return;
      }
      const subgraph = index.subgraph([root], depth);
      res.json({ graph: subgraph });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
