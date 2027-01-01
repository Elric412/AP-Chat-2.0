// @vitest-environment jsdom
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { PYTHON_WORKER_SOURCE } from '../sandbox/python-worker-source';
import { JS_WORKER_SOURCE } from '../sandbox/js-worker-source';
import { PTC_WORKER_SOURCE } from '../intelligence/ptc/worker-source';
import {
  LlmOutputError,
  proposeClaims,
  verifyProposals,
  type LlmClient,
  type WindowEvent,
} from '../memory/palimpsest/llm';
import { googleAdapter } from '../adapters/google/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { reportMemoryDegradation, subscribeDegradation } from '../lib/degradation';
import { getErrorLog, resetErrorLogForTests } from '../lib/error-log';
import { useAppStore } from '../store';
import { isSharedGeminiKeyEnabled, getSharedGeminiApiKey } from '../server/api/gemini-stream';
import { resetServerCapabilitiesCache } from '../adapters/provider-fetch';
import { createBrowserResearchModel } from '../research/browser-model';
import { runAgentLLM } from '../swarm/agent-llm';
import { useAvailableProviders } from '../hooks/use-available-providers';
import { validateToolArguments } from '../agent/validate';
import { getToolDefinition } from '../tools/registry';
import { dispatchSandboxTool } from '../sandbox/tools';
import { sandboxManager } from '../sandbox/manager';
import { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';
import { runAgent } from '../agent/runner';
import type { AgentTool } from '../agent/types';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import { KeyManagement } from '../components/vault/KeyManagement';

function sseResponse(lines: string[]): Response {
  const payload = lines.join('\n');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

afterEach(() => {
  resetServerCapabilitiesCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Worker bundle JS syntax regression', () => {
  it('parses PYTHON_WORKER_SOURCE, JS_WORKER_SOURCE, and PTC_WORKER_SOURCE without SyntaxError', () => {
    expect(() => new vm.Script(PYTHON_WORKER_SOURCE, { filename: 'python-worker.js' })).not.toThrow();
    expect(() => new vm.Script(JS_WORKER_SOURCE, { filename: 'js-worker.js' })).not.toThrow();
    expect(() => new vm.Script(PTC_WORKER_SOURCE, { filename: 'ptc-worker.js' })).not.toThrow();
    expect(PYTHON_WORKER_SOURCE).toContain('await py.runPythonAsync(String.raw`');
    expect(PYTHON_WORKER_SOURCE).not.toContain('\\`');
  });
});

describe('Palimpsest extraction & Gemini thinking budget resilience', () => {
  const windowEvents: WindowEvent[] = [
    {
      id: 'evt-1',
      seq: 1,
      occurredAt: '2026-11-29T10:00:00.000Z',
      principal: { kind: 'user' },
      contentText: 'I prefer pnpm over npm.',
    },
  ];

  it('unwraps wrapped JSON objects and code fences for proposer and verifier outputs', async () => {
    const wrappedClient: LlmClient = {
      complete: async ({ system }) => {
        if (system.includes('verify whether')) {
          return '```json\n{"verdicts":[{"entailed":"yes","attribution_ok":true,"temporal_ok":true,"polarity_ok":true,"reason":"explicit"}]}\n```';
        }
        return '{"proposals":[{"subject":{"name":"User","kind":"person"},"predicate":"prefers","object":{"type":"string","value":"pnpm"},"claimantEventId":"evt-1","evidence":[{"eventId":"evt-1"}],"confidence":0.95}]}';
      },
    };

    const { proposals } = await proposeClaims(wrappedClient, windowEvents);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.predicate).toBe('prefers');

    const { verdicts } = await verifyProposals(wrappedClient, windowEvents, proposals);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]?.entailed).toBe('yes');
  });

  it('treats empty JSON object {} as empty proposals and still rejects pure prose', async () => {
    const emptyObjClient: LlmClient = { complete: async () => '{}' };
    const emptyResult = await proposeClaims(emptyObjClient, windowEvents);
    expect(emptyResult.proposals).toEqual([]);

    const proseClient: LlmClient = { complete: async () => 'No memorable facts were shared in this message.' };
    await expect(proposeClaims(proseClient, windowEvents)).rejects.toBeInstanceOf(LlmOutputError);
  });

  it('disables or minimizes Gemini thinking budget when thinkingEnabled is false', async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        if (init?.body) capturedBody = JSON.parse(init.body) as Record<string, unknown>;
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"[]"}]},"finishReason":"STOP"}]}',
          '',
        ]);
      }),
    );

    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: '[]' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false, maxOutputTokens: 4096 },
    })) {
      // drain
    }

    const genConfig = capturedBody.generationConfig as Record<string, unknown>;
    expect(genConfig.thinkingConfig).toEqual({ thinkingBudget: 0, includeThoughts: false });
  });

  it('does not trigger memory-unavailable recall notice for optional deep-extraction failures', () => {
    const notices: Array<{ title: string; detail: string }> = [];
    const unsubscribe = subscribeDegradation((notice) => notices.push(notice));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    reportMemoryDegradation('deep-extraction', new Error('Extraction model returned no text'));

    unsubscribe();
    expect(notices).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      '[memory] optional memory deep-extraction skipped; deterministic recall stays active',
      expect.any(Error),
    );
  });

  it('keeps an expected optional-memory skip out of the durable error log', () => {
    resetErrorLogForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      reportMemoryDegradation('deep-extraction', new Error('Extraction model returned no text'));

      // The skip is expected, so it must not surface as a warning in Settings.
      expect(getErrorLog()).toHaveLength(0);
      // Developers still see it in the console.
      expect(warnSpy).toHaveBeenCalledWith(
        '[memory] optional memory deep-extraction skipped; deterministic recall stays active',
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
      resetErrorLogForTests();
    }
  });
});

describe('AI Studio shared free tier default and UI', () => {
  it('enables shared Gemini key by default when GEMINI_API_KEY is present unless explicitly disabled', () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevAllow = process.env.ALLOW_SHARED_GEMINI_KEY;
    try {
      delete process.env.ALLOW_SHARED_GEMINI_KEY;
      process.env.GEMINI_API_KEY = 'AIzaTestSharedKey123';
      expect(isSharedGeminiKeyEnabled()).toBe(true);

      process.env.ALLOW_SHARED_GEMINI_KEY = 'false';
      expect(isSharedGeminiKeyEnabled()).toBe(false);

      delete process.env.ALLOW_SHARED_GEMINI_KEY;
      delete process.env.GEMINI_API_KEY;
      expect(isSharedGeminiKeyEnabled()).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      if (prevAllow === undefined) delete process.env.ALLOW_SHARED_GEMINI_KEY;
      else process.env.ALLOW_SHARED_GEMINI_KEY = prevAllow;
    }
  });

  it('displays Google AI Studio free tier status in KeyManagement', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/health')) {
          return new Response(
            JSON.stringify({ status: 'ok', geminiProxy: true, geminiConfigured: true }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );

    useAppStore.setState((state) => {
      state.keyRecords = [];
      state.verifyingKey = null;
    });

    render(
      <MemoryRouter>
        <KeyManagement />
      </MemoryRouter>,
    );

    expect(screen.getByText('Google AI Studio (Free Tier)')).toBeDefined();
    await waitFor(() => {
      expect(screen.getByText('Active by default')).toBeDefined();
    });
  });

  it('supports GOOGLE_API_KEY fallback and keyless browser Gemini Research and Swarm execution', async () => {
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      process.env.GOOGLE_API_KEY = 'AIzaGoogleEnvKey';
      expect(getSharedGeminiApiKey()).toBe('AIzaGoogleEnvKey');
      expect(isSharedGeminiKeyEnabled()).toBe(true);
    } finally {
      if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogleKey;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/health')) {
          return new Response(
            JSON.stringify({ status: 'ok', geminiProxy: true, geminiConfigured: true }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (String(url).includes('/api/gemini/stream')) {
          return sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"AI Studio response"}]},"finishReason":"STOP"}]}',
            '',
          ]);
        }
        return new Response('{}', { status: 404 });
      }),
    );

    const researchModel = createBrowserResearchModel('google', 'gemini-3.1-flash-lite', DEFAULT_PARAMETERS);
    const researchText = await researchModel.complete({
      system: 'Summarize.',
      prompt: 'Test prompt',
      maxTokens: 128,
    });
    expect(researchText).toContain('AI Studio response');

    const swarmResult = await runAgentLLM({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Test swarm' }] }],
      signal: new AbortController().signal,
    });
    expect(swarmResult.ok).toBe(true);
    if (swarmResult.ok) {
      expect(swarmResult.value.text).toContain('AI Studio response');
    }

    function ProbeProviders(): JSX.Element {
      const available = useAvailableProviders();
      return <div data-testid="avail">{available === null ? 'loading' : Array.from(available).join(',')}</div>;
    }

    useAppStore.setState((state) => {
      state.keyRecords = [];
      state.vaultLoading = true;
      state.vaultStatus = 'uninitialized';
    });
    const { rerender } = render(<ProbeProviders />);
    expect(screen.getByTestId('avail').textContent).toBe('loading');

    useAppStore.setState((state) => {
      state.vaultLoading = false;
      state.vaultStatus = 'unlocked';
    });
    rerender(<ProbeProviders />);
    await waitFor(() => {
      expect(screen.getByTestId('avail').textContent).toBe('google');
    });
  });
});

describe('Agent mode and tool execution improvements', () => {
  it('allows explicit empty strings for edit_file.replacement and write_file.content', () => {
    const editDef = getToolDefinition('edit_file')!;
    const writeDef = getToolDefinition('write_file')!;

    const editOutcome = validateToolArguments(editDef, {
      path: 'app.ts',
      old_string: 'const dead = true;\n',
      new_string: '',
    });
    expect(editOutcome.ok).toBe(true);
    expect(editOutcome.value).toEqual({
      path: 'app.ts',
      target: 'const dead = true;\n',
      replacement: '',
    });

    const writeOutcome = validateToolArguments(writeDef, {
      path: 'empty.txt',
      content: '',
    });
    expect(writeOutcome.ok).toBe(true);
    expect(writeOutcome.value.content).toBe('');
  });

  it('emits changedFiles on sandbox write_file and edit_file dispatches', async () => {
    const convId = 'conv-sandbox-changed-files';
    const writeRes = await dispatchSandboxTool(
      { id: 'w1', toolName: 'write_file', arguments: { path: 'hello.txt', content: 'alpha\nbeta' }, status: 'executing' },
      convId,
    );
    expect(writeRes.isError).toBe(false);
    expect((writeRes.output as { changedFiles?: string[] }).changedFiles).toEqual(['hello.txt']);

    const editRes = await dispatchSandboxTool(
      { id: 'e1', toolName: 'edit_file', arguments: { path: 'hello.txt', target: 'beta', replacement: '' }, status: 'executing' },
      convId,
    );
    expect(editRes.isError).toBe(false);
    expect((editRes.output as { changedFiles?: string[] }).changedFiles).toEqual(['hello.txt']);
    expect(sandboxManager.readFile(convId, 'hello.txt')).toBe('alpha\n');
    sandboxManager.reset(convId);
  });

  it('strips TypeScript type annotations in ServerSandboxManager when language is typescript', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-ts-sandbox-'));
    try {
      const mgr = new ServerSandboxManager(root);
      const res = await mgr.execute({
        sessionId: 'ts-session',
        language: 'typescript',
        code: 'interface User { name: string }\nconst u: User = { name: "Ada" };\nconsole.log(u.name);',
      });
      expect(res.status).toBe('success');
      expect(res.stdout).toBe('Ada');
      expect(res.language).toBe('typescript');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('batches contiguous parallelSafe reads around sequential write barriers and synthesizes fallback on empty closing turn', async () => {
    const order: string[] = [];
    let turnCount = 0;

    const readTool: AgentTool = {
      definition: {
        name: 'mock_read',
        description: 'Read mock resource',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        requiresApproval: false,
        parallelSafe: true,
        sideEffect: 'none',
      },
      execute: async (call) => {
        const id = String(call.arguments.id);
        order.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, id === 'r1' ? 20 : 5));
        order.push(`end:${id}`);
        return { toolCallId: call.id, output: `data-${id}`, isError: false };
      },
    };

    const writeTool: AgentTool = {
      definition: {
        name: 'mock_write',
        description: 'Write mock resource',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        requiresApproval: false,
        parallelSafe: false,
        sideEffect: 'filesystem',
      },
      execute: async (call) => {
        const id = String(call.arguments.id);
        order.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end:${id}`);
        return { toolCallId: call.id, output: { changedFiles: [`${id}.txt`] }, isError: false };
      },
    };

    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, _req: StreamRequest) {
        turnCount += 1;
        if (turnCount === 1) {
          yield {
            type: 'tool_call',
            toolCall: { id: 'c1', toolName: 'mock_read', arguments: { id: 'r1' } },
          };
          yield {
            type: 'tool_call',
            toolCall: { id: 'c2', toolName: 'mock_read', arguments: { id: 'r2' } },
          };
          yield {
            type: 'tool_call',
            toolCall: { id: 'c3', toolName: 'mock_write', arguments: { id: 'w1' } },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const res = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read two files and write output' }] }],
      tools: [readTool, writeTool],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-batch', signal: controller.signal, emit: () => undefined },
      maxIterations: 0,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(order.slice(0, 2)).toEqual(['start:r1', 'start:r2']);
    const writeStartIdx = order.indexOf('start:w1');
    expect(writeStartIdx).toBeGreaterThan(order.indexOf('end:r1'));
    expect(writeStartIdx).toBeGreaterThan(order.indexOf('end:r2'));

    expect(res.text).toContain('Completed tool execution summary');
    expect(res.text).toContain('w1.txt');
  });

  it('sends tool-call split nudge when native turn hits output length limit with empty text', async () => {
    const promptsSeen: string[] = [];
    let attempt = 0;

    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, req: StreamRequest) {
        attempt += 1;
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        const text = lastUser?.content.map((c) => (c.type === 'text' ? c.text : '')).join('') ?? '';
        promptsSeen.push(text);
        if (attempt === 1) {
          yield { type: 'message_end', finishReason: 'length' };
          return;
        }
        yield { type: 'delta_text', content: 'Finished cleanly.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const dummyTool: AgentTool = {
      definition: getToolDefinition('write_file')!,
      execute: async () => ({ toolCallId: 'x', output: 'ok', isError: false }),
    };
    const res = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Create a large script' }] }],
      tools: [dummyTool],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-length', signal: controller.signal, emit: () => undefined },
      maxIterations: 3,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(promptsSeen[1]).toContain('while writing a tool call');
    expect(res.text).toBe('Finished cleanly.');
  });
});
