import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DurableStore } from '../server/storage/durable-store';
import type { DurableArtifact, DurableRun, DurableTask, RunEvent } from '../server/types';
import type { MessageNode, ToolCall, ToolResult } from '../types/messages';
import { VerificationCache } from '../swarm/verification/verification-cache';
import { MemoryQueryCache, createContentAddressedQueryKey } from '../swarm/oqr/query-cache';
import { globalCacheMetrics } from '../lib/cache-metrics';
import type { VerificationInput, VerificationResult } from '../types/swarm/verification';
import { sanitizeGeminiSchema, toGoogleFunctionDeclarations, toOpenAITool } from '../agent/native';
import {
  callSignature,
  normalizeAndValidateToolCall,
  resolveToolName,
  validateToolArguments,
} from '../agent/validate';
import { estimateTokens } from '../agent/context-manager';
import { summarizeThought } from '../engine/timeline-builder';
import { searchModels } from '../lib/model-search';
import type { ComposerModel } from '../lib/models';
import type { ToolDefinition } from '../types/tools';
import type { AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

const agentHarness = vi.hoisted(() => ({
  turns: [] as Array<{
    text: string;
    toolCalls?: Array<{ id: string; toolName: string; arguments: unknown }>;
  }>,
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream() {
      const turn = agentHarness.turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'done' };
        return;
      }
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      for (const call of turn.toolCalls ?? []) {
        yield { type: 'tool_call', toolCall: call };
      }
    },
  }),
}));

vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRun(id: string, userId: string, conversationId: string, createdAt = 1): DurableRun {
  return {
    id,
    userId,
    conversationId,
    type: 'chat',
    status: 'running',
    createdAt,
    startedAt: createdAt,
    updatedAt: createdAt,
    finishedAt: null,
    leaseExpiresAt: null,
    workerId: null,
    version: 1,
    error: null,
    cancellationRequested: false,
    paused: false,
    config: {
      modelId: 'gpt-4o',
      providerId: 'openai',
      parameters: {},
    },
    input: {
      text: 'hello',
      parentId: null,
      rootNodeId: 'root-1',
      history: [],
    },
    output: {},
    tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
    cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
  };
}

function makeMessage(id: string, conversationId: string, timestamp: number, deleted = false): MessageNode {
  return {
    id,
    conversationId,
    branchId: 'branch-main',
    role: 'user',
    content: [{ type: 'text', text: `msg-${id}` }],
    status: 'complete',
    timestamp,
    parentId: null,
    childIds: [],
    activeChildIndex: 0,
    model: 'gpt-4o',
    provider: 'openai',
    _deleted: deleted,
  } as unknown as MessageNode;
}

describe('performance & correctness regressions', () => {
  afterEach(() => {
    agentHarness.turns = [];
  });

  describe('DurableStore journal-only flush & secondary indexes', () => {
    it('skips snapshot rewrites on subsequent appendEvent flushes while persisting journal events', () => {
      const dir = tempDir('apchat-durable-perf-');
      const store = new DurableStore(dir);
      store.putRun(makeRun('run-1', 'user-a', 'conv-1', 100));
      store.flushSync();

      const snapshotPath = path.join(dir, 'durable-store.json');
      const initialStat = fs.statSync(snapshotPath);

      const writes: string[] = [];
      const originalWrite = fs.writeFileSync;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
        writes.push(String(args[0]));
        return originalWrite(...args);
      });

      try {
        for (let i = 0; i < 5; i++) {
          const ev: RunEvent = {
            schemaVersion: 1,
            id: `ev-${i}`,
            runId: 'run-1',
            sequence: 0,
            type: 'text_delta',
            payload: { runId: 'run-1', delta: `chunk-${i}` },
            createdAt: 200 + i,
          };
          store.appendEvent(ev);
        }
        store.flushSync();
      } finally {
        writeSpy.mockRestore();
      }

      const afterStat = fs.statSync(snapshotPath);
      expect(afterStat.mtimeMs).toBe(initialStat.mtimeMs);
      expect(writes.some((p) => p.includes('durable-store.json'))).toBe(false);

      const reloaded = new DurableStore(dir);
      const events = reloaded.getEvents('run-1');
      expect(events).toHaveLength(5);
      expect(events.map((e) => (e.payload as { delta: string }).delta)).toEqual([
        'chunk-0',
        'chunk-1',
        'chunk-2',
        'chunk-3',
        'chunk-4',
      ]);
      expect(reloaded.getEvents('run-1', 3).map((e) => e.sequence)).toEqual([4, 5]);
    });

    it('keeps secondary indexes consistent across puts, soft deletes, and reload', () => {
      const dir = tempDir('apchat-durable-idx-');
      const store = new DurableStore(dir);

      store.putRun(makeRun('r1', 'u1', 'c1', 10));
      store.putRun(makeRun('r2', 'u1', 'c2', 20));
      store.putRun(makeRun('r3', 'u2', 'c1', 30));

      const task1: DurableTask = {
        id: 't1',
        runId: 'r1',
        parentTaskId: null,
        name: 'Task 1',
        description: '',
        status: 'pending',
        assignedAgentId: null,
        dependencies: [],
        attempt: 0,
        maxAttempts: 2,
        workerId: null,
        leaseExpiresAt: null,
        input: {},
        output: null,
        error: null,
        createdAt: 1,
        startedAt: null,
        finishedAt: null,
      };
      const task2: DurableTask = { ...task1, id: 't2', runId: 'r2' };
      store.putTask(task1);
      store.putTask(task2);

      store.putMessage(makeMessage('m1', 'c1', 2));
      store.putMessage(makeMessage('m2', 'c1', 1));
      store.putMessage(makeMessage('m3', 'c1', 3, true));
      store.putMessages([
        makeMessage('m4', 'c2', 1),
        makeMessage('m2', 'c1', 1, true),
      ]);

      const art1: DurableArtifact = {
        id: 'a1',
        runId: 'r1',
        conversationId: 'c1',
        type: 'text',
        title: 'Art 1',
        content: 'alpha',
        version: 1,
        mimeType: 'text/plain',
        createdAt: 1,
      };
      const art2: DurableArtifact = { ...art1, id: 'a2', runId: 'r2', conversationId: 'c2' };
      store.putArtifact(art1);
      store.putArtifact(art2);

      store.putBlackboardEntry('r1', { key: 'plan', value: 'v1', authorAgentId: 'a', updatedAt: 1 } as never);
      store.putAgentMessage({ id: 'am1', runId: 'r1', fromAgentId: 'a', toAgentId: 'b', content: 'hi', timestamp: 2 } as never);
      store.putAgentMessage({ id: 'am2', runId: 'r2', fromAgentId: 'a', toAgentId: 'b', content: 'yo', timestamp: 1 } as never);

      expect(store.listRuns({ userId: 'u1' }).map((r) => r.id)).toEqual(['r2', 'r1']);
      expect(store.listRuns({ conversationId: 'c1' }).map((r) => r.id)).toEqual(['r3', 'r1']);
      expect(store.listRuns({ userId: 'u1', conversationId: 'c1' }).map((r) => r.id)).toEqual(['r1']);
      expect(store.listTasksByRun('r1').map((t) => t.id)).toEqual(['t1']);
      expect(store.getMessagesByConversation('c1').map((m) => m.id)).toEqual(['m1']);
      expect(store.listArtifacts('r1').map((a) => a.id)).toEqual(['a1']);
      expect(store.listArtifacts(undefined, 'c2').map((a) => a.id)).toEqual(['a2']);
      expect(store.getBlackboardEntries('r1')).toHaveLength(1);
      expect(store.getAgentMessages('r1').map((m) => m.id)).toEqual(['am1']);

      store.flushSync();
      const reloaded = new DurableStore(dir);
      expect(reloaded.getMessagesByConversation('c1').map((m) => m.id)).toEqual(['m1']);
      expect(reloaded.listRuns({ userId: 'u1' }).map((r) => r.id)).toEqual(['r2', 'r1']);
      expect(reloaded.listArtifacts('r1').map((a) => a.id)).toEqual(['a1']);
    });
  });

  describe('VerificationCache & MemoryQueryCache', () => {
    it('isolates verification keys by scopeKey and metadata with 128-bit hashes', () => {
      const cache = new VerificationCache({ maxEntries: 2 });
      const baseInput: VerificationInput = {
        problem: 'verify output',
        candidate: {
          content: 'answer',
          metadata: { version: 1 },
          citations: [{ url: 'https://example.com', title: 'Ex' }],
        },
        criteria: [{ id: 'c1', name: 'accuracy', description: 'check accuracy' }],
      };

      const keyUserA = cache.computeKey(baseInput, 'user-a');
      const keyUserB = cache.computeKey(baseInput, 'user-b');
      const keyDiffMeta = cache.computeKey(
        {
          ...baseInput,
          candidate: { ...baseInput.candidate, metadata: { version: 2 } },
        },
        'user-a',
      );

      expect(keyUserA).toMatch(/^[0-9a-f]{32}$/);
      expect(keyUserA).not.toBe(keyUserB);
      expect(keyUserA).not.toBe(keyDiffMeta);
    });

    it('enforces true LRU promotion, single-flight coalescing, and metrics reporting', async () => {
      globalCacheMetrics.reset('verification');
      globalCacheMetrics.reset('oqr_query');

      const vCache = new VerificationCache({ maxEntries: 2 });
      const resultStub = (score: number): VerificationResult => ({
        id: `vr-${score}`,
        status: 'accepted',
        overallScore: score,
        criteriaScores: [],
        deterministicChecks: [],
        decision: 'accept',
        feedback: 'ok',
        strengths: [],
        weaknesses: [],
        gaps: [],
        evaluations: 1,
        latencyMs: 1,
        scoreMethod: 'heuristic_deterministic',
        calibrated: true,
        verifiedAt: Date.now(),
        cached: false,
      });

      vCache.set('k1', resultStub(1));
      vCache.set('k2', resultStub(2));
      // Touch k1 so k2 becomes least-recently used.
      expect(vCache.get('k1')?.overallScore).toBe(1);
      vCache.set('k3', resultStub(3));

      expect(vCache.get('k2')).toBeNull();
      expect(vCache.get('k1')?.overallScore).toBe(1);
      expect(vCache.get('k3')?.overallScore).toBe(3);

      let computeCalls = 0;
      const compute = async () => {
        computeCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return resultStub(99);
      };
      const [first, second] = await Promise.all([
        vCache.getOrCompute('flight-1', compute),
        vCache.getOrCompute('flight-1', compute),
      ]);
      expect(computeCalls).toBe(1);
      expect(first.result.overallScore).toBe(99);
      expect(second.cacheHit).toBe(true);
      expect(vCache.stats().coalesced).toBe(1);
      expect(globalCacheMetrics.stats('verification').coalesced).toBe(1);
      expect(globalCacheMetrics.stats('verification').evictions).toBe(2);

      const qCache = new MemoryQueryCache(2, 20);
      const qKeyA = createContentAddressedQueryKey('grep', 'foo bar', { 'a.ts': 'h1' });
      const qKeyB = createContentAddressedQueryKey('grep', 'foo  bar', { 'a.ts': 'h1' });
      expect(qKeyA).toBe(qKeyB);
      expect(qKeyA).toMatch(/^[0-9a-f]{32}$/);

      await qCache.getOrCompute('q1', ['file:a'], async () => 'val-1');
      await qCache.getOrCompute('q2', ['file:b'], async () => 'val-2');
      // Promote q1 then evict q2 when inserting q3.
      expect(qCache.get('q1')?.value).toBe('val-1');
      await qCache.getOrCompute('q3', ['file:c'], async () => 'val-3');
      expect(qCache.get('q2')).toBeNull();
      expect(qCache.get('q1')?.value).toBe('val-1');

      expect(qCache.invalidateDependency('file:a')).toBe(1);
      expect(qCache.get('q1')).toBeNull();

      await new Promise((r) => setTimeout(r, 30));
      expect(qCache.get('q3')).toBeNull();
      expect(globalCacheMetrics.stats('oqr_query').invalidations).toBe(1);
      expect(globalCacheMetrics.stats('oqr_query').evictions).toBeGreaterThanOrEqual(2);
    });
  });

  describe('Tool schema caching, validation & callSignature parity', () => {
    it('isolates depth-0 vs nested empty object handling in sanitizeGeminiSchema', () => {
      const emptyObjectNode = { type: 'object', description: 'Metadata bag', properties: {} };
      const rootTool: ToolDefinition = {
        name: 'ping',
        description: 'Ping',
        requiresApproval: false,
        parameters: emptyObjectNode,
      };
      const nestedTool: ToolDefinition = {
        name: 'submit',
        description: 'Submit',
        requiresApproval: false,
        parameters: {
          type: 'object',
          properties: {
            meta: emptyObjectNode,
          },
          required: ['meta'],
        },
      };

      // Sanitize as root first, then reuse the same shared node nested inside another schema.
      expect(sanitizeGeminiSchema(emptyObjectNode, 0)).toBeUndefined();
      const decls = toGoogleFunctionDeclarations([rootTool, nestedTool]) as {
        functionDeclarations: Array<Record<string, unknown>>;
      };
      expect(decls.functionDeclarations[0]).not.toHaveProperty('parameters');
      expect(decls.functionDeclarations[1].parameters).toEqual({
        type: 'object',
        properties: {
          meta: {
            type: 'string',
            description: 'Metadata bag (Serialize as a valid JSON object string.)',
          },
        },
        required: ['meta'],
      });

      // Returning shallow top-level copies prevents caller mutations from corrupting cached defs.
      const wireA = toOpenAITool(nestedTool);
      wireA.type = 'mutated';
      expect(toOpenAITool(nestedTool).type).toBe('function');
    });

    it('preserves alias resolution, argument normalization fast-path, and order-independent signatures', () => {
      const readTool: ToolDefinition = {
        name: 'read_file',
        description: 'Read a file',
        requiresApproval: false,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            offset: { type: 'integer' },
          },
          required: ['path'],
        },
      };
      const writeTool: ToolDefinition = {
        name: 'write_file',
        description: 'Write a file',
        requiresApproval: false,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['path', 'content'],
        },
      };

      expect(resolveToolName('cat', [readTool]).resolvedDef?.name).toBe('read_file');
      expect(resolveToolName('red_file', [readTool]).resolvedDef?.name).toBe('read_file');

      const direct = validateToolArguments(readTool, { path: 'src/index.ts', offset: 1 });
      expect(direct.ok).toBe(true);
      expect(direct.repairs).toEqual([]);
      expect(direct.value).toEqual({ path: 'src/index.ts', offset: 1 });

      const wrapped = normalizeAndValidateToolCall(
        {
          toolName: 'save_file',
          arguments: { arguments: { file_path: 'out.txt', text: '' } },
        },
        [readTool, writeTool],
      );
      expect(wrapped.ok).toBe(true);
      expect(wrapped.toolDefinition?.name).toBe('write_file');
      expect(wrapped.canonicalCall.arguments).toEqual({ path: 'out.txt', content: '' });

      expect(callSignature('read_file', { b: 2, a: 1 })).toBe(callSignature('read_file', { a: 1, b: 2 }));
      expect(callSignature('read_file', { z: 9 })).toBe('read_file:{"z":9}');
      expect(callSignature('ping', {})).toBe('ping:{}');
    });

    it('keeps estimateTokens and summarizeThought exact without extra allocations', () => {
      const singleArg = '{"path":"a.ts"}';
      const messages: StreamMessage[] = [
        { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '' }],
          toolCalls: [{ id: '1', name: 'read_file', arguments: singleArg }],
        },
      ];
      expect(estimateTokens(messages, 4)).toBe(Math.ceil((11 + singleArg.length + 'read_file'.length) / 4));

      const multiLine = '\n\n  ## **Inspect** `runner.ts` safely. Next sentence should be ignored.\nSecond line details.';
      expect(summarizeThought(multiLine)).toBe('Inspect runner.ts safely.');
      expect(summarizeThought('   \n  ')).toBe('');
    });
  });

  describe('runAgent O(1) anti-loop & incremental checkpoints', () => {
    it('reuses identical read observations across turns and invalidates after a mutation', async () => {
      let readCount = 0;
      let fileContent = 'v1';
      const readTool: AgentTool = {
        definition: {
          name: 'read_file',
          description: 'Read a file',
          sideEffect: 'none',
          parallelSafe: true,
          requiresApproval: false,
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
        execute: async (call: ToolCall): Promise<ToolResult> => {
          readCount++;
          return { toolCallId: call.id, output: `${fileContent}:${call.arguments.path}`, isError: false };
        },
      };

      const writeTool: AgentTool = {
        definition: {
          name: 'write_file',
          description: 'Write a file',
          sideEffect: 'filesystem',
          parallelSafe: false,
          requiresApproval: false,
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          },
        },
        execute: async (call: ToolCall): Promise<ToolResult> => {
          fileContent = String(call.arguments.content);
          return {
            toolCallId: call.id,
            output: { message: `wrote ${call.arguments.path}`, changedFiles: [String(call.arguments.path)] },
            isError: false,
          };
        },
      };

      agentHarness.turns = [
        { text: '', toolCalls: [{ id: 'c1', toolName: 'read_file', arguments: { path: 'a.txt' } }] },
        { text: '', toolCalls: [{ id: 'c2', toolName: 'read_file', arguments: { path: 'a.txt' } }] },
        { text: '', toolCalls: [{ id: 'c3', toolName: 'read_file', arguments: { path: 'a.txt' } }] },
        { text: '', toolCalls: [{ id: 'c4', toolName: 'write_file', arguments: { path: 'a.txt', content: 'v2' } }] },
        { text: '', toolCalls: [{ id: 'c5', toolName: 'read_file', arguments: { path: 'a.txt' } }] },
        { text: 'finished' },
      ];

      const checkpoints: Array<{ turn: number; sigs: string[]; outputs: string[] }> = [];
      const controller = new AbortController();
      const result = await runAgent({
        provider: 'openai',
        model: 'test-model',
        resolveApiKey: async () => 'test-key',
        parameters: DEFAULT_PARAMETERS,
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'sys' }] },
          { role: 'user', content: [{ type: 'text', text: 'run' }] },
        ],
        tools: [readTool, writeTool],
        context: { conversationId: 'conv-perf', signal: controller.signal, emit: () => undefined },
        maxIterations: 8,
        nativeTools: true,
        signal: controller.signal,
        onCheckpoint: (cp) => {
          checkpoints.push({
            turn: cp.turn,
            sigs: cp.invocations.map((i) => i.signature),
            outputs: cp.invocations.map((i) => i.output),
          });
        },
      });

      expect(result.text).toBe('finished');
      expect(readCount).toBe(3);
      expect(result.invocations.map((i) => i.status)).toEqual(['success', 'success', 'reused', 'success', 'success']);
      expect(checkpoints.length).toBeGreaterThanOrEqual(5);
      const lastCp = checkpoints[checkpoints.length - 1]!;
      expect(lastCp.outputs).toHaveLength(5);
      expect(lastCp.outputs[4]).toContain('v2:a.txt');
      expect(lastCp.outputs[4]).not.toContain('v1:a.txt');
    });
  });

  describe('model-search catalog caching', () => {
    it('matches exact, squashed, and updated catalog lists consistently', () => {
      const m1: ComposerModel = {
        key: 'openai/gpt-4o',
        name: 'GPT-4o',
        fullName: 'openai/gpt-4o',
        company: 'OpenAI',
        provider: 'openai',
        aliases: ['gpt4o'],
        thinkingLevels: ['none'],
      };
      const m2: ComposerModel = {
        key: 'anthropic/claude-3-5-sonnet',
        name: 'Claude 3.5 Sonnet',
        fullName: 'anthropic/claude-3-5-sonnet',
        company: 'Anthropic',
        provider: 'anthropic',
        aliases: ['sonnet-3.5'],
        thinkingLevels: ['none'],
      };
      const catalog = [m1, m2];

      expect(searchModels(catalog, 'gpt4o').map((m) => m.key)).toEqual(['openai/gpt-4o']);
      expect(searchModels(catalog, 'sonnet 3.5').map((m) => m.key)).toEqual(['anthropic/claude-3-5-sonnet']);

      const updatedCatalog: ComposerModel[] = [
        ...catalog,
        {
          key: 'google/gemini-2.5-pro',
          name: 'Gemini 2.5 Pro',
          fullName: 'google/gemini-2.5-pro',
          company: 'Google',
          provider: 'google',
          aliases: ['gemini-pro'],
          thinkingLevels: ['none', 'low', 'medium', 'high'],
        },
      ];
      expect(searchModels(updatedCatalog, 'gemini 2.5').map((m) => m.key)).toEqual(['google/gemini-2.5-pro']);
    });
  });
});
