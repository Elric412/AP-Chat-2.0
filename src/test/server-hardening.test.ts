// @vitest-environment jsdom
/**
 * Regression tests for the server-side high-severity fixes.
 *
 * The durable store and provider adapters are mocked so these run without a
 * database file, network access, or a real provider key.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import type { DurableRun, RunEvent } from '../server/types';

const harness = vi.hoisted(() => {
  const runs = new Map<string, Record<string, unknown>>();
  const events = new Map<string, RunEvent[]>();
  const credentials = new Map<string, Record<string, string>>();

  const store = {
    putRun: (run: Record<string, unknown>) => {
      runs.set(run.id as string, { ...run, version: ((run.version as number) ?? 1) });
    },
    getRun: (runId: string) => runs.get(runId) ?? null,
    listRuns: () => Array.from(runs.values()),
    updateRun: (runId: string, updates: Record<string, unknown>) => {
      const current = runs.get(runId);
      if (!current) return null;
      const next = { ...current, ...updates, version: ((current.version as number) ?? 1) + 1 };
      runs.set(runId, next);
      return next;
    },
    appendEvent: (event: RunEvent) => {
      const list = events.get(event.runId) ?? [];
      const sequence = list.length + 1;
      list.push({ ...event, sequence });
      events.set(event.runId, list);
      return sequence;
    },
    getEvents: (runId: string, since = 0) => (events.get(runId) ?? []).filter((e) => e.sequence > since),
    putMessage: () => undefined,
    putMessages: () => undefined,
    getConversation: () => null,
    putConversation: () => undefined,
    listArtifacts: () => [],
    listCustomSkills: () => [],
    getCustomSkill: () => null,
    putUserCredentials: (userId: string, providerId: string, encrypted: string) => {
      credentials.set(userId, { ...(credentials.get(userId) ?? {}), [providerId]: encrypted });
    },
    getUserCredentials: (userId: string) => credentials.get(userId) ?? {},
    getMemoryRecords: () => [],
    listUserCredentials: () => [],
    // The palimpsest adapters load and save through these two; without them
    // recall throws inside a fail-soft catch and the path silently degrades.
    getPalimpsestState: () => undefined,
    peekPalimpsestState: () => undefined,
    putPalimpsestState: () => undefined,
    getContractSnapshot: () => null,
    putMemoryRecord: () => undefined,
    deleteMemoryRecord: () => undefined,
    getIntelligenceRecord: () => null,
    putIntelligenceRecord: () => undefined,
    removeIntelligenceRecord: () => undefined,
  };

  const state = {
    keySeen: null as string | null,
    stream: null as null | ((signal: AbortSignal | undefined, key: string) => AsyncGenerator<unknown>),
  };

  const adapter = {
    stream: (key: string, request: { signal?: AbortSignal }) => {
      state.keySeen = key;
      if (!state.stream) throw new Error('test stream not configured');
      return state.stream(request.signal, key);
    },
  };

  return { runs, events, credentials, store, state, adapter };
});

vi.mock('../server/storage/durable-store', () => ({
  durableStore: harness.store,
  DurableStore: class {},
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => harness.adapter,
  getAvailableProviders: () => ['google'],
}));

import { runManager } from '../server/runtime/run-manager';
import { ServerExecutionWorker } from '../server/runtime/worker';
import { executeChatRun } from '../server/executors/chat-executor';
import { serverToolExecutor } from '../server/tools/server-tool-executor';
import { runAgentLLM } from '../swarm/agent-llm';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

function makeRun(overrides: Partial<DurableRun['config']> = {}): DurableRun {
  return runManager.createRun({
    conversationId: 'conv-1',
    type: 'chat',
    config: {
      modelId: 'gemini-3.8-flash',
      providerId: 'google',
      parameters: DEFAULT_PARAMETERS,
      credentials: { google: 'test-user-key' },
      ...overrides,
    },
    input: { text: 'hi', parentId: null, rootNodeId: 'root-1', placeholderMessageId: 'assistant-1' },
  });
}

function eventTypes(runId: string): string[] {
  return (harness.events.get(runId) ?? []).map((e) => e.type);
}

describe('H-01 credential encryption', () => {
  it('refuses to persist a key when SERVER_ENCRYPTION_SECRET is missing', async () => {
    delete process.env.SERVER_ENCRYPTION_SECRET;
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    const manager = new ServerCredentialManager();

    expect(manager.isConfigured()).toBe(false);
    expect(manager.setKey('user-1', 'google', 'sk-secret')).toBe(false);
    expect(harness.credentials.get('user-1')).toBeUndefined();
    expect(() => manager.encryptKey('sk-secret')).toThrow(/SERVER_ENCRYPTION_SECRET/);
  });

  it('encrypts with a per-record salt and round-trips', async () => {
    process.env.SERVER_ENCRYPTION_SECRET = 'test-secret';
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    const manager = new ServerCredentialManager();

    const first = manager.encryptKey('sk-secret');
    const second = manager.encryptKey('sk-secret');

    expect(first.startsWith('v2:')).toBe(true);
    expect(first).not.toBe(second);
    expect(manager.decryptKey(first)).toBe('sk-secret');
    expect(manager.decryptKey(second)).toBe('sk-secret');
  });

  it('still decrypts legacy ciphertext written with the configured server secret', async () => {
    process.env.SERVER_ENCRYPTION_SECRET = 'test-secret';
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    const manager = new ServerCredentialManager();

    const legacyKey = crypto.createHash('sha256').update('test-secret').digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    let encrypted = cipher.update('legacy-key', 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const legacy = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;

    expect(manager.decryptKey(legacy)).toBe('legacy-key');
  });

  it('no longer decrypts committed-fallback ciphertext at runtime', async () => {
    process.env.SERVER_ENCRYPTION_SECRET = 'test-secret';
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    const manager = new ServerCredentialManager();

    const legacyKey = crypto
      .createHash('sha256')
      .update('byok-chat-durable-server-master-secret-key-32b')
      .digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    let encrypted = cipher.update('legacy-key', 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const legacy = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;

    expect(manager.decryptKey(legacy)).toBeNull();
  });
});

describe('H-03 streamed deltas are stored as deltas', () => {
  beforeEach(() => {
    harness.events.clear();
  });

  it('never repeats the accumulated answer in text_delta payloads', async () => {
    harness.state.stream = async function* () {
      yield { type: 'delta_text', content: 'Hel' };
      yield { type: 'delta_text', content: 'lo' };
      yield { type: 'delta_thinking', content: 'think' };
      yield { type: 'delta_thinking', content: 'ing' };
    };

    const run = makeRun();
    await executeChatRun(run, new AbortController().signal);

    const events = harness.events.get(run.id) ?? [];
    const textDeltas = events.filter((e) => e.type === 'text_delta');
    const thinkingDeltas = events.filter((e) => e.type === 'thinking_delta');

    expect(textDeltas).toHaveLength(2);
    expect(thinkingDeltas).toHaveLength(2);
    for (const event of [...textDeltas, ...thinkingDeltas]) {
      expect(event.payload).not.toHaveProperty('fullText');
      expect(event.payload).not.toHaveProperty('fullThinking');
    }

    // Event-log growth must stay linear in the number of deltas. Repeating
     // the accumulated text made it quadratic (10 -> 20 deltas cost ~4x).
    const bytesForDeltas = async (count: number): Promise<number> => {
      harness.state.stream = async function* () {
        for (let i = 0; i < count; i += 1) {
          yield { type: 'delta_text', content: 'abcdefghij' };
        }
      };
      const run = makeRun();
      await executeChatRun(run, new AbortController().signal);
      return JSON.stringify((harness.events.get(run.id) ?? []).filter((e) => e.type === 'text_delta')).length;
    };

    const ten = await bytesForDeltas(10);
    const twenty = await bytesForDeltas(20);
    expect(twenty / ten).toBeLessThan(2.5);
  });
});

describe('H-07 pause and cancel close the run', () => {
  beforeEach(() => {
    harness.events.clear();
  });

  it('pauses a running stream with a terminal event and no completion', async () => {
    harness.state.stream = async function* (signal?: AbortSignal) {
      yield { type: 'delta_text', content: 'partial' };
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    const run = makeRun();
    const worker = new ServerExecutionWorker('test-worker');
    const execution = worker.executeRun(run);

    // Wait until the run is actually running before pausing it.
    for (let i = 0; i < 50 && harness.store.getRun(run.id)?.status !== 'running'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(harness.store.getRun(run.id)?.status).toBe('running');
    expect(runManager.pauseRun(run.id)).toBe(true);
    await execution;

    const types = eventTypes(run.id);
    expect(types).toContain('run_paused');
    expect(types).not.toContain('run_completed');
    expect(harness.store.getRun(run.id)?.status).toBe('paused');
  });

  it('cancels a running stream with a terminal event and no completion', async () => {
    harness.state.stream = async function* (signal?: AbortSignal) {
      yield { type: 'delta_text', content: 'partial' };
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    const run = makeRun();
    const execution = new ServerExecutionWorker('test-worker').executeRun(run);

    for (let i = 0; i < 50 && harness.store.getRun(run.id)?.status !== 'running'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(runManager.cancelRun(run.id)).toBe(true);
    await execution;

    const types = eventTypes(run.id);
    expect(types).toContain('run_cancelled');
    expect(types).not.toContain('run_completed');
    expect(harness.store.getRun(run.id)?.status).toBe('cancelled');
  });
});

describe('H-08 sandbox tools honour the sandbox switch', () => {
  it('refuses a sandbox tool call when the sandbox is off', async () => {
    const result = await serverToolExecutor.executeTool(
      { id: 'call-1', toolName: 'run_code', arguments: { language: 'python', code: 'print(1)' }, status: 'executing' },
      'conv-1',
      'run-1',
      { sandboxEnabled: false },
    );

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/sandbox is off/i);
  });

  it('does not offer sandbox tools when the sandbox is off', () => {
    const names = serverToolExecutor.getDefinitions(false, true).map((d) => d.name);
    expect(names).toContain('web_search');
    expect(names).not.toContain('run_code');
    expect(names).not.toContain('run_shell');
  });
});

describe('H-10 the shared operator key is opt-in', () => {
  const loadManager = async () => {
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    return new ServerCredentialManager();
  };

  it('does not fall back to the operator env key by default', async () => {
    process.env.GEMINI_API_KEY = 'operator-key';
    delete process.env.ALLOW_SHARED_GEMINI_KEY;

    const manager = await loadManager();
    expect(manager.resolveApiKey('google')).toBeNull();
  });

  it('uses the operator env key only when explicitly enabled', async () => {
    process.env.GEMINI_API_KEY = 'operator-key';
    process.env.ALLOW_SHARED_GEMINI_KEY = 'true';

    const manager = await loadManager();
    expect(manager.resolveApiKey('google')).toBe('operator-key');

    delete process.env.ALLOW_SHARED_GEMINI_KEY;
  });

  it('always prefers the caller key', async () => {
    process.env.GEMINI_API_KEY = 'operator-key';
    delete process.env.ALLOW_SHARED_GEMINI_KEY;

    const manager = await loadManager();
    expect(manager.resolveApiKey('google', 'user-1', { google: 'user-key' })).toBe('user-key');
  });
});

describe('H-05 swarm LLM calls use only the caller key', () => {
  beforeEach(() => {
    harness.state.stream = async function* () {
      yield { type: 'delta_text', content: 'ok' };
    };
  });

  it('never falls back to the operator env key', async () => {
    process.env.GEMINI_API_KEY = 'operator-key';
    process.env.ALLOW_SHARED_GEMINI_KEY = 'true';
    harness.state.keySeen = null;

    const result = await runAgentLLM({
      provider: 'google',
      model: 'gemini-3.8-flash',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('provider_error');
      if (result.error.kind === 'provider_error') {
        expect(result.error.classified.type).toBe('auth');
      }
    }
    expect(harness.state.keySeen).toBeNull();

    delete process.env.ALLOW_SHARED_GEMINI_KEY;
  });

  it('passes the caller-provided key to the provider adapter', async () => {
    harness.state.keySeen = null;

    const result = await runAgentLLM({
      provider: 'google',
      model: 'gemini-3.8-flash',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      apiKey: 'user-key',
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(true);
    expect(harness.state.keySeen).toBe('user-key');
  });
});
