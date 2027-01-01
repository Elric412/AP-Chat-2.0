/**
 * Transcript replay — recorded provider turns, replayed through the real loop.
 *
 * Two things are proven here:
 *  1. the record → serialize → parse → replay path itself is lossless and
 *     deterministic (scripted "provider", always runs);
 *  2. every committed real-provider recording in
 *     `src/test/fixtures/provider-transcripts/*.json` still drives a correct
 *     tool call and grounded final answer (runs once fixtures exist).
 *
 * No credentials, network or tokens are involved either way.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter, StreamMessage } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { ProviderId } from '../types/models';
import type { ToolCall } from '../types/messages';
import type { AgentRunResult } from '../agent/types';
import {
  parseTranscript,
  recordTranscript,
  replayAdapter,
  serializeTranscript,
  TRANSCRIPT_FORMAT_VERSION,
} from '../agent/transcript';
import { LOOKUP_CODE, LOOKUP_REQUEST, lookupTool } from './support/tool-call-case';

vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

const FIXTURE_DIR = path.resolve(process.cwd(), 'src/test/fixtures/provider-transcripts');

/** A stand-in for a live provider: one tool call, then a grounded answer. */
function scriptedProvider(): ProviderAdapter {
  let turn = 0;
  return {
    providerId: 'openai',
    validateKey: async () => true,
    async *stream() {
      const events: NormalizedStreamEvent[] = turn === 0
        ? [
          { type: 'message_start' },
          {
            type: 'tool_call',
            toolCall: {
              id: 'call_recorded_1',
              toolName: 'lookup_code',
              arguments: { id: '42' },
            },
          },
        ]
        : [
          { type: 'delta_text', content: `The code is ${LOOKUP_CODE}.` },
          {
            type: 'usage',
            usage: {
              inputTokens: 10,
              outputTokens: 8,
              thinkingTokens: 0,
              cachedTokens: 0,
              totalTokens: 18,
            },
          },
        ];
      turn += 1;
      for (const event of events) yield event;
    },
  };
}

async function runReplay(
  transcript: ReturnType<typeof parseTranscript>,
  provider: ProviderId,
  calls: ToolCall[],
): Promise<AgentRunResult> {
  const controller = new AbortController();
  return runAgent({
    provider,
    model: transcript.model,
    parameters: { ...DEFAULT_PARAMETERS, temperature: 0 },
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a precise assistant. Use tools when asked.' }] },
      { role: 'user', content: [{ type: 'text', text: LOOKUP_REQUEST }] },
    ],
    tools: [lookupTool(calls)],
    context: { conversationId: null, signal: controller.signal, emit: () => undefined },
    maxIterations: 3,
    nativeTools: true,
    resolveApiKey: async () => 'replay-key',
    adapter: replayAdapter(transcript, 'fixture'),
    signal: controller.signal,
  });
}

/** Record a real (if synthetic) provider run end-to-end and return the JSON. */
async function recordRoundTrip(): Promise<string> {
  const calls: ToolCall[] = [];
  const { adapter, transcript } = recordTranscript(scriptedProvider(), {
    provider: 'openai',
    model: 'recorded-model',
  });
  const controller = new AbortController();
  await runAgent({
    provider: 'openai',
    model: 'recorded-model',
    parameters: { ...DEFAULT_PARAMETERS, temperature: 0 },
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a precise assistant. Use tools when asked.' }] },
      { role: 'user', content: [{ type: 'text', text: LOOKUP_REQUEST }] },
    ] as StreamMessage[],
    tools: [lookupTool(calls)],
    context: { conversationId: null, signal: controller.signal, emit: () => undefined },
    maxIterations: 3,
    nativeTools: true,
    resolveApiKey: async () => 'record-key',
    adapter,
    signal: controller.signal,
  });
  return serializeTranscript(transcript);
}

describe('transcript record → replay', () => {
  it('captures every streamed turn and replays it without the provider', async () => {
    const json = await recordRoundTrip();
    const parsed = parseTranscript(json, 'round-trip');
    expect(parsed.version).toBe(TRANSCRIPT_FORMAT_VERSION);
    // One turn that requested the tool, one that answered.
    expect(parsed.turns).toHaveLength(2);
    expect(parsed.turns[0].some((e) => e.type === 'tool_call')).toBe(true);
    expect(parsed.turns[1].some((e) => e.type === 'delta_text')).toBe(true);

    const calls: ToolCall[] = [];
    const result = await runReplay(parsed, parsed.provider, calls);
    expect(calls.map((c) => c.arguments)).toEqual([{ id: '42' }]);
    expect(result.invocations).toHaveLength(1);
    expect(result.invocations[0].status).toBe('success');
    expect(result.text).toContain(LOOKUP_CODE);
    // Usage recorded from the provider survives the round trip.
    expect(result.usage.totalTokens).toBe(18);
  });

  it('replays deterministically: the same transcript yields the same run', async () => {
    const parsed = parseTranscript(await recordRoundTrip(), 'round-trip');
    const first = await runReplay(parsed, parsed.provider, []);
    const second = await runReplay(parsed, parsed.provider, []);
    expect(second.text).toBe(first.text);
    expect(second.invocations.map((r) => r.status)).toEqual(first.invocations.map((r) => r.status));
  });

  it('fails loudly when the loop asks for a turn that was never recorded', async () => {
    const parsed = parseTranscript(await recordRoundTrip(), 'round-trip');
    parsed.turns = [parsed.turns[0]];
    const calls: ToolCall[] = [];
    // Turn 1 records a tool call; the follow-up turn is missing, so the loop
    // must surface the fixture gap instead of fabricating an answer.
    await expect(runReplay(parsed, parsed.provider, calls)).rejects.toThrow(/exhausted/i);
    expect(calls).toHaveLength(1);
  });

  it('rejects transcripts it cannot interpret', () => {
    expect(() => parseTranscript('{ not json', 'bad')).toThrow(/not valid JSON/);
    expect(() => parseTranscript('{}', 'bad')).toThrow(/format version/);
    expect(() => parseTranscript(
      JSON.stringify({ version: TRANSCRIPT_FORMAT_VERSION, provider: 'openai', model: 'm', turns: [] }),
      'bad',
    )).toThrow(/no recorded turns/);
    expect(() => parseTranscript(
      JSON.stringify({ version: TRANSCRIPT_FORMAT_VERSION, provider: 'openai', model: 'm', turns: [[]] }),
      'bad',
    )).not.toThrow();
  });
});

const fixtureFiles = fs.existsSync(FIXTURE_DIR)
  ? fs.readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json')).sort()
  : [];

describe.skipIf(fixtureFiles.length === 0)('recorded provider transcripts', () => {
  for (const file of fixtureFiles) {
    it(`${file} still drives a tool call and a grounded answer`, async () => {
      const transcript = parseTranscript(
        fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8'),
        file,
      );
      const calls: ToolCall[] = [];
      const result = await runReplay(transcript, transcript.provider, calls);

      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0].arguments).toMatchObject({ id: '42' });
      expect(result.invocations.every((record) => record.status === 'success')).toBe(true);
      expect(result.text).toContain(LOOKUP_CODE);
    });
  }
});
