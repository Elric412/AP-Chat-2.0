/**
 * End-to-end memory through the real local chat runner: a preference stated in
 * one turn must be learned, then offered to the next coding turn and withheld
 * from an unrelated question. Only the model runner is stubbed; memory is real.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentText } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { MemoryService } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';

const calls = vi.hoisted(() => [] as Array<{ messages: StreamMessage[] }>);
const state = vi.hoisted(() => ({ service: null as unknown as MemoryService }));

vi.mock('../agent/runner', () => {
  const capture = vi.fn(async (args: { messages: StreamMessage[] }) => {
    calls.push(args);
    return { text: 'ok', toolCalls: [], usage: undefined };
  });
  // These turns are tool-less chat, so they now run through the single-request
  // path; memory recall and learning must still happen around it.
  return { runAgent: capture, runChatTurn: capture };
});
vi.mock('../memory/palimpsest/browser-service', () => ({
  memoryServiceFor: () => state.service,
  readBrowserMemoryPolicySnapshot: () => ({
    schemaVersion: 1,
    policyVersion: 'memory-policy/1',
    source: 'browser-store',
    capturedAt: Date.parse('2026-06-01T09:00:00.000Z'),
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

const base = {
  conversationId: 'conv-memory-integration',
  assistantMessageId: 'a1',
  providerId: 'anthropic' as const,
  modelId: 'claude-sonnet-5.5',
  parameters: { ...DEFAULT_PARAMETERS },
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

const lastUser = (): string => contentText(calls[0]!.messages.at(-1)!.content);
const system = (): string => contentText(calls[0]!.messages[0]!.content);
let turn = 0;
const run = (userText: string, extra: Record<string, unknown> = {}) =>
  runLocalChat({ ...base, ...extra, assistantMessageId: `a${++turn}`, userText });

describe('chat learning and recall', () => {
  beforeEach(() => {
    calls.length = 0;
    state.service = new MemoryService({
      engine: new Palimpsest({ clock: () => Date.parse('2026-06-01T09:00:00.000Z') }),
      userId: 'user_1',
      settings: { enabled: true, autoLearn: true, deepLearning: false, injectProfile: true },
    });
  });
  afterEach(() => vi.clearAllMocks());

  it('learns a preference and applies it to a later coding turn, not an unrelated one', async () => {
    await run('I use pnpm for package management.');

    const view = await state.service.list();
    expect(view.claims.some((item) => item.object.includes('pnpm'))).toBe(true);

    calls.length = 0;
    await run('How should I add a billing form?');
    expect(lastUser()).toContain('pnpm');
    expect(system()).not.toContain('pnpm');

    calls.length = 0;
    await run('What is the capital of France?');
    expect(lastUser()).not.toContain('pnpm');
  });

  it('treats a corrected preference as the current one on the next turn', async () => {
    await run('I use npm for package management.');
    await run('Actually, I use pnpm.');

    calls.length = 0;
    await run('Which package manager should this project use?');
    expect(lastUser()).toContain('pnpm');
    expect(lastUser()).not.toContain('npm for package management');
  });
});
