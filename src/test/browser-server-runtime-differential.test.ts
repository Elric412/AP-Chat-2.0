import { describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, StreamChunk } from '../adapters/types';
import { runAgent } from '../agent/runner';
import type { AgentEvent, AgentTool } from '../agent/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import {
  CONTRACT_SCHEMA_VERSION,
  CONTRACT_VERSION,
  attenuateContract,
  deserializeContract,
  resolveExecutionContract,
  serializeContract,
} from '../execution/contract';
import { applyMemoryPolicy } from '../memory/memory-service';
import { MemoryService } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';
import { createInMemoryRepository } from '../memory/palimpsest/store';
import {
  CONSERVATIVE_MEMORY_PREFERENCES,
  MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION,
  MEMORY_POLICY_VERSION,
  attenuateMemoryPolicySnapshot,
  captureBrowserMemoryPolicySnapshot,
  createMemoryPolicySnapshot,
  memoryPolicyFor,
  parseMemoryPolicySnapshot,
} from '../memory/policy';
import { createRunManager } from '../server/runtime/run-manager';

function makeIdentity(target: 'browser' | 'server', runId: string) {
  return {
    tenantId: 'tenant-diff',
    userId: 'user-diff',
    workspaceId: 'ws-diff',
    conversationId: 'conv-diff',
    sessionId: 'sess-diff',
    runId,
    agentId: null,
    surface: target === 'browser' ? 'browser-local' as const : 'server-durable' as const,
    mode: 'agent' as const,
    policyVersion: 'execution-policy/1',
    workspaceRevision: 'rev-1',
    correlationId: `corr-${runId}`,
  };
}

function makeFakeAdapter(
  script: (attempt: number) => AsyncIterable<StreamChunk>,
): ProviderAdapter {
  let attempt = 0;
  return {
    id: 'openai',
    name: 'Fake OpenAI',
    supportsStreaming: true,
    supportsToolUse: true,
    supportsVision: false,
    supportsThinking: false,
    supportsJsonMode: true,
    async *stream() {
      const current = ++attempt;
      yield* script(current);
    },
    async complete() {
      throw new Error('complete not used');
    },
    async listModels() {
      return [];
    },
    async validateKey() {
      return true;
    },
  } as unknown as ProviderAdapter;
}

describe('Phase 1: MemoryPolicySnapshot & Browser/Server Differential Parity', () => {
  it('captures browser defaults accurately including dreamEnabled and dreamSynthesis defaulting true', () => {
    const snapshot = captureBrowserMemoryPolicySnapshot({}, 1_700_000_000_000);
    expect(snapshot.schemaVersion).toBe(MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION);
    expect(snapshot.policyVersion).toBe(MEMORY_POLICY_VERSION);
    expect(snapshot.source).toBe('browser-store');
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.autoLearn).toBe(true);
    expect(snapshot.injectProfile).toBe(true);
    expect(snapshot.dreamEnabled).toBe(true);
    expect(snapshot.dreamSynthesis).toBe(true);
    expect(snapshot.deepLearning).toBe(false);
    expect(snapshot.dreamModelSynthesis).toBe(false);
  });

  it('master memory disabled closes all dependent capabilities unconditionally', () => {
    const snapshot = captureBrowserMemoryPolicySnapshot(
      {
        memoryEnabled: false,
        memoryAutoLearn: true,
        memoryDeepLearning: true,
        memoryInjectProfile: true,
        memoryDreamEnabled: true,
        memoryDreamSynthesis: true,
        memoryDreamModelSynthesis: true,
      },
      1_700_000_000_000,
    );
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.autoLearn).toBe(false);
    expect(snapshot.deepLearning).toBe(false);
    expect(snapshot.injectProfile).toBe(false);
    expect(snapshot.dreamEnabled).toBe(false);
    expect(snapshot.dreamSynthesis).toBe(false);
    expect(snapshot.dreamModelSynthesis).toBe(false);

    const policy = memoryPolicyFor(true, snapshot);
    expect(policy.recallAllowed).toBe(false);
    expect(policy.contextInjectionAllowed).toBe(false);
    expect(policy.memoryToolsAllowed).toBe(false);
    expect(policy.writesAllowed).toBe(false);
    expect(policy.autoLearnAllowed).toBe(false);
    expect(policy.profileInjectionAllowed).toBe(false);
    expect(policy.dreamAllowed).toBe(false);
    expect(policy.dreamSynthesisAllowed).toBe(false);
    expect(policy.dreamModelSynthesisAllowed).toBe(false);
  });

  it('keeps independent toggles independent while clamping prerequisites', () => {
    const snap = captureBrowserMemoryPolicySnapshot(
      {
        memoryEnabled: true,
        memoryAutoLearn: false,
        memoryDeepLearning: true,
        memoryInjectProfile: true,
        memoryDreamEnabled: false,
        memoryDreamSynthesis: true,
        memoryDreamModelSynthesis: true,
      },
      1_700_000_000_000,
    );
    expect(snap.enabled).toBe(true);
    expect(snap.autoLearn).toBe(false);
    expect(snap.deepLearning).toBe(false);
    expect(snap.injectProfile).toBe(true);
    expect(snap.dreamEnabled).toBe(false);
    expect(snap.dreamSynthesis).toBe(false);
    expect(snap.dreamModelSynthesis).toBe(false);
  });

  it('fails closed on missing, malformed, and unknown future schemaVersion', () => {
    for (const raw of [
      undefined,
      null,
      'invalid',
      42,
      { schemaVersion: 999, policyVersion: 'memory-policy/999', enabled: true, autoLearn: true, injectProfile: true, dreamEnabled: true },
    ]) {
      const parsed = parseMemoryPolicySnapshot(raw, { capturedAt: 100 });
      expect(parsed.source).toBe('server-default');
      expect(parsed.autoLearn).toBe(CONSERVATIVE_MEMORY_PREFERENCES.autoLearn);
      expect(parsed.deepLearning).toBe(false);
      expect(parsed.injectProfile).toBe(false);
      expect(parsed.dreamEnabled).toBe(false);
      expect(parsed.dreamSynthesis).toBe(false);
      expect(parsed.dreamModelSynthesis).toBe(false);
    }
  });

  it('migrates unversioned legacy preferences and v3 serialized contracts safely', () => {
    const legacy = parseMemoryPolicySnapshot({ enabled: true, autoLearn: true, injectProfile: false }, { capturedAt: 200 });
    expect(legacy.source).toBe('migrated-legacy');
    expect(legacy.autoLearn).toBe(true);
    expect(legacy.injectProfile).toBe(false);
    expect(legacy.dreamEnabled).toBe(false);

    const current = resolveExecutionContract({
      identity: makeIdentity('server', 'run-v4'),
      mode: 'agent',
      target: 'server',
      memoryEnabled: true,
      memoryPolicySnapshot: createMemoryPolicySnapshot(
        { enabled: true, autoLearn: false, injectProfile: true, dreamEnabled: false },
        { source: 'browser-store', capturedAt: 300 },
      ),
      createdAt: 300,
    });
    expect(current.schemaVersion).toBe(CONTRACT_SCHEMA_VERSION);
    expect(current.contractVersion).toBe(CONTRACT_VERSION);

    const serialized = serializeContract(current) as unknown as Record<string, unknown>;
    const v3Payload: Record<string, unknown> = {
      ...serialized,
      schemaVersion: 3,
      contractVersion: 'execution-contract/3',
    };
    delete v3Payload.memoryPolicySnapshot;
    const restored = deserializeContract(v3Payload);
    expect(restored.schemaVersion).toBe(4);
    expect(restored.memoryPolicySnapshot.source).toBe('migrated-legacy');
    expect(restored.memoryPolicySnapshot.autoLearn).toBe(false);
    expect(restored.memoryPolicySnapshot.injectProfile).toBe(true);
    expect(restored.memoryPolicySnapshot.dreamEnabled).toBe(false);
  });

  it('enforces monotonic attenuation on child contracts and memory snapshots', () => {
    const parentSnap = createMemoryPolicySnapshot(
      { enabled: true, autoLearn: false, injectProfile: true, dreamEnabled: false },
      { source: 'browser-store', capturedAt: 400 },
    );
    const widenedChild = attenuateMemoryPolicySnapshot(
      parentSnap,
      { enabled: true, autoLearn: true, deepLearning: true, dreamEnabled: true, dreamSynthesis: true },
      401,
    );
    expect(widenedChild.source).toBe('attenuated');
    expect(widenedChild.autoLearn).toBe(false);
    expect(widenedChild.deepLearning).toBe(false);
    expect(widenedChild.dreamEnabled).toBe(false);
    expect(widenedChild.injectProfile).toBe(true);

    const parent = resolveExecutionContract({
      identity: makeIdentity('server', 'parent-run'),
      mode: 'swarm',
      target: 'server',
      memoryEnabled: true,
      memoryPolicySnapshot: parentSnap,
      createdAt: 400,
    });
    const child = attenuateContract(parent, {
      identity: makeIdentity('server', 'child-run'),
      mode: 'swarm',
      target: 'server',
      memoryEnabled: true,
      memoryPolicySnapshot: createMemoryPolicySnapshot(
        { enabled: true, autoLearn: true, injectProfile: true, dreamEnabled: true },
        { source: 'explicit', capturedAt: 401 },
      ),
      createdAt: 401,
    });
    expect(child.memoryPolicySnapshot.autoLearn).toBe(false);
    expect(child.memoryPolicySnapshot.dreamEnabled).toBe(false);
    expect(child.memory.autoLearnAllowed).toBe(false);
    expect(child.memory.dreamAllowed).toBe(false);
  });

  it('gates personalized RSI when intelligence.rsi is false even when memoryEnabled is explicitly true', () => {
    const contract = resolveExecutionContract({
      identity: makeIdentity('server', 'rsi-off-run'),
      mode: 'agent',
      target: 'server',
      memoryEnabled: true,
      intelligence: { rsi: false },
      memoryPolicySnapshot: createMemoryPolicySnapshot(
        { enabled: true, autoLearn: true, injectProfile: true, dreamEnabled: false },
        { source: 'browser-store', capturedAt: 500 },
      ),
      createdAt: 500,
    });
    expect(contract.memory.recallAllowed).toBe(true);
    expect(contract.memory.personalizedRsiAllowed).toBe(false);
    expect(contract.memory.experienceCollectionAllowed).toBe(false);
  });

  it('enforces disabled memory and injectProfile=false on real MemoryService recall fallback, outcome, and scheduleDream', async () => {
    const repo = createInMemoryRepository();
    const engine = new Palimpsest({ repository: repo, clock: () => 1_700_000_000_000 });
    const service = new MemoryService({
      engine,
      userId: 'user-mem-test',
      settings: { enabled: true, autoLearn: true, injectProfile: true, dreamEnabled: true, dreamSynthesis: true },
    });
    await service.remember('I prefer tabs over spaces.');
    const outcomeSpy = vi.spyOn(engine, 'recordOutcome');
    const scheduleSpy = vi.spyOn(engine, 'scheduleDream');
    const recallSpy = vi.spyOn(engine, 'recall').mockRejectedValueOnce(new Error('recall boom'));

    // With injectProfile: false, recall error fallback must NOT leak profile items.
    service.setSettings({ enabled: true, injectProfile: false, dreamEnabled: false });
    const fallbackResult = await service.recall({ text: 'formatting', mode: 'chat', sessionId: 's1' });
    expect(fallbackResult.block).toBe('');
    expect(fallbackResult.reason).toBe('error');
    recallSpy.mockRestore();

    // Master disabled blocks recordOutcome and scheduleDream.
    service.setSettings({ enabled: false, autoLearn: false, injectProfile: false, dreamEnabled: false, dreamSynthesis: false });
    await service.recordOutcome('trace-1', { kind: 'accepted' } as never);
    await service.scheduleDream('schedule');
    expect(outcomeSpy).not.toHaveBeenCalled();
    expect(scheduleSpy).not.toHaveBeenCalled();

    // Enforced service blocks all recall/writes when policy is disabled.
    const enforced = applyMemoryPolicy(service, memoryPolicyFor(false, undefined));
    const blocked = await enforced.recall({ text: 'tabs', mode: 'chat', sessionId: 's1' });
    expect(blocked.block).toBe('');
  });

  it('preserves Agent execution mode when learning consent is disabled', async () => {
    const prepareModes: string[] = [];
    const fakeIntelligence = {
      prepare: vi.fn(async (input: { mode: string }) => {
        prepareModes.push(input.mode);
        return { tools: [], promptBlock: '', metadata: {} };
      }),
      recordStep: vi.fn(),
      finish: vi.fn(async () => undefined),
      finishUnsuccessful: vi.fn(async () => undefined),
      recordUsage: vi.fn(),
      recordRepeatWarning: vi.fn(),
    };
    const adapter = makeFakeAdapter(async function* () {
      yield { type: 'delta_text', content: 'Done without learning.' };
      yield { type: 'usage', inputTokens: 10, outputTokens: 5, thinkingTokens: 0, cachedTokens: 0 };
      yield { type: 'message_end', finishReason: 'stop' };
    });
    const events: AgentEvent[] = [];
    const result = await runAgent({
      executionMode: 'agent',
      provider: 'openai',
      model: 'gpt-4o-mini',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the config file' }] }],
      tools: [],
      context: {
        conversationId: 'conv-agent-nolearn',
        signal: new AbortController().signal,
        emit: (e) => events.push(e),
      },
      maxIterations: 6,
      nativeTools: true,
      adapter,
      resolveApiKey: async () => 'fake-test-key',
      learning: undefined,
      intelligence: { runtime: fakeIntelligence as never },
    });
    expect(result.text).toBe('Done without learning.');
    expect(prepareModes).toEqual(['agent']);
    expect(result.telemetry?.budget.hard.maxIterations).toBe(120);
  });

  it('matches browser and server execution outcomes across policy, tools, events, and documented host differences', async () => {
    const snapshot = captureBrowserMemoryPolicySnapshot(
      {
        memoryEnabled: true,
        memoryAutoLearn: false,
        memoryInjectProfile: true,
        memoryDreamEnabled: false,
        memoryDreamSynthesis: false,
      },
      1_700_000_000_000,
    );
    const offeredTools = [
      { name: 'read_file', capability: 'read_file', requiresApproval: false },
      { name: 'run_shell', capability: 'run_shell', requiresApproval: true },
    ];
    const browserContract = resolveExecutionContract({
      identity: makeIdentity('browser', 'run-diff-1'),
      mode: 'agent',
      target: 'browser',
      sandboxEnabled: true,
      memoryEnabled: true,
      memoryPolicySnapshot: snapshot,
      offeredTools,
      createdAt: 1_700_000_000_000,
    });
    const serverManager = createRunManager();
    const durableRun = serverManager.createRun({
      id: 'run-diff-1',
      conversationId: 'conv-diff',
      type: 'chat',
      input: { text: 'Read README', parentId: null, rootNodeId: 'root-1' },
      config: {
        modelId: 'gpt-4o-mini',
        providerId: 'openai',
        parameters: DEFAULT_PARAMETERS,
        sandboxEnabled: true,
        agentMode: true,
        memoryEnabled: snapshot.enabled,
        memoryPolicySnapshot: snapshot,
      },
    }, 'user-diff');
    const serverContract = resolveExecutionContract({
      identity: makeIdentity('server', durableRun.id),
      mode: 'agent',
      target: 'server',
      sandboxEnabled: true,
      memoryEnabled: durableRun.config.memoryEnabled,
      memoryPolicySnapshot: durableRun.config.memoryPolicySnapshot,
      offeredTools,
      createdAt: 1_700_000_000_000,
    });

    // Resolved memory policies match identically.
    expect(serverContract.memory).toEqual(browserContract.memory);
    expect(serverContract.memoryPolicySnapshot).toEqual(browserContract.memoryPolicySnapshot);
    expect(serverContract.capabilities.tools).toEqual(browserContract.capabilities.tools);
    // Documented legitimate host capability difference: server has server-shell.
    expect(serverContract.capabilities.hostCapabilities).toContain('server-shell');
    expect(browserContract.capabilities.hostCapabilities).not.toContain('server-shell');

    // Run equivalent tool-calling turns through both contracts.
    const toolCalls = { browser: 0, server: 0 };
    const runWithSurface = async (surface: 'browser' | 'server', contract: typeof browserContract) => {
      const readTool: AgentTool = {
        definition: {
          name: 'read_file',
          description: 'Read a file',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
        execute: async () => {
          toolCalls[surface] += 1;
          return { output: 'README content', isError: false };
        },
      };
      const unauthorizedTool: AgentTool = {
        definition: {
          name: 'delete_everything',
          description: 'Unauthorized tool',
          inputSchema: { type: 'object', properties: {} },
        },
        execute: async () => {
          throw new Error('Unauthorized tool must not execute');
        },
      };
      const adapter = makeFakeAdapter(async function* (attempt) {
        if (attempt === 1) {
          yield { type: 'tool_call_start', toolCallId: 'tc-1', toolName: 'read_file' };
          yield { type: 'tool_call_delta', toolCallId: 'tc-1', argsDelta: '{"path":"README.md"}' };
          yield { type: 'tool_call_end', toolCallId: 'tc-1' };
          yield { type: 'usage', inputTokens: 12, outputTokens: 6, thinkingTokens: 0, cachedTokens: 0 };
          yield { type: 'message_end', finishReason: 'tool_use' };
          return;
        }
        yield { type: 'delta_text', content: 'Verified README content.' };
        yield { type: 'usage', inputTokens: 15, outputTokens: 4, thinkingTokens: 0, cachedTokens: 0 };
        yield { type: 'message_end', finishReason: 'stop' };
      });
      const events: AgentEvent[] = [];
      const res = await runAgent({
        executionMode: 'agent',
        executionContract: contract,
        provider: 'openai',
        model: 'gpt-4o-mini',
        parameters: DEFAULT_PARAMETERS,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Read README' }] }],
        tools: [readTool, unauthorizedTool],
        context: {
          conversationId: 'conv-diff',
          signal: new AbortController().signal,
          emit: (e) => events.push(e),
        },
        maxIterations: 4,
        nativeTools: true,
        adapter,
        resolveApiKey: async () => 'fake-test-key',
      });
      return { res, eventTypes: events.map((e) => e.type) };
    };

    const browserOut = await runWithSurface('browser', browserContract);
    const serverOut = await runWithSurface('server', serverContract);
    expect(serverOut.res.text).toBe(browserOut.res.text);
    expect(toolCalls).toEqual({ browser: 1, server: 1 });
    expect(serverOut.eventTypes).toEqual(browserOut.eventTypes);
  });

  it('matches cancellation and transient 503 retry behavior across browser and server', async () => {
    const runCancelled = async (target: 'browser' | 'server') => {
      const controller = new AbortController();
      const adapter = makeFakeAdapter(async function* () {
        yield { type: 'delta_text', content: 'partial' };
        controller.abort();
        yield { type: 'delta_text', content: 'should-not-complete' };
      });
      const contract = resolveExecutionContract({
        identity: makeIdentity(target, `cancel-${target}`),
        mode: 'chat',
        target,
        memoryEnabled: false,
        createdAt: 1_700_000_000_000,
      });
      const events: AgentEvent[] = [];
      const res = await runAgent({
        executionMode: 'chat',
        executionContract: contract,
        provider: 'openai',
        model: 'gpt-4o-mini',
        parameters: DEFAULT_PARAMETERS,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Stream and abort' }] }],
        tools: [],
        context: {
          conversationId: 'conv-cancel',
          signal: controller.signal,
          emit: (e) => events.push(e),
        },
        maxIterations: 2,
        nativeTools: true,
        adapter,
        resolveApiKey: async () => 'fake-test-key',
      });
      return { aborted: controller.signal.aborted, stopReason: res.stopReason };
    };

    expect(await runCancelled('server')).toEqual(await runCancelled('browser'));

    const runRetry = async (target: 'browser' | 'server') => {
      let seen = 0;
      const adapter = makeFakeAdapter(async function* () {
        seen += 1;
        if (seen === 1) {
          yield { type: 'error', code: 'server_error', message: 'Temporary outage', retryable: true, httpStatus: 503 };
          return;
        }
        yield { type: 'delta_text', content: 'Recovered after 503.' };
        yield { type: 'usage', inputTokens: 8, outputTokens: 4, thinkingTokens: 0, cachedTokens: 0 };
        yield { type: 'message_end', finishReason: 'stop' };
      });
      const contract = resolveExecutionContract({
        identity: makeIdentity(target, `retry-${target}`),
        mode: 'chat',
        target,
        memoryEnabled: false,
        createdAt: 1_700_000_000_000,
      });
      const res = await runAgent({
        executionMode: 'chat',
        executionContract: contract,
        provider: 'openai',
        model: 'gpt-4o-mini',
        parameters: DEFAULT_PARAMETERS,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Retry once' }] }],
        tools: [],
        context: {
          conversationId: 'conv-retry',
          signal: new AbortController().signal,
          emit: () => {},
        },
        maxIterations: 2,
        nativeTools: true,
        adapter,
        resolveApiKey: async () => 'fake-test-key',
        backoffMs: () => 1,
      });
      return { text: res.text, seen };
    };

    expect(await runRetry('server')).toEqual({ text: 'Recovered after 503.', seen: 2 });
    expect(await runRetry('browser')).toEqual({ text: 'Recovered after 503.', seen: 2 });
  });
});
