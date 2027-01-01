// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { runAgent } from '../../agent/runner';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { getToolDefinitions } from '../../engine/tool-executor';
import { buildPromptParts, buildTools, type LocalChatRequest } from '../../hooks/local-chat-runner';
import { approxTokens, EVAL_BUDGETS } from './budgets';

function request(overrides: Partial<LocalChatRequest> = {}): LocalChatRequest {
  return {
    conversationId: 'eval',
    assistantMessageId: 'eval-a',
    providerId: 'openai',
    modelId: 'gpt-5.2',
    parameters: { ...DEFAULT_PARAMETERS },
    userText: 'What is a closure?',
    userSystemPrompt: 'You are a careful assistant. Answer concisely.',
    history: [],
    skills: [],
    agentMode: false,
    sandboxEnabled: false,
    webSearchEnabled: false,
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  };
}

function toolSchemaTokens(definitions: ReturnType<typeof getToolDefinitions>): number {
  return approxTokens(JSON.stringify(definitions.map((definition) => definition.parameters)));
}

describe('golden request budgets', () => {
  it('keeps a plain chat turn inside its fixed-prompt budget', () => {
    const parts = buildPromptParts(request(), []);
    const tokens = approxTokens(parts.system);

    console.log(`eval chat fixed prompt: ~${tokens} tokens (budget ${EVAL_BUDGETS.chat.fixedPromptTokens})`);
    expect(tokens).toBeLessThanOrEqual(EVAL_BUDGETS.chat.fixedPromptTokens);
  });

  it('keeps a chat turn with search inside its budget, schemas included', () => {
    // Measure exactly what a Chat turn sends: research-engine tools are
    // excluded for it, so they must not be counted here either.
    const tools = buildTools(request({ webSearchEnabled: true, userText: 'latest Node release?' })).map((tool) => tool.definition);
    const parts = buildPromptParts(request({ webSearchEnabled: true, userText: 'latest Node release?' }), tools.map((t) => t.name));
    const tokens = approxTokens(parts.system) + toolSchemaTokens(tools);

    console.log(`eval chat-search fixed prompt: ~${tokens} tokens (budget ${EVAL_BUDGETS['chat-search'].fixedPromptTokens})`);
    expect(tokens).toBeLessThanOrEqual(EVAL_BUDGETS['chat-search'].fixedPromptTokens);
  });

  it('keeps an agent turn inside its budget, sandbox schemas included', () => {
    const tools = getToolDefinitions({ webSearchEnabled: true, sandboxEnabled: true, agentMode: true, memoryEnabled: true });
    const parts = buildPromptParts(
      request({ agentMode: true, sandboxEnabled: true, webSearchEnabled: true, userText: 'create notes.md' }),
      tools.map((t) => t.name),
    );
    const tokens = approxTokens(parts.system) + toolSchemaTokens(tools);

    console.log(`eval agent fixed prompt: ~${tokens} tokens (budget ${EVAL_BUDGETS.agent.fixedPromptTokens})`);
    expect(tokens).toBeLessThanOrEqual(EVAL_BUDGETS.agent.fixedPromptTokens);
  });

  it('runs one scripted turn end to end without a network call', async () => {
    const captured: Array<{ role: string }> = [];
    const controller = new AbortController();
    let calls = 0;

    const result = await runAgent({
      provider: 'openai',
      model: 'gpt-5.2',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
      context: {
        conversationId: 'eval',
        signal: controller.signal,
        emit: (event) => {
          if (event.type === 'text_delta') captured.push({ role: 'assistant' });
        },
      },
      maxIterations: 1,
      nativeTools: true,
      adapter: {
        providerId: 'openai',
        async *stream() {
          calls += 1;
          yield { type: 'delta_text' as const, content: 'ok' };
          yield { type: 'message_end' as const, finishReason: 'stop' as const };
        },
        async validateKey() {
          return true;
        },
      },
      signal: controller.signal,
      resolveApiKey: async () => 'test-key',
    });

    expect(calls).toBe(1);
    expect(result.text).toBe('ok');
    expect(captured).toHaveLength(1);
  });
});
