// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { shouldSwarm } from '../swarm/routing';

describe('swarm routing', () => {
  it('routes a single question to Agent', () => {
    const decision = shouldSwarm('What is the difference between a mutex and a semaphore?');

    expect(decision.swarm).toBe(false);
    expect(decision.reason).toMatch(/one question|Agent/i);
  });

  it('routes a three-target comparison to Swarm', () => {
    const decision = shouldSwarm('Compare Bun, Deno and Node for cold starts.');

    expect(decision.swarm).toBe(true);
    expect(decision.estimatedParallelism).toBeGreaterThanOrEqual(3);
  });

  it('routes an enumerated task list to Swarm', () => {
    const decision = shouldSwarm([
      'Do these:',
      '1. Read the search port',
      '2. Rewrite the fetch ladder',
      '3. Add the conformance test',
    ].join('\n'));

    expect(decision.swarm).toBe(true);
    expect(decision.estimatedParallelism).toBe(3);
  });

  it('routes per-target work to Swarm', () => {
    expect(shouldSwarm('Add the license header for each file in src/adapters.').swarm).toBe(true);
  });

  it('routes a task naming three files to Swarm', () => {
    const decision = shouldSwarm('Audit a.ts, b.ts and c.ts for the same bug.');

    expect(decision.swarm).toBe(true);
    expect(decision.estimatedParallelism).toBe(3);
  });

  it('honours an explicit override', () => {
    const decision = shouldSwarm('Explain closures.', { force: true });

    expect(decision.swarm).toBe(true);
    expect(decision.reason).toMatch(/explicitly/);
  });
});
