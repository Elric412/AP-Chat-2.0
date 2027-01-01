import express from 'express';
import http from 'node:http';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter } from '../adapters/types';
import { runAgent, runChatTurn, telemetryOfRunError } from '../agent/runner';
import { getProviderCircuit, resetProviderCircuits } from '../engine/resilience';
import { credentialScope } from '../engine/provider-governor';
import { openrouterAdapter } from '../adapters/openrouter/adapter';
import { normalizeAndValidateToolCall } from '../agent/validate';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { DiagnosticCollector } from '../diagnostics/collector';
import { ServerDiagnosticStore } from '../diagnostics/store-server';
import { executeTool, getToolDefinition } from '../engine/tool-executor';
import { JS_WORKER_SOURCE } from '../sandbox/js-worker-source';
import { PYTHON_WORKER_SOURCE } from '../sandbox/python-worker-source';
import { createDiagnosticsRouter } from '../server/api/diagnostics-routes';
import { useAppStore } from '../store';
import { selectFreeBackendsForIntent } from '../web/free-backends';
import { SearchCache } from '../web/query-intelligence';
import { resetServerCapabilitiesCache } from '../adapters/provider-fetch';
import { createDiagnosticBridge } from '../diagnostics/bridge';
import { PTC_WORKER_SOURCE } from '../intelligence/ptc/worker-source';
import { ApiClient, isEndpointUnavailableError } from '../lib/api-client';
import { getErrorLog, resetErrorLogForTests } from '../lib/error-log';
import { sandboxManager } from '../sandbox/manager';
import { executeShellStages, parseShellScript } from '../sandbox/shell-command';
import { runSwarmTool } from '../swarm/tools/tool-runner';
import type { SwarmToolContext } from '../types/swarm/tools';
import { resetWebEngines } from '../web/engine';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetWebEngines();
  resetServerCapabilitiesCache();
  resetErrorLogForTests();
  resetProviderCircuits();
});

describe('runner timeout, watchdog, and iteration telemetry', () => {
  it('hands off immediately to watchdog on stream timeout without retrying the hung model', async () => {
    const requestedModels: string[] = [];
    const adapter: ProviderAdapter = {
      providerId: 'openai',
      async validateKey() { return true; },
      async *stream(_key, options) {
        requestedModels.push(options.model);
        if (options.model === 'hung-model') {
          await new Promise<void>((resolve) => {
            options.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new DOMException('Aborted', 'AbortError');
        }
        yield { type: 'delta_text', content: 'Recovered on backup model.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const result = await runAgent({
      provider: 'openai',
      model: 'hung-model',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      context: { conversationId: 'conv-timeout-handoff', signal: controller.signal, emit: () => undefined },
      maxIterations: 3,
      nativeTools: true,
      turnStallMs: 40,
      adapter,
      resolveApiKey: async () => 'test-key',
      watchdog: {
        enabled: true,
        stallMs: 40,
        maxHandoffs: 1,
        alternates: [{ provider: 'openai', model: 'backup-model' }],
      },
      signal: controller.signal,
    });

    expect(result.text).toBe('Recovered on backup model.');
    expect(requestedModels).toEqual(['hung-model', 'backup-model']);
  });

  it('bounds retry window by total wall time after a stall and preserves spent iterations on error', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const adapter: ProviderAdapter = {
      providerId: 'openai',
      async validateKey() { return true; },
      async *stream(_key, options) {
        attempts += 1;
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        if (attempts < 0) yield { type: 'message_end', finishReason: 'stop' };
        throw new DOMException('Aborted', 'AbortError');
      },
    };

    const controller = new AbortController();
    const runPromise = runAgent({
      provider: 'openai',
      model: 'hung-model',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      context: { conversationId: 'conv-wall-time', signal: controller.signal, emit: () => undefined },
      maxIterations: 3,
      nativeTools: true,
      turnStallMs: 45_000,
      adapter,
      resolveApiKey: async () => 'test-key',
      signal: controller.signal,
    });

    const settled = runPromise.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50_000);
    const error = await settled;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/timed out after 45s/i);
    // A 45s stall exceeds the 30s non-transient threshold, so it fails after 1 attempt instead of chaining retries.
    expect(attempts).toBe(1);
    expect(telemetryOfRunError(error)?.budget.spent.iterations).toBe(1);
  });
});

describe('diagnostics fingerprint export isolation', () => {
  it('excludes spans from unrelated traces when exporting by fingerprint', async () => {
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });
    const router = createDiagnosticsRouter({
      store: () => store,
      collector: () => collector,
      resolveActor: () => 'tenant_iso',
    });

    const app = express();
    app.use('/api', router);
    const server = await new Promise<http.Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const errRec = collector.record({
        level: 'error',
        category: 'runtime',
        event: 'run.failed',
        message: 'Provider stream timed out after 300s with no output',
        traceId: 'trace_failed',
        runId: 'run_failed',
        userId: 'tenant_iso',
        source: 'browser',
        component: 'local-chat-runner',
        operation: 'run.finish',
      });
      collector.recordSpan({
        spanId: 'span_failed_1',
        parentSpanId: null,
        traceId: 'trace_failed',
        runId: 'run_failed',
        userId: 'tenant_iso',
        source: 'browser',
        kind: 'run',
        name: 'agent.run',
        startTime: 100,
        endTime: 200,
        durationMs: 100,
        status: 'error',
      });
      collector.recordSpan({
        spanId: 'span_unrelated_1',
        parentSpanId: null,
        traceId: 'trace_unrelated',
        runId: 'run_unrelated',
        userId: 'tenant_iso',
        source: 'browser',
        kind: 'run',
        name: 'agent.run',
        startTime: 50,
        endTime: 90,
        durationMs: 40,
        status: 'cancelled',
      });
      await collector.flush();

      const fp = errRec!.fingerprint!;
      const res = await fetch(`http://127.0.0.1:${port}/api/diagnostics/export?fingerprint=${encodeURIComponent(fp)}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        records: Array<{ traceId: string }>;
        spans: Array<{ traceId: string; spanId: string }>;
        incidents: Array<{ fingerprint: string }>;
      };

      expect(body.records.map((r) => r.traceId)).toEqual(['trace_failed']);
      expect(body.spans.map((s) => s.spanId)).toEqual(['span_failed_1']);
      expect(body.incidents.map((i) => i.fingerprint)).toEqual([fp]);
    } finally {
      await collector.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});

describe('web_search schema, cache, and grant regressions', () => {
  it('coerces array domains into allow-list objects for web_search', () => {
    const def = getToolDefinition('web_search')!;
    const validated = normalizeAndValidateToolCall(
      {
        id: 'call-web-1',
        toolName: 'web_search',
        arguments: { query: 'typescript release notes', domains: ['typescriptlang.org'] },
      },
      [def],
    );
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.canonicalCall.arguments.domains).toEqual({ allow: ['typescriptlang.org'] });
    }
  });

  it('does not cache empty search hits when predicate rejects empty arrays', async () => {
    const cache = new SearchCache<string[]>(60_000, 10, (items) => items.length > 0);
    let attempt = 0;
    const loader = async () => {
      attempt += 1;
      return attempt === 1 ? [] : ['hit-1'];
    };

    expect(await cache.getOrRun('q', loader)).toEqual([]);
    expect(await cache.getOrRun('q', loader)).toEqual(['hit-1']);
    expect(attempt).toBe(2);
  });

  it('excludes non-CORS arXiv backend when selecting free browser backends', () => {
    const academicBrowser = selectFreeBackendsForIntent('academic', false).map((b) => b.backend.name);
    const academicServer = selectFreeBackendsForIntent('academic', true).map((b) => b.backend.name);
    expect(academicBrowser).not.toContain('arxiv');
    expect(academicServer).toContain('arxiv');
  });

  it('honors explicit webSearchEnabled grant in executeTool over store state', async () => {
    useAppStore.setState({ webSearchEnabled: false });
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes('en.wikipedia.org')) {
        return new Response(
          JSON.stringify({
            query: {
              search: [{ title: 'Vitest', snippet: 'Blazing fast unit test framework.' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ hits: [], RelatedTopics: [], items: [], objects: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const result = await executeTool(
      {
        id: 'call-grant-1',
        toolName: 'web_search',
        arguments: { query: 'what is vitest' },
        status: 'pending_approval',
      },
      'conv-grant-test',
      'msg-1',
      undefined,
      { webSearchEnabled: true },
    );

    expect(result.isError).toBe(false);
    expect(String(result.output)).toContain('Vitest');
  });
});

describe('sandbox worker compatibility', () => {
  it('keeps both worker scripts syntactically valid and supports Buffer and ESM imports in JS worker', async () => {
    expect(() => new vm.Script(PYTHON_WORKER_SOURCE)).not.toThrow();
    expect(() => new vm.Script(JS_WORKER_SOURCE)).not.toThrow();

    const posted: Array<Record<string, unknown>> = [];
    const context: Record<string, unknown> = {
      TextDecoder,
      TextEncoder,
      URL,
      URLSearchParams,
      Uint8Array,
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
      crypto: globalThis.crypto,
      postMessage: (msg: Record<string, unknown>) => {
        if (!msg.__stream) posted.push(msg);
      },
    };
    context.self = context;
    context.globalThis = context;

    vm.runInNewContext(JS_WORKER_SOURCE, context);
    const handler = context.onmessage as (ev: { data: Record<string, unknown> }) => Promise<void>;

    await handler({
      data: {
        id: 1,
        code: [
          "import fs from 'fs';",
          "import path from 'node:path';",
          "const encoded = Buffer.from('hello').toString('base64');",
          "fs.writeFileSync(path.join('dir', 'out.txt'), encoded);",
          "console.log(fs.readFileSync('dir/out.txt', 'utf8'));",
        ].join('\n'),
        files: [],
      },
    });

    expect(posted).toHaveLength(1);
    expect(posted[0]!.ok).toBe(true);
    expect(posted[0]!.stdout).toBe('aGVsbG8=');
    expect(posted[0]!.changedFiles).toEqual(['dir/out.txt']);

    const posted2: Array<Record<string, unknown>> = [];
    const context2: Record<string, unknown> = {
      TextDecoder,
      TextEncoder,
      URL,
      URLSearchParams,
      Uint8Array,
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
      crypto: globalThis.crypto,
      postMessage: (msg: Record<string, unknown>) => {
        if (!msg.__stream) posted2.push(msg);
      },
    };
    context2.self = context2;
    context2.globalThis = context2;
    vm.runInNewContext(JS_WORKER_SOURCE, context2);
    const handler2 = context2.onmessage as (ev: { data: Record<string, unknown> }) => Promise<void>;
    await handler2({
      data: {
        id: 2,
        code: [
          "const fs = require('fs');",
          "fs.writeFileSync('helper.js', 'exports.greet = function(n) { return \"hi \" + n; };');",
          "fs.writeFileSync('config.json', '{\"version\":2}');",
          "const helper = require('./helper.js');",
          "const cfg = require('./config.json');",
          "console.log(helper.greet('world') + ':' + cfg.version);",
        ].join('\n'),
        files: [],
      },
    });

    expect(posted2).toHaveLength(1);
    expect(posted2[0]!.ok).toBe(true);
    expect(posted2[0]!.stdout).toBe('hi world:2');

    const posted3: Array<Record<string, unknown>> = [];
    const context3: Record<string, unknown> = {
      TextDecoder,
      TextEncoder,
      URL,
      URLSearchParams,
      Uint8Array,
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
      crypto: globalThis.crypto,
      postMessage: (msg: Record<string, unknown>) => {
        if (!msg.__stream) posted3.push(msg);
      },
    };
    context3.self = context3;
    context3.globalThis = context3;
    vm.runInNewContext(JS_WORKER_SOURCE, context3);
    const handler3 = context3.onmessage as (ev: { data: Record<string, unknown> }) => Promise<void>;
    await handler3({
      data: {
        id: 3,
        code: 'function broken { return 1; }',
        files: [],
      },
    });
    expect(posted3).toHaveLength(1);
    expect(posted3[0]!.ok).toBe(false);
    expect(posted3[0]!.error).toBe("SyntaxError: Unexpected token '{'");
  });

  it('gives an actionable hint when PTC code calls require() while keeping require undefined', async () => {
    const messages: Array<Record<string, unknown>> = [];
    const ctx: Record<string, unknown> = {
      postMessage: (msg: Record<string, unknown>) => {
        if (msg.type === 'result') messages.push(msg);
      },
    };
    ctx.self = ctx;
    vm.runInNewContext(PTC_WORKER_SOURCE, ctx);
    const onmessage = ctx.onmessage as (ev: { data: Record<string, unknown> }) => void;

    onmessage({
      data: {
        type: 'run',
        id: 'ptc-req-1',
        code: 'const fs = require("fs"); return fs;',
        initialState: {},
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(messages).toHaveLength(1);
    expect(messages[0]!.ok).toBe(false);
    expect(String(messages[0]!.error)).toContain('ReferenceError');
    expect(String(messages[0]!.error)).toContain('tools.call');
  });
});

describe('static-host API 404 silence', () => {
  it('suppresses error-log noise for /api/intelligence/state, /api/artifacts, and /api/execution/runs 404s', async () => {
    resetErrorLogForTests();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } })),
    );

    const client = new ApiClient();
    const intel = await client.getIntelligenceState();
    expect(intel.available).toBe(false);

    const runs = await client.listExecutionRuns(50);
    expect(Array.isArray(runs)).toBe(true);

    await expect(client.getArtifact('art_missing')).rejects.toSatisfy(isEndpointUnavailableError);
    expect(getErrorLog()).toEqual([]);
  });
});

describe('skill companion file loading in browser executeTool', () => {
  it('reads companion files of imported skills using bare or prefixed paths', async () => {
    const bare = await executeTool({
      id: 'call-skill-bare',
      toolName: 'read_skill_file',
      arguments: { skill: 'make-interfaces-feel-better', path: 'di-motion.md' },
      status: 'pending_approval',
    });
    expect(bare.isError).toBe(false);
    expect(String(bare.output)).toContain('<skill_file');
    expect(String(bare.output)).toContain('path="di-motion.md"');

    const prefixed = await executeTool({
      id: 'call-skill-prefixed',
      toolName: 'read_skill_file',
      arguments: { skill: 'Make Interfaces Feel Better', path: 'make-interfaces-feel-better/di-motion.md' },
      status: 'pending_approval',
    });
    expect(prefixed.isError).toBe(false);
    expect(String(prefixed.output)).toContain('path="di-motion.md"');

    const loaded = await executeTool({
      id: 'call-skill-load',
      toolName: 'load_skill',
      arguments: { name: 'systematic-debugging' },
      status: 'pending_approval',
    });
    expect(loaded.isError).toBe(false);
    expect(String(loaded.output)).toContain('find-polluter.sh');
  });
});

describe('shell /dev/null redirects and fast local shell', () => {
  it('parses and executes 2>/dev/null, >/dev/null, &>/dev/null, and preserves echo 2 > out.txt', async () => {
    const files = new Map<string, string>();
    const host = {
      async run(command: string) {
        if (command === 'noisy') return { status: 'success', stdout: 'good', stderr: 'noise' };
        if (command.startsWith('echo ')) return { status: 'success', stdout: command.slice(5), stderr: '' };
        return { status: 'error', stdout: 'partial', stderr: 'err-detail', error: 'err-detail' };
      },
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => { files.set(p, c); },
    };

    const p1 = parseShellScript('noisy > out.txt 2>/dev/null');
    expect(p1.ok).toBe(true);
    if (p1.ok) {
      const res = await executeShellStages(p1.stages, host);
      expect(res.status).toBe('success');
      expect(res.stderr).toBe('');
      expect(files.get('out.txt')).toBe('good');
    }

    const p2 = parseShellScript('noisy &>/dev/null');
    expect(p2.ok).toBe(true);
    if (p2.ok) {
      const res = await executeShellStages(p2.stages, host);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
    }

    const p3 = parseShellScript('echo 2 > num.txt');
    expect(p3.ok).toBe(true);
    if (p3.ok) {
      await executeShellStages(p3.stages, host);
      expect(files.get('num.txt')).toBe('2');
    }
  });

  it('executes non-Python shell commands in browser sandboxManager without Pyodide or Web Worker', async () => {
    const conv = 'conv-local-shell-reg';
    sandboxManager.reset(conv);

    const mk = await sandboxManager.runShell(conv, 'mkdir -p work/sub');
    expect(mk.status).toBe('success');

    sandboxManager.writeFile(conv, 'work/sub/notes.txt', 'alpha\nbeta\nalpha second\n');

    const ls = await sandboxManager.runShell(conv, 'ls work/sub');
    expect(ls.status).toBe('success');
    expect(ls.stdout).toBe('notes.txt');

    const grep = await sandboxManager.runShell(conv, 'grep -n alpha work/sub/notes.txt');
    expect(grep.status).toBe('success');
    expect(grep.stdout).toBe('1:alpha\n3:alpha second');

    const wc = await sandboxManager.runShell(conv, 'wc -l work/sub/notes.txt');
    expect(wc.status).toBe('success');
    expect(wc.stdout).toBe('3 work/sub/notes.txt');

    const found = await sandboxManager.runShell(conv, 'find work -name "*.txt"');
    expect(found.status).toBe('success');
    expect(found.stdout).toContain('work/sub/notes.txt');

    sandboxManager.reset(conv);
  });
});

describe('diagnostics stall severity and swarm search aliases', () => {
  it('records slow_but_progressing run_stalled events as warn and heartbeat_lost as error', async () => {
    const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
    const collector = new DiagnosticCollector({ store, level: 'debug' });
    const bridge = createDiagnosticBridge({
      traceContext: { traceId: 'trace-stall-1', spanId: 'span-stall-1', runId: 'run-stall-1', source: 'browser' },
      collector,
    });

    bridge.handleEvent({
      type: 'run_stalled',
      classification: 'slow_but_progressing',
      stage: 'model_stream',
      stalledMs: 120_000,
      evidence: ['Model stream active'],
    });
    bridge.handleEvent({
      type: 'run_stalled',
      classification: 'heartbeat_lost',
      stage: 'model_stream',
      stalledMs: 240_000,
      evidence: ['Deadline expired'],
    });
    await collector.flush();

    const page = await store.queryRecords({ component: 'progress-monitor' });
    const stalled = page.items.filter((r) => r.event === 'run.stalled');
    const slow = stalled.find((r) => r.operation === 'slow_but_progressing');
    const lost = stalled.find((r) => r.operation === 'heartbeat_lost');
    expect(slow?.level).toBe('warn');
    expect(lost?.level).toBe('error');

    await collector.shutdown();
    store.close();
  });

  it('normalizes web_search aliases (q, search_query, queries) in runSwarmTool', async () => {
    const seenQueries: string[] = [];
    const controller = new AbortController();
    const makeCtx = (): SwarmToolContext => ({
      runId: 'run-swarm-test-1' as SwarmToolContext['runId'],
      agentId: 'agent-1' as SwarmToolContext['agentId'],
      conversationId: 'conv-swarm-test-1',
      taskId: 'task-1' as SwarmToolContext['taskId'],
      capabilities: ['web_search'],
      signal: controller.signal,
    });

    for (const args of [
      { q: 'vitest browser mode' },
      { search_query: 'esbuild import.meta.glob' },
      { queries: ['sqlite wal mode'] },
    ]) {
      const obs = await runSwarmTool(
        { id: 'c1', tool: 'web_search', args, raw: '' },
        makeCtx(),
        {
          webSearch: async (q) => {
            seenQueries.push(q);
            return { ok: true, summary: `results for ${q}` };
          },
        },
      );
      expect(obs.ok).toBe(true);
    }

    expect(seenQueries).toEqual([
      'vitest browser mode',
      'esbuild import.meta.glob',
      'sqlite wal mode',
    ]);
  });
});

describe('provider circuit breaker regressions', () => {
  it('does not trip the circuit breaker across 5+ transient retries within one turn', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const adapter: ProviderAdapter = {
      providerId: 'openrouter',
      async validateKey() { return true; },
      async *stream() {
        attempts += 1;
        if (attempts <= 5) {
          yield {
            type: 'error',
            error: {
              type: 'server',
              message: 'Provider returned error',
              retryable: true,
              httpStatus: 502,
              providerId: 'openrouter',
            },
          };
          return;
        }
        yield { type: 'delta_text', content: 'Recovered after 5 upstream 502s' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const runPromise = runChatTurn({
      provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      adapter,
      resolveApiKey: async () => 'sk-or-test-key',
      context: { conversationId: 'conv-or-retry', signal: controller.signal, emit: () => undefined },
      maxIterations: 1,
      nativeTools: true,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(60_000);
    const result = await runPromise;

    expect(attempts).toBe(6);
    expect(result.text).toBe('Recovered after 5 upstream 502s');
    const cb = getProviderCircuit(credentialScope('openrouter', 'sk-or-test-key'));
    expect(cb.currentState).toBe('closed');
    expect(cb.stats.failureCount).toBe(0);
  });

  it('waits out an open circuit cooldown when no watchdog failover is configured and probes half-open', async () => {
    vi.useFakeTimers();
    const scope = credentialScope('openrouter', 'sk-or-open-key');
    const cb = getProviderCircuit(scope);
    for (let i = 0; i < 5; i++) {
      await expect(
        cb.execute(async () => {
          throw Object.assign(new Error('Provider returned error'), { status: 503 });
        }),
      ).rejects.toThrow();
    }
    expect(cb.currentState).toBe('open');

    let attempts = 0;
    const adapter: ProviderAdapter = {
      providerId: 'openrouter',
      async validateKey() { return true; },
      async *stream() {
        attempts += 1;
        yield { type: 'delta_text', content: 'Probe succeeded' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const runPromise = runChatTurn({
      provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      adapter,
      resolveApiKey: async () => 'sk-or-open-key',
      context: { conversationId: 'conv-or-cooldown', signal: controller.signal, emit: () => undefined },
      maxIterations: 1,
      nativeTools: true,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(21_000);
    const result = await runPromise;

    expect(attempts).toBe(1);
    expect(result.text).toBe('Probe succeeded');
    expect(cb.currentState).toBe('closed');
  });

  it('hands off immediately via watchdog when the primary provider circuit is already open', async () => {
    const scope = credentialScope('google', '');
    const cb = getProviderCircuit(scope);
    for (let i = 0; i < 5; i++) {
      await expect(
        cb.execute(async () => {
          throw Object.assign(new Error('Service unavailable'), { status: 503 });
        }),
      ).rejects.toThrow();
    }
    expect(cb.currentState).toBe('open');

    const requestedModels: string[] = [];
    const adapter: ProviderAdapter = {
      providerId: 'google',
      async validateKey() { return true; },
      async *stream(_key, options) {
        requestedModels.push(options.model);
        yield { type: 'delta_text', content: 'Backup provider succeeded' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const result = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      adapter,
      context: { conversationId: 'conv-or-watchdog', signal: controller.signal, emit: () => undefined },
      maxIterations: 2,
      nativeTools: true,
      watchdog: {
        enabled: true,
        maxHandoffs: 1,
        alternates: [{ provider: 'ollama', model: 'llama3.2' }],
      },
      signal: controller.signal,
    });

    expect(result.text).toBe('Backup provider succeeded');
    expect(requestedModels).toEqual(['llama3.2']);
  });

  it('preserves Retry-After header and OpenRouter metadata.raw details in openrouterAdapter', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '14' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: {
                message: 'Provider returned error',
                code: 502,
                metadata: { raw: 'upstream connection reset' },
              },
            }),
            { status: 502, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const events429 = [];
    for await (const ev of openrouterAdapter.stream('sk-or-test', {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: DEFAULT_PARAMETERS,
    })) {
      events429.push(ev);
    }
    expect(events429[0]).toMatchObject({
      type: 'error',
      error: { type: 'rate_limit', httpStatus: 429, retryAfterMs: 14_000, retryable: true },
    });

    const events502 = [];
    for await (const ev of openrouterAdapter.stream('sk-or-test', {
      model: 'deepseek/deepseek-v4.1-flash-1017',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: DEFAULT_PARAMETERS,
    })) {
      events502.push(ev);
    }
    expect(events502[0]).toMatchObject({
      type: 'error',
      error: {
        type: 'server',
        httpStatus: 502,
        retryable: true,
        message: 'Provider returned error: upstream connection reset',
      },
    });
  });
});
