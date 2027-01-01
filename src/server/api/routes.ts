import { Router, type Request, type Response } from 'express';
import { resolveRequestedProfileForServer } from '../../profiles/enforcement';
import { ProfileConfigError } from '../../profiles/types';
import { runManager } from '../runtime/run-manager';
import { durableStore } from '../storage/durable-store';
import { serverCredentials } from '../security/credentials';
import { validateProviderApiKey } from '../security/key-validator';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import type { CreateRunRequest, RunEvent } from '../types';
import type { Conversation } from '../../types/conversations';
import type { MessageNode } from '../../types/messages';
import { PROVIDER_IDS, type ProviderId } from '../../types/models';
import { superAgentRouter } from '../superagent/routes';
import { executionRouter } from '../execution/routes';
import { jobsRouter } from '../jobs/routes';
import { modelsRouter } from '../models/routes';
import { apxRouter } from '../apx/routes';
import { mcpRouter } from '../mcp/routes';
import { projectBrainRouter } from '../project-brain/routes';
import { diagnosticsRouter } from './diagnostics-routes';
import { intelligenceRouter } from '../intelligence/routes';
import { intelligenceOsRouter } from '../intelligence-os/routes';
import { authenticateUser } from '../security/auth-middleware';
import { fetchTrendingNews } from '../news/trending-news-service';
import {
  getServerMemoryCapability,
  isServerMemoryLearningEnabled,
  setServerMemoryLearningEnabled,
} from '../memory-capability';
import { executeServerFederatedSearch, executeServerFetchPage } from '../web/search-service';
import { consumeUserFetchQuota } from '../web/safe-fetch';
import { checkUrlSafety, normalizeUrl } from '../../web/url-policy';
import { uuidv7 } from '../../lib/uuid';
import type { ResearchInspection, ResearchRunState } from '../../research/types';
import { serverCapabilities } from '../runtime/capabilities';
import { resolveResumeCursor, sseFrame } from './sse-resume';
import { createSkillRouter } from './skill-routes';
import { createBuiltinPluginRouter } from './builtin-plugin-routes';
import type { SandboxExecutionRequest } from '../../sandbox/types';
import { ensureExecutionReady } from '../execution/runtime';
import { getServerIntelligence } from '../intelligence-os/runtime';
import { createWorkspaceRouter } from '../workspace/routes';
import { workspaceService } from '../workspace/workspace-service';
import { createCapabilityFabricRouter } from '../capability-fabric/routes';
import { capabilityFabricService } from '../capability-fabric/service';
import { infrastructureRouter } from '../infrastructure/routes';
import { transportRouter, transportWebhookRouter } from '../infrastructure/transport-routes';

export const apiRouter = Router();

// Signed webhook ingress authenticates with an HMAC over the raw body, not a
// session cookie, so it is mounted before session authentication.
apiRouter.use(transportWebhookRouter);

// Identity is resolved once, before any route runs. From here on `req.user.id`
// is the only accepted tenant: no handler reads a client-supplied userId.
apiRouter.use(authenticateUser);

// Everything below is scoped to the authenticated tenant. A shared cache (corporate
// proxy, CDN) must not store a response that names one tenant's runs or files.
apiRouter.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

/** The authenticated tenant. Always set by authenticateUser above. */
const actor = (req: Request): string => req.user?.id ?? 'unauthenticated';

/** Conversation-scoped server data (messages, sandbox files) is owner-only. */
const ownsConversation = (req: Request, conversationId: string): boolean =>
  durableStore.isConversationOwner(conversationId, actor(req));

/** Reserve an unowned conversation for this tenant; false when another owns it. */
const claimConversation = (req: Request, conversationId: string): boolean =>
  durableStore.claimConversation(conversationId, actor(req));

/**
 * Research records are tenant-owned.
 *
 * `GET /research/projects/:id`, its inspection and `continue` had no ownership
 * check at all, and the run endpoint accepted any record whose userId was
 * `default-user` or empty. A project with no recorded owner is refused here:
 * fail closed, because guessing an owner is how one tenant reads another's work.
 */
const ownsResearchProject = (
  req: Request,
  project: { userId?: string } | null | undefined,
): boolean => Boolean(project?.userId) && project?.userId === actor(req);

/** A custom skill is private to its creator; skills shipped on disk are shared. */
const skillVisibleTo = (req: Request, skillRef: string): boolean => {
  const needle = skillRef.trim().toLowerCase();
  const match = durableStore.listCustomSkills().find(
    (candidate) => candidate.id.toLowerCase() === needle || candidate.name.toLowerCase() === needle,
  );
  return !match?.userId || match.userId === actor(req);
};

// Ledger-first super-agent (commitments, inbox, effects, scoreboard).
apiRouter.use(superAgentRouter);

// Durable autonomous execution kernel (compile, run, recover, verify, replay).
apiRouter.use(executionRouter);
// Background jobs and the Model Passport / router. Both are owner-scoped and
// rely on the `authenticateUser` middleware applied above.
apiRouter.use(jobsRouter);
apiRouter.use(modelsRouter);

// APX capability fabric inventory and operator lifecycle.
apiRouter.use(apxRouter);
apiRouter.use(mcpRouter);
apiRouter.use(projectBrainRouter);

// Persistent execution workspace: files, terminals, processes, dev tasks, previews.
workspaceService.initialize();
apiRouter.use(createWorkspaceRouter(workspaceService));

// Diagnostics and observability API & SSE stream.
apiRouter.use(diagnosticsRouter);

// Evidence-based multi-model review (proposals only; the caller's checks decide).
apiRouter.use(intelligenceRouter);

// Durable missions and real objective dispatch (Intelligence OS).
apiRouter.use(intelligenceOsRouter);

// Canonical events, artifacts, turn coordination, automations, evolution,
// guardian maintenance and usage attribution. All tenant-scoped.
apiRouter.use(transportRouter);
apiRouter.use(infrastructureRouter);

// ─── SSE subscriber accounting ────────────────────────────────────────
// Every stream holds a subscriber closure, a 15s keep-alive timer and a full
// replay, so both the total and per-run counts are capped.
const MAX_ACTIVE_STREAMS = Number(process.env.MAX_ACTIVE_SSE_STREAMS) > 0
  ? Number(process.env.MAX_ACTIVE_SSE_STREAMS)
  : 200;
const MAX_STREAMS_PER_RUN = 16;

const TERMINAL_EVENT_TYPES = new Set(['run_completed', 'run_failed', 'run_cancelled', 'run_paused']);
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'paused']);

let activeStreamCount = 0;
const activeStreamsPerRun = new Map<string, number>();

function releaseStream(runId: string): void {
  activeStreamCount = Math.max(0, activeStreamCount - 1);
  const next = (activeStreamsPerRun.get(runId) ?? 1) - 1;
  if (next <= 0) activeStreamsPerRun.delete(runId);
  else activeStreamsPerRun.set(runId, next);
}

// ─── Runs ─────────────────────────────────────────────────────────────

// Create a new run
apiRouter.post('/runs', (req: Request, res: Response) => {
  try {
    // A stateless host has no scheduler: accepting the run would leave the UI
    // polling a queue that nothing drains. Tell the client to run locally.
    if (!serverCapabilities.durableRuns) {
      res.status(501).json({
        error: {
          code: 'DURABLE_RUNS_UNAVAILABLE',
          message: 'This deployment cannot run server-side jobs. Use the local runner instead.',
        },
      });
      return;
    }
    if (!ensureExecutionReady(res)) return;
    const body = req.body as CreateRunRequest;
    if (!body.conversationId || !body.type || !body.input) {
      res.status(400).json({ error: 'Missing required run parameters (conversationId, type, input)' });
      return;
    }

    if (!claimConversation(req, body.conversationId)) {
      res.status(403).json({ error: 'Conversation not found' });
      return;
    }

    const requestedProfileId = body.config?.taskOverrideProfileId ?? body.config?.profileId;
    if (requestedProfileId || body.config?.profileSnapshot !== undefined) {
      try {
        resolveRequestedProfileForServer({
          profileId: requestedProfileId,
          profileSnapshot: body.config?.profileSnapshot,
          policy: { maxAuthority: body.config?.sandboxEnabled === true ? 'workspace_write' : 'read_only' },
        });
      } catch (profileErr) {
        if (profileErr instanceof ProfileConfigError) {
          res.status(400).json({ error: profileErr.message, path: profileErr.path });
          return;
        }
        throw profileErr;
      }
    }

    const run = runManager.createRun(body, actor(req));
    // Automatic mission detection runs after the run is durable. It is
    // deterministic and local, and any failure is reported as a run event, not
    // as a failed chat request.
    if (process.env.AP_AUTOMATIC_MISSIONS !== 'off' && run.type === 'chat' && typeof body.input?.text === 'string') {
      try {
        const intelligence = getServerIntelligence();
        const context = {
          tenantId: run.userId,
          userId: run.userId,
          conversationId: run.conversationId,
          messageId: run.id,
          text: body.input.text.slice(0, 12_000),
          recentTurns: [],
          missions: intelligence.store
            .list('missions')
            .filter((mission) => mission.tenantId === run.userId)
            .slice(0, 50)
            .map((mission) => ({
              missionId: mission.id,
              title: mission.title,
              desiredOutcome: mission.outcome.desiredOutcome,
              status: mission.status,
              lastInteractionAt: mission.updatedAt,
            })),
          hasDurableHost: true,
        };
        const routed = intelligence.intent(context);
        if (routed.created && routed.mission) {
          runManager.appendEvent(run.id, 'run_progress', {
            runId: run.id,
            status: 'mission',
            message: `Mission created: ${routed.mission.title}`,
            missionId: routed.mission.id,
          });
          void intelligence.tick(run.userId).catch(() => undefined);
        } else if (routed.decision.decision === 'continue_mission' && routed.mission) {
          runManager.appendEvent(run.id, 'run_progress', {
            runId: run.id,
            status: 'mission',
            message: `Continuing mission: ${routed.mission.title}`,
            missionId: routed.mission.id,
          });
          void intelligence.tick(run.userId).catch(() => undefined);
        }
      } catch (error) {
        console.warn('[Mission] automatic intent routing failed:', error instanceof Error ? error.message : String(error));
      }
    }
    res.status(202).json({
      runId: run.id,
      status: run.status,
      type: run.type,
      createdAt: run.createdAt,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// List runs with optional filters
apiRouter.get('/runs', (req: Request, res: Response) => {
  const { conversationId, status, limit } = req.query;
  // `limit` was passed through as `Number(limit)`, so a non-numeric value became
  // NaN and a huge one asked the store for every run it had.
  const requestedLimit = Number(limit);
  const clampedLimit = typeof limit === 'string' && Number.isFinite(requestedLimit)
    ? Math.min(200, Math.max(1, Math.floor(requestedLimit)))
    : undefined;
  const runs = runManager.listRuns({
    conversationId: typeof conversationId === 'string' ? conversationId : undefined,
    // A userId from the query string is ignored: it is the tenant boundary.
    userId: actor(req),
    status: status ? (String(status).split(',') as never) : undefined,
    limit: clampedLimit,
  });
  res.json({ runs });
});

// Get a single run
apiRouter.get('/runs/:runId', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const run = runManager.getRun(runId, actor(req));
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  res.json({ run });
});

// SSE Live Stream + Historical Replay for a run
apiRouter.get('/runs/:runId/stream', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const cursor = resolveResumeCursor(req.query.since, req.get('last-event-id'));
  if (cursor.invalidQuery) {
    res.status(400).json({
      error: {
        code: 'INVALID_SSE_CURSOR',
        message: '`since` must be a non-negative integer event sequence.',
      },
    });
    return;
  }
  const since = cursor.since;

  const run = runManager.getRun(runId, actor(req));
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }

  if (activeStreamCount >= MAX_ACTIVE_STREAMS) {
    res.status(503).json({ error: 'Too many active streams. Try again shortly.' });
    return;
  }
  if ((activeStreamsPerRun.get(runId) ?? 0) >= MAX_STREAMS_PER_RUN) {
    res.status(429).json({ error: 'Too many subscribers for this run.' });
    return;
  }

  // Set SSE Headers
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  // Tell EventSource how long to wait before retrying a dropped stream.
  res.write('retry: 5000\n\n');

  activeStreamCount += 1;
  activeStreamsPerRun.set(runId, (activeStreamsPerRun.get(runId) ?? 0) + 1);

  let closed = false;
  let keepAlive: NodeJS.Timeout | null = null;
  let unsubscribe: (() => void) | null = null;

  const closeStream = () => {
    if (closed) return;
    closed = true;
    releaseStream(runId);
    if (keepAlive) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (!res.writableEnded) {
      res.write(`data: [DONE]\n\n`);
      res.end();
    }
  };

  // 1. Replay historical events once; JS turns keep replay-to-subscribe atomic.
  const historical = durableStore.getEvents(runId, since);
  let lastSeenSequence = since;

  for (const event of historical) {
    if (event.sequence > lastSeenSequence) {
      lastSeenSequence = event.sequence;
    }
    if (!res.writableEnded) {
      res.write(sseFrame(event));
    }
  }

  const currentRun = durableStore.getRun(runId);
  if (currentRun && TERMINAL_RUN_STATUSES.has(currentRun.status)) {
    closeStream();
    return;
  }

  // 2. Subscribe to live events
  unsubscribe = runManager.subscribe(runId, (event: RunEvent) => {
    if (closed || res.writableEnded) return;

    if (event.sequence > lastSeenSequence) {
      lastSeenSequence = event.sequence;
      res.write(sseFrame(event));

      if (TERMINAL_EVENT_TYPES.has(event.type)) {
        closeStream();
      }
    }
  });


  // Keep-alive heartbeat every 15s
  keepAlive = setInterval(() => {
    if (closed || res.writableEnded) {
      if (keepAlive) clearInterval(keepAlive);
      return;
    }
    res.write(': keep-alive\n\n');
  }, 15000);

  // The response is what lives as long as the subscriber. `req` emits
  // 'close' as soon as its (empty) body is consumed, which would tear every
  // stream down immediately.
  res.on('close', () => {
    closeStream();
  });
});

function stateToInspection(run: ResearchRunState): ResearchInspection {
  return {
    runId: run.runId,
    projectId: run.projectId,
    ...(run.conversationId ? { conversationId: run.conversationId } : {}),
    stage: run.stage,
    profile: run.profile,
    contract: run.contract,
    investigation: run.investigation,
    claims: run.evidence?.claims ?? [],
    sources: run.evidence?.sources ?? [],
    contradictions: run.evidence?.contradictions ?? [],
    challenges: run.challenges ?? [],
    ...(run.dossier ? { dossier: run.dossier } : {}),
    events: run.events ?? [],
    usage: run.usage,
    budget: run.contract.budget,
    warnings: run.warnings ?? [],
    updatedAt: run.updatedAt,
    version: run.version,
  };
}

// Durable research checkpoint and full inspection
apiRouter.get('/runs/:runId/research', (req: Request, res: Response) => {
  const runId = String(req.params.runId ?? '');
  const state = durableStore.getResearchRun(runId);
  if (!state) {
    res.status(404).json({ error: 'Research checkpoint not found.' });
    return;
  }
  const currentActor = actor(req);
  const run = runManager.getRun(runId);
  // No shared/default-owner exemption: an unowned record is not public.
  if (run && run.userId && run.userId !== currentActor) {
    res.status(403).json({ error: 'Access denied.' });
    return;
  }
  if (state.userId && state.userId !== currentActor) {
    res.status(403).json({ error: 'Access denied.' });
    return;
  }
  if (!run?.userId && !state.userId) {
    res.status(403).json({ error: 'Access denied.' });
    return;
  }
  res.json({ state, inspection: stateToInspection(state) });
});

// List research projects for the authenticated tenant
apiRouter.get('/research/projects', (req: Request, res: Response) => {
  const userId = actor(req);
  const projects = durableStore.listResearchProjects(userId);
  res.json({ projects });
});

// Get a single research project
apiRouter.get('/research/projects/:projectId', (req: Request, res: Response) => {
  const projectId = String(req.params.projectId ?? '');
  const project = durableStore.getResearchProject(projectId);
  if (!project || !ownsResearchProject(req, project)) {
    res.status(404).json({ error: 'Research project not found.' });
    return;
  }
  res.json({ project });
});

// Get latest inspection for a research project
apiRouter.get('/research/projects/:projectId/inspection', (req: Request, res: Response) => {
  const projectId = String(req.params.projectId ?? '');
  const project = durableStore.getResearchProject(projectId);
  if (!project || !ownsResearchProject(req, project)) {
    res.status(404).json({ error: 'Research project not found.' });
    return;
  }
  const state = durableStore.getResearchRun(project.latestRunId);
  if (!state) {
    res.status(404).json({ error: 'Research run not found for this project.' });
    return;
  }
  res.json({ project, inspection: stateToInspection(state) });
});

// Continue a research project with a follow-up inquiry
apiRouter.post('/research/projects/:projectId/continue', (req: Request, res: Response) => {
  if (!serverCapabilities.durableRuns) {
    res.status(501).json({
      error: {
        code: 'DURABLE_RUNS_UNAVAILABLE',
        message: 'This deployment cannot run server-side jobs. Use the local runner instead.',
      },
    });
    return;
  }
  if (!ensureExecutionReady(res)) return;
  const projectId = String(req.params.projectId ?? '');
  const project = durableStore.getResearchProject(projectId);
  if (!project || !ownsResearchProject(req, project)) {
    res.status(404).json({ error: 'Research project not found.' });
    return;
  }
  const followUp = typeof req.body?.objective === 'string' ? req.body.objective.trim() : '';
  const previousRun = durableStore.getResearchRun(project.latestRunId);
  const previousDurable = runManager.getRun(project.latestRunId);
  const objective = followUp
    ? `${project.objective} — ${followUp}`
    : `${project.objective} — what has changed recently?`;

  const conversationId = previousRun?.conversationId || `conv_research_${uuidv7()}`;
  const run = runManager.createRun({
    conversationId,
    type: 'research',
    input: {
      text: objective,
      parentId: previousDurable?.input.parentId ?? null,
      rootNodeId: previousDurable?.input.rootNodeId ?? uuidv7(),
    },
    config: {
      modelId: previousDurable?.config.modelId ?? 'gemini-3.1-flash-lite',
      providerId: previousDurable?.config.providerId ?? 'google',
      parameters: previousDurable?.config.parameters ?? {},
      researchProfile: previousRun?.profile || 'normal',
      webSearchEnabled: true,
      // A follow-up is the same investigation continued: the user's voice and
      // privacy choices carry over. Credentials deliberately do not.
      ...(previousDurable?.config.systemPrompt ? { systemPrompt: previousDurable.config.systemPrompt } : {}),
      ...(previousDurable?.config.memoryEnabled === false ? { memoryEnabled: false } : {}),
      ...(previousDurable?.config.memoryPolicySnapshot
        ? { memoryPolicySnapshot: previousDurable.config.memoryPolicySnapshot }
        : {}),
      ...(previousDurable?.config.memoryPreferences
        ? { memoryPreferences: previousDurable.config.memoryPreferences }
        : {}),
      ...(previousDurable?.config.memoryMaxChars !== undefined
        ? { memoryMaxChars: previousDurable.config.memoryMaxChars }
        : {}),
      ...(previousDurable?.config.intelligence ? { intelligence: previousDurable.config.intelligence } : {}),
    },
  }, actor(req));

  res.status(202).json({
    runId: run.id,
    projectId,
    status: run.status,
    conversationId,
    createdAt: run.createdAt,
  });
});

apiRouter.get('/runs/:runId/events', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const cursor = resolveResumeCursor(req.query.since, req.get('last-event-id'));
  if (cursor.invalidQuery) {
    res.status(400).json({
      error: {
        code: 'INVALID_SSE_CURSOR',
        message: '`since` must be a non-negative integer event sequence.',
      },
    });
    return;
  }
  if (!runManager.getRun(runId, actor(req))) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const events = durableStore.getEvents(runId, cursor.since);
  res.json({ events });
});

/**
 * Apply a run transition and report the run's actual state.
 *
 * These routes used to answer with the status that was *requested*, so a pause
 * that changed nothing (no such transition from the run's state) still told the
 * client `status: 'paused'`. The client then waited on a run that kept running,
 * or showed a cancelled run as still live. `ok: false` with a 409 and the real
 * status lets the caller decide what to do next.
 */
const applyRunTransition = (
  req: Request,
  res: Response,
  transition: (runId: string, userId: string) => boolean,
): void => {
  const runId = String(req.params.runId);
  const applied = transition(runId, actor(req));
  const run = runManager.getRun(runId, actor(req));
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  res.status(applied ? 200 : 409).json({ ok: applied, runId, status: run.status });
};

// Cancel a run
apiRouter.post('/runs/:runId/cancel', (req: Request, res: Response) => {
  applyRunTransition(req, res, (runId, userId) => runManager.cancelRun(runId, userId));
});

// Pause a run
apiRouter.post('/runs/:runId/pause', (req: Request, res: Response) => {
  applyRunTransition(req, res, (runId, userId) => runManager.pauseRun(runId, userId));
});

// Resume a run
apiRouter.post('/runs/:runId/resume', (req: Request, res: Response) => {
  applyRunTransition(req, res, (runId, userId) => runManager.resumeRun(runId, userId));
});

// Approve or deny a tool call that is waiting on a human decision.
apiRouter.post('/runs/:runId/approvals/:toolCallId', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const toolCallId = String(req.params.toolCallId);
  const approved = (req.body as { approved?: unknown } | undefined)?.approved === true;
  if (!runManager.getRun(runId, actor(req))) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const settled = runManager.resolveApproval(runId, toolCallId, approved);
  res.status(settled ? 200 : 409).json({ ok: settled, runId, toolCallId, approved });
});

// Enqueue mid-run steering for an active run.
apiRouter.post('/runs/:runId/steer', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const run = runManager.getRun(runId, actor(req));
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const body = (req.body ?? {}) as { id?: unknown; kind?: unknown; text?: unknown };
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) {
    res.status(400).json({ error: 'Steering text is required.' });
    return;
  }
  if (text.length > 8000) {
    res.status(400).json({ error: 'Steering text is too long (max 8000 characters).' });
    return;
  }
  const kind = body.kind === 'follow-up' ? 'follow-up' : body.kind === 'aside' ? 'aside' : 'steer';
  const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim().slice(0, 120) : undefined;
  const item = runManager.enqueueRunSteering(runId, { ...(id ? { id } : {}), kind, text }, actor(req));
  if (!item) {
    res.status(409).json({ ok: false, error: 'Run has already finished.', status: run.status });
    return;
  }
  res.status(200).json({ ok: true, item });
});

// Cancel a queued steering item on a run.
apiRouter.post('/runs/:runId/steer/:itemId/cancel', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const itemId = String(req.params.itemId);
  const run = runManager.getRun(runId, actor(req));
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const ok = runManager.cancelRunSteering(runId, itemId, actor(req));
  res.status(ok ? 200 : 409).json({ ok, runId, itemId });
});

apiRouter.delete('/runs/:runId/steer/:itemId', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  const itemId = String(req.params.itemId);
  const run = runManager.getRun(runId, actor(req));
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const ok = runManager.cancelRunSteering(runId, itemId, actor(req));
  res.status(ok ? 200 : 409).json({ ok, runId, itemId });
});

// List artifacts for a run
apiRouter.get('/runs/:runId/artifacts', (req: Request, res: Response) => {
  const runId = String(req.params.runId);
  if (!runManager.getRun(runId, actor(req))) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const artifacts = durableStore.listArtifacts(runId);
  res.json({ artifacts });
});

// Fetch one produced file, with its content. A message's artifact refs outlive
// the client that streamed them; resolving a ref through here is what keeps a
// reopened (or different) conversation able to preview and download its files.
apiRouter.get('/artifacts/:artifactId', (req: Request, res: Response) => {
  const artifact = durableStore.getArtifact(String(req.params.artifactId));
  // Fail closed. An artifact with no conversation used to be public to every
  // tenant; one that carries a run is resolved through that run's owner
  // instead, and anything with neither owner is refused.
  const owned = artifact
    ? artifact.conversationId
      ? ownsConversation(req, artifact.conversationId)
      : Boolean(artifact.runId) && Boolean(runManager.getRun(artifact.runId, actor(req)))
    : false;
  if (!artifact || !owned) {
    res.status(404).json({ error: 'Artifact not found' });
    return;
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ artifact });
});

// ─── Conversations & Messages ─────────────────────────────────────────

apiRouter.get('/conversations', (req: Request, res: Response) => {
  const conversations = durableStore.listConversations(actor(req));
  res.json({ conversations });
});

apiRouter.post('/conversations', (req: Request, res: Response) => {
  const conv = req.body as Conversation;
  if (typeof conv?.id !== 'string' || !conv.id || conv.id.length > 200) {
    res.status(400).json({ error: 'Missing conversation id' });
    return;
  }
  if (!claimConversation(req, conv.id)) {
    res.status(403).json({ error: 'Conversation not found' });
    return;
  }
  // Ownership is stamped server-side; a client cannot assign a tenant.
  const owned: Conversation = { ...conv, userId: actor(req) };
  durableStore.putConversation(owned);
  res.json({ conversation: owned });
});

apiRouter.get('/conversations/:id/messages', (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!ownsConversation(req, id)) {
    res.status(403).json({ error: 'Conversation not found' });
    return;
  }
  const messages = durableStore.getMessagesByConversation(id);
  res.json({ messages });
});

apiRouter.post('/conversations/:id/messages', (req: Request, res: Response) => {
  const conversationId = String(req.params.id);
  const body = req.body as unknown;
  const incoming: unknown[] = Array.isArray(body) ? body : body ? [body] : [];

  // A message may only land in the conversation named in the path. Claiming the
  // path's conversation did not check the body, so a caller could append to a
  // different tenant's conversation by naming it in `conversationId`.
  const mismatch = incoming.find(
    (message) =>
      typeof message !== 'object' ||
      message === null ||
      (message as { conversationId?: unknown }).conversationId !== conversationId,
  );
  if (mismatch !== undefined) {
    res.status(400).json({
      error: {
        code: 'CONVERSATION_MISMATCH',
        message: `Every message must belong to conversation "${conversationId}".`,
      },
    });
    return;
  }

  if (!claimConversation(req, conversationId)) {
    res.status(403).json({ error: 'Conversation not found' });
    return;
  }
  if (Array.isArray(body)) {
    durableStore.putMessages(body as MessageNode[]);
  } else if (body && (body as MessageNode).id) {
    durableStore.putMessage(body as MessageNode);
  }
  res.json({ ok: true });
});

// ─── Sandbox ──────────────────────────────────────────────────────────

apiRouter.get('/sandbox/:conversationId/files', (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  if (!ownsConversation(req, conversationId)) {
    res.status(403).json({ error: 'Sandbox not found' });
    return;
  }
  const files = serverSandbox.listFiles(conversationId);
  res.json({ files });
});

apiRouter.get('/sandbox/:conversationId/file', (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  if (!ownsConversation(req, conversationId)) {
    res.status(403).json({ error: 'Sandbox not found' });
    return;
  }
  const filePath = String(req.query.path || '');
  if (!filePath) {
    res.status(400).json({ error: 'Missing path query parameter' });
    return;
  }
  const content = serverSandbox.readFile(conversationId, filePath);
  if (content === null) {
    res.status(404).json({ error: 'File not found in sandbox' });
    return;
  }
  res.json({ path: filePath, content, size: Buffer.byteLength(content, 'utf-8') });
});

apiRouter.get('/sandbox/:conversationId/download', (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  if (!ownsConversation(req, conversationId)) {
    res.status(403).send('Sandbox not found');
    return;
  }
  const filePath = String(req.query.path || '');
  if (!filePath) {
    res.status(400).send('Missing path parameter');
    return;
  }
  const content = serverSandbox.readFile(conversationId, filePath);
  if (content === null) {
    res.status(404).send('File not found');
    return;
  }
  const filename = (filePath.split('/').pop() || 'download.txt').replace(/[^A-Za-z0-9._-]/g, '_');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(content);
});

apiRouter.post('/sandbox/:conversationId/execute', async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  if (!claimConversation(req, conversationId)) {
    res.status(403).json({ error: 'Sandbox not found' });
    return;
  }
  const { language, code, stdin } = (req.body ?? {}) as Partial<SandboxExecutionRequest>;
  // An async handler with no catch rejected outside Express 4's error path, so
  // the request hung instead of answering.
  if (typeof language !== 'string' || typeof code !== 'string' || !code) {
    res.status(400).json({ error: 'language and code are required' });
    return;
  }
  try {
    const result = await serverSandbox.execute({
      sessionId: conversationId,
      language: language as SandboxExecutionRequest['language'],
      code,
      stdin,
    });
    res.json({ result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// ─── Credentials (Per-User / Tenant) ──────────────────────────────────

apiRouter.post('/credentials', (req: Request, res: Response) => {
  const { providerId, apiKey } = req.body as { providerId?: unknown; apiKey?: unknown };
  if (typeof providerId !== 'string' || !providerId || typeof apiKey !== 'string' || !apiKey.trim()) {
    res.status(400).json({ error: 'Missing providerId or apiKey' });
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_IDS, providerId)) {
    res.status(400).json({ error: `Unknown provider "${providerId}".` });
    return;
  }
  // A key is an opaque short string; a megabyte one was stored (and later sent
  // as a header) without ever being usable.
  if (apiKey.trim().length > 4096) {
    res.status(400).json({ error: 'API key is too long.' });
    return;
  }
  // Keys are stored under the authenticated tenant, never a caller-named one.
  // A deployment without SERVER_ENCRYPTION_SECRET refuses to store the key;
  // reporting ok:true there told the user their key was saved when it was not.
  const stored = serverCredentials.setKey(actor(req), providerId as ProviderId, apiKey.trim());
  if (!stored) {
    res.status(503).json({
      error: {
        code: 'CREDENTIAL_STORAGE_UNAVAILABLE',
        message: 'Server-side key storage is not configured (SERVER_ENCRYPTION_SECRET is unset).',
      },
    });
    return;
  }
  res.json({ ok: true });
});

apiRouter.delete('/credentials/:providerId', (req: Request, res: Response) => {
  const providerId = String(req.params.providerId ?? '');
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_IDS, providerId)) {
    res.status(400).json({ error: `Unknown provider "${providerId}".` });
    return;
  }
  serverCredentials.deleteKey(actor(req), providerId as ProviderId);
  res.json({ ok: true });
});

apiRouter.post('/keys/validate', async (req: Request, res: Response) => {
  const { providerId, apiKey } = req.body as { providerId?: unknown; apiKey?: unknown };
  if (typeof providerId !== 'string' || !providerId) {
    res.status(400).json({ valid: false, message: 'Missing providerId' });
    return;
  }
  // The cast to ProviderId used to let any string through to the validator's
  // default branch, which answered valid:true without contacting anything.
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_IDS, providerId)) {
    res.status(400).json({ valid: false, message: `Unknown provider "${providerId}"` });
    return;
  }
  if (typeof apiKey === 'string' && apiKey.trim().length > 4096) {
    res.status(400).json({ valid: false, message: 'API key is too long' });
    return;
  }
  const result = await validateProviderApiKey(
    providerId as ProviderId,
    typeof apiKey === 'string' ? apiKey : '',
  );
  res.json(result);
});

// ─── Skills (Custom & Store Installs) ─────────────────────────────────
// The skill surface has its own router: see ./skill-routes.ts.
apiRouter.use(createSkillRouter({ actor, skillVisibleTo }));
apiRouter.use(createBuiltinPluginRouter({ actor }));
// Capability Operating System: graph, Skill Doctor, dry-run plans, environment probes.
apiRouter.use(createCapabilityFabricRouter(capabilityFabricService, { actor }));

// ─── Unified Next-Gen Web Search & Fetch Proxy ────────────────────────
apiRouter.post('/web/search', async (req: Request, res: Response) => {
  try {
    const body = req.body as {
      query?: unknown;
      freshness?: unknown;
      domains?: { allow?: string[]; deny?: string[] };
      maxResults?: unknown;
      limit?: unknown;
      credentials?: Record<string, string>;
    } | undefined;
    const query = typeof body?.query === 'string' ? body.query.trim() : '';
    if (!query) {
      res.status(400).json({ error: 'Search query is required' });
      return;
    }
    const freshness =
      body?.freshness === 'day' ||
      body?.freshness === 'week' ||
      body?.freshness === 'month' ||
      body?.freshness === 'year'
        ? body.freshness
        : undefined;
    const rawLimit = body?.maxResults ?? body?.limit;
    const maxResults =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(20, Math.max(1, Math.floor(rawLimit)))
        : undefined;

    // `req` emits 'close' when its parsed body is consumed, which is
    // immediately for a POST — that aborted the search before it ran. Only a
    // response that closes without finishing means the client went away.
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    // One argument: user id, credentials and the abort signal all belong to
    // the request. Passing them as a second argument was silently ignored, so
    // a user's own search keys never reached the resolver and a client
    // disconnect never aborted the upstream calls.
    const result = await executeServerFederatedSearch({
      query,
      ...(freshness ? { freshness } : {}),
      ...(body?.domains ? { domains: body.domains } : {}),
      ...(maxResults !== undefined ? { maxResults } : {}),
      userId: actor(req),
      ...(body?.credentials ? { credentials: body.credentials } : {}),
      signal: ac.signal,
    });
    res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

apiRouter.post('/web/fetch', async (req: Request, res: Response) => {
  try {
    // The proxy spends server bandwidth and outbound reputation per tenant.
    if (!consumeUserFetchQuota(actor(req))) {
      res.status(429).json({ error: 'Too many page fetches. Try again in a minute.' });
      return;
    }
    const body = req.body as { url?: unknown; maxBytes?: unknown } | undefined;
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!url) {
      res.status(400).json({ error: 'url is required' });
      return;
    }
    const safety = checkUrlSafety(url);
    if (!safety.ok) {
      res.status(403).json({ error: safety.reason || 'URL blocked by safety policy' });
      return;
    }
    const maxBytes =
      typeof body?.maxBytes === 'number' && Number.isFinite(body.maxBytes)
        ? Math.min(4 * 1024 * 1024, Math.max(1024, Math.floor(body.maxBytes)))
        : undefined;

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    const outcome = await executeServerFetchPage({
      url: normalizeUrl(url) ?? url,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      signal: ac.signal,
    });
    res.json(outcome);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// ─── Global Memory & Learning Capability ────────────────────────────
apiRouter.get('/memory/capability', (req: Request, res: Response) => {
  const userId = actor(req);
  res.json(getServerMemoryCapability(userId));
});

apiRouter.put('/memory/capability', (req: Request, res: Response) => {
  const body = req.body as { enabled?: unknown } | undefined;
  if (typeof body?.enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be a boolean' });
    return;
  }
  res.json(setServerMemoryLearningEnabled(actor(req), body.enabled));
});

// ─── Personalized Trending News & User Interests ─────────────────────
apiRouter.get('/news/preferences', (req: Request, res: Response) => {
  const userId = actor(req);
  res.json(durableStore.getNewsPreferences(userId));
});

apiRouter.put('/news/preferences', (req: Request, res: Response) => {
  const userId = actor(req);
  const body = req.body as { topics?: unknown; customInterests?: unknown } | undefined;
  // Preferences are a short list of labels, not a place to park a 10 MB body.
  const topics = Array.isArray(body?.topics)
    ? body.topics.slice(0, 12).map((x) => String(x).slice(0, 80))
    : undefined;
  const customInterests = Array.isArray(body?.customInterests)
    ? body.customInterests.slice(0, 50).map((x) => String(x).slice(0, 120))
    : undefined;
  const saved = durableStore.putNewsPreferences(userId, { topics, customInterests });
  res.json(saved);
});

apiRouter.get('/news/trending', async (req: Request, res: Response) => {
  try {
    const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
    // Authorization here is the tenant's session JWT, not a provider key.
    // Forwarding it to a third-party news API leaked the user's token.
    const clientApiKey = (
      (req.headers['x-api-key'] as string | undefined) ||
      (req.headers['x-goog-api-key'] as string | undefined)
    )?.trim();

    const provider = (req.query.provider as string | undefined) || (req.headers['x-provider'] as string | undefined);
    const model = (req.query.model as string | undefined) || (req.headers['x-model'] as string | undefined);
    const rawTopics = typeof req.query.topics === 'string' ? req.query.topics : '';
    const topics = rawTopics
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    const userId = actor(req);

    const memoryEnabled = isServerMemoryLearningEnabled(userId)
      && req.query.memoryEnabled !== 'false'
      && req.headers['x-memory-enabled'] !== 'false';
    const data = await fetchTrendingNews({
      forceRefresh,
      clientApiKey,
      provider,
      model,
      userId,
      memoryEnabled,
      ...(topics.length > 0 ? { topics } : {}),
    });

    // Per-user data: private, short-lived, and usable while a refresh runs.
    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
    res.json(data);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});



