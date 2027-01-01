// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { buildPromptParts, type LocalChatRequest } from '../hooks/local-chat-runner';

function request(overrides: Partial<LocalChatRequest> = {}): LocalChatRequest {
  return {
    conversationId: 'c1',
    assistantMessageId: 'a1',
    providerId: 'openai',
    modelId: 'gpt-5.2',
    parameters: {} as LocalChatRequest['parameters'],
    userText: 'What changed in the search layer?',
    userSystemPrompt: 'You are a careful assistant.',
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

describe('stable prompt prefix', () => {
  it('keeps the system prompt identical when only the user text changes', () => {
    const first = buildPromptParts(request({ userText: 'hi' }), ['web_search']);
    const second = buildPromptParts(
      request({ userText: 'Now compare three approaches in detail, with citations.' }),
      ['web_search'],
    );

    expect(second.system).toBe(first.system);
    // The turn's own words never leak into the cached prefix.
    expect(first.system).not.toContain('What changed in the search layer?');
  });

  it('keeps the prefix identical across agent iterations of one turn', () => {
    const once = buildPromptParts(request(), ['web_search']);
    const twice = buildPromptParts(request(), ['web_search']);

    expect(twice.system).toBe(once.system);
  });

  it('changes the prefix only when the capability set changes', () => {
    const noTools = buildPromptParts(request(), []);
    const withSearch = buildPromptParts(request(), ['web_search']);

    // Tools are part of the stable prefix (a capability change is allowed to
    // invalidate the cache), but per-turn facts are not.
    expect(withSearch.system).not.toBe(noTools.system);
  });
});
