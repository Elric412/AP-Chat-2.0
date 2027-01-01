// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { chooseExecutionRoute } from '../engine/execution-route';
import { AgentPool } from '../swarm/agent-pool';
import { getToolDefinitions } from '../engine/tool-executor';

describe('execution route', () => {
  it('runs in the browser when the sandbox is on and a browser key exists', () => {
    expect(chooseExecutionRoute({
      serverAvailable: true,
      sandboxEnabled: true,
      browserKeyAvailable: true,
    })).toBe('browser');
  });

  it('falls back to the server run when the sandbox is off', () => {
    expect(chooseExecutionRoute({
      serverAvailable: true,
      sandboxEnabled: false,
      browserKeyAvailable: true,
    })).toBe('server');
  });

  it('falls back to the server run when the browser has no key for the model', () => {
    expect(chooseExecutionRoute({
      serverAvailable: true,
      sandboxEnabled: true,
      browserKeyAvailable: false,
    })).toBe('server');
  });

  it('runs in the browser when no server API is deployed', () => {
    expect(chooseExecutionRoute({
      serverAvailable: false,
      sandboxEnabled: false,
      browserKeyAvailable: false,
    })).toBe('browser');
  });

  it('runs in the browser when the server does not own a durable run scheduler', () => {
    expect(chooseExecutionRoute({
      serverAvailable: true,
      durableRunsAvailable: false,
      sandboxEnabled: false,
      browserKeyAvailable: false,
    })).toBe('browser');
  });
});

describe('tool grants are explicit', () => {
  const names = (sandboxEnabled: boolean) =>
    getToolDefinitions({ webSearchEnabled: false, sandboxEnabled }).map((d) => d.name);

  it('offers the sandbox toolset only when the sandbox gate is open', () => {
    expect(names(true)).toEqual(expect.arrayContaining(['run_code', 'run_shell', 'write_file']));
    expect(names(false)).not.toContain('run_code');
  });
});

describe('AgentPool', () => {
  it('treats a missing or invalid concurrency as a single slot', () => {
    expect(new AgentPool(Number.NaN).size).toBe(1);
    expect(new AgentPool(0).size).toBe(1);
    expect(new AgentPool(4).size).toBe(4);
  });

  it('never runs more than its size concurrently', async () => {
    const pool = new AgentPool(2);
    let active = 0;
    let peak = 0;
    const task = () => pool.submit(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    await Promise.all([task(), task(), task(), task()]);
    expect(peak).toBe(2);
  });
});
