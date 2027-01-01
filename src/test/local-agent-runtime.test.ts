import { describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { AgentEvent, AgentTool } from '../agent/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { runAgent } from '../agent/runner';

describe('agent runner closing turn toolChoice parity', () => {
  it('keeps native tool declarations and sends toolChoice none on forced closing turn', async () => {
    const requests: StreamRequest[] = [];
    let turn = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, req: StreamRequest) {
        requests.push(req);
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'tc-1',
              toolName: 'write_file',
              arguments: { path: 'hello.txt', content: 'hi' },
              thoughtSignature: 'sig-1',
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'delta_text', content: 'Created hello.txt.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const writeTool: AgentTool = {
      definition: {
        name: 'write_file',
        description: 'Write a file',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['path', 'content'],
        },
        requiresApproval: false,
        sideEffect: 'filesystem',
      },
      execute: async (call) => ({
        toolCallId: call.id,
        output: 'ok',
        isError: false,
      }),
    };

    const controller = new AbortController();
    const result = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Create hello.txt' }] }],
      tools: [writeTool],
      context: { conversationId: 'conv-closing', signal: controller.signal, emit: () => undefined },
      maxIterations: 0,
      nativeTools: true,
      resolveApiKey: async () => 'test-key',
      adapter,
      signal: controller.signal,
    });

    expect(result.text).toContain('Created hello.txt.');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools?.length).toBeGreaterThan(0);
    expect(requests[0]?.toolChoice).toBeUndefined();
    expect(requests[1]?.tools?.length).toBeGreaterThan(0);
    expect(requests[1]?.toolChoice).toBe('none');
  });
});

describe('local agent mode task runtime and interactive approvals', () => {
  it('emits durable task plan updates and routes requiresApproval through requestApproval', async () => {
    vi.resetModules();

    const memoryMock = {
      recall: async () => ({ block: '' }),
      rememberSummary: async () => undefined,
      learnTurn: async () => undefined,
    };

    let modelTurn = 0;
    const mockRunAgent = vi.fn(async (req: Parameters<typeof runAgent>[0]) => {
      modelTurn += 1;
      expect(req.taskId).toBeTruthy();
      expect(req.taskPlan).toContain('Understand the request');
      expect(req.requestApproval).toBeDefined();

      req.context.emit({ type: 'turn_end', turnIndex: 0 });
      const call = {
        id: `call-${modelTurn}`,
        toolName: 'run_shell',
        arguments: { command: 'ls' },
        status: 'pending_approval' as const,
      };
      req.context.emit({ type: 'tool_approval_required', call, reason: 'Needs user approval' });
      const approved = await req.requestApproval!({
        call,
        reason: 'Needs user approval',
        timeoutMs: 30_000,
      });
      expect(approved).toBe(true);
      req.context.emit({ type: 'tool_call', call: { ...call, status: 'executing' } });
      req.context.emit({
        type: 'tool_result',
        callId: call.id,
        result: { toolCallId: call.id, output: 'ok', isError: false },
      });

      return {
        text: 'Executed ls successfully.',
        thinking: '',
        usage: { inputTokens: 10, outputTokens: 5, thinkingTokens: 0, cachedTokens: 0, totalTokens: 15 },
        toolInvocations: [{ call, result: { toolCallId: call.id, output: 'ok', isError: false } }],
        invocations: [
          {
            invocationId: call.id,
            toolName: call.toolName,
            taskId: req.taskId ?? null,
            agentId: null,
            startedAt: 1,
            finishedAt: 2,
            durationMs: 1,
            status: 'success' as const,
            attempts: 1,
            outputSummary: 'ok',
          },
        ],
        iterations: 1,
      };
    });

    vi.doMock('../agent/runner', () => ({
      runAgent: mockRunAgent,
      runChatTurn: mockRunAgent,
    }));
    vi.doMock('../memory/palimpsest/browser-service', () => ({
      memoryServiceFor: () => memoryMock,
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
    vi.doMock('../vault/vault-manager', () => ({
      getAllKeyRecords: async () => [],
      getDecryptedKey: async () => 'test-key',
    }));
    vi.doMock('../session/recorder', () => ({
      SessionRecorder: class {
        start() {}
        handle() {}
        record() {}
        finish() {}
        async flush() {}
      },
    }));

    const { runLocalChat } = await import('../hooks/local-chat-runner');
    const events: AgentEvent[] = [];
    const approvalCalls: string[] = [];

    const completed = await runLocalChat({
      conversationId: 'conv-local-agent',
      assistantMessageId: 'msg-1',
      providerId: 'google',
      modelId: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      userText: 'Run a shell test and analyze the output',
      userSystemPrompt: '',
      history: [],
      skills: [],
      agentMode: true,
      sandboxEnabled: true,
      webSearchEnabled: false,
      signal: new AbortController().signal,
      requestApproval: async ({ call }) => {
        approvalCalls.push(call.id);
        return true;
      },
      onEvent: (event) => {
        events.push(event);
      },
    });

    expect(approvalCalls).toHaveLength(1);
    expect(events.some((e) => e.type === 'tool_approval_required')).toBe(true);
    const planEvents = events.filter((e): e is Extract<AgentEvent, { type: 'plan_updated' }> => e.type === 'plan_updated');
    expect(planEvents.length).toBeGreaterThanOrEqual(2);
    const finalSteps = planEvents[planEvents.length - 1]!.steps;
    expect(finalSteps.every((s) => s.status === 'done')).toBe(true);
    expect(completed.verification?.passed).toBe(true);
  });

  it('adopts the plan the model published and keeps the gate step', async () => {
    vi.resetModules();

    const memoryMock = {
      recall: async () => ({ block: '' }),
      rememberSummary: async () => undefined,
      learnTurn: async () => undefined,
    };

    const modelSteps = [
      { id: 'design', title: 'Design the debugger panel', status: 'done' as const },
      { id: 'ship', title: 'Ship the debugger panel', status: 'active' as const },
    ];
    const mockRunAgent = vi.fn(async (req: Parameters<typeof runAgent>[0]) => {
      expect(req.taskId).toBeTruthy();
      // What the runner emits once update_plan has executed and been stored.
      req.context.emit({ type: 'plan_updated', steps: modelSteps });
      req.context.emit({ type: 'turn_end', turnIndex: 0 });
      return {
        text: 'Debugger panel shipped.',
        thinking: '',
        usage: { inputTokens: 10, outputTokens: 5, thinkingTokens: 0, cachedTokens: 0, totalTokens: 15 },
        toolInvocations: [],
        invocations: [],
        iterations: 1,
      };
    });

    vi.doMock('../agent/runner', () => ({
      runAgent: mockRunAgent,
      runChatTurn: mockRunAgent,
    }));
    vi.doMock('../memory/palimpsest/browser-service', () => ({
      memoryServiceFor: () => memoryMock,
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
    vi.doMock('../vault/vault-manager', () => ({
      getAllKeyRecords: async () => [],
      getDecryptedKey: async () => 'test-key',
    }));
    vi.doMock('../session/recorder', () => ({
      SessionRecorder: class {
        start() {}
        handle() {}
        record() {}
        finish() {}
        async flush() {}
      },
    }));

    const { runLocalChat } = await import('../hooks/local-chat-runner');
    const events: AgentEvent[] = [];

    await runLocalChat({
      conversationId: 'conv-local-plan-authority',
      assistantMessageId: 'msg-2',
      providerId: 'google',
      modelId: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      userText: 'Build a debugger panel',
      userSystemPrompt: '',
      history: [],
      skills: [],
      agentMode: true,
      sandboxEnabled: false,
      webSearchEnabled: false,
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event);
      },
    });

    const planEvents = events.filter((e): e is Extract<AgentEvent, { type: 'plan_updated' }> => e.type === 'plan_updated');
    // The bootstrap plan opens the run; the model's plan is adopted over it and
    // the runtime's own verification step stays, because it is the step the
    // completion gate closes.
    expect(planEvents[0]!.steps.map((step) => step.title)).toContain('Understand the request');
    const last = planEvents[planEvents.length - 1]!.steps;
    expect(last.map((step) => step.id)).toEqual(['design', 'ship', 'verify-against-the-request']);
    // `ship` never finished and nothing evidenced either step, so the gate fails
    // the run and the panel shows it as blocked rather than silently dropping it.
    expect(last.map((step) => step.status)).toEqual(['done', 'active', 'blocked']);
  });

  it('cancels the durable task without emitting verification_failed when aborted cleanly', async () => {
    vi.resetModules();

    const abortController = new AbortController();
    const memoryMock = {
      recall: async () => ({ block: '' }),
      rememberSummary: async () => undefined,
      learnTurn: vi.fn(async () => undefined),
    };
    const mockRunAgent = vi.fn(async (req: Parameters<typeof runAgent>[0]) => {
      abortController.abort();
      req.context.emit({ type: 'turn_end', turnIndex: 0 });
      return {
        text: '',
        thinking: '',
        usage: { inputTokens: 5, outputTokens: 2, thinkingTokens: 0, cachedTokens: 0, totalTokens: 7 },
        toolInvocations: [],
        invocations: [],
        iterations: 1,
        stopReason: 'done' as const,
      };
    });

    vi.doMock('../agent/runner', () => ({
      runAgent: mockRunAgent,
      runChatTurn: mockRunAgent,
    }));
    vi.doMock('../memory/palimpsest/browser-service', () => ({
      memoryServiceFor: () => memoryMock,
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
    vi.doMock('../vault/vault-manager', () => ({
      getAllKeyRecords: async () => [],
      getDecryptedKey: async () => 'test-key',
    }));
    vi.doMock('../session/recorder', () => ({
      SessionRecorder: class {
        start() {}
        handle() {}
        record() {}
        finish() {}
        async flush() {}
      },
    }));

    const { runLocalChat } = await import('../hooks/local-chat-runner');
    const events: AgentEvent[] = [];

    await runLocalChat({
      conversationId: 'conv-local-aborted',
      assistantMessageId: 'msg-abort',
      providerId: 'google',
      modelId: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      userText: 'Build a rate limiter',
      userSystemPrompt: '',
      history: [],
      skills: [],
      agentMode: true,
      sandboxEnabled: false,
      webSearchEnabled: false,
      signal: abortController.signal,
      onEvent: (event) => {
        events.push(event);
      },
    });

    expect(events.some((e) => e.type === 'plan_stage' && e.stage === 'verification_failed')).toBe(false);
    expect(memoryMock.learnTurn).not.toHaveBeenCalled();
  });
});
