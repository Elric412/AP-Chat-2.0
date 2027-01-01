// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLLM } from '../swarm/agent-llm';
import { findModel } from '../constants/model-registry';

type Captured = { body: Record<string, unknown> };

let captured: Captured[] = [];

function sse(): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"type":"message_start","message":{"usage":{"input_tokens":4}}}\n\n' +
            'data: {"type":"message_stop"}\n\n',
        ),
      );
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  captured = [];
  vi.stubGlobal('fetch', async (_input: unknown, init?: { body?: unknown }) => {
    captured.push({
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    return sse();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function run(parameters: Record<string, unknown>) {
  return runAgentLLM({
    provider: 'anthropic',
    model: 'claude-opus-4-6',
    parameters: parameters as never,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    signal: new AbortController().signal,
    apiKey: 'test-key',
  });
}

describe('swarm parameter path', () => {
  it("sends the model's declared temperature when a role sets none", async () => {
    const declared = findModel('claude-opus-4-6')?.defaultSafeParams?.temperature;
    expect(declared).toBe(1);

    await run({});

    expect(captured[0]?.body?.temperature).toBe(1);
  });

  it('keeps an explicit role override', async () => {
    await run({ temperature: 0.4 });

    expect(captured[0]?.body?.temperature).toBe(0.4);
  });

  it('sends the model ceiling rather than a generic default', async () => {
    await run({});

    expect(captured[0]?.body?.max_tokens).toBe(findModel('claude-opus-4-6')?.maxOutputTokens);
  });
});
