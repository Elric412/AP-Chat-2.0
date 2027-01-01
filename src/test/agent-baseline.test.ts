/**
 * Agent Mode baseline, enforced in CI.
 *
 * The benchmark script prints the numbers; this test is the guard that stops
 * them regressing. Everything here is deterministic and offline: the model is
 * scripted, while the loop, plan validation and tool executors are real.
 */

import { describe, expect, it } from 'vitest';
import { runBaseline } from '../bench/agent-baseline/harness';

describe('Agent mode baseline', () => {
  it('finishes every scripted task with a consistent plan', async () => {
    const { tasks } = await runBaseline();

    expect(tasks.count).toBe(20);
    expect(tasks.finished).toBe(tasks.count);
    expect(tasks.planConsistent).toBe(tasks.count);
    // The reference run: plan, three calls, progress updates, closing plan.
    // A regression in turn efficiency has to show up here as a bigger number.
    expect(tasks.medianTurns).toBeLessThanOrEqual(12);
  }, 120_000);

  it('never leaves a tool error the model cannot act on', async () => {
    const { tasks, matrix } = await runBaseline();

    expect(tasks.unattributed).toBe(0);
    expect(matrix.cases).toBe(matrix.tools * matrix.modes.length);
    expect(matrix.unactionable).toBe(0);
  }, 120_000);

  it('recovers in every task that injects a failure', async () => {
    const { tasks } = await runBaseline();
    const failing = tasks.perTask.filter((task) => task.toolErrors > 0);

    expect(failing.length).toBeGreaterThan(0);
    for (const task of failing) {
      expect(task.recovered, `${task.id} did not recover from its injected failure`).toBe(task.toolErrors);
      expect(task.finished, `${task.id} ended after a recoverable failure`).toBe(true);
    }
  }, 120_000);
});
