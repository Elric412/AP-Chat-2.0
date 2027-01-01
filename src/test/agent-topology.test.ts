// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { MODEL_REGISTRY } from '../constants/model-registry';
import type { StreamMessage } from '../adapters/types';
import type { AgentEvent, AgentTool } from '../agent/types';
import type { ToolCall } from '../types/messages';
import { planExecution } from '../agent/topology/tiers';
import {
  clearRemoteSandboxRelay,
  routeExecution,
  setRemoteSandboxRelay,
} from '../agent/topology/relay';
import {
  pickAlternateModel,
  pickScoutModel,
  runScoutPhase,
  SCOUT_TOOL_NAMES,
} from '../agent/topology/roles';
import { isFailoverWorthy, WatchdogRing } from '../agent/topology/watchdog';

// The runner is exercised through its real loop; only the provider edge is fake.
const harness = vi.hoisted(() => ({
  requests: [] as Array<{ provider: string; model: string; messages: StreamMessage[] }>,
  failOnce: false,
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: (provider: string) => ({
    providerId: provider,
    validateKey: async () => true,
    async *stream(_key: string, request: { model: string; messages: StreamMessage[] }) {
      harness.requests.push({ provider, model: request.model, messages: request.messages });
      if (provider === 'openai' && harness.failOnce) {
        harness.failOnce = false;
        throw new Error('429 rate_limit_error: too many requests');
      }
      yield { type: 'delta_text', content: `${provider}:${request.model}` };
    },
  }),
}));

vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

afterEach(() => {
  harness.requests = [];
  harness.failOnce = false;
  clearRemoteSandboxRelay();
});

function tool(
  name: string,
  execute: (call: ToolCall) => Promise<{ output: string | Record<string, unknown>; isError: boolean }>,
): AgentTool {
  return {
    definition: {
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: {} },
      requiresApproval: false,
    },
    execute: async (call) => ({ toolCallId: call.id, ...(await execute(call)) }),
  };
}

describe('tier routing', () => {
  it('keeps local analysis on Tier 0', () => {
    const python = planExecution({ language: 'python', code: 'import math\nprint(math.pi)' }, { remoteAvailable: false });
    expect(python).toMatchObject({ tier: 'local', available: true, requiresNetwork: false, requiresCompilation: false });

    const js = planExecution({ language: 'javascript', code: 'console.log(1 + 1)' }, { remoteAvailable: false });
    expect(js.tier).toBe('local');

    const shell = planExecution({ language: 'shell', command: 'ls -la && cat a.py' }, { remoteAvailable: false });
    expect(shell.tier).toBe('local');
  });

  it('promotes network, native processes and compilation to Tier 1', () => {
    expect(planExecution({ language: 'python', code: 'import requests\nrequests.get("https://x")' }, { remoteAvailable: true }))
      .toMatchObject({ tier: 'remote', available: true, requiresNetwork: true });

    expect(planExecution({ language: 'python', code: 'import socket' }, { remoteAvailable: false }))
      .toMatchObject({ tier: 'remote', available: false });

    expect(planExecution({ language: 'javascript', code: 'fetch("/api")' }, { remoteAvailable: true }).tier).toBe('remote');
    expect(planExecution({ language: 'typescript', code: 'const x: number = 1' }, { remoteAvailable: true }))
      .toMatchObject({ tier: 'remote', requiresCompilation: true });

    for (const command of ['npm test', 'cargo build', 'curl https://example.com', 'git clone https://x/y']) {
      expect(planExecution({ language: 'shell', command }, { remoteAvailable: true }).tier, command).toBe('remote');
    }
  });

  it('executes remotely when a relay exists and refuses honestly when it does not', async () => {
    const refused = await routeExecution({ language: 'shell', command: 'npm test' });
    expect(refused.local).toBe(false);
    if (!refused.local && !('remote' in refused)) {
      expect(refused.refusal).toMatch(/tier-1 required/i);
      expect(refused.refusal).toMatch(/NOT run/i);
    } else {
      throw new Error('expected a refusal without a relay');
    }

    setRemoteSandboxRelay({
      execute: async (intent) => ({
        status: 'success',
        stdout: `remote:${intent.language}:${intent.code ?? intent.command}`,
        stderr: '',
        exitCode: 0,
        changedFiles: [],
        durationMs: 5,
      }),
    });
    const routed = await routeExecution({ language: 'typescript', code: 'const x: number = 1' });
    expect(routed.local).toBe(false);
    if (!routed.local && 'remote' in routed) {
      expect(routed.remote.stdout).toContain('remote:typescript');
      expect(routed.plan.tier).toBe('remote');
    } else {
      throw new Error('expected a remote execution');
    }

    const local = await routeExecution({ language: 'python', code: 'print(1)' });
    expect(local.local).toBe(true);
  });
});

describe('role sharding', () => {
  it('picks a cheaper tool-capable model on the same provider', () => {
    const scout = pickScoutModel({ provider: 'openai', model: 'gpt-6-astra' }, MODEL_REGISTRY);
    expect(scout).toMatchObject({ provider: 'openai' });
    expect(scout?.model).not.toBe('gpt-6-astra');
    const entry = MODEL_REGISTRY.find((model) => model.id === scout?.model);
    expect(entry?.pricing.outputPerMillionTokens ?? Infinity)
      .toBeLessThan(MODEL_REGISTRY.find((model) => model.id === 'gpt-6-astra')!.pricing.outputPerMillionTokens);

    // A model with no cheaper sibling has no scout.
    expect(pickScoutModel({ provider: 'openai', model: 'gpt-4.1-nano-2025-04-14' }, MODEL_REGISTRY)).toBeNull();
    expect(pickAlternateModel('anthropic', MODEL_REGISTRY)).toMatchObject({ provider: 'anthropic' });
  });

  it('runs the scout read-only and returns a digest', async () => {
    const read = tool('read_file', async () => ({ output: 'a.py', isError: false }));
    const write = tool('write_file', async () => ({ output: 'wrote', isError: false }));
    const writeSpy = vi.spyOn(write, 'execute');
    const controller = new AbortController();

    const report = await runScoutPhase({
      model: { provider: 'anthropic', model: 'claude-haiku-5.5' },
      parameters: DEFAULT_PARAMETERS,
      userText: 'inspect the sandbox',
      systemPrompt: 'base system prompt',
      tools: [read, write],
      signal: controller.signal,
      emit: () => undefined,
    });

    expect(SCOUT_TOOL_NAMES).not.toContain('write_file');
    expect(writeSpy).not.toHaveBeenCalled();
    expect(harness.requests[0]).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5.5' });
    expect(JSON.stringify(harness.requests[0].messages)).toContain('Scout role');
    expect(report?.digest).toBe('anthropic:claude-haiku-5.5');
  });
});

describe('watchdog ring', () => {
  it('classifies transient faults only', () => {
    expect(isFailoverWorthy(new Error('429 Too Many Requests'))).toBe(true);
    expect(isFailoverWorthy(new Error('503 Service Unavailable'))).toBe(true);
    expect(isFailoverWorthy(new Error('Provider stream timed out after 90000ms with no output'))).toBe(true);
    expect(isFailoverWorthy(new Error('401 Unauthorized: invalid api key'))).toBe(false);
    expect(isFailoverWorthy(new Error('400 invalid request'))).toBe(false);
    expect(isFailoverWorthy(new Error('Agent run aborted'))).toBe(false);
  });

  it('hands a rate-limited turn to an alternate without ending the run', async () => {
    harness.failOnce = true;
    const controller = new AbortController();
    const events: AgentEvent[] = [];

    const result = await runAgent({
      provider: 'openai',
      model: 'gpt-6-astra',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      context: { conversationId: null, signal: controller.signal, emit: (event) => events.push(event) },
      maxIterations: 2,
      nativeTools: false,
      signal: controller.signal,
      watchdog: {
        enabled: true,
        maxHandoffs: 1,
        alternates: [{ provider: 'anthropic', model: 'claude-haiku-5.5' }],
      },
    });

    expect(result.text).toBe('anthropic:claude-haiku-5.5');
    expect(result.handoffs).toHaveLength(1);
    expect(result.handoffs?.[0]).toMatchObject({
      from: { provider: 'openai', model: 'gpt-6-astra' },
      to: { provider: 'anthropic', model: 'claude-haiku-5.5' },
    });
    const handoffEvent = events.find((event) => event.type === 'watchdog_handoff');
    expect(handoffEvent).toBeDefined();
    expect(harness.requests.map((request) => request.provider)).toEqual(['openai', 'anthropic']);
  });

  it('never retries the same target twice', () => {
    const ring = new WatchdogRing({
      alternates: [
        { provider: 'anthropic', model: 'a' },
        { provider: 'google', model: 'b' },
      ],
      maxHandoffs: 2,
    });
    const first = ring.pick({ provider: 'openai', model: 'main' }, { requireNativeTools: false, sameProviderOnly: false });
    expect(first?.provider).toBe('anthropic');
    const second = ring.pick(first!, { requireNativeTools: false, sameProviderOnly: false });
    expect(second?.provider).toBe('google');
    expect(ring.pick(second!, { requireNativeTools: false, sameProviderOnly: false })).toBeNull();

    const serverRing = new WatchdogRing({
      alternates: [{ provider: 'anthropic', model: 'a' }],
    });
    expect(serverRing.pick(
      { provider: 'openai', model: 'main' },
      { requireNativeTools: false, sameProviderOnly: true },
    )).toBeNull();
  });
});
