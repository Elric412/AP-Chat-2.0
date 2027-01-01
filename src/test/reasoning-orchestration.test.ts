// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import {
  reasoningCapability,
  resolveNativeReasoning,
} from '../adapters/reasoning';
import { googleAdapter } from '../adapters/google/adapter';
import { openaiAdapter } from '../adapters/openai/adapter';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { openrouterAdapter } from '../adapters/openrouter/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { buildSystemPrompt, buildTurnContext, withTurnContext } from '../agent/system-prompt';
import { runAgent } from '../agent/runner';
import { contentText, type AgentTool } from '../agent/types';
import { defaultSwarmConfig } from '../swarm/orchestrator';
import {
  EXTRA_HIGH_PROTOCOL,
  applyReasoningToSystem,
  classifyReasoningDepth,
  reasoningDiagnostics,
  reasoningSystemSections,
  resolveReasoningConfiguration,
  type ReasoningConfigInput,
  type ReasoningConfiguration,
} from '../reasoning';
import type { ProviderAdapter } from '../adapters/types';
import type { InferenceParameters } from '../types/parameters';

const NOW = new Date('2026-11-11T09:30:00Z');

function configFor(overrides: Partial<ReasoningConfigInput> = {}): ReasoningConfiguration {
  return resolveReasoningConfiguration({
    providerId: 'openai',
    modelId: 'gpt-5.4-2026-03',
    mode: 'chat',
    thinkingEnabled: true,
    thinkingLevel: 'x-high',
    userText: 'Design a security-sensitive migration for a distributed payments system.',
    ...overrides,
  });
}

describe('native reasoning resolution', () => {
  it('maps Extra High to a model that declares it, in the provider spelling', () => {
    const native = resolveNativeReasoning('gpt-5.4-2026-03', 'x-high');
    expect(native).toMatchObject({
      supported: true,
      parameterName: 'reasoning_effort',
      level: 'x-high',
      value: 'x-high',
      wireValue: 'xhigh',
      atModelMaximum: true,
      steppedDown: false,
      declaresExtraHigh: true,
    });
  });

  it('steps Extra High down to the highest level a model declares', () => {
    const native = resolveNativeReasoning('o3-2025-04-16', 'x-high');
    expect(native.level).toBe('high');
    expect(native.wireValue).toBe('high');
    expect(native.atModelMaximum).toBe(true);
    expect(native.steppedDown).toBe(true);
  });

  it('uses each provider\'s own parameter and does not confuse budgets with output limits', () => {
    const gemini = resolveNativeReasoning('gemini-2.5-flash', 'x-high');
    expect(gemini.parameterName).toBe('thinkingBudget');
    expect(gemini.value).toBe(16384);
    expect(gemini.wireValue).toBe(16384);

    const claude = resolveNativeReasoning('claude-sonnet-5', 'x-high');
    expect(claude.parameterName).toBe('budget_tokens');
    expect(claude.value).toBe(65_536);
    // The model's output ceiling is separate from its reasoning budget.
    expect(claude.value).not.toBe(16_384);
  });

  it('reports no native control for a model the registry does not describe', () => {
    const native = resolveNativeReasoning('custom:my-model', 'x-high');
    expect(native.supported).toBe(false);
    expect(native.wireValue).toBeNull();
    expect(reasoningCapability('custom:my-model').supported).toBe(false);
  });

  it('resolves without a provider name so the same answer reaches every adapter', () => {
    expect(resolveNativeReasoning('gpt-5.4-2026-03', 'auto')).toMatchObject({
      level: 'medium',
      wireValue: 'medium',
      steppedDown: false,
    });
  });
});

function emptySse(): Response {
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({ start: (controller) => controller.close() }),
    text: async () => '',
  } as unknown as Response;
}

async function captureBody(
  adapter: ProviderAdapter,
  model: string,
  thinkingLevel: InferenceParameters['thinkingLevel'],
): Promise<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return emptySse();
    }),
  );
  try {
    const stream = adapter.stream('test-key', {
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: true, thinkingLevel },
    });
    for await (const _event of stream) {
      /* the mocked response ends immediately */
    }
  } finally {
    vi.unstubAllGlobals();
  }
  return bodies[0]!;
}

describe('serialized provider payloads', () => {
  it('sends OpenAI the maximum it declares for Extra High', async () => {
    const body = await captureBody(openaiAdapter, 'gpt-5.4-2026-03', 'x-high');
    expect(body.reasoning_effort).toBe('xhigh');
  });

  it('omits an effort parameter for a model with no declared control', async () => {
    const body = await captureBody(openaiAdapter, 'custom:my-model', 'x-high');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('sends Anthropic its declared budget and omits it for an unknown model', async () => {
    const known = await captureBody(anthropicAdapter, 'claude-sonnet-5', 'x-high');
    const thinking = known.thinking as { type: string; budget_tokens: number };
    expect(thinking.type).toBe('enabled');
    expect(thinking.budget_tokens).toBeLessThanOrEqual(65_536);
    expect(known.max_tokens as number).toBeGreaterThan(thinking.budget_tokens);

    const unknown = await captureBody(anthropicAdapter, 'custom:my-model', 'x-high');
    expect(unknown).not.toHaveProperty('thinking');
  });

  it('keeps Gemini inside the model\'s declared budget', async () => {
    const body = await captureBody(googleAdapter, 'gemini-2.5-flash', 'x-high');
    expect((body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingBudget: 16384,
      includeThoughts: true,
    });
  });

  it('translates Extra High on an OpenAI-compatible router, without inventing a scale', async () => {
    const routed = await captureBody(openrouterAdapter, 'z-ai/glm-5.3', 'x-high');
    expect(routed.reasoning_effort).toBe('high');

    const plain = await captureBody(openrouterAdapter, 'minimax/minimax-m3', 'x-high');
    expect(plain).not.toHaveProperty('reasoning_effort');
  });
});

describe('Extra High protocol injection', () => {
  it('injects the versioned protocol exactly once into the trusted system prompt', () => {
    const config = configFor();
    const prompt = buildSystemPrompt({ reasoning: config, now: NOW });

    expect(prompt.split('<effort_protocol>')).toHaveLength(2);
    expect(prompt).toContain(EXTRA_HIGH_PROTOCOL);
    expect(prompt).not.toContain('<reasoning_depth');
    // The protocol is internal instruction, not something the user wrote.
    expect(prompt.indexOf('<effort_protocol>')).toBeGreaterThan(prompt.indexOf('<role>'));
  });

  it('does not leak the protocol into lower effort levels', () => {
    for (const level of ['low', 'medium', 'high', 'auto'] as const) {
      const config = configFor({ thinkingLevel: level });
      expect(reasoningSystemSections(config)).toEqual([]);
      expect(buildSystemPrompt({ reasoning: config, now: NOW })).not.toContain('<effort_protocol>');
    }
  });

  it('adds nothing when reasoning is switched off', () => {
    const config = configFor({ thinkingEnabled: false });
    expect(config.protocol.applied).toBe(false);
    expect(config.depth).toBeNull();
    expect(buildSystemPrompt({ reasoning: config, now: NOW })).not.toContain('effort_protocol');
  });

  it('is idempotent when a prompt is composed outside the shared composer', () => {
    const config = configFor({ mode: 'research' });
    const once = applyReasoningToSystem('Investigate this.', config);
    const twice = applyReasoningToSystem(once, config);
    expect(twice).toBe(once);
    expect(twice.split('<effort_protocol>')).toHaveLength(2);
  });

  it('keeps the stable prefix byte-identical across turns while depth moves to the user turn', () => {
    const deep = configFor();
    const direct = configFor({ userText: 'hey' });
    expect(buildSystemPrompt({ reasoning: deep, now: NOW }))
      .toBe(buildSystemPrompt({ reasoning: direct, now: NOW }));

    const turn = withTurnContext('hey', { reasoning: direct });
    expect(turn).toContain('<reasoning_depth level="direct">');
    expect(turn.trimEnd().endsWith('hey')).toBe(true);
    expect(buildTurnContext({ reasoning: deep })).toContain('<reasoning_depth level="deep">');
  });

  it('survives the tool-call continuation without being duplicated', async () => {
    const systemPrompt = buildSystemPrompt({ reasoning: configFor(), now: NOW });
    const systems: string[] = [];
    const efforts: Array<string | undefined> = [];
    let turn = 0;

    const probe: AgentTool = {
      definition: {
        name: 'probe',
        description: 'probe',
        parameters: { type: 'object', properties: {}, required: [] },
        requiresApproval: false,
      },
      execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
    };
    const adapter: ProviderAdapter = {
      providerId: 'openai',
      validateKey: async () => true,
      async *stream(_key, request) {
        const system = request.messages.find((message) => message.role === 'system');
        systems.push(system ? contentText(system.content) : '');
        efforts.push(request.parameters.thinkingLevel);
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call' as const,
            toolCall: { id: 'call-1', toolName: 'probe', arguments: {}, status: 'pending_approval' as const },
          };
          return;
        }
        yield { type: 'delta_text' as const, content: 'done' };
        yield { type: 'message_end' as const, finishReason: 'stop' as const };
      },
    };

    const controller = new AbortController();
    await runAgent({
      provider: 'openai',
      model: 'gpt-5.4-2026-03',
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: true, thinkingLevel: 'x-high' },
      messages: [
        { role: 'system', content: [{ type: 'text', text: systemPrompt }] },
        { role: 'user', content: [{ type: 'text', text: 'do it' }] },
      ],
      tools: [probe],
      context: { conversationId: 'conv-1', signal: controller.signal, emit: () => undefined },
      maxIterations: 3,
      nativeTools: true,
      adapter,
      resolveApiKey: async () => 'test-key',
      signal: controller.signal,
    });

    expect(systems).toHaveLength(2);
    for (const system of systems) {
      expect(system.split('<effort_protocol>')).toHaveLength(2);
      expect(system).toContain(EXTRA_HIGH_PROTOCOL);
    }
    // The continuation keeps the user's selected effort, not a default.
    expect(efforts).toEqual(['x-high', 'x-high']);
  });

  it('carries mode-specific guidance for research, agent and swarm', () => {
    const research = buildSystemPrompt({ mode: 'research', reasoning: configFor({ mode: 'research' }), now: NOW });
    expect(research).toContain('<research_mode>');
    expect(research).toContain('<reasoning_mode>');
    expect(research).toContain(EXTRA_HIGH_PROTOCOL);

    const agent = reasoningSystemSections(configFor({ mode: 'agent' }));
    expect(agent[0]).toBe(EXTRA_HIGH_PROTOCOL);
    expect(agent[1]).toContain('Verify tool results');

    const swarm = buildSystemPrompt({ mode: 'agent', reasoning: configFor({ mode: 'swarm' }), now: NOW });
    expect(swarm).toContain('Your scope is one sub-task inside a larger run');
    expect(swarm).toContain('do not assume your result is correct merely because the task completed');
  });
});

describe('adaptive reasoning depth', () => {
  it('answers greetings and simple facts directly', () => {
    expect(classifyReasoningDepth('hey', 'chat', 'x-high')).toBe('direct');
    expect(classifyReasoningDepth('Thanks!', 'chat', 'x-high')).toBe('direct');
    expect(classifyReasoningDepth('What is the capital of France?', 'chat', 'x-high')).toBe('direct');
    expect(classifyReasoningDepth('translate this: good morning', 'chat', 'x-high')).toBe('direct');
    expect(classifyReasoningDepth('12 * (7 + 3)', 'chat', 'x-high')).toBe('direct');
  });

  it('deliberates on multi-step work and debugging', () => {
    expect(classifyReasoningDepth('Compare Postgres and MySQL for a small app.', 'chat', 'x-high')).toBe('deliberate');
    expect(classifyReasoningDepth(
      'Debug this stack trace: TypeError: x is not assignable to y',
      'chat',
      'x-high',
    )).toBe('deliberate');
  });

  it('goes deep on high-consequence design work', () => {
    expect(classifyReasoningDepth(
      'Design a security-sensitive migration for a distributed payments system with zero downtime.',
      'chat',
      'x-high',
    )).toBe('deep');
  });

  it('does not infer depth from message length', () => {
    expect(classifyReasoningDepth('hello '.repeat(300), 'chat', 'x-high')).toBe('direct');
    expect(classifyReasoningDepth('Design a distributed payments migration.', 'chat', 'x-high')).toBe('deep');
  });

  it('never rewrites the effort the user selected', () => {
    const config = configFor({ userText: 'hey' });
    expect(config.depth).toBe('direct');
    expect(config.requestedEffort).toBe('x-high');
    expect(config.native.wireValue).toBe('xhigh');
    expect(config.protocol).toEqual({ applied: true, version: 1 });
  });

  it('treats agent and research runs as tasks, not one-line messages', () => {
    expect(classifyReasoningDepth('hey', 'agent', 'high')).toBe('deep');
    expect(classifyReasoningDepth('hey', 'research', 'x-high')).toBe('deep');
    expect(classifyReasoningDepth('hey', 'agent', 'low')).toBe('deliberate');
  });
});

describe('diagnostics and swarm propagation', () => {
  it('describes the configuration without prompts or reasoning content', () => {
    const diagnostics = reasoningDiagnostics(configFor());
    expect(diagnostics).toMatchObject({
      effort: 'x-high',
      provider: 'openai',
      model: 'gpt-5.4-2026-03',
      nativeEffortSupported: true,
      nativeLevel: 'x-high',
      nativeWireValue: 'xhigh',
      protocolApplied: true,
      protocolVersion: 1,
      depth: 'deep',
    });
    expect(diagnostics.notes).toContain('native-extra-high');
    expect(JSON.stringify(diagnostics)).not.toContain('effort_protocol');
    expect(JSON.stringify(diagnostics)).not.toContain('Design a security-sensitive');
  });

  it('marks the prompt-only fallback and the lowered native maximum honestly', () => {
    const promptOnly = reasoningDiagnostics(configFor({ modelId: 'custom:my-model' }));
    expect(promptOnly.nativeEffortSupported).toBe(false);
    expect(promptOnly.nativeWireValue).toBeNull();
    expect(promptOnly.protocolApplied).toBe(true);
    expect(promptOnly.notes).toEqual(
      expect.arrayContaining(['no-native-control', 'behavioral-only']),
    );

    const capped = reasoningDiagnostics(configFor({ modelId: 'o3-2025-04-16' }));
    expect(capped.nativeLevel).toBe('high');
    expect(capped.atModelMaximum).toBe(true);
    expect(capped.notes).toEqual(expect.arrayContaining(['native-level-capped', 'native-maximum']));
  });

  it('records what a fallback provider would change', () => {
    const primary = configFor();
    const fallback = configFor({ providerId: 'google', modelId: 'gemini-2.5-flash' });
    const diagnostics = reasoningDiagnostics(primary, [fallback]);
    expect(diagnostics.fallbacks).toEqual([
      {
        provider: 'google',
        model: 'gemini-2.5-flash',
        nativeEffortSupported: true,
        nativeLevel: 'high',
        nativeWireValue: 16384,
        protocolApplied: true,
      },
    ]);
  });

  it('propagates the parent effort into a swarm config instead of resetting it', () => {
    const cfg = defaultSwarmConfig('openai', 'gpt-5.4-2026-03', {
      parameters: { thinkingEnabled: true, thinkingLevel: 'x-high' },
    });
    expect(cfg.parameters).toEqual({ thinkingEnabled: true, thinkingLevel: 'x-high' });
  });
});
