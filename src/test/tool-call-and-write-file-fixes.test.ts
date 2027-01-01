// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { ensureJsonArgumentsString } from '../adapters/tool-call-args';
import { classifyProviderFault } from '../adapters/error-taxonomy';
import { isFailoverWorthy } from '../agent/topology/watchdog';
import { parseAndRepairJson } from '../agent/json-repair';
import { normalizeAndValidateToolCall } from '../agent/validate';
import { runAgent } from '../agent/runner';
import { dispatchSandboxTool } from '../sandbox/tools';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { ToolDefinition } from '../types/tools';

const WRITE_FILE_DEF: ToolDefinition = {
  name: 'write_file',
  description: 'Create a file.',
  requiresApproval: false,
  sideEffect: 'filesystem',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path.' },
      content: { type: 'string', description: 'UTF-8 file contents as a single string.' },
    },
    required: ['path', 'content'],
  },
};

function makeAdapter(
  handler: (req: StreamRequest, callIndex: number) => NormalizedStreamEvent[],
): ProviderAdapter {
  let calls = 0;
  return {
    providerId: 'openai',
    async *stream(_apiKey: string, req: StreamRequest) {
      const events = handler(req, calls);
      calls += 1;
      for (const ev of events) yield ev;
    },
    async validateKey() {
      return true;
    },
  };
}

describe('ensureJsonArgumentsString', () => {
  it('preserves valid JSON object strings verbatim', () => {
    const raw = '{ "path": "a.txt", "content": "hi" }';
    expect(ensureJsonArgumentsString(raw)).toBe(raw);
  });

  it('repairs malformed JSON strings before replay', () => {
    const repaired = ensureJsonArgumentsString('{"path":"a.txt","content":"hi",}');
    expect(JSON.parse(repaired)).toEqual({ path: 'a.txt', content: 'hi' });
  });

  it('falls back to parsed arguments or empty object when raw text is unrecoverable', () => {
    expect(JSON.parse(ensureJsonArgumentsString('{not valid json at all', { path: 'a.txt', content: 'ok' }))).toEqual({
      path: 'a.txt',
      content: 'ok',
    });
    expect(ensureJsonArgumentsString('{broken', undefined)).toBe('{}');
    expect(ensureJsonArgumentsString('[1,2,3]', undefined)).toBe('{}');
    expect(ensureJsonArgumentsString('', { path: 'b.txt' })).toBe('{"path":"b.txt"}');
  });
});

describe('json-repair & validate write_file regressions', () => {
  it('closes a truncated string ending with a dangling backslash', () => {
    const res = parseAndRepairJson('{"path":"a.txt","content":"hello\\');
    expect(res.success).toBe(true);
    expect(res.parsed).toEqual({ path: 'a.txt', content: 'hello' });
  });

  it('maps contents and fileContent aliases and avoids empty rawArguments masking parsed args', () => {
    const withContents = normalizeAndValidateToolCall(
      { toolName: 'write_file', arguments: { path: 'a.txt', contents: 'hello' } },
      [WRITE_FILE_DEF],
    );
    expect(withContents.ok).toBe(true);
    expect(withContents.canonicalCall.arguments).toEqual({ path: 'a.txt', content: 'hello' });

    const withFileContent = normalizeAndValidateToolCall(
      { toolName: 'write_file', arguments: { path: 'a.txt', fileContent: 'world' } },
      [WRITE_FILE_DEF],
    );
    expect(withFileContent.ok).toBe(true);
    expect(withFileContent.canonicalCall.arguments).toEqual({ path: 'a.txt', content: 'world' });

    const withEmptyRaw = normalizeAndValidateToolCall(
      { toolName: 'write_file', arguments: { path: 'a.txt', content: 'kept' }, rawArguments: '   ' },
      [WRITE_FILE_DEF],
    );
    expect(withEmptyRaw.ok).toBe(true);
    expect(withEmptyRaw.canonicalCall.arguments).toEqual({ path: 'a.txt', content: 'kept' });
  });

  it('does not repeat the field description twice when content is missing', () => {
    const res = normalizeAndValidateToolCall(
      { toolName: 'write_file', arguments: { path: 'a.txt' } },
      [WRITE_FILE_DEF],
    );
    expect(res.ok).toBe(false);
    const msg = res.errors[0] ?? '';
    expect(msg.split('UTF-8 file contents as a single string.').length - 1).toBe(1);
  });
});

describe('write_file sandbox promotion', () => {
  it('writes and promotes without relying on dynamic chunk import', async () => {
    const result = await dispatchSandboxTool(
      {
        id: 'call_write_test',
        toolName: 'write_file',
        arguments: { path: 'hello.txt', content: 'hello world' },
        status: 'executing',
      },
      'conv-write-file-regression',
      'msg-write-file-regression',
    );
    expect(result.isError).toBe(false);
    expect(result.output).toMatchObject({ path: 'hello.txt', bytes: 11, created: true });
  });
});

describe('runner argument replay and transient upstream stream retries', () => {
  it('never replays malformed rawArguments verbatim to the provider on the next turn', async () => {
    let seenSecondTurnArgs: string | undefined;
    const adapter = makeAdapter((req, callIndex) => {
      if (callIndex === 0) {
        return [
          { type: 'message_start' },
          {
            type: 'tool_call',
            toolCall: {
              id: 'call_malformed_1',
              toolName: 'write_file',
              arguments: { path: 'demo.txt', content: 'hi' },
              rawArguments: '{"path":"demo.txt","content":"hi"',
              status: 'pending_approval',
            },
          },
          { type: 'message_end', finishReason: 'tool_calls' },
        ];
      }
      const assistant = req.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
      seenSecondTurnArgs = assistant?.toolCalls?.[0]?.arguments;
      return [
        { type: 'message_start' },
        { type: 'delta_text', content: 'done' },
        { type: 'message_end', finishReason: 'stop' },
      ];
    });

    const res = await runAgent({
      provider: 'openai',
      model: 'gpt-4o-mini',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'write a file' }] }],
      tools: [
        {
          definition: WRITE_FILE_DEF,
          execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
        },
      ],
      nativeTools: true,
      maxIterations: 3,
      adapter,
      resolveApiKey: async () => 'sk-test',
      signal: new AbortController().signal,
      context: { conversationId: 'conv-replay', emit: () => {}, signal: new AbortController().signal },
    });

    expect(res.text).toBe('done');
    expect(seenSecondTurnArgs).toBeDefined();
    expect(() => JSON.parse(seenSecondTurnArgs!)).not.toThrow();
    expect(JSON.parse(seenSecondTurnArgs!)).toEqual({ path: 'demo.txt', content: 'hi' });
  });

  it('classifies upstream streaming connection failures as retryable and failover-worthy', () => {
    const msg = 'Upstream error from Liquid: The upstream streaming connection failed.';
    expect(classifyProviderFault({ message: msg })).toMatchObject({ kind: 'network', retryable: true });
    expect(classifyProviderFault({ status: 502, message: msg })).toMatchObject({ kind: 'overloaded', retryable: true });
    expect(isFailoverWorthy(new Error(msg))).toBe(true);
  });

  it('retries once on a slow 502 upstream failure when only thinking was emitted', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const adapter: ProviderAdapter = {
        providerId: 'openai',
        async *stream() {
          attempts += 1;
          yield { type: 'message_start' };
          if (attempts === 1) {
            yield { type: 'delta_thinking', content: 'thinking...' };
            await vi.advanceTimersByTimeAsync(150_000);
            yield {
              type: 'error',
              error: {
                type: 'server',
                httpStatus: 502,
                retryable: true,
                providerId: 'openai',
                message: 'Upstream error from Liquid: The upstream streaming connection failed.',
              },
            };
            return;
          }
          yield { type: 'delta_text', content: 'recovered' };
          yield { type: 'message_end', finishReason: 'stop' };
        },
        async validateKey() {
          return true;
        },
      };

      const promise = runAgent({
        provider: 'openai',
        model: 'gpt-4o-mini',
        parameters: DEFAULT_PARAMETERS,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [],
        nativeTools: false,
        maxIterations: 2,
        adapter,
        resolveApiKey: async () => 'sk-test',
        signal: new AbortController().signal,
        context: { conversationId: 'conv-502-retry', emit: () => {}, signal: new AbortController().signal },
      });

      await vi.runAllTimersAsync();
      const res = await promise;
      expect(attempts).toBe(2);
      expect(res.text).toBe('recovered');
    } finally {
      vi.useRealTimers();
    }
  });
});
