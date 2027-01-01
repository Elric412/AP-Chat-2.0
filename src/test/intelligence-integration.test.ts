// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, StreamMessage } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { AgentEvent, AgentRunRequest, AgentTool } from '../agent/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { IntelligenceRuntime } from '../intelligence/runtime';
import { MemoryIntelligenceStore } from '../intelligence/store';
import type { IntelligenceEvent, RunExperience, WorkingState, IntelligenceCollection } from '../intelligence/types';

vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

interface Turn {
  text?: string;
  toolCalls?: Array<{ id: string; toolName: string; arguments: Record<string, unknown> }>;
  error?: string;
}

function scriptedAdapter(turns: Turn[], captures: Array<{ messages: StreamMessage[]; tools?: unknown }>): ProviderAdapter {
  return {
    providerId: 'openai',
    async validateKey() {
      return true;
    },
    async *stream(_key, request): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
      captures.push({ messages: request.messages.map((message) => ({ ...message })), tools: request.tools });
      const turn = turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'done' };
        yield { type: 'message_end', finishReason: 'stop' };
        return;
      }
      if (turn.error) {
        yield {
          type: 'error',
          error: { type: 'server', message: turn.error, retryable: false, providerId: 'openai' },
        };
        return;
      }
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      for (const call of turn.toolCalls ?? []) {
        yield { type: 'tool_call', toolCall: { ...call, status: 'executing' } };
      }
      yield { type: 'message_end', finishReason: turn.toolCalls?.length ? 'tool_calls' : 'stop' };
    },
  };
}

function echoTool(): AgentTool {
  const definition: ToolDefinition = {
    name: 'echo',
    description: 'Echo a value back.',
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    requiresApproval: false,
    sideEffect: 'none',
  };
  return {
    definition,
    execute: async (call: ToolCall): Promise<ToolResult> => ({
      toolCallId: call.id,
      output: `echo:${String(call.arguments.value ?? '')}`,
      isError: false,
    }),
  };
}

function makeRuntime(input: {
  store: MemoryIntelligenceStore;
  turns: Turn[];
  captures: Array<{ messages: StreamMessage[]; tools?: unknown }>;
  rlmMode?: 'auto' | 'off' | 'always';
  subcallAnswers?: string[];
  contextWindowTokens?: number;
}) {
  const events: IntelligenceEvent[] = [];
  const subcallRequests: StreamMessage[][] = [];
  const runtime = new IntelligenceRuntime({
    store: input.store,
    scope: 'local',
    surface: 'browser',
    provider: 'openai',
    model: 'gpt-test',
    contextWindowTokens: input.contextWindowTokens ?? 8_000,
    parameters: DEFAULT_PARAMETERS,
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    settings: { learning: true, rsi: true, rlm: input.rlmMode ?? 'auto' },
    subcall: {
      provider: 'openai',
      model: 'gpt-subcall',
      async complete(request) {
        subcallRequests.push(request.messages);
        return {
          text: input.subcallAnswers?.shift()
            ?? JSON.stringify({ answer: 'Grounded answer', findings: [], unresolved: [], sufficient: true }),
          usage: { inputTokens: 80, outputTokens: 40, thinkingTokens: 0, cachedTokens: 0, totalTokens: 120 },
        };
      },
    },
  });
  return { runtime, events, subcallRequests };
}

function request(input: {
  adapter: ProviderAdapter;
  runtime: IntelligenceRuntime;
  userText: string;
  historyText: string;
  events: AgentEvent[];
  tools?: AgentTool[];
}): AgentRunRequest {
  return {
    provider: 'openai',
    model: 'gpt-test',
    parameters: DEFAULT_PARAMETERS,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a helpful agent.' }] },
      { role: 'user', content: [{ type: 'text', text: input.userText }] },
    ],
    tools: input.tools ?? [echoTool()],
    context: { conversationId: 'conv-1', signal: new AbortController().signal, emit: (event) => input.events.push(event) },
    maxIterations: 4,
    nativeTools: true,
    adapter: input.adapter,
    resolveApiKey: async () => 'test-key',
    intelligence: { runtime: input.runtime, historyText: input.historyText },
    signal: new AbortController().signal,
  };
}

describe('intelligence integration in the shared agent loop', () => {
  it('externalizes large context, exposes recursive tools and records the experience', async () => {
    const store = new MemoryIntelligenceStore();
    const captures: Array<{ messages: StreamMessage[]; tools?: unknown }> = [];
    const turns: Turn[] = [
      { toolCalls: [{ id: 'call-1', toolName: 'rlm_delegate', arguments: { question: 'What does the billing module retry?' } }] },
      { text: 'It retries settlements and audits each attempt.' },
    ];
    const { runtime, events } = makeRuntime({ store, turns, captures, subcallAnswers: [JSON.stringify({
      answer: 'It retries settlements and audits each attempt.',
      findings: [{ claim: 'retries', sectionId: 'conversation#0', quote: 'retries failed settlements' }],
      unresolved: [],
      sufficient: true,
    })] });

    const historyText = [
      '# billing.ts',
      'The billing service validates invoices and retries failed settlements with an audit trail for every attempt.\n\n'.repeat(300),
      '# ui.tsx',
      'The billing dashboard renders a summary table and its settings.\n\n'.repeat(200),
    ].join('');

    const agentEvents: AgentEvent[] = [];
    const result = await runAgent(request({
      adapter: scriptedAdapter(turns, captures),
      runtime,
      userText: '<turn_context>date: today</turn_context>\nHow are billing retries handled?',
      historyText,
      events: agentEvents,
    }));

    // The recursive tool ran through the ordinary loop and produced an answer.
    expect(result.toolInvocations.map((invocation) => invocation.call.toolName)).toContain('rlm_delegate');
    expect(result.text).toContain('retries settlements');

    // The model was told what exists and given the tools to inspect it.
    const systemText = captures[0].messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n'))
      .join('\n');
    expect(systemText).toContain('External context');
    const toolNames = (captures[0].tools as Array<{ function?: { name?: string }; name?: string }> | undefined ?? [])
      .map((tool) => tool.function?.name ?? tool.name);
    expect(toolNames).toEqual(expect.arrayContaining(['rlm_outline', 'rlm_search', 'rlm_delegate']));

    // Activity was observable, and it is data — not private reasoning.
    expect(events.some((event) => event.type === 'rlm_started')).toBe(true);
    expect(events.some((event) => event.type === 'rlm_activity')).toBe(true);

    // The run became a structured experience, with RLM usage attributed.
    const experiences = await store.list<RunExperience>('experiences');
    expect(experiences).toHaveLength(1);
    const experience = experiences[0];
    expect(experience.rlm.used).toBe(true);
    expect(experience.rlm.modelCalls).toBe(1);
    expect(experience.sequence).toContain('rlm_delegate');
    expect(experience.goalSummary).not.toContain('turn_context');
    expect(experience.goalSummary).toContain('billing retries');

    // Working memory persisted for the next turn.
    const working = await store.list<WorkingState>('working');
    expect(working.length).toBe(1);
    expect(working[0].scope).toBe('local');
  });

  it('leaves a simple turn untouched: no recursive tools, no external context block', async () => {
    const store = new MemoryIntelligenceStore();
    const captures: Array<{ messages: StreamMessage[]; tools?: unknown }> = [];
    const turns: Turn[] = [{ text: 'Four.' }];
    const { runtime, events } = makeRuntime({
      store,
      turns,
      captures,
      subcallAnswers: [],
    });

    const agentEvents: AgentEvent[] = [];
    const result = await runAgent(request({
      adapter: scriptedAdapter(turns, captures),
      runtime,
      userText: 'What is two plus two?',
      historyText: '',
      events: agentEvents,
    }));

    expect(result.text).toBe('Four.');
    const toolNames = (captures[0].tools as Array<{ function?: { name?: string }; name?: string }> | undefined ?? [])
      .map((tool) => tool.function?.name ?? tool.name);
    expect(toolNames).not.toContain('rlm_outline');
    expect(events.some((event) => event.type === 'rlm_started')).toBe(false);

    const experiences = await store.list<RunExperience>('experiences');
    expect(experiences).toHaveLength(1);
    expect(experiences[0].rlm.used).toBe(false);
  });

  it('records a failed run when the caller reports it, so failures are learnable', async () => {
    const store = new MemoryIntelligenceStore();
    const captures: Array<{ messages: StreamMessage[]; tools?: unknown }> = [];
    const turns: Turn[] = [{ error: 'provider outage' }];
    const { runtime } = makeRuntime({
      store,
      turns,
      captures,
      rlmMode: 'off',
      subcallAnswers: [],
    });

    const agentEvents: AgentEvent[] = [];
    await expect(runAgent(request({
      adapter: scriptedAdapter(turns, captures),
      runtime,
      userText: 'Fix the failing billing test',
      historyText: '',
      events: agentEvents,
    }))).rejects.toThrow(/provider outage/);

    await runtime.finishUnsuccessful('failed', { reason: 'provider outage' });
    const experiences = await store.list<RunExperience>('experiences');
    expect(experiences).toHaveLength(1);
    expect(experiences[0].outcome).toBe('failed');
    expect(experiences[0].goalSummary).toContain('billing test');
  });

  it('caps recursion instead of running away when a model keeps delegating', async () => {
    const store = new MemoryIntelligenceStore();
    const captures: Array<{ messages: StreamMessage[]; tools?: unknown }> = [];
    const turns: Turn[] = Array.from({ length: 6 }, (_, index) => ({
      toolCalls: [{ id: `delegate-${index}`, toolName: 'rlm_delegate', arguments: { question: `Subquestion ${index}` } }],
    }));
    const { runtime, events } = makeRuntime({
      store,
      turns,
      captures,
      subcallAnswers: Array.from({ length: 10 }, () => '{"answer":"x","findings":[],"unresolved":[],"sufficient":false}'),
    });
    // Force the tightest budget so the cap is provable.
    runtime.settings.rlmMaxModelCalls = 2;

    const agentEvents: AgentEvent[] = [];
    await runAgent(request({
      adapter: scriptedAdapter(turns, captures),
      runtime,
      userText: 'Investigate the settlement lifecycle across all modules',
      historyText: 'settlement lifecycle '.repeat(20_000),
      events: agentEvents,
    }));

    expect(runtime.rlmUsage?.modelCalls).toBeLessThanOrEqual(2);
    expect(events.some((event) => event.type === 'rlm_budget_stop')).toBe(true);
    const shares = (await store.list<RunExperience>('experiences'))[0];
    expect(shares.rlm.modelCalls).toBeLessThanOrEqual(2);
  });
});
