// @vitest-environment jsdom
/**
 * Verified execution feeds continual learning — and nothing else does.
 *
 * The bridge must never turn a completed-but-unverified run into a proven
 * success, and repeated finalization must not duplicate ledger records.
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { recordExecutionExperience } from '../execution/experience';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { ExperienceLedger } from '../intelligence/learning/collector';
import type { RunExperience } from '../intelligence/types';

const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-experience-'));
  cleanup.push(dir);
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const kernel = new ExecutionKernel({
    store,
    tools: new ToolRegistry(),
    verifiers: new VerifierRegistry(),
    dataDir: dir,
  });
  return { store, kernel };
}

describe('execution experience bridge', () => {
  it('records a verified run as verified harness experience', async () => {
    const { store, kernel } = harness();
    const compiled = compileTask({
      userId: 'user_learning',
      request: {
        request: 'Write the learning report.',
        deliverables: [{ path: 'reports/learning.md', content: '# Learning\n', criterion: 'contains: Learning' }],
      },
      tools: kernel.tools.descriptors(),
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');

    const intelligence = new MemoryIntelligenceStore();
    const result = await recordExecutionExperience({
      store,
      runId: created.runId,
      intelligenceStore: intelligence,
      scope: 'user:user_learning',
    });
    expect(result.recorded).toBe(true);
    expect(result.outcome).toBe('verified');
    expect(result.verdict).toBe('VERIFIED');

    const records = await new ExperienceLedger(intelligence, 'user:user_learning').list();
    expect(records).toHaveLength(1);
    const experience = records[0] as RunExperience;
    expect(experience.provider).toBe('harness');
    expect(experience.model).toBe('execution-kernel');
    expect(experience.verificationPassed).toBe(true);
    expect(experience.outcome).toBe('verified');
    expect(experience.tools.map((tool) => tool.name)).toEqual(['fs.write']);
    expect(experience.tools.every((tool) => tool.status === 'success')).toBe(true);

    // Repeated finalization is idempotent by run key.
    await recordExecutionExperience({
      store,
      runId: created.runId,
      intelligenceStore: intelligence,
      scope: 'user:user_learning',
    });
    expect(await new ExperienceLedger(intelligence, 'user:user_learning').list()).toHaveLength(1);

    // Another tenant never sees this scope.
    expect(await new ExperienceLedger(intelligence, 'user:someone_else').list()).toHaveLength(0);
    store.close();
  });

  it('never records an unverified run as a verified success', async () => {
    const { store, kernel } = harness();
    const compiled = compileTask({
      userId: 'user_learning',
      request: {
        request: 'Write a report that will not satisfy its criterion.',
        deliverables: [{ path: 'reports/failing.md', content: '# Nothing\n', criterion: 'contains: Missing' }],
      },
      tools: kernel.tools.descriptors(),
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    await kernel.pump('worker-a');

    const intelligence = new MemoryIntelligenceStore();
    const result = await recordExecutionExperience({
      store,
      runId: created.runId,
      intelligenceStore: intelligence,
      scope: 'user:user_learning',
    });
    expect(result.recorded).toBe(true);
    expect(result.outcome).not.toBe('verified');
    const [experience] = (await new ExperienceLedger(intelligence, 'user:user_learning').list()) as RunExperience[];
    expect(experience.verificationPassed).toBe(false);
    expect(experience.outcome).toBe('failed');
    store.close();
  });

  it('ignores a run that is still in progress', async () => {
    const { store, kernel } = harness();
    const compiled = compileTask({
      userId: 'user_learning',
      request: {
        request: 'Write a pending report.',
        deliverables: [{ path: 'reports/pending.md', content: '# Pending\n' }],
      },
      tools: kernel.tools.descriptors(),
    });
    if (compiled.status !== 'compiled') throw new Error('fixture failed');
    const created = kernel.createRun(compiled);
    const intelligence = new MemoryIntelligenceStore();
    const result = await recordExecutionExperience({
      store,
      runId: created.runId,
      intelligenceStore: intelligence,
      scope: 'user:user_learning',
    });
    expect(result.recorded).toBe(false);
    expect(await new ExperienceLedger(intelligence, 'user:user_learning').list()).toHaveLength(0);
    store.close();
  });
});
