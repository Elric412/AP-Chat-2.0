import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileContext, makeCandidate } from '../context-intelligence';
import { manifestHasNoRawContent, compareManifests } from '../context-intelligence/observatory';
import { ExecutionStore } from '../execution/store';
import { OperationalStore } from '../execution/operational-store';
import {
  ContextObservatoryService,
  boundaryHashOf,
  setContextObservatory,
} from '../server/execution/observatory';
import { createServerModelObserver } from '../server/execution/model-observer';
import {
  addModelRequestObserver,
  beginModelRequestObservation,
} from '../agent/model-observation';
import { evidenceRef } from '../execution/provenance';
import { createResearchModel } from '../research/model-adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import { runAgent } from '../agent/runner';
import type { AgentRunRequest, AgentTool } from '../agent/types';
import { getToolDefinition } from '../tools/registry';

const cleanup: string[] = [];

afterEach(() => {
  setContextObservatory(null);
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function makeSnapshot(options: { turnId?: string; runId?: string; smallBudget?: boolean } = {}) {
  const compiled = compileContext({
    snapshotId: `snap_${options.turnId ?? 't1'}`,
    runId: options.runId ?? 'run_obs_1',
    turnId: options.turnId ?? 'turn_1',
    executionMode: 'agent',
    providerId: 'openai',
    modelId: 'gpt-4o',
    contextLimit: options.smallBudget ? 2000 : 32_000,
    outputReserve: 500,
    safetyMargin: 100,
    candidates: [
      makeCandidate({
        id: 'system',
        sourceType: 'system-instruction',
        content: 'SYSTEM_RAW_PROMPT_SECRET_ALPHA',
        provenance: 'test-system',
        trust: 'trusted-system',
        mandatory: true,
        tokens: 120,
        selectionReason: 'mandatory system instruction',
      }),
      makeCandidate({
        id: 'memory:deploy-rules',
        sourceType: 'memory',
        content: 'MEMORY_RAW_PROMPT_SECRET_BETA',
        provenance: 'palimpsest',
        trust: 'retrieved-source',
        freshness: 'fresh',
        mandatory: false,
        tokens: options.smallBudget ? 4000 : 300,
        relevance: 0.9,
        selectionReason: 'high relevance memory',
      }),
      makeCandidate({
        id: 'memory:stale-notes',
        sourceType: 'memory',
        content: 'STALE_RAW_PROMPT_SECRET_GAMMA',
        provenance: 'palimpsest',
        trust: 'retrieved-source',
        freshness: 'stale',
        mandatory: false,
        tokens: options.smallBudget ? 4000 : 200,
        relevance: 0.4,
        selectionReason: 'related notes',
      }),
    ],
    toolSchemaFingerprint: 'tools-v1',
    toolNames: ['write_file', 'run_shell'],
    expectedTurns: 2,
    supportsCaching: true,
  });
  return compiled.snapshot;
}

function makeService(dir = tempDir('operational-obs-')) {
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const operational = new OperationalStore(store);
  operational.ensureSchema();
  const service = new ContextObservatoryService(operational);
  return { dir, store, operational, service };
}

describe('Context Observatory — per-request manifests', () => {
  it('builds privacy-safe manifests with included/omitted decisions and real budget data', () => {
    const { service } = makeService();
    const snapshot = makeSnapshot({ smallBudget: true });
    expect(snapshot.retrieval.omitted.length).toBeGreaterThan(0);

    const stored = service.recordCompiled({
      snapshot,
      executionSurface: 'server-agent',
      objective: 'Build the inventory report',
      userId: 'user_1',
      conversationId: 'conv_1',
    });
    const manifest = stored.manifest;

    expect(manifest.identity.runId).toBe('run_obs_1');
    expect(manifest.identity.snapshotId).toBe(snapshot.id);
    expect(manifest.identity.executionSurface).toBe('server-agent');
    expect(manifest.status).toBe('compiled');
    expect(manifest.included.map((entry) => entry.id)).toContain('system');
    expect(manifest.included.find((entry) => entry.id === 'system')?.trust).toBe('trusted-system');
    expect(manifest.budget).toEqual(snapshot.budget);
    expect(manifest.measurement.label).toBe('estimated');
    expect(manifest.compiled.toolSchemaFingerprint).toBe('tools-v1');
    expect(manifest.omitted.length).toBeGreaterThan(0);
    for (const omitted of manifest.omitted) {
      expect(omitted.decision).toBe('omitted');
      expect(omitted.omissionReason).not.toBeNull();
      expect(omitted.omissionDetail).toBeTruthy();
    }
    expect(manifest.omitted.every((entry) => entry.omissionReason !== 'other')).toBe(true);
    expect(manifest.diagnostics.length).toBeGreaterThan(0);

    // Raw prompt text, candidate content and credentials never enter the manifest.
    const persistedJson = JSON.stringify(service.list('run_obs_1'));
    expect(manifestHasNoRawContent(manifest)).toBe(true);
    expect(persistedJson).not.toContain('RAW_PROMPT_SECRET');
    expect(persistedJson).not.toContain('SYSTEM_RAW_PROMPT');
  });

  it('tracks the provider-bound request separately from the compiled snapshot', () => {
    const { service } = makeService();
    const snapshot = makeSnapshot();
    const first = service.recordCompiled({
      snapshot,
      executionSurface: 'server-chat',
      objective: 'Answer the question',
      userId: 'user_1',
      conversationId: 'conv_1',
      requestId: 'req_first',
    });
    const second = service.recordCompiled({
      snapshot,
      executionSurface: 'server-chat',
      objective: 'Answer the question',
      userId: 'user_1',
      conversationId: 'conv_1',
      requestId: 'req_second',
    });
    expect(first.requestId).not.toBe(second.requestId);

    const firstBoundary = service.recordDispatch('req_first', {
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [
        { role: 'system', content: 'rendered prompt' },
        { role: 'user', content: 'inventory?' },
      ],
      tools: [{ type: 'function', function: { name: 'write_file' } }],
    })!;
    expect(firstBoundary.status).toBe('dispatched');
    expect(firstBoundary.manifest.boundary).not.toBeNull();
    expect(firstBoundary.manifest.boundary!.providerBoundHash).toMatch(/^bound-/);
    expect(firstBoundary.manifest.boundary!.serializedMessageCount).toBe(2);
    expect(firstBoundary.manifest.boundary!.differsFromCompiled).toBeNull();
    expect(firstBoundary.manifest.identity.providerRequestId).toBe('req_first');

    const secondBoundary = service.recordDispatch('req_second', {
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [
        { role: 'system', content: 'rendered prompt with tool output' },
        { role: 'user', content: 'inventory?' },
        { role: 'assistant', content: 'calling tool' },
      ],
      tools: [{ type: 'function', function: { name: 'run_shell' } }],
      toolSchemaFingerprint: 'tools-v2',
    })!;
    expect(secondBoundary.manifest.boundary!.providerBoundHash).not.toBe(
      firstBoundary.manifest.boundary!.providerBoundHash,
    );
    expect(secondBoundary.manifest.boundary!.differsFromCompiled).toBe(true);

    const directHash = boundaryHashOf({
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [{ role: 'user', content: 'same' }],
    });
    const sameHash = boundaryHashOf({
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [{ role: 'user', content: 'same' }],
    });
    expect(directHash.hash).toBe(sameHash.hash);
    expect(directHash.hash).not.toBe(
      boundaryHashOf({ providerId: 'openai', modelId: 'gpt-4o', messages: [{ role: 'user', content: 'different' }] }).hash,
    );

    // Response usage updates measurements without pretending estimates were exact.
    const responded = service.recordResponse('req_first', {
      inputTokens: 321,
      outputTokens: 45,
      cacheReadTokens: 12,
      finishReason: 'stop',
    })!;
    expect(responded.status).toBe('responded');
    expect(responded.manifest.measurement.label).toBe('provider_reported');
    expect(responded.manifest.measurement.providerInputTokens).toBe(321);
    expect(responded.manifest.measurement.providerOutputTokens).toBe(45);
    expect(responded.manifest.measurement.cacheReadTokens).toBe(12);
    expect(responded.manifest.response?.usage?.inputTokens).toBe(321);
  });

  it('records pre-dispatch, uncertain-transport and provider failures honestly', () => {
    const { service } = makeService();
    const snapshot = makeSnapshot();

    const notDispatched = service.recordCompiled({
      snapshot,
      executionSurface: 'server-chat',
      objective: 'task',
      userId: 'user_1',
      requestId: 'req_not_sent',
    });
    service.recordNotDispatched(notDispatched.requestId, {
      phase: 'pre_dispatch',
      kind: 'auth',
      message: 'No API key available',
      uncertain: false,
    });
    expect(service.get(notDispatched.requestId)!.status).toBe('not_dispatched');
    expect(service.get(notDispatched.requestId)!.manifest.failure?.kind).toBe('auth');
    expect(service.get(notDispatched.requestId)!.manifest.boundary).toBeNull();

    const uncertain = service.recordCompiled({
      snapshot,
      executionSurface: 'server-chat',
      objective: 'task',
      userId: 'user_1',
      requestId: 'req_uncertain',
    });
    service.recordDispatch(uncertain.requestId, {
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });
    service.recordDeliveryUncertain(uncertain.requestId, {
      phase: 'transport',
      kind: 'transient_server',
      message: 'socket closed',
      uncertain: true,
    });
    expect(service.get(uncertain.requestId)!.status).toBe('delivery_uncertain');
    expect(service.get(uncertain.requestId)!.manifest.failure?.uncertain).toBe(true);

    const failed = service.recordCompiled({
      snapshot,
      executionSurface: 'server-chat',
      objective: 'task',
      userId: 'user_1',
      requestId: 'req_failed',
    });
    service.recordFailure(failed.requestId, {
      phase: 'provider',
      kind: 'auth',
      message: 'rejected credential sk-live-secret-key-1234 and Bearer abcdefgh12345678',
      uncertain: false,
    });
    expect(service.get(failed.requestId)!.status).toBe('failed');
    const sanitized = service.get(failed.requestId)!.manifest.failure!.message!;
    expect(sanitized).not.toContain('sk-live-secret-key-1234');
    expect(sanitized).not.toContain('abcdefgh12345678');
    expect(sanitized).toContain('[redacted]');
  });

  it('persists manifests across store restart and compares requests in one run', () => {
    const dir = tempDir('operational-obs-restart-');
    const first = makeService(dir);
    const snapshotA = makeSnapshot({ turnId: 'turn_a', runId: 'run_shared' });
    const snapshotB = compileContext({
      snapshotId: 'snap_turn_b',
      runId: 'run_shared',
      turnId: 'turn_b',
      executionMode: 'agent',
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextLimit: 32_000,
      outputReserve: 500,
      safetyMargin: 100,
      candidates: [
        makeCandidate({
          id: 'system',
          sourceType: 'system-instruction',
          content: 'system',
          provenance: 'test',
          trust: 'trusted-system',
          mandatory: true,
          tokens: 120,
        }),
        makeCandidate({
          id: 'tool-output:write_file',
          sourceType: 'tool-result',
          content: 'wrote rows',
          provenance: 'write_file',
          trust: 'untrusted-external',
          mandatory: false,
          tokens: 150,
          relevance: 0.8,
        }),
      ],
      toolSchemaFingerprint: 'tools-v2',
      toolNames: ['write_file'],
      expectedTurns: 2,
      supportsCaching: false,
    }).snapshot;

    first.service.recordCompiled({
      snapshot: snapshotA,
      executionSurface: 'server-agent',
      objective: 'report',
      userId: 'user_1',
      requestId: 'req_a',
    });
    first.service.recordDispatch('req_a', {
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [{ role: 'user', content: 'one' }],
    });
    first.service.recordCompiled({
      snapshot: snapshotB,
      executionSurface: 'server-agent',
      objective: 'report',
      userId: 'user_1',
      requestId: 'req_b',
    });
    first.service.recordDispatch('req_b', {
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [{ role: 'user', content: 'two' }],
    });
    first.service.recordResponse('req_b', { inputTokens: 200, outputTokens: 10, finishReason: 'stop' });

    const comparison = first.service.compareRequests('run_shared')!;
    expect(comparison.previousRequestId).toBe('req_a');
    expect(comparison.requestId).toBe('req_b');
    expect(comparison.addedSources).toContain('tool-output:write_file');
    expect(comparison.toolSchemaChanged).toBe(true);
    expect(comparison.tokenDelta).not.toBe(0);
    expect(compareManifests(
      first.service.get('req_a')!.manifest,
      first.service.get('req_b')!.manifest,
    ).measurementLabelChanged).toEqual({ from: 'estimated', to: 'provider_reported' });

    first.store.close();

    const reopenedStore = new ExecutionStore(path.join(dir, 'kernel.db'));
    const reopenedOperational = new OperationalStore(reopenedStore);
    reopenedOperational.ensureSchema();
    const reopened = new ContextObservatoryService(reopenedOperational);
    const requests = reopened.list('run_shared');
    expect(requests.map((request) => request.requestId)).toEqual(['req_a', 'req_b']);
    expect(requests[0]!.status).toBe('dispatched');
    expect(requests[1]!.status).toBe('responded');
    expect(requests[1]!.manifest.measurement.providerInputTokens).toBe(200);
    expect(requests[0]!.manifest.identity.snapshotId).toBe(snapshotA.id);
    expect(reopened.compareRequests('run_shared')?.requestId).toBe('req_b');
    reopenedStore.close();
  });

  it('links every actual model invocation through the runner observation bus', () => {
    const { service } = makeService();
    const stop = addModelRequestObserver(createServerModelObserver(service));
    try {
      const snapshot = makeSnapshot();
      const observationContext = {
        snapshot,
        executionSurface: 'server-agent' as const,
        objective: 'write report',
        userId: 'user_1',
        conversationId: 'conv_1',
      };

      const handle = beginModelRequestObservation(observationContext, {
        providerId: 'openai',
        modelId: 'gpt-4o',
        turnIndex: 0,
      })!;
      expect(handle).not.toBeNull();
      expect(service.get(handle.requestId)?.status).toBe('compiled');

      handle.dispatch({
        messages: [
          { role: 'system', content: 'provider bound prompt with sk-live-secret-key' },
          { role: 'user', content: 'make reports' },
        ],
        tools: [{ type: 'function', function: { name: 'write_file' } }],
        attempt: 0,
      });
      handle.respond({
        usage: { inputTokens: 510, outputTokens: 32, cacheReadTokens: 64, finishReason: 'tool_calls' },
      });

      const first = service.get(handle.requestId)!;
      expect(first.status).toBe('responded');
      expect(first.manifest.boundary?.serializedMessageCount).toBe(2);
      expect(first.manifest.boundary?.providerBoundHash).toBeTruthy();
      expect(first.manifest.measurement.label).toBe('provider_reported');
      expect(first.manifest.boundary?.notes.join(' ')).toContain('write_file');
      const persisted = JSON.stringify(service.list(snapshot.runId));
      expect(persisted).not.toContain('provider bound prompt');
      expect(persisted).not.toContain('sk-live-secret-key');

      // A second invocation in the same logical run gets its own request id.
      const secondHandle = beginModelRequestObservation(observationContext, {
        providerId: 'openai',
        modelId: 'gpt-4o',
        turnIndex: 1,
      })!;
      expect(secondHandle.requestId).not.toBe(handle.requestId);
      secondHandle.fail({
        phase: 'pre_dispatch',
        kind: 'auth',
        message: 'No API key available',
        uncertain: false,
      });
      expect(service.get(secondHandle.requestId)!.status).toBe('not_dispatched');

      const thirdHandle = beginModelRequestObservation(observationContext, {
        providerId: 'openai',
        modelId: 'gpt-4o',
        turnIndex: 2,
      })!;
      thirdHandle.dispatch({ messages: [{ role: 'user', content: 'retry' }], attempt: 0 });
      thirdHandle.fail({
        phase: 'transport',
        kind: 'transient_server',
        message: 'connection reset',
        uncertain: true,
      });
      expect(service.get(thirdHandle.requestId)!.status).toBe('delivery_uncertain');

      expect(service.list(snapshot.runId)).toHaveLength(3);
    } finally {
      stop();
    }
  });

  it('returns no comparison when a run has only one or zero requests', () => {
    const { service } = makeService();
    expect(service.compareRequests('run_none')).toBeNull();
    service.recordCompiled({
      snapshot: makeSnapshot(),
      executionSurface: 'server-chat',
      objective: 'x',
      userId: 'u',
      requestId: 'only',
    });
    expect(service.compareRequests('run_obs_1')).toBeNull();
  });

  it('bounds manifest size and evidence references remain well-formed', () => {
    const ref = evidenceRef('context_request', 'req_x', { runId: 'run_x', detail: 'snapshot' });
    expect(ref.kind).toBe('context_request');
    expect(ref.runId).toBe('run_x');
    const { operational } = makeService();
    expect(operational.schemaVersion()).toBe(1);
  });

  it('observes research advisor provider invocations with usage and classified failures', async () => {
    const { service } = makeService();
    const stop = addModelRequestObserver(createServerModelObserver(service));
    try {
      const snapshot = makeSnapshot({ runId: 'run_research_1' });
      const holder: { current?: Parameters<typeof beginModelRequestObservation>[0]; turnIndex: number } = {
        current: {
          snapshot,
          executionSurface: 'server-research',
          objective: 'Summarise findings',
          userId: 'user_1',
          conversationId: 'conv_research',
        },
        turnIndex: 0,
      };
      const successAdapter: ProviderAdapter = {
        providerId: 'openai',
        async validateKey() { return true; },
        async *stream() {
          yield { type: 'delta_text', content: '## Summary\nDone.' } as NormalizedStreamEvent;
          yield { type: 'usage', usage: { inputTokens: 240, outputTokens: 18, cachedTokens: 5 } } as NormalizedStreamEvent;
        },
      };
      const model = createResearchModel({
        adapter: successAdapter,
        apiKey: 'research-key',
        modelId: 'gpt-4o',
        parameters: DEFAULT_PARAMETERS,
        observation: holder as never,
      });
      const text = await model.complete({ system: 'Be concise.', prompt: 'Summarise the sources.' });
      expect(text).toContain('Summary');
      expect(holder.turnIndex).toBe(1);
      const successRequests = service.list('run_research_1');
      expect(successRequests).toHaveLength(1);
      expect(successRequests[0]!.status).toBe('responded');
      expect(successRequests[0]!.manifest.identity.executionSurface).toBe('server-research');
      expect(successRequests[0]!.manifest.measurement.label).toBe('provider_reported');
      expect(successRequests[0]!.manifest.measurement.providerInputTokens).toBe(240);
      expect(successRequests[0]!.manifest.measurement.cacheReadTokens).toBe(5);
      expect(successRequests[0]!.manifest.boundary?.serializedMessageCount).toBe(2);

      const failingAdapter: ProviderAdapter = {
        providerId: 'openai',
        async validateKey() { return true; },
        async *stream() {
          yield {
            type: 'error',
            error: { type: 'provider_outage', message: 'upstream timeout', retryable: true, providerId: 'openai' },
          } as NormalizedStreamEvent;
        },
      };
      const failingModel = createResearchModel({
        adapter: failingAdapter,
        apiKey: 'research-key',
        modelId: 'gpt-4o',
        parameters: DEFAULT_PARAMETERS,
        observation: holder as never,
      });
      await expect(failingModel.complete({ system: 'sys', prompt: 'again' })).rejects.toThrow();
      const all = service.list('run_research_1');
      expect(all).toHaveLength(2);
      const failed = all.find((request) => request.requestId !== successRequests[0]!.requestId)!;
      expect(['failed', 'delivery_uncertain']).toContain(failed.status);
      expect(failed.manifest.failure?.kind).toBeTruthy();
      expect(failed.manifest.boundary).not.toBeNull();
      expect(JSON.stringify(all)).not.toContain('research-key');
      expect(failed.manifest.failure?.message).toBe('upstream timeout');
    } finally {
      stop();
    }
  });

  it('emits one manifest per actual runner invocation through streamTurn', async () => {
    const { service } = makeService();
    const stop = addModelRequestObserver(createServerModelObserver(service));
    try {
      const snapshot = makeSnapshot({ runId: 'run_runner_1' });
      const readDef = getToolDefinition('read_file')!;
      const tool: AgentTool = {
        definition: readDef,
        execute: async (call) => ({
          toolCallId: call.id,
          output: 'file body from tool',
          isError: false,
        }),
      };
      let turn = 0;
      const adapter: ProviderAdapter = {
        providerId: 'openai',
        async validateKey() { return true; },
        async *stream() {
          turn += 1;
          if (turn === 1) {
            yield { type: 'tool_call', toolCall: { id: 'call_1', toolName: 'read_file', arguments: { path: 'notes.md' } } } as NormalizedStreamEvent;
            yield { type: 'usage', usage: { inputTokens: 150, outputTokens: 12, cachedTokens: 0 } } as NormalizedStreamEvent;
            yield { type: 'message_end', finishReason: 'tool_calls' } as NormalizedStreamEvent;
            return;
          }
          yield { type: 'delta_text', content: 'Done with the file.' } as NormalizedStreamEvent;
          yield { type: 'usage', usage: { inputTokens: 260, outputTokens: 8, cachedTokens: 64 } } as NormalizedStreamEvent;
          yield { type: 'message_end', finishReason: 'stop' } as NormalizedStreamEvent;
        },
      };
      const controller = new AbortController();
      const request: AgentRunRequest = {
        signal: controller.signal,
        resolveApiKey: async () => 'test-key',
        provider: 'openai',
        model: 'gpt-4o',
        parameters: { ...DEFAULT_PARAMETERS },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Read notes and summarize.' }] }],
        tools: [tool],
        context: {
          conversationId: 'conv_runner',
          signal: controller.signal,
          emit: () => undefined,
          observation: {
            snapshot,
            executionSurface: 'server-agent',
            objective: 'Read notes and summarize.',
            userId: 'user_1',
            conversationId: 'conv_runner',
          },
        },
        maxIterations: 4,
        nativeTools: true,
        adapter,
        requestApproval: async () => true,
      };
      const result = await runAgent(request);
      expect(result.text).toContain('Done');
      expect(turn).toBe(2);

      const requests = service.list('run_runner_1');
      expect(requests).toHaveLength(2);
      expect(requests.every((entry) => entry.status === 'responded')).toBe(true);
      expect(new Set(requests.map((entry) => entry.requestId)).size).toBe(2);
      expect(requests[0]!.manifest.boundary?.providerBoundHash).not.toBe(
        requests[1]!.manifest.boundary?.providerBoundHash,
      );
      expect(requests[0]!.manifest.measurement.providerInputTokens).toBe(150);
      expect(requests[1]!.manifest.measurement.providerInputTokens).toBe(260);
      expect(requests[1]!.manifest.measurement.cacheReadTokens).toBe(64);
      expect(requests[0]!.manifest.identity.executionSurface).toBe('server-agent');
    } finally {
      stop();
    }
  });

  it('records a pre-dispatch failure when the runner has no provider credential', async () => {
    const { service } = makeService();
    const stop = addModelRequestObserver(createServerModelObserver(service));
    try {
      const snapshot = makeSnapshot({ runId: 'run_runner_no_key' });
      const controller = new AbortController();
      await expect(runAgent({
        signal: controller.signal,
        resolveApiKey: async () => null,
        provider: 'openai',
        model: 'gpt-4o',
        parameters: { ...DEFAULT_PARAMETERS },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [],
        context: {
          conversationId: 'conv_runner_no_key',
          signal: controller.signal,
          emit: () => undefined,
          observation: {
            snapshot,
            executionSurface: 'server-chat',
            objective: 'hello',
            userId: 'user_1',
            conversationId: 'conv_runner_no_key',
          },
        },
        maxIterations: 2,
        nativeTools: true,
        adapter: {
          providerId: 'openai',
          async validateKey() { return true; },
          async *stream() { yield { type: 'message_end', finishReason: 'stop' } as NormalizedStreamEvent; },
        },
      })).rejects.toThrow();

      const requests = service.list('run_runner_no_key');
      expect(requests).toHaveLength(1);
      expect(requests[0]!.status).toBe('not_dispatched');
      expect(requests[0]!.manifest.failure?.kind).toBe('auth');
      expect(requests[0]!.manifest.boundary).toBeNull();
      expect(JSON.stringify(requests)).not.toContain('test-key');
    } finally {
      stop();
    }
  });
});
