/**
 * Job durability: the guarantees, exercised against a real SQLite store.
 *
 * Each test states an outcome a user would notice if it broke. Mocks are allowed
 * only for the *work* (the driver); persistence, steps, waits and recovery are
 * the real implementation on a real database file.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ExecutionStore } from '../execution/store';
import { BackgroundJobRunner, type JobTurnDriver } from '../jobs/runner';
import { buildBackgroundJob } from '../jobs/create';
import { BackgroundJobStore } from '../jobs/store';
import {
  JobCancelled,
  JobWaitSignal,
  type BackgroundJob,
  type CreateBackgroundJobInput,
} from '../jobs/types';

let dir: string;
let execution: ExecutionStore;
let jobs: BackgroundJobStore;
let runner: BackgroundJobRunner;
let seq = 0;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-jobs-'));
  execution = new ExecutionStore(path.join(dir, 'kernel.db'));
  const handle = execution.durableHandle();
  jobs = new BackgroundJobStore({ db: handle.db, tx: handle.tx });
  runner = new BackgroundJobRunner({ jobs, leaseMs: 30_000 });
});

afterEach(() => {
  try {
    execution.close();
  } catch {
    // already closed
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeJob(patch: Partial<CreateBackgroundJobInput> = {}): BackgroundJob {
  seq += 1;
  return buildBackgroundJob({
    userId: 'user_a',
    conversationId: 'conv_1',
    title: `Job ${seq}`,
    objective: 'Do the thing and report back.',
    idempotencyKey: `idem-${seq}`,
    routing: { mode: 'manual' },
    ...patch,
  });
}

/** A fresh store over the same database: what a restarted process would build. */
function reopened(): BackgroundJobStore {
  const handle = execution.durableHandle();
  return new BackgroundJobStore({ db: handle.db, tx: handle.tx });
}

async function runNext(driver: JobTurnDriver, fence = 1) {
  const claimed = jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 5 });
  expect(claimed).not.toBeNull();
  const job = claimed as BackgroundJob;
  const result = await runner.runAttempt(job, {
    driver,
    workerId: 'worker-1',
    fence,
    signal: new AbortController().signal,
    emit: (type, payload) => jobs.appendEvent(job.id, type, payload),
  });
  return { job, result };
}

const modelStep = (onExecute: () => string) => ({
  stableKey: 'model:turn:1',
  name: 'turn 1',
  decode: (step: { result: string | null }) => step.result ?? '',
  encode: (value: string) => ({ result: value }),
  execute: async () => onExecute(),
});

describe('creation', () => {
  it('is idempotent per user, so a double submit runs once', () => {
    const job = makeJob();
    const first = jobs.createJob(job);
    const second = jobs.createJob({ ...job, id: 'a-different-row' });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.id).toBe(job.id);
    expect(second.job.idempotencyKey).toBe(job.idempotencyKey);
  });

  it('is owner-scoped: another user cannot read the job at all', () => {
    const job = makeJob();
    jobs.createJob(job);
    expect(jobs.getJob(job.id, 'user_a')?.id).toBe(job.id);
    expect(jobs.getJob(job.id, 'user_b')).toBeNull();
  });

  it('does not overwrite a finished job', () => {
    const job = makeJob();
    jobs.createJob(job);
    jobs.updateJob(job.id, { status: 'completed' });
    expect(jobs.updateJob(job.id, { status: 'running' }, { expectStatus: ['queued'] })).toBeNull();
  });
});

describe('a completed model call is never generated twice', () => {
  it('replays the committed step on a later attempt', async () => {
    const job = makeJob();
    jobs.createJob(job);

    const calls = { count: 0 };
    let attempt = 0;
    const driver: JobTurnDriver = async (ctx) => {
      attempt += 1;
      await ctx.recorder.model(
        modelStep(() => {
          calls.count += 1;
          return `generated-${calls.count}`;
        }),
      );
      if (attempt === 1) throw new Error('provider connection reset');
      return { done: true, text: 'generated-1' };
    };

    const first = await runNext(driver);
    expect(calls.count).toBe(1);
    expect(first.result.status).not.toBe('completed');
    expect(['failed', 'needs_attention']).toContain(jobs.getJob(job.id, 'user_a')?.status);

    // A retry is a new attempt, not a new objective.
    expect(jobs.updateJob(job.id, { status: 'retrying' }, { expectStatus: ['failed', 'needs_attention'] })).not.toBeNull();

    const second = await runNext(driver);
    expect(calls.count).toBe(1); // replayed from the committed step
    expect(second.result.status).toBe('completed');
    expect(jobs.getJob(job.id, 'user_a')?.status).toBe('completed');
    expect(jobs.listAttempts(job.id)).toHaveLength(2);
  });
});

describe('non-idempotent work', () => {
  it('refuses to repeat a tool that may already have run', async () => {
    const job = makeJob();
    jobs.createJob(job);

    let toolRuns = 0;

    // Dies between starting the tool and recording its result.
    const crashing: JobTurnDriver = async (ctx) => {
      jobs.beginStep({
        jobId: job.id,
        attemptId: ctx.attempt.id,
        stableKey: 'tool:write',
        kind: 'tool',
        name: 'write_file',
        idempotencyKey: 'idem-write-1',
      });
      throw new Error('the process died mid-write');
    };
    await runNext(crashing);
    expect(jobs.updateJob(job.id, { status: 'retrying' }, { expectStatus: ['failed', 'needs_attention'] })).not.toBeNull();

    const retrying: JobTurnDriver = async (ctx) => {
      await ctx.recorder.tool({
        stableKey: 'tool:write',
        name: 'write_file',
        idempotencyKey: 'idem-write-1',
        decode: (step) => step.result ?? '',
        encode: (value) => ({ result: value }),
        execute: async () => {
          toolRuns += 1;
          return 'written';
        },
      });
      return { done: true, text: 'ok' };
    };

    const { result } = await runNext(retrying);
    expect(toolRuns).toBe(0);
    expect(['needs_attention', 'failed']).toContain(result.status);

    const step = jobs.listAttempts(job.id).flatMap((row) => jobs.listSteps(row.id))[0];
    expect(step.outcomeUnknown).toBe(true);
  });

  it('repeats a tool only when the registry says it is safe to', async () => {
    const job = makeJob();
    jobs.createJob(job);
    let runs = 0;
    const driver: JobTurnDriver = async (ctx) => {
      await ctx.recorder.tool({
        stableKey: 'tool:read',
        name: 'read_file',
        retryPolicy: 'retry',
        decode: (step) => step.result ?? '',
        encode: (value) => ({ result: value }),
        execute: async () => {
          runs += 1;
          return 'contents';
        },
      });
      throw new Error('network blip after the read');
    };
    await runNext(driver);
    jobs.updateJob(job.id, { status: 'retrying' }, { expectStatus: ['failed', 'needs_attention'] });
    // The step committed before the blip, so it replays instead of re-reading.
    await runNext(driver);
    expect(runs).toBe(1);
  });
});

describe('durable waits', () => {
  it('parks without a worker, survives a restart, and resumes at the same step', async () => {
    const job = makeJob();
    jobs.createJob(job);

    const calls = { count: 0 };
    const parking: JobTurnDriver = async (ctx) => {
      await ctx.recorder.model(
        modelStep(() => {
          calls.count += 1;
          return 'the plan';
        }),
      );
      const wait = jobs.createWait({
        jobId: job.id,
        attemptId: ctx.attempt.id,
        kind: 'approval',
        toolName: 'shell',
        toolCallId: 'call_1',
        operation: 'run',
        target: 'npm test',
        reason: 'Runs a shell command in the workspace.',
        providerId: null,
        expiresAt: null,
      });
      throw new JobWaitSignal(wait, 'waiting_approval');
    };

    const parked = await runNext(parking);
    expect(parked.result.status).toBe('waiting');
    expect(jobs.getJob(job.id, 'user_a')?.status).toBe('waiting_approval');
    // The whole point: a waiting job consumes no worker capacity.
    expect(jobs.countActiveForUser('user_a')).toBe(0);

    // "Process restarted": a new store over the same database still sees it.
    const restarted = reopened();
    const open = restarted.openWaitForJob(job.id);
    expect(open?.kind).toBe('approval');
    expect(open?.toolName).toBe('shell');

    expect(restarted.resolveWait(open!.id, 'approved', 'user_a')).not.toBeNull();
    expect(
      restarted.updateJob(job.id, { status: 'retrying', attention: null }, { expectStatus: ['waiting_approval'] }),
    ).not.toBeNull();

    const resuming: JobTurnDriver = async (ctx) => {
      await ctx.recorder.model(
        modelStep(() => {
          calls.count += 1;
          return 'the plan';
        }),
      );
      return { done: true, text: 'finished' };
    };

    const { result } = await runNext(resuming);
    expect(calls.count).toBe(1); // the paid generation was replayed, not repeated
    expect(result.status).toBe('completed');
  });
});

describe('pause and cancel', () => {
  it('records a pause as a pause, not as the error that aborted the turn', async () => {
    const job = makeJob();
    jobs.createJob(job);

    const pausing: JobTurnDriver = async (ctx) => {
      jobs.updateJob(job.id, { status: 'paused' });
      throw new Error('aborted because the user paused');
    };

    const { result } = await runNext(pausing);
    expect(result.status).toBe('paused');
    const fresh = jobs.getJob(job.id, 'user_a');
    expect(fresh?.status).toBe('paused');
    expect(fresh?.errorCode).toBeNull();
  });

  it('cancels without marking the job failed', async () => {
    const job = makeJob();
    jobs.createJob(job);
    const { result } = await runNext(async () => {
      throw new JobCancelled('The user cancelled this job.');
    });
    expect(result.status).toBe('cancelled');
    expect(jobs.getJob(job.id, 'user_a')?.status).toBe('cancelled');
  });
});

describe('fencing', () => {
  it('rejects a write from a worker that no longer holds the attempt', async () => {
    const job = makeJob();
    jobs.createJob(job);
    jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 5 });
    const attempt = jobs.createAttempt({
      jobId: job.id,
      workerId: 'stale-worker',
      fence: 7,
      leaseExpiresAt: Date.now() + 1_000,
    });

    expect(jobs.updateAttempt(attempt.id, { status: 'completed' }, { fence: 8 })).toBe(false);
    expect(jobs.heartbeatAttempt(attempt.id, 8, Date.now() + 60_000)).toBe(false);
    expect(jobs.updateAttempt(attempt.id, { status: 'completed' }, { fence: 7 })).toBe(true);
  });

  it('reclaims an attempt whose lease expired and counts the recovery', async () => {
    const job = makeJob();
    jobs.createJob(job);
    jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 5 });
    const attempt = jobs.createAttempt({
      jobId: job.id,
      workerId: 'dead-worker',
      fence: 1,
      leaseExpiresAt: Date.now() - 1_000,
    });

    const reclaimed = jobs.reclaimExpiredAttempts(Date.now());
    expect(reclaimed.map((entry) => entry.attemptId)).toContain(attempt.id);
    expect(jobs.getJob(job.id, 'user_a')?.status).toBe('retrying');
    expect(jobs.getAttempt(attempt.id)?.leaseExpiresAt).toBeNull();
  });

  it('does not reclaim an attempt that is still heartbeating', () => {
    const job = makeJob();
    jobs.createJob(job);
    jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 5 });
    jobs.createAttempt({
      jobId: job.id,
      workerId: 'live-worker',
      fence: 1,
      leaseExpiresAt: Date.now() + 60_000,
    });
    expect(jobs.reclaimExpiredAttempts(Date.now())).toHaveLength(0);
  });
});

describe('events', () => {
  it('numbers events monotonically so a reconnect resumes exactly', async () => {
    const job = makeJob();
    jobs.createJob(job);
    await runNext(async (ctx) => {
      ctx.emit({ phase: 'working' });
      await ctx.recorder.model(modelStep(() => 'ok'));
      return { done: true, text: 'ok' };
    });

    const all = jobs.listEvents(job.id, 0, 100);
    expect(all.length).toBeGreaterThan(0);
    expect(all.map((event) => event.seq)).toEqual(all.map((_, index) => index + 1));
    const tail = jobs.listEvents(job.id, 1, 100);
    expect(tail.every((event) => event.seq > 1)).toBe(true);
    expect(jobs.latestEventSeq(job.id)).toBe(all.length);
  });
});

describe('fairness', () => {
  it('keeps one user within their active-job cap while another still runs', () => {
    const a = makeJob({ userId: 'user_a', idempotencyKey: 'a-1' });
    const b = makeJob({ userId: 'user_a', idempotencyKey: 'a-2' });
    const c = makeJob({ userId: 'user_b', idempotencyKey: 'b-1' });
    for (const job of [a, b, c]) jobs.createJob(job);

    const first = jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 1 });
    expect(first?.userId).toBe('user_a');
    const second = jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 1 });
    // user_a is at the cap, so the next claim is the other user's job.
    expect(second?.userId).toBe('user_b');
    expect(jobs.claimNextJob({ now: Date.now(), maxActivePerUser: 1 })).toBeNull();
  });
});
