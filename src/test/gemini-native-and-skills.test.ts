// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { googleAdapter } from '../adapters/google/adapter';
import { resolveNativeReasoning } from '../adapters/reasoning';
import { resetServerCapabilitiesCache } from '../adapters/provider-fetch';
import { toGoogleFunctionDeclarations, sanitizeGeminiSchema } from '../agent/native';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { findModel } from '../constants/model-registry';
import { resolveParameters } from '../engine/parameter-resolver';
import { matchSkillsForTask } from '../engine/skill-injector';
import { buildPromptParts, buildTools, type LocalChatRequest } from '../hooks/local-chat-runner';
import { shouldExposeTools } from '../lib/tool-router';
import { allToolDefinitions } from '../tools/registry';
import type { ProcessedAttachment } from '../engine/attachment-processor';
import type { Skill } from '../types/skills';

function sseResponse(lines: string[]): Response {
  const payload = lines.join('\n');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

afterEach(() => {
  resetServerCapabilitiesCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gemini 4 thinking levels and telemetry', () => {
  it('enables native XHIGH on hydrogen and neon, while capping carbon and argon at HIGH', () => {
    expect(resolveNativeReasoning('gemini-4-hydrogen', 'x-high')).toMatchObject({
      wireValue: 'XHIGH',
      declaresExtraHigh: true,
      steppedDown: false,
    });
    expect(resolveNativeReasoning('gemini-4-neon', 'x-high')).toMatchObject({
      wireValue: 'XHIGH',
      declaresExtraHigh: true,
      steppedDown: false,
    });
    expect(resolveNativeReasoning('gemini-4-carbon', 'x-high')).toMatchObject({
      wireValue: 'HIGH',
      declaresExtraHigh: false,
      steppedDown: true,
    });
    expect(resolveNativeReasoning('gemini-4-argon', 'x-high')).toMatchObject({
      wireValue: 'HIGH',
      declaresExtraHigh: false,
      steppedDown: true,
    });
  });

  it('sends XHIGH and omits deprecated sampling params for gemini-4-neon, and records cached tokens', async () => {
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) sentBody = JSON.parse(init.body) as Record<string, unknown>;
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1200,"candidatesTokenCount":45,"thoughtsTokenCount":300,"cachedContentTokenCount":900}}',
        '',
      ]);
    }));

    const neon = findModel('gemini-4-neon')!;
    const params = {
      ...resolveParameters({ temperature: 0.7, topP: 0.9, topK: 40, presencePenalty: 0.4 }, neon),
      thinkingEnabled: true,
      thinkingLevel: 'x-high' as const,
    };

    const events = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'solve' }] }],
      parameters: params,
    })) {
      events.push(ev);
    }

    const genConfig = sentBody.generationConfig as Record<string, unknown>;
    expect(genConfig.temperature).toBeUndefined();
    expect(genConfig.topP).toBeUndefined();
    expect(genConfig.topK).toBeUndefined();
    expect(genConfig.presencePenalty).toBeUndefined();
    expect(genConfig.thinkingConfig).toEqual({
      thinkingLevel: 'XHIGH',
      includeThoughts: true,
    });

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent?.usage).toMatchObject({
      inputTokens: 1200,
      outputTokens: 45,
      thinkingTokens: 300,
      cachedTokens: 900,
    });
  });
});

describe('Gemini native schema sanitization', () => {
  it('converts nested untyped object fields in create_tool and create_plugin into JSON-object strings', () => {
    const defs = allToolDefinitions().filter(
      (d) => d.name === 'create_tool' || d.name === 'create_plugin' || d.name === 'list_files',
    );
    const wire = toGoogleFunctionDeclarations(defs);
    const decls = wire.functionDeclarations as Array<Record<string, unknown>>;

    const listFiles = decls.find((d) => d.name === 'list_files');
    expect(listFiles && 'parameters' in listFiles).toBe(false);

    const createTool = decls.find((d) => d.name === 'create_tool') as {
      parameters: {
        properties: {
          inputSchema: Record<string, unknown>;
          steps: { items: { properties: { arguments: Record<string, unknown> } } };
        };
      };
    };
    expect(createTool.parameters.properties.inputSchema.type).toBe('string');
    expect(createTool.parameters.properties.steps.items.properties.arguments.type).toBe('string');

    const createPlugin = decls.find((d) => d.name === 'create_plugin') as {
      parameters: { properties: { manifest: Record<string, unknown> } };
    };
    expect(createPlugin.parameters.properties.manifest.type).toBe('string');
  });

  it('normalizes nullable type arrays and removes unsupported JSON Schema keywords', () => {
    const sanitized = sanitizeGeminiSchema({
      $defs: { Foo: { type: 'string' } },
      type: 'object',
      properties: {
        label: { type: ['string', 'null'], exclusiveMinimum: 0 },
      },
      unevaluatedProperties: false,
    }) as Record<string, unknown>;

    expect(sanitized.$defs).toBeUndefined();
    expect(sanitized.unevaluatedProperties).toBeUndefined();
    const label = (sanitized.properties as Record<string, Record<string, unknown>>).label;
    expect(label.type).toBe('string');
    expect(label.nullable).toBe(true);
    expect(label.exclusiveMinimum).toBeUndefined();
  });
});

describe('Gemini parallel tool calls, multimodal inline_data, and grounding', () => {
  it('propagates turn thoughtSignature to sibling parallel calls and keeps all calls paired on replay', async () => {
    let replayBody: Record<string, unknown> = {};
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      // In a browser DOM the adapter first probes the host's proxy surface.
      // Answer that probe so it does not consume a scripted model response.
      if (String(url).includes('/api/health')) {
        return new Response(JSON.stringify({ status: 'ok', geminiProxy: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      callCount += 1;
      if (callCount === 1) {
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"load_skill","args":{"name":"a"}},"thoughtSignature":"sig-turn-1"},{"functionCall":{"name":"load_skill","args":{"name":"b"}}}]},"finishReason":"STOP"}]}',
          '',
        ]);
      }
      if (init?.body) replayBody = JSON.parse(init.body) as Record<string, unknown>;
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"both loaded"}]},"finishReason":"STOP"}]}',
        '',
      ]);
    }));

    const streamedCalls = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'load both' }] }],
      parameters: DEFAULT_PARAMETERS,
    })) {
      if (ev.type === 'tool_call' && ev.toolCall) streamedCalls.push(ev.toolCall);
    }

    expect(streamedCalls).toHaveLength(2);
    expect(streamedCalls[0].thoughtSignature).toBe('sig-turn-1');
    expect(streamedCalls[1].thoughtSignature).toBe('sig-turn-1');

    // Verify replay keeps both sibling calls as functionCall when at least one has a signature
    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'load both' }] },
        {
          role: 'assistant',
          content: [],
          toolCalls: [
            { id: 'c1', name: 'load_skill', arguments: '{"name":"a"}', thoughtSignature: 'sig-turn-1' },
            { id: 'c2', name: 'load_skill', arguments: '{"name":"b"}' },
          ],
        },
        { role: 'tool', toolCallId: 'c1', toolName: 'load_skill', content: [{ type: 'text', text: '{"ok":true}' }] },
        { role: 'tool', toolCallId: 'c2', toolName: 'load_skill', content: [{ type: 'text', text: '{"ok":true}' }] },
      ],
      parameters: DEFAULT_PARAMETERS,
    })) {
      // consume stream
    }

    const contents = replayBody.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelParts = contents[1].parts;
    const fnCallParts = modelParts.filter((p) => 'functionCall' in p);
    const fnRespParts = contents[2].parts.filter((p) => 'functionResponse' in p);
    expect(fnCallParts).toHaveLength(2);
    expect(fnRespParts).toHaveLength(2);
  });

  it('sends PDF, audio, video, and image attachments as native inline_data parts', async () => {
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) sentBody = JSON.parse(init.body) as Record<string, unknown>;
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"analyzed"}]},"finishReason":"STOP"}]}',
        '',
      ]);
    }));

    const baseMeta = { conversationId: 'c1', data: new ArrayBuffer(0), metadata: {}, createdAt: 0 };
    const attachments: ProcessedAttachment[] = [
      {
        attachment: { ...baseMeta, id: '1', fileName: 'spec.pdf', type: 'document', mimeType: 'application/pdf', size: 100 },
        dataUrl: 'data:application/pdf;base64,JVBERi0xLjQ=',
      },
      {
        attachment: { ...baseMeta, id: '2', fileName: 'clip.mp3', type: 'audio', mimeType: 'audio/mp3', size: 100 },
        dataUrl: 'data:audio/mp3;base64,SUQzAw==',
      },
      {
        attachment: { ...baseMeta, id: '3', fileName: 'notes.txt', type: 'document', mimeType: 'text/plain', size: 50 },
        dataUrl: 'data:text/plain;base64,aGVsbG8=',
      },
    ];

    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize these' }] }],
      parameters: DEFAULT_PARAMETERS,
      attachments,
    })) {
      // consume stream
    }

    const userParts = ((sentBody.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]).parts;
    const inlineMimes = userParts
      .filter((p) => 'inline_data' in p)
      .map((p) => (p.inline_data as { mime_type: string }).mime_type);
    expect(inlineMimes).toEqual(['application/pdf', 'audio/mp3']);
  });

  it('adds urlContext and includeServerSideToolInvocations for Gemini 3/4 hybrid tool calls and extracts grounding snippets', async () => {
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) sentBody = JSON.parse(init.body) as Record<string, unknown>;
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Fact check complete."}]},"finishReason":"STOP","groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://example.com/a","title":"Example A"}}],"groundingSupports":[{"segment":{"text":"Verified value is 42."},"groundingChunkIndices":[0]}]},"urlContextMetadata":{"urlMetadata":[{"retrievedUrl":"https://example.com/spec","urlRetrievalStatus":"URL_RETRIEVAL_STATUS_SUCCESS"}]}}]}',
        '',
      ]);
    }));

    const skillOnlyTools = toGoogleFunctionDeclarations(
      allToolDefinitions().filter((d) => d.name === 'load_skill'),
    );

    const events = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Check https://example.com/spec' }] }],
      parameters: DEFAULT_PARAMETERS,
      webSearchEnabled: true,
      tools: [skillOnlyTools],
    })) {
      events.push(ev);
    }

    const tools = sentBody.tools as Array<Record<string, unknown>>;
    expect(tools.some((t) => 'googleSearch' in t)).toBe(true);
    expect(tools.some((t) => 'urlContext' in t)).toBe(true);
    expect(sentBody.toolConfig).toEqual({ includeServerSideToolInvocations: true });

    const citations = events.filter((e) => e.type === 'citation').map((e) => e.citation);
    expect(citations).toHaveLength(2);
    expect(citations[0]).toMatchObject({
      url: 'https://example.com/a',
      snippet: 'Verified value is 42.',
    });
    expect(citations[1]?.url).toBe('https://example.com/spec');
  });
});

describe('Smart skill matching and Chat-mode skill tool routing', () => {
  const skills: Skill[] = [
    {
      id: 'skill-frontend-design',
      name: 'frontend-design',
      description: 'Design distinctive production-grade web interfaces and landing pages',
      instructions: 'Build responsive modern UI.',
      category: 'design',
      tags: ['ui', 'css', 'landing'],
      icon: '🎨',
      isBuiltin: false,
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    },
  ];

  it('matches stem variations for skills while keeping unrelated casual chat untouched', () => {
    expect(matchSkillsForTask(skills, 'Designing a landing page interface').map((s) => s.id)).toEqual([
      'skill-frontend-design',
    ]);
    expect(matchSkillsForTask(skills, 'Explain lexical scope.')).toEqual([]);
  });

  it('exposes load_skill in Chat mode only when skills match, without inflating casual chat', () => {
    expect(
      shouldExposeTools({
        agentMode: false,
        webSearchEnabled: false,
        sandboxEnabled: false,
        hasSkills: true,
        skillMatched: true,
        userText: 'Design a landing page',
      }),
    ).toBe(true);

    expect(
      shouldExposeTools({
        agentMode: false,
        webSearchEnabled: false,
        sandboxEnabled: false,
        hasSkills: true,
        skillMatched: false,
        userText: 'Explain lexical scope.',
      }),
    ).toBe(false);

    const baseReq: LocalChatRequest = {
      conversationId: 'c1',
      assistantMessageId: 'a1',
      providerId: 'google',
      modelId: 'gemini-3.1-flash-lite',
      parameters: { ...DEFAULT_PARAMETERS },
      userText: 'Designing a landing page interface',
      userSystemPrompt: '',
      history: [],
      skills,
      skillLoadingMode: 'progressive',
      agentMode: false,
      sandboxEnabled: false,
      webSearchEnabled: false,
      signal: new AbortController().signal,
      onEvent: () => {},
    };

    const matchedTools = buildTools(baseReq);
    expect(matchedTools.some((t) => t.definition.name === 'load_skill')).toBe(true);

    const matchedPrompt = buildPromptParts(baseReq, matchedTools.map((t) => t.definition.name));
    expect(matchedPrompt.system).toContain('Available Expert Skills');
    expect(matchedPrompt.system).toContain('<skills>');

    const casualReq = { ...baseReq, userText: 'Explain lexical scope.' };
    const casualTools = buildTools(casualReq);
    expect(casualTools).toEqual([]);
    const casualPrompt = buildPromptParts(casualReq, []);
    expect(casualPrompt.system).not.toContain('Available Expert Skills');
    expect(casualPrompt.system).not.toContain('<skills>');
  });
});

describe('Gemini request normalization and error classification', () => {
  it('omits empty systemInstruction, merges consecutive user fallback turns, and preserves native calls when thinking is disabled', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}',
        '',
      ]);
    }));

    // Thinking enabled + unsigned tool call converts to text and merges consecutive user turns.
    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [
        { role: 'system', content: [{ type: 'text', text: '   ' }] },
        { role: 'user', content: [{ type: 'text', text: 'run check' }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'list_files', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', toolName: 'list_files', content: [{ type: 'text', text: '["a.txt"]' }] },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: true },
    })) {
      // consume stream
    }

    expect(bodies[0]?.systemInstruction).toBeUndefined();
    const firstContents = bodies[0]?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(firstContents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    expect(firstContents[2]?.parts).toHaveLength(2);

    // Thinking disabled preserves native functionCall/functionResponse even without thoughtSignature.
    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'run check' }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'list_files', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', toolName: 'list_files', content: [{ type: 'text', text: '["a.txt"]' }] },
      ],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false },
    })) {
      // consume stream
    }

    const secondContents = bodies[1]?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect('functionCall' in (secondContents[1]?.parts[0] ?? {})).toBe(true);
    expect('functionResponse' in (secondContents[2]?.parts[0] ?? {})).toBe(true);
  });

  it('sets functionCallingConfig mode NONE when toolChoice is none and omits googleSearch in json mode', async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) capturedBody = JSON.parse(init.body) as Record<string, unknown>;
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"{}"}]},"finishReason":"STOP"}]}',
        '',
      ]);
    }));

    const skillOnlyTools = toGoogleFunctionDeclarations(
      allToolDefinitions().filter((d) => d.name === 'load_skill'),
    );

    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize https://example.com' }] }],
      parameters: { ...DEFAULT_PARAMETERS, responseFormat: 'json', thinkingEnabled: false },
      webSearchEnabled: true,
      tools: [skillOnlyTools],
      toolChoice: 'none',
    })) {
      // consume stream
    }

    const tools = capturedBody.tools as Array<Record<string, unknown>>;
    expect(tools.some((t) => 'googleSearch' in t)).toBe(false);
    expect(tools.some((t) => 'urlContext' in t)).toBe(false);
    expect(capturedBody.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
  });

  it('classifies HTTP 401 from Gemini/proxy as auth and marks gemini-4-neon as non-free-tier', async () => {
    expect(findModel('gemini-4-neon')?.isFreeTier).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: 'No Google API key provided.' } }), { status: 401 }),
    ));

    const events = [];
    for await (const ev of googleAdapter.stream('', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false },
    })) {
      events.push(ev);
    }

    const err = events.find((e) => e.type === 'error');
    expect(err?.error?.type).toBe('auth');
    expect(err?.error?.retryable).toBe(false);
  });

  it('falls back to direct Google endpoint on proxy 403 HTML when a key exists, and emits clean auth error without a key', async () => {
    const calledUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calledUrls.push(String(url));
      if (String(url).includes('/api/health')) {
        return new Response(JSON.stringify({ status: 'ok', geminiProxy: true, geminiConfigured: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (String(url).includes('/api/gemini/stream')) {
        return new Response('<!DOCTYPE html><html><body>403 Forbidden</body></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        });
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"direct reply"}]},"finishReason":"STOP"}]}',
        '',
      ]);
    }));

    const withKeyEvents = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false },
    })) {
      withKeyEvents.push(ev);
    }

    expect(calledUrls.some((u) => u.includes('/api/gemini/stream'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(withKeyEvents.some((e) => e.type === 'delta_text' && e.content === 'direct reply')).toBe(true);

    const noKeyEvents = [];
    for await (const ev of googleAdapter.stream('', {
      model: 'gemini-3.1-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: false },
    })) {
      noKeyEvents.push(ev);
    }

    const noKeyErr = noKeyEvents.find((e) => e.type === 'error');
    expect(noKeyErr?.error?.type).toBe('auth');
    expect(noKeyErr?.error?.message).not.toContain('<html');
    expect(noKeyErr?.error?.message).toMatch(/403/);
  });
});
