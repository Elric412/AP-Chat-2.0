import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamMessage } from '../adapters/types';
import { contentText } from '../agent/types';
import { loopLimitsFor } from '../agent/limits';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

const runAgentCalls: Array<{ messages: StreamMessage[]; maxIterations: number }> = [];
let memoryBlock = '';

vi.mock('../agent/runner', () => {
  // Plain chat now takes the single-request path; both entry points share the
  // capture so the prompt wiring is asserted whichever path a turn takes.
  const capture = vi.fn(async (args: { messages: StreamMessage[]; maxIterations: number }) => {
    runAgentCalls.push({ messages: args.messages, maxIterations: args.maxIterations });
    return { text: 'ok', toolCalls: [], usage: undefined };
  });
  return { runAgent: capture, runChatTurn: capture };
});
vi.mock('../memory/palimpsest/browser-service', () => ({
  memoryServiceFor: () => ({
    recall: vi.fn(async () => ({
      block: memoryBlock,
      tokens: 0,
      mode: 'chat',
      items: [],
      gaps: [],
    })),
    learnTurn: vi.fn(async () => ({ status: 'disabled', detected: 0 })),
    rememberSummary: vi.fn(async () => {}),
  }),
  readBrowserMemoryPolicySnapshot: () => ({
    schemaVersion: 1,
    policyVersion: 'memory-policy/1',
    source: 'browser-store',
    capturedAt: 0,
    enabled: true,
    autoLearn: true,
    deepLearning: false,
    injectProfile: true,
    dreamEnabled: false,
    dreamSynthesis: false,
    dreamModelSynthesis: false,
  }),
}));
vi.mock('../vault/vault-manager', () => ({ getAllKeyRecords: vi.fn(async () => []) }));
vi.mock('../session/recorder', () => ({
  SessionRecorder: class {
    start(): void {}
    handle(): void {}
    record(): void {}
    finish(): void {}
    async flush(): Promise<void> {}
  },
}));

const { runLocalChat } = await import('../hooks/local-chat-runner');

const baseReq = {
  conversationId: 'conv-prompt-wiring',
  assistantMessageId: 'a1',
  providerId: 'anthropic' as const,
  modelId: 'claude-sonnet-5.5',
  parameters: { ...DEFAULT_PARAMETERS },
  userText: 'What changed in the release?',
  userSystemPrompt: '',
  history: [],
  skills: [],
  agentMode: false,
  sandboxEnabled: false,
  webSearchEnabled: false,
  memoryEnabled: true,
  signal: new AbortController().signal,
  onEvent: () => {},
};

const systemOf = (call: { messages: StreamMessage[] }): string => contentText(call.messages[0]!.content);
const lastUserOf = (call: { messages: StreamMessage[] }): string => contentText(call.messages.at(-1)!.content);

describe('runLocalChat prompt wiring', () => {
  beforeEach(() => {
    runAgentCalls.length = 0;
    memoryBlock = '';
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => vi.useRealTimers());

  it('keeps the system prompt identical across days and memory changes', async () => {
    vi.setSystemTime(new Date('2026-11-11T09:30:00Z'));
    memoryBlock = '<memory_context>\n- [preference] User prefers ZEBRA7 tea\n</memory_context>';
    await runLocalChat({ ...baseReq });

    vi.setSystemTime(new Date('2027-03-02T18:00:00Z'));
    memoryBlock = '<memory_context>\n- [project] Repo uses pnpm\n</memory_context>';
    await runLocalChat({ ...baseReq });

    const [day1, day2] = runAgentCalls;
    expect(systemOf(day1!)).toBe(systemOf(day2!));
    expect(systemOf(day1!)).not.toContain('2026-11-11');
    expect(systemOf(day1!)).not.toContain('ZEBRA7');
  });

  it('puts date, memory, and the user text on the user turn, with the user text last', async () => {
    vi.setSystemTime(new Date('2026-11-11T09:30:00Z'));
    memoryBlock = '<memory_context>\n- [preference] User prefers ZEBRA7 tea\n</memory_context>';
    await runLocalChat({ ...baseReq });
    const turn = lastUserOf(runAgentCalls[0]!);
    expect(turn.startsWith('<runtime_context>')).toBe(true);
    expect(turn).toMatch(/Current date and time: \w+day 2026-11-1[12]/);
    expect(turn.indexOf('<runtime_context>')).toBeLessThan(turn.indexOf('<memory_context>'));
    expect(turn.endsWith('\n\nWhat changed in the release?')).toBe(true);
  });

  it('reports the same step limit the runner enforces', async () => {
    await runLocalChat({ ...baseReq, agentMode: false });
    await runLocalChat({ ...baseReq, agentMode: true });
    const [chat, agent] = runAgentCalls;
    // A tool-less chat turn is exactly one request, and says so.
    expect(chat!.maxIterations).toBe(1);
    expect(lastUserOf(chat!)).toContain('Step limit: 1');
    // Parity, not a magic number: the prompt reports whatever the shared
    // limit table gives agent mode.
    const agentLimit = loopLimitsFor('agent', 1).maxIterations;
    expect(agent!.maxIterations).toBe(agentLimit);
    expect(lastUserOf(agent!)).toContain(`Step limit: ${agentLimit}`);
  });

  it('derives prompt sections from the tools actually offered', async () => {
    await runLocalChat({ ...baseReq, webSearchEnabled: false, sandboxEnabled: false });
    await runLocalChat({ ...baseReq, webSearchEnabled: true, sandboxEnabled: true, agentMode: true });
    const [plain, full] = runAgentCalls;
    expect(systemOf(plain!)).toContain('<web_search_unavailable>');
    expect(systemOf(plain!)).not.toContain('<workspace>');
    expect(systemOf(full!)).toContain('<web_search>');
    expect(systemOf(full!)).toContain('<workspace>');
    expect(systemOf(full!)).toContain('<agent_loop>');
  });

  it('never leaves per-turn blocks in the system prompt', async () => {
    memoryBlock = '<memory_context>\n- [preference] x\n</memory_context>';
    await runLocalChat({ ...baseReq });
    expect(systemOf(runAgentCalls[0]!)).not.toMatch(/<memory_context>\n/); // the memory rule may name the tag; a block must not exist
    expect(systemOf(runAgentCalls[0]!)).not.toMatch(/<runtime_context>\n/); // the note may mention the tag; a block must not exist
  });
});
