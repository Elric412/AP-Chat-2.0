/**
 * Regressions for defects found in a bug sweep.
 *
 * Each test pins the behaviour that was wrong, not an implementation detail:
 * a URL with a port staying usable, a loopback address staying blocked, an edit
 * reporting the lines it changed, a duration formatting correctly, a projection
 * keeping streamed text, a keyless model staying selected, and a retention
 * sweep that does not re-prune the same job forever.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkUrlSafety, embeddedIpv4, normalizeUrl, extractUserUrls } from '../web/url-policy';
import { isBlockedAddress } from '../server/web/safe-fetch';
import { applyFileEdits, describeEdits, parseEditList } from '../tools/file-ops';
import { formatDuration } from '../lib/execution-events';
import { deriveMessages } from '../session/projections';
import { resolveModelSelection } from '../lib/model-availability';
import { MODEL_REGISTRY } from '../constants/model-registry';
import { ExecutionStore } from '../execution/store';
import { BackgroundJobStore } from '../jobs/store';
import { buildBackgroundJob } from '../jobs/create';
import type { BackgroundJob } from '../jobs/types';

describe('URL policy', () => {
  it('keeps a bare host that carries a port', () => {
    expect(normalizeUrl('example.com:8080/path')).toBe('https://example.com:8080/path');
    expect(normalizeUrl('www.example.com:8443/a?b=1#c')).toBe('https://www.example.com:8443/a?b=1');
    expect(extractUserUrls('see www.example.com:8080/a for details')).toEqual([
      'https://www.example.com:8080/a',
    ]);
  });

  it('still refuses non-http schemes', () => {
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('data:text/html,<b>x</b>')).toBeNull();
    expect(checkUrlSafety('ftp://example.com/x').ok).toBe(false);
  });

  it('blocks IPv4-mapped IPv6 loopback in the canonical hex form', () => {
    expect(embeddedIpv4('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(isBlockedAddress('::ffff:7f00:1')).toBe(true);
    expect(isBlockedAddress('0:0:0:0:0:ffff:7f00:1')).toBe(true);
    expect(checkUrlSafety('http://[::ffff:7f00:1]/').ok).toBe(false);
    expect(checkUrlSafety('http://[::ffff:127.0.0.1]/').ok).toBe(false);
    // A public IPv4-mapped address (8.8.8.8) is still allowed.
    expect(embeddedIpv4('::ffff:808:808')).toBe('8.8.8.8');
    expect(isBlockedAddress('::ffff:808:808')).toBe(false);
  });
});

describe('file edits', () => {
  it('reports the line a same-length replacement changed', () => {
    const parsed = parseEditList([{ target: 'const a = 1;', replacement: 'const a = 2;' }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = applyFileEdits('first\nconst a = 1;\nlast', parsed.edits);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied[0]?.line).toBe(2);
    expect(result.applied[0]?.removedLines).toBe(1);
    expect(result.applied[0]?.addedLines).toBe(1);
    expect(describeEdits(result.applied)).toBe('Replaced 1 line with 1 at line 2.');
  });
});

describe('execution events', () => {
  it('carries a rounded minute instead of printing 1m 60s', () => {
    expect(formatDuration(119_999)).toBe('2m 0s');
    expect(formatDuration(65_000)).toBe('1m 5s');
    expect(formatDuration(2400)).toBe('2.4s');
  });
});

describe('session projection', () => {
  it('keeps streamed assistant text when a tool result arrives while it is open', () => {
    const messages = deriveMessages([
      { type: 'user/message', text: 'go' },
      { type: 'assistant/delta', text: 'Working on it.' },
      { type: 'tool/result', callId: 'c1', toolName: 't', output: 'ok' },
    ] as never);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool']);
    expect(messages[1]?.text).toBe('Working on it.');
  });
});

describe('model selection', () => {
  it('keeps a keyless provider selected when other providers have keys', () => {
    const ollama = MODEL_REGISTRY.find((model) => model.providerId === 'ollama');
    if (!ollama) throw new Error('registry has no Ollama model');
    expect(resolveModelSelection(MODEL_REGISTRY, new Set(['openai']), ollama.id)).toBe(ollama.id);
  });

  it('still moves an unreachable keyed selection onto a keyed provider', () => {
    const google = MODEL_REGISTRY.find((model) => model.providerId === 'google');
    if (!google) throw new Error('registry has no Google model');
    const resolved = resolveModelSelection(MODEL_REGISTRY, new Set(['openai']), google.id);
    expect(MODEL_REGISTRY.find((model) => model.id === resolved)?.providerId).toBe('openai');
  });
});

describe('job retention', () => {
  let dir: string;
  let execution: ExecutionStore;
  let jobs: BackgroundJobStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-prune-'));
    execution = new ExecutionStore(path.join(dir, 'kernel.db'));
    const handle = execution.durableHandle();
    jobs = new BackgroundJobStore({ db: handle.db, tx: handle.tx });
  });

  afterEach(() => {
    try {
      execution.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prunes an expired job once and clears its deadline', () => {
    const now = Date.now();
    const job: BackgroundJob = {
      ...buildBackgroundJob({
        userId: 'user_a',
        conversationId: 'conv_1',
        title: 'Expired job',
        objective: 'Finish the work.',
        idempotencyKey: 'expired-1',
      }),
      retainUntil: now - 1_000,
    };
    jobs.createJob(job);
    jobs.appendEvent(job.id, 'job_created', {});
    jobs.createWait({
      jobId: job.id,
      attemptId: 'attempt_1',
      kind: 'approval',
      toolName: null,
      toolCallId: null,
      operation: null,
      target: null,
      reason: 'approve',
      providerId: null,
      expiresAt: null,
    });

    expect(jobs.pruneExpired(now)).toBe(1);
    expect(jobs.getJobById(job.id)?.retainUntil).toBeNull();
    expect(jobs.listEvents(job.id)).toEqual([]);
    expect(jobs.listWaits(job.id)).toEqual([]);
    // The second sweep must not report the same job again.
    expect(jobs.pruneExpired(now)).toBe(0);
  });
});
