import { describe, expect, it } from 'vitest';
import { runAgent } from '../agent/runner';
import { findUnverifiedClaims, type Invocation } from '../agent/verify-claims';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter } from '../adapters/types';
import type { AgentTool } from '../agent/types';
import type { ToolResult } from '../types/messages';

function invocation(toolName: string, isError = false): Invocation {
  return {
    call: { id: `${toolName}-1`, toolName, arguments: {}, status: 'approved' },
    result: { toolCallId: `${toolName}-1`, output: isError ? 'failed' : 'ok', isError } as ToolResult,
  };
}

function tool(name: string): AgentTool {
  return {
    definition: {
      name,
      description: `${name} test tool`,
      parameters: { type: 'object', properties: {} },
      requiresApproval: false,
    },
    execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
  };
}

describe('claim verification', () => {
  it('flags a file claim with no file tool result', () => {
    const claims = findUnverifiedClaims('I created src/config.ts with the defaults.', []);

    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatch(/write_file or edit_file/);
  });

  it('accepts the claim when the write succeeded', () => {
    expect(findUnverifiedClaims('I created src/config.ts.', [invocation('write_file')])).toEqual([]);
  });

  it('does not accept a claim backed only by a failed write', () => {
    const claims = findUnverifiedClaims('I updated src/config.ts.', [invocation('write_file', true)]);

    expect(claims).toHaveLength(1);
  });

  it('flags an execution claim with no run result', () => {
    const claims = findUnverifiedClaims('I ran the test suite and it passed.', []);

    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatch(/run_shell, run_code or install_package/);
  });

  it('leaves ordinary prose alone', () => {
    expect(findUnverifiedClaims('Closures capture their lexical scope.', [])).toEqual([]);
  });

  it('does not read instructions or descriptions as completed work', () => {
    // These are the shapes that used to cost a second model round trip.
    expect(findUnverifiedClaims('You can run npm install to set up the project.', [])).toEqual([]);
    expect(findUnverifiedClaims('This app is built with React and tested in CI.', [])).toEqual([]);
    expect(findUnverifiedClaims('Run the tests once the edit lands.', [])).toEqual([]);
  });

  it('skips claims the run could not have satisfied', () => {
    const sentence = 'I created src/config.ts with the defaults.';

    // A tool-less chat turn offers no way to confirm the claim.
    expect(findUnverifiedClaims(sentence, [], [])).toEqual([]);
    // With the file tool offered, the same claim is checked.
    expect(findUnverifiedClaims(sentence, [], ['write_file'])).toHaveLength(1);
    // A search-only run cannot satisfy a write claim either.
    expect(findUnverifiedClaims(sentence, [], ['web_search'])).toEqual([]);
    expect(findUnverifiedClaims('I ran the suite.', [], ['run_shell'])).toHaveLength(1);
    expect(findUnverifiedClaims('I ran the suite.', [], ['web_search'])).toEqual([]);
  });
});

describe('runner claim nudge', () => {
  function adapter(answers: string[]): ProviderAdapter & { requests: string[][] } {
    const requests: string[][] = [];
    const fake = {
      providerId: 'openai' as const,
      requests,
      async *stream(_key: string, request: { messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> }) {
        requests.push(request.messages.map((message) => `${message.role}:${message.content.map((part) => part.text ?? '').join('')}`));
        const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
        yield { type: 'delta_text' as const, content: answer };
        yield { type: 'message_end' as const, finishReason: 'stop' as const };
      },
      async validateKey() {
        return true;
      },
    };
    return fake;
  }

  it('asks once for the missing observation and marks the answer partial', async () => {
    // The second answer repeats the claim instead of confirming it.
    const fake = adapter(['I created notes.md with the summary.', 'I created notes.md with the summary.']);
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'gpt-5.2',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'save notes' }] }],
      // The write tool is offered, so the claim is one the run could confirm.
      tools: [tool('write_file')],
      context: { conversationId: 'claims-1', signal: controller.signal, emit: () => {} },
      maxIterations: 3,
      nativeTools: true,
      adapter: fake,
      signal: controller.signal,
      resolveApiKey: async () => 'test-key',
    });

    // Exactly one follow-up, and it names the tool that must have run.
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].join('\n')).toMatch(/write_file/);
    expect(result.text).toContain('[Partial answer');
    expect(result.unverifiedClaims?.length).toBeGreaterThan(0);
  });

  it('does not nudge when the claim is backed by a tool result', async () => {
    const fake = adapter(['Closures capture their lexical scope.']);
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'gpt-5.2',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'explain closures' }] }],
      tools: [],
      context: { conversationId: 'claims-2', signal: controller.signal, emit: () => {} },
      maxIterations: 3,
      nativeTools: true,
      adapter: fake,
      signal: controller.signal,
      resolveApiKey: async () => 'test-key',
    });

    expect(fake.requests).toHaveLength(1);
    expect(result.text).not.toContain('[Partial answer');
  });

  it('answers a tool-less chat turn in a single model call', async () => {
    // A plain chat answer that merely mentions "built" or "run" used to get a
    // second round trip and a "[Partial answer]" block the model never wrote.
    const answer = 'The project is built with Vite and tested on every commit.';
    const fake = adapter([answer]);
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'gpt-5.2',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'how is it built?' }] }],
      tools: [],
      context: { conversationId: 'claims-3', signal: controller.signal, emit: () => {} },
      maxIterations: 1,
      nativeTools: true,
      adapter: fake,
      signal: controller.signal,
      resolveApiKey: async () => 'test-key',
    });

    expect(fake.requests).toHaveLength(1);
    expect(result.text).toBe(answer);
    expect(result.unverifiedClaims).toBeUndefined();
  });
});
