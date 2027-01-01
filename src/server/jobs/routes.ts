/**
 * Background jobs API.
 *
 * Every route is owner-scoped: the tenant comes from `req.user` (set once by the
 * authenticated API router), never from the body or a query parameter, and a job
 * belonging to someone else is answered as if it did not exist.
 *
 * Two things worth knowing about the shapes here:
 * - `POST /jobs` is idempotent on `(userId, idempotencyKey)`. A double submit or a
 *   network retry returns the same job with `created: false`, never a second run.
 * - `GET /jobs/:id/events` is a sequenced stream. Reconnecting with `?since=` only
 *   reads; it never dispatches or resumes execution. Only the explicit action
 *   routes change state, which is what makes an SSE reconnect harmless.
 */

import { Router, type Request, type Response } from 'express';
import { getBackgroundJobRuntime } from './runtime';
import { buildBackgroundJob, validateCreateJobInput } from '../../jobs/create';
import {
  JOB_TRANSITIONS,
  canTransitionJob,
  isTerminalJobStatus,
  type BackgroundJob,
  type JobEvent,
  type JobStatus,
} from '../../jobs/types';
import { serverCapabilities } from '../runtime/capabilities';
import { isServerMemoryLearningEnabled } from '../memory-capability';
import { serverCredentials } from '../security/credentials';
import { resolveResumeCursor } from '../api/sse-resume';
import { PROVIDER_IDS, type ProviderId } from '../../types/models';

export const jobsRouter = Router();

import { ensureExecutionReady } from '../execution/runtime';
jobsRouter.use((req, res, next) => {
  if (!req.path.startsWith('/jobs')) return next();
  // Read-only job inspection stays available during recovery; mutations that
  // depend on durable state are gated.
  if (req.method === 'GET') return next();
  if (!ensureExecutionReady(res)) return;
  next();
});

const actor = (req: Request): string => req.user?.id ?? 'unauthenticated';

function fail(res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>): void {
  res.status(status).json({ error: { code, message }, ...(extra ?? {}) });
}

/** One SSE frame for a job event. `id:` is what makes Last-Event-ID resume work. */
function jobFrame(event: JobEvent): string {
  return `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_IDS, value);
}

/** The whole job, in the shape the detail view needs — not a raw event dump. */
function jobDetail(job: BackgroundJob) {
  const runtime = getBackgroundJobRuntime();
  const attempts = runtime.jobs.listAttempts(job.id).map((attempt) => ({
    ...attempt,
    steps: runtime.jobs.listSteps(attempt.id),
  }));
  const events = runtime.jobs.listEvents(job.id, 0, 300);
  return {
    job,
    attempts,
    waits: runtime.jobs.listWaits(job.id),
    events,
    latestSeq: events.length > 0 ? events[events.length - 1].seq : 0,
    /** Legal next states, so the UI never offers a control the server refuses. */
    nextStatuses: JOB_TRANSITIONS[job.status] ?? [],
  };
}

function requireJob(req: Request, res: Response): BackgroundJob | null {
  const job = getBackgroundJobRuntime().jobs.getJob(String(req.params.id), actor(req));
  if (!job) {
    fail(res, 404, 'JOB_NOT_FOUND', 'No such job.');
    return null;
  }
  return job;
}

function emit(jobId: string, type: Parameters<ReturnType<typeof getBackgroundJobRuntime>['jobs']['appendEvent']>[1], payload: Record<string, unknown>) {
  try {
    getBackgroundJobRuntime().jobs.appendEvent(jobId, type, payload);
  } catch (error) {
    console.warn('[Jobs] event not recorded:', error);
  }
}

// ── Create ────────────────────────────────────────────────────────────────

jobsRouter.post('/jobs', (req: Request, res: Response) => {
  // Durability is a property of the deployment, not of the request. A stateless
  // surface refuses rather than promising work that will not continue.
  if (!serverCapabilities.durableRuns) {
    fail(
      res,
      409,
      'BACKGROUND_JOBS_UNAVAILABLE',
      'This deployment has no persistent execution host, so a background job would not survive the tab closing. Run the ap-chat server (npm run dev / npm start) to use background jobs.',
    );
    return;
  }

  const validation = validateCreateJobInput(req.body, {
    userId: actor(req),
    executionSurface: 'persistent_host',
  });
  if (!validation.ok || !validation.value) {
    fail(res, 400, 'INVALID_JOB', validation.problems.join('; '), { problems: validation.problems });
    return;
  }

  if (!isServerMemoryLearningEnabled(actor(req))) {
    validation.value.config = {
      ...validation.value.config,
      memoryEnabled: false,
      memoryPolicySnapshot: undefined,
      memoryPreferences: undefined,
    };
  }
  const runtime = getBackgroundJobRuntime();
  const job = buildBackgroundJob(validation.value);
  const { job: stored, created } = runtime.jobs.createJob(job);
  if (created) {
    emit(stored.id, 'job_created', {
      title: stored.title,
      source: stored.source,
      routingMode: stored.routing.mode,
    });
    emit(stored.id, 'status_changed', { to: stored.status });
  }
  res.status(created ? 201 : 200).json({ job: stored, created });
});

// ── Read ──────────────────────────────────────────────────────────────────

jobsRouter.get('/jobs', (req: Request, res: Response) => {
  const runtime = getBackgroundJobRuntime();
  const statuses = String(req.query.status ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value): value is JobStatus => value.length > 0 && value in JOB_TRANSITIONS);
  const before = req.query.before === undefined ? null : Number(req.query.before);
  const limit = req.query.limit === undefined ? 40 : Number(req.query.limit);

  const jobs = runtime.jobs.listJobs({
    userId: actor(req),
    statuses: statuses.length > 0 ? statuses : undefined,
    includeArchived: req.query.includeArchived === '1' || req.query.includeArchived === 'true',
    limit: Number.isFinite(limit) ? limit : 40,
    before: before !== null && Number.isFinite(before) ? before : null,
  });

  res.json({
    jobs,
    durable: serverCapabilities.durableRuns,
    activeCount: runtime.jobs.countActiveForUser(actor(req)),
    claimable: runtime.jobs.countClaimable(),
  });
});

jobsRouter.get('/jobs/:id', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  res.json(jobDetail(job));
});

/**
 * Sequenced event stream with reconnect.
 *
 * Read-only by design. A reconnect that arrives while a job is `waiting_approval`
 * streams the wait and stops; it never resumes the job.
 */
jobsRouter.get('/jobs/:id/events', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;

  const cursor = resolveResumeCursor(req.query.since, req.get('last-event-id'));
  if (cursor.invalidQuery) {
    fail(res, 400, 'INVALID_CURSOR', '`since` must be a non-negative integer.');
    return;
  }

  const runtime = getBackgroundJobRuntime();
  let lastSent = cursor.since;
  let closed = false;

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const flush = (): void => {
    if (closed) return;
    const events = runtime.jobs.listEvents(job.id, lastSent, 200);
    for (const event of events) {
      res.write(jobFrame(event));
      lastSent = event.seq;
    }
  };

  flush();
  // Stop once the job is finished and the backlog is drained; a terminal job has
  // nothing further to say and holding the connection open wastes a socket.
  const current = runtime.jobs.getJob(job.id, actor(req));
  if (current && isTerminalJobStatus(current.status) && runtime.jobs.latestEventSeq(job.id) <= lastSent) {
    res.write('event: done\ndata: {}\n\n');
    res.end();
    return;
  }

  const timer = setInterval(() => {
    try {
      flush();
      const fresh = runtime.jobs.getJob(job.id, actor(req));
      if (!fresh) {
        res.end();
        return;
      }
      if (isTerminalJobStatus(fresh.status) && runtime.jobs.latestEventSeq(job.id) <= lastSent) {
        res.write('event: done\ndata: {}\n\n');
        clearInterval(timer);
        res.end();
      }
    } catch (error) {
      console.warn('[Jobs] event stream failed:', error);
      clearInterval(timer);
      res.end();
    }
  }, 1_000);
  timer.unref?.();

  const cleanup = (): void => {
    closed = true;
    clearInterval(timer);
  };
  req.on('close', cleanup);
  req.on('aborted', cleanup);
});

// ── Actions ───────────────────────────────────────────────────────────────

function transition(
  req: Request,
  res: Response,
  options: {
    allowedFrom: JobStatus[];
    to: JobStatus;
    patch?: Partial<Parameters<ReturnType<typeof getBackgroundJobRuntime>['jobs']['updateJob']>[1]>;
    onApplied?: (job: BackgroundJob) => void;
  },
): BackgroundJob | null {
  const job = requireJob(req, res);
  if (!job) return null;
  if (!options.allowedFrom.includes(job.status)) {
    fail(res, 409, 'ILLEGAL_TRANSITION', `A job that is ${job.status} cannot move to ${options.to}.`);
    return null;
  }
  if (!canTransitionJob(job.status, options.to)) {
    fail(res, 409, 'ILLEGAL_TRANSITION', `A job that is ${job.status} cannot move to ${options.to}.`);
    return null;
  }
  const updated = getBackgroundJobRuntime().jobs.updateJob(
    job.id,
    { ...(options.patch ?? {}), status: options.to },
    { expectStatus: options.allowedFrom, expectVersion: job.version },
  );
  if (!updated) {
    fail(res, 409, 'STALE_JOB', 'The job changed while this request was in flight; reload and try again.');
    return null;
  }
  emit(job.id, 'status_changed', { from: job.status, to: options.to });
  options.onApplied?.(updated);
  res.json(jobDetail(updated));
  return updated;
}

jobsRouter.post('/jobs/:id/pause', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  if (isTerminalJobStatus(job.status)) {
    fail(res, 409, 'ILLEGAL_TRANSITION', 'A finished job cannot be paused.');
    return;
  }
  // Void any open request: the user is stopping, so a stale approval must not be
  // honoured after a resume.
  const runtime = getBackgroundJobRuntime();
  const open = runtime.jobs.openWaitForJob(job.id);
  if (open) runtime.jobs.resolveWait(open.id, 'cancelled', actor(req));

  transition(req, res, {
    allowedFrom: [job.status],
    to: 'paused',
    patch: { attention: null },
  });
});

jobsRouter.post('/jobs/:id/resume', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  const runtime = getBackgroundJobRuntime();
  const open = runtime.jobs.openWaitForJob(job.id);
  // Resuming a job that was waiting on input is a continuation decision.
  if (open && open.kind === 'input') runtime.jobs.resolveWait(open.id, 'provided', actor(req));
  if (open && open.kind === 'approval') {
    fail(res, 409, 'APPROVAL_PENDING', 'Approve or deny the pending action instead of resuming past it.');
    return;
  }
  transition(req, res, {
    allowedFrom: ['paused', 'waiting_input'],
    to: 'retrying',
    patch: { attention: null, errorCode: null, errorMessage: null },
  });
});

jobsRouter.post('/jobs/:id/cancel', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  if (isTerminalJobStatus(job.status)) {
    fail(res, 409, 'ILLEGAL_TRANSITION', 'This job has already finished.');
    return;
  }
  const runtime = getBackgroundJobRuntime();
  const open = runtime.jobs.openWaitForJob(job.id);
  if (open) runtime.jobs.resolveWait(open.id, 'cancelled', actor(req));
  transition(req, res, {
    allowedFrom: [job.status],
    to: 'cancelled',
    patch: { attention: null, finishedAt: Date.now() },
  });
});

jobsRouter.post('/jobs/:id/retry', (req: Request, res: Response) => {
  transition(req, res, {
    allowedFrom: ['failed', 'needs_attention'],
    to: 'retrying',
    patch: { attention: null, errorCode: null, errorMessage: null, finishedAt: null, result: null },
  });
});

jobsRouter.post('/jobs/:id/approve', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  const runtime = getBackgroundJobRuntime();
  const approvalId = typeof req.body?.approvalId === 'string' ? req.body.approvalId : '';
  const approved = req.body?.approved === true;

  const wait = approvalId ? runtime.jobs.getWait(approvalId) : null;
  if (!wait || wait.jobId !== job.id || wait.kind !== 'approval') {
    fail(res, 404, 'APPROVAL_NOT_FOUND', 'No such approval request for this job.');
    return;
  }
  if (wait.resolvedAt !== null) {
    fail(res, 409, 'APPROVAL_ALREADY_RESOLVED', 'That approval request has already been answered.');
    return;
  }

  const resolved = runtime.jobs.resolveWait(wait.id, approved ? 'approved' : 'denied', actor(req));
  if (!resolved) {
    fail(res, 409, 'APPROVAL_ALREADY_RESOLVED', 'That approval request has already been answered.');
    return;
  }

  emit(job.id, 'approval_resolved', { requestId: wait.id, approved, toolName: wait.toolName });

  if (!approved) {
    runtime.jobs.updateJob(
      job.id,
      {
        status: 'failed',
        attention: { kind: 'approval', requestId: wait.id, reason: 'The user denied this action.', since: Date.now(), expiresAt: null },
        errorCode: 'APPROVAL_DENIED',
        errorMessage: `Denied: ${wait.toolName ?? 'tool call'} was not run.`,
        finishedAt: Date.now(),
      },
      { expectStatus: ['waiting_approval'] },
    );
    emit(job.id, 'status_changed', { to: 'failed', reason: 'approval_denied' });
    res.json(jobDetail(runtime.jobs.getJob(job.id, actor(req)) ?? job));
    return;
  }

  const updated = runtime.jobs.updateJob(
    job.id,
    { status: 'retrying', attention: null, errorCode: null, errorMessage: null },
    { expectStatus: ['waiting_approval'] },
  );
  if (!updated) {
    fail(res, 409, 'STALE_JOB', 'The job is no longer waiting for an approval.');
    return;
  }
  emit(job.id, 'status_changed', { from: 'waiting_approval', to: 'retrying' });
  res.json(jobDetail(updated));
});

jobsRouter.post('/jobs/:id/credentials', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  const runtime = getBackgroundJobRuntime();
  const wait = runtime.jobs.openWaitForJob(job.id);
  if (!wait || wait.kind !== 'credentials') {
    fail(res, 409, 'NOT_WAITING_FOR_CREDENTIALS', 'This job is not waiting for credentials.');
    return;
  }
  const providerId = isProviderId(req.body?.providerId) ? req.body.providerId : wait.providerId;
  if (!providerId) {
    fail(res, 400, 'PROVIDER_REQUIRED', 'Name the provider whose credential was restored.');
    return;
  }
  // Verify rather than trust: resuming onto a provider with no key would park the
  // job again immediately and teach the user nothing.
  if (!serverCredentials.resolveApiKey(providerId, actor(req))) {
    fail(res, 400, 'CREDENTIAL_MISSING', `No usable ${providerId} credential is stored for this account.`);
    return;
  }

  runtime.jobs.resolveWait(wait.id, 'provided', actor(req));
  const updated = runtime.jobs.updateJob(
    job.id,
    { status: 'retrying', attention: null, errorCode: null, errorMessage: null },
    { expectStatus: ['waiting_credentials'] },
  );
  if (!updated) {
    fail(res, 409, 'STALE_JOB', 'The job is no longer waiting for credentials.');
    return;
  }
  emit(job.id, 'credentials_restored', { providerId });
  emit(job.id, 'status_changed', { from: 'waiting_credentials', to: 'retrying' });
  res.json(jobDetail(updated));
});

jobsRouter.post('/jobs/:id/archive', (req: Request, res: Response) => {
  const job = requireJob(req, res);
  if (!job) return;
  if (!isTerminalJobStatus(job.status)) {
    fail(res, 409, 'JOB_NOT_FINISHED', 'Only a finished job can be archived.');
    return;
  }
  const now = Date.now();
  const updated = getBackgroundJobRuntime().jobs.updateJob(
    job.id,
    { archivedAt: now, retainUntil: now + 30 * 24 * 60 * 60 * 1000 },
    { expectStatus: [job.status], expectVersion: job.version },
  );
  if (!updated) {
    fail(res, 409, 'STALE_JOB', 'The job changed while this request was in flight.');
    return;
  }
  emit(job.id, 'archived', { archivedAt: now });
  res.json({ job: updated });
});
