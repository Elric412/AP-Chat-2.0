// @vitest-environment jsdom
/**
 * Tests for the swarm TOOL LAYER and the resilience fixes:
 *  - text-protocol tool parsing / rendering / stripping (tool-registry)
 *  - the reference-monitor capability gating (tool-runner)
 *  - the bounded agentic think→act→observe loop (sub-agent)
 *  - the deterministic fallback roster when the planner fails (orchestrator)
 *  - failure isolation in the DAG scheduler (orchestrator)
 *
 * These mirror the patterns in swarm-core.test.ts: a hoisted mock of
 * runAgentLLM, a collectRun() driver, and lightweight stubs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLLMRequest } from '../swarm/agent-llm';
import type { IMemoryStore, MemoryRecord } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import type {
  SwarmToolCall,
  SwarmToolContext,
  SwarmCapability,
} from '../types/swarm/tools';
import type { AgentSpec } from '../types/swarm/agent';
import {
  Ok,
  newAgentId,
  newMemoryId,
  newRunId,
  newTaskId,
} from '../types/swarm/ids';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import {
  SWARM_TOOLS,
  getSwarmTool,
  toolsForCapabilities,
  renderToolInstructions,
  parseToolCall,
  stripToolBlocks,
} from '../swarm/tools/tool-registry';
import { runSwarmTool } from '../swarm/tools/tool-runner';
import { citationsFromObservationData } from '../swarm/sub-agent';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';

const { runAgentLLMMock, executeWebToolMock } = vi.hoisted(() => ({
  runAgentLLMMock: vi.fn(),
  executeWebToolMock: vi.fn(),
}));

vi.mock('../web/tools', () => ({ executeWebTool: executeWebToolMock }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return {
    ...actual,
    runAgentLLM: runAgentLLMMock,
  };
});

function usage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens,
    outputTokens,
    thinkingTokens: 0,
    cachedTokens: 0,
    totalTokens: inputTokens + outputTokens,
  };
}

function createMemoryStub(records: MemoryRecord[] = []): IMemoryStore {
  return {
    recall: vi.fn(async (query) => Ok(
      records.filter((record) => !query.scope || record.scope === query.scope),
    )),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

async function collectRun(orchestrator: Orchestrator, task: string) {
  const events: RunEvent[] = [];
  const generator = orchestrator.run(task, new AbortController().signal);
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value as RunEvent);
  }
}

function toolCtx(overrides: Partial<SwarmToolContext> = {}): SwarmToolContext {
  return {
    runId: newRunId(),
    taskId: newTaskId(),
    agentId: newAgentId(),
    conversationId: 'conv-1',
    capabilities: ['code'],
    signal: new AbortController().signal,
    ...overrides,
  };
}

function mkCall(tool: string, args: Record<string, unknown> = {}): SwarmToolCall {
  return { id: `call-${tool}`, tool, args, raw: JSON.stringify({ tool, args }) };
}

describe('tool-registry (text protocol)', () => {
  it('exposes an orthogonal level-1 catalog keyed by capability', () => {
    expect(SWARM_TOOLS.length).toBeGreaterThan(0);
    // Every tool resolves and has a capability + argsHint.
    for (const t of SWARM_TOOLS) {
      expect(getSwarmTool(t.name)).toBe(t);
      expect(t.argsHint.length).toBeGreaterThan(0);
    }
    expect(getSwarmTool('does_not_exist')).toBeUndefined();
  });

  it('gates tool availability strictly by granted capabilities', () => {
    expect(toolsForCapabilities([]).length).toBe(0);
    const codeTools = toolsForCapabilities(['code']).map((t) => t.name);
    expect(codeTools).toContain('run_code');
    expect(codeTools).toContain('run_shell');
    expect(codeTools).not.toContain('web_search');
    expect(codeTools).not.toContain('read_file');

    const fileTools = toolsForCapabilities(['files']).map((t) => t.name);
    expect(fileTools).toEqual(expect.arrayContaining(['read_file', 'write_file', 'list_files']));
  });

  it('renders an empty instruction block for pure-reasoning agents', () => {
    expect(renderToolInstructions([])).toBe('');
  });

  it('renders protocol + only the granted tools into the prompt', () => {
    const block = renderToolInstructions(['web_search']);
    expect(block).toContain('```tool');
    expect(block).toContain('web_search');
    expect(block).not.toContain('run_code');
    expect(block).toContain('at most ONE tool block');
  });

  it('parses a fenced ```tool block into a structured call', () => {
    const text = [
      'Let me compute that.',
      '```tool',
      '{"tool":"run_code","args":{"language":"python","code":"print(2+2)"}}',
      '```',
    ].join('\n');
    const call = parseToolCall(text);
    expect(call).not.toBeNull();
    expect(call!.tool).toBe('run_code');
    expect(call!.args.language).toBe('python');
    expect(call!.id.length).toBeGreaterThan(0);
  });

  it('tolerates a bare top-level JSON tool object (no fence)', () => {
    const call = parseToolCall('{"tool":"web_search","args":{"query":"vitest"}}');
    expect(call).not.toBeNull();
    expect(call!.tool).toBe('web_search');
    expect(call!.args.query).toBe('vitest');
  });

  it('returns null for prose with no tool call and for malformed JSON', () => {
    expect(parseToolCall('Just a normal answer, no tools here.')).toBeNull();
    expect(parseToolCall('```tool\n{not valid json}\n```')).toBeNull();
    expect(parseToolCall('{"notatool":true}')).toBeNull();
  });

  it('strips every tool block from a final answer so it never leaks', () => {
    const text = [
      'Here is the answer.',
      '```tool',
      '{"tool":"run_code","args":{}}',
      '```',
      'Done.',
    ].join('\n');
    const stripped = stripToolBlocks(text);
    expect(stripped).toContain('Here is the answer.');
    expect(stripped).toContain('Done.');
    expect(stripped).not.toContain('```tool');
    expect(stripped).not.toContain('run_code');
  });
});

describe('tool-runner (reference monitor)', () => {
  it('denies an unknown tool with a recoverable observation', async () => {
    const obs = await runSwarmTool(mkCall('teleport'), toolCtx(), {});
    expect(obs.ok).toBe(false);
    expect(obs.summary).toContain('Unknown tool');
  });

  it('denies a tool whose capability was not granted', async () => {
    const execute = vi.fn();
    const obs = await runSwarmTool(
      mkCall('run_code', { language: 'python', code: 'print(1)' }),
      toolCtx({ capabilities: ['web_search'] }),
      { execute },
    );
    expect(obs.ok).toBe(false);
    expect(obs.summary).toContain('not permitted');
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes a permitted sandbox tool through the injected executor', async () => {
    const execute = vi.fn(async () => ({
      toolCallId: 'call-run_code',
      output: '4\n',
      isError: false,
    }));
    const obs = await runSwarmTool(
      mkCall('run_code', { language: 'python', code: 'print(2+2)' }),
      toolCtx({ capabilities: ['code'] }),
      { execute },
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(obs.ok).toBe(true);
    expect(obs.summary).toContain('4');
  });

  it('refuses sandbox tools when no conversation is attached', async () => {
    const execute = vi.fn();
    const obs = await runSwarmTool(
      mkCall('list_files'),
      toolCtx({ capabilities: ['files'], conversationId: null }),
      { execute },
    );
    expect(obs.ok).toBe(false);
    expect(obs.summary).toContain('active conversation');
    expect(execute).not.toHaveBeenCalled();
  });

  it('routes web_search through the injected search fn and reports failure', async () => {
    const webSearch = vi.fn(async () => ({ ok: false, summary: 'no provider' }));
    const obs = await runSwarmTool(
      mkCall('web_search', { query: 'latest news' }),
      toolCtx({ capabilities: ['web_search'] }),
      { webSearch },
    );
    expect(webSearch).toHaveBeenCalledWith('latest news', expect.anything());
    expect(obs.ok).toBe(false);
    expect(obs.summary).toBe('no provider');
  });

  it('runs web_search through the shared executor and keeps real source URLs', async () => {
    const execute = vi.fn(async () => ({
      toolCallId: 'call-web_search',
      output: '1. [Release notes](https://example.com/notes)\n   handle=r_1 · example.com · official',
      isError: false,
      searchResults: [{ title: 'Release notes', url: 'https://example.com/notes', snippet: 'v2', source: 'example.com', fetchedAt: 1 }],
    }));
    const obs = await runSwarmTool(
      mkCall('web_search', { query: 'latest release notes' }),
      toolCtx({ capabilities: ['web_search'] }),
      { execute },
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(obs.ok).toBe(true);
    expect(obs.summary).toContain('https://example.com/notes');
    expect(obs.data).toMatchObject({
      result: { searchResults: [{ url: 'https://example.com/notes' }] },
    });
    // A real executor must not fall back to asking a model to narrate the web.
    expect(runAgentLLMMock).not.toHaveBeenCalled();
  });

  it('reports a failed executor search as a failed tool call', async () => {
    const execute = vi.fn(async () => ({
      toolCallId: 'call-web_search',
      output: 'Web search failed (transport_unavailable): No search backend answered.',
      isError: true,
    }));
    const obs = await runSwarmTool(
      mkCall('web_search', { query: 'anything' }),
      toolCtx({ capabilities: ['web_search'] }),
      { execute },
    );
    expect(obs.ok).toBe(false);
    expect(obs.summary).toContain('transport_unavailable');
  });

  it('falls back to the shared web engine when no executor is injected', async () => {
    executeWebToolMock.mockReset();
    executeWebToolMock.mockResolvedValue({
      output: '1. [Docs](https://docs.example.org/guide)\n   handle=r_1 · docs.example.org · official',
      isError: false,
      searchResults: [{ title: 'Docs', url: 'https://docs.example.org/guide', snippet: 'guide', source: 'docs.example.org', fetchedAt: 1 }],
    });
    const obs = await runSwarmTool(
      mkCall('web_search', { query: 'official docs' }),
      toolCtx({ capabilities: ['web_search'] }),
    );
    expect(executeWebToolMock).toHaveBeenCalledWith(
      'web_search',
      { query: 'official docs' },
      expect.objectContaining({ conversationId: 'conv-1' }),
    );
    expect(obs.ok).toBe(true);
    expect(obs.summary).toContain('https://docs.example.org/guide');
    expect(obs.data).toMatchObject({
      result: { searchResults: [{ url: 'https://docs.example.org/guide' }] },
    });
  });

  it('accepts the shared `queries` fan-out argument for web_search', async () => {
    const execute = vi.fn(async () => ({
      toolCallId: 'call-web_search',
      output: 'two results',
      isError: false,
    }));
    const obs = await runSwarmTool(
      mkCall('web_search', { queries: ['vitest config', 'vitest projects'] }),
      toolCtx({ capabilities: ['web_search'] }),
      { execute },
    );
    expect(obs.ok).toBe(true);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ arguments: expect.objectContaining({ query: 'vitest config' }) }),
      'conv-1',
    );
  });

  it('runs source_* tools through the shared executor instead of failing with no runner', async () => {
    const execute = vi.fn(async () => ({
      toolCallId: 'call-source_research',
      output: 'Reddit thread: https://reddit.com/r/x/comments/1',
      isError: false,
    }));
    const obs = await runSwarmTool(
      mkCall('source_research', { query: 'vitest' }),
      toolCtx({ capabilities: ['web_search'] }),
      { execute },
    );
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'source_research' }),
      'conv-1',
    );
    expect(obs.ok).toBe(true);
    expect(obs.summary).toContain('reddit.com');
  });

  it('rejects web_search with an empty query before calling out', async () => {
    const webSearch = vi.fn();
    const obs = await runSwarmTool(
      mkCall('web_search', { query: '   ' }),
      toolCtx({ capabilities: ['web_search'] }),
      { webSearch },
    );
    expect(obs.ok).toBe(false);
    expect(webSearch).not.toHaveBeenCalled();
  });

  it('flags truncation when an observation exceeds the byte cap', async () => {
    const huge = 'x'.repeat(5000);
    const execute = vi.fn(async () => ({ toolCallId: 'c', output: huge, isError: false }));
    const obs = await runSwarmTool(
      mkCall('read_file', { path: '/big.txt' }),
      toolCtx({ capabilities: ['files'] }),
      { execute },
    );
    expect(obs.truncated).toBe(true);
    expect(obs.summary).toContain('truncated');
    expect(obs.summary.length).toBeLessThan(huge.length);
  });

  it('surfaces executor exceptions as structured errors, not throws', async () => {
    const execute = vi.fn(async () => { throw new Error('sandbox boom'); });
    const obs = await runSwarmTool(
      mkCall('run_shell', { command: 'ls' }),
      toolCtx({ capabilities: ['code'] }),
      { execute },
    );
    expect(obs.ok).toBe(false);
    expect(obs.summary).toContain('sandbox boom');
  });

  it('uses the registry timeout, so a 120 s tool is not cut off at 30 s', async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn(() => new Promise<never>(() => undefined));
      const pending = runSwarmTool(
        mkCall('run_code', { language: 'python', code: 'print(1)' }),
        toolCtx({ capabilities: ['code'] }),
        { execute },
      );
      let settled = false;
      void pending.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(90_000);
      const obs = await pending;
      expect(obs.ok).toBe(false);
      // run_code is registered at 120 s.
      expect(obs.summary).toContain('timed out after 120000ms');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries only the tools whose registry policy allows it', async () => {
    const retryable = Object.assign(new Error('provider asked to retry'), { retryable: true });

    // read_file is READ_ONLY_RETRY (2 attempts) in the registry, so retry has
    // to come from that policy — not from a hard-coded name list that only
    // knew about web_search.
    const readExecute = vi.fn(async () => { throw retryable; });
    const readObs = await runSwarmTool(
      mkCall('read_file', { path: '/a.txt' }),
      toolCtx({ capabilities: ['files'] }),
      { execute: readExecute },
    );
    expect(readExecute).toHaveBeenCalledTimes(2);
    expect(readObs.data).toMatchObject({ attempts: 2 });

    // web_search is SEARCH_RETRY (2 attempts) in the registry.
    const webSearch = vi.fn(async () => { throw retryable; });
    const searchObs = await runSwarmTool(
      mkCall('web_search', { query: 'retry me' }),
      toolCtx({ capabilities: ['web_search'] }),
      { webSearch },
    );
    expect(webSearch).toHaveBeenCalledTimes(2);
    expect(searchObs.data).toMatchObject({ attempts: 2 });
  });
});

function mkSpec(caps: SwarmCapability[] = ['code']): AgentSpec {
  return {
    id: newAgentId(),
    name: 'Tester',
    role: 'Generalist',
    systemPrompt: 'You are a tester.',
    skillId: null,
    toolNames: toolsForCapabilities(caps).map((t) => t.name),
    model: 'gemini-3-flash-preview',
    provider: 'google',
    parameters: { ...DEFAULT_PARAMETERS },
  };
}

describe('sub-agent bounded agentic loop', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('calls a tool via the toolHook, observes, then answers', async () => {
    // Turn 1: emit a tool call. Turn 2: final answer.
    runAgentLLMMock
      .mockResolvedValueOnce(Ok({
        text: '```tool\n{"tool":"run_code","args":{"language":"python","code":"print(6*7)"}}\n```',
        tokenUsage: usage(10, 4),
      }))
      .mockResolvedValueOnce(Ok({
        text: 'The answer is 42.',
        tokenUsage: usage(8, 6),
      }));

    const { SubAgent } = await import('../swarm/sub-agent');
    const toolHook = vi.fn(async () => ({
      callId: 'c1',
      tool: 'run_code',
      ok: true,
      summary: '42\n',
      truncated: false,
      durationMs: 3,
    }));

    const agent = new SubAgent({
      spec: mkSpec(['code']),
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'What is 6*7? Verify with code.',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook,
      maxToolCalls: 6,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(toolHook).toHaveBeenCalledTimes(1);
    if (result.ok) {
      expect(result.value.text).toBe('The answer is 42.');
      // Both turns' usage merged.
      expect(result.value.tokenUsage.totalTokens).toBe(usage(10, 4).totalTokens + usage(8, 6).totalTokens);
    }
    // The observation must have been fed back into context.
    const feedback = agent.runtime.contextMessages
      .flatMap((m) => m.content)
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    expect(feedback).toContain('[tool:run_code ok]');
    expect(feedback).toContain('42');
  });

  it('never hangs: a model that always calls a tool is hard-capped by maxToolCalls', async () => {
    // Model ALWAYS emits a tool call — the loop must still terminate.
    runAgentLLMMock.mockResolvedValue(Ok({
      text: '```tool\n{"tool":"run_shell","args":{"command":"true"}}\n```',
      tokenUsage: usage(2, 2),
    }));

    const { SubAgent } = await import('../swarm/sub-agent');
    const toolHook = vi.fn(async () => ({
      callId: 'c', tool: 'run_shell', ok: true, summary: 'ok', truncated: false, durationMs: 1,
    }));

    const agent = new SubAgent({
      spec: mkSpec(['code']),
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'loop forever',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook,
      maxToolCalls: 3,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    // budget = 3 tool calls, then a final forced turn → hook called exactly 3x.
    expect(toolHook).toHaveBeenCalledTimes(3);
    // The leaked tool block must be stripped from the final text.
    if (result.ok) expect(result.value.text).not.toContain('```tool');
  });

  it('answers directly (no tool calls) when the model does not emit a block', async () => {
    runAgentLLMMock.mockResolvedValueOnce(Ok({ text: 'Direct answer.', tokenUsage: usage(5, 5) }));
    const { SubAgent } = await import('../swarm/sub-agent');
    const toolHook = vi.fn();

    const agent = new SubAgent({
      spec: mkSpec(['code']),
      taskId: newTaskId(),
      parentAgentId: null,
      depth: 0,
      instruction: 'say hi',
      spawnHook: async () => Ok({ agentId: newAgentId(), taskId: newTaskId(), output: '' }),
      toolHook,
    });

    const result = await agent.run(new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(toolHook).not.toHaveBeenCalled();
    if (result.ok) expect(result.value.text).toBe('Direct answer.');
  });
});

describe('planner resilience — deterministic fallback roster', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('builds a scout→builder→reviewer roster when the planner never returns valid JSON', async () => {
    // The planner (call 1) and its ONE repair retry (call 2) both return junk.
    // Every later call is a sub-agent / synthesizer and returns plain prose.
    let call = 0;
    runAgentLLMMock.mockImplementation(async (_req: AgentLLMRequest) => {
      call++;
      if (call <= 2) return Ok({ text: 'sorry I cannot output json', tokenUsage: usage(3, 3) });
      return Ok({ text: `answer-${call}`, tokenUsage: usage(4, 4) });
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview'),
      memoryStore: createMemoryStub(),
    });

    // A clearly multi-part task so the router chooses the swarm path.
    const { events, result } = await collectRun(
      orchestrator,
      'Research the top 3 web frameworks and then write a comparison report.',
    );

    expect(result.ok).toBe(true);

    // The fallback roster is a 3-node graph.
    const graphEvents = events.filter(
      (e): e is Extract<RunEvent, { type: 'graph_built' }> => e.type === 'graph_built',
    );
    expect(graphEvents.at(-1)?.graph.nodes).toHaveLength(3);

    const roles = (graphEvents.at(-1)?.graph.nodes ?? []).map((n) => n.agentRole);
    expect(roles).toEqual(expect.arrayContaining(['Scout', 'Builder', 'Reviewer']));

    // A warning log should explain the fallback happened. Log text lives on
    // the message payload (message.payload.text), not message.text.
    const warned = events.some((e) => {
      if (e.type !== 'message' || e.message.type !== 'log') return false;
      const payload = e.message.payload as { text?: unknown };
      return typeof payload.text === 'string'
        && payload.text.includes('deterministic specialist roster');
    });
    expect(warned).toBe(true);
  });
});

describe('scheduler failure isolation', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('skips only nodes transitively blocked by a failure and still finishes', async () => {
    // Planner returns a valid diamond-ish plan:
    //   t1 (independent) ,  t2 -> t3   with t2 failing.
    // Expect: t1 done, t2 failed, t3 skipped, run still synthesizes.
    const plan = {
      nodes: [
        { tempId: 't1', title: 'Independent branch', agentRole: 'Worker', agentSystemPrompt: 'p', instruction: 'do A', dependsOn: [], suggestedSkillId: null },
        { tempId: 't2', title: 'Failing branch root', agentRole: 'Worker', agentSystemPrompt: 'p', instruction: 'do B (fails)', dependsOn: [], suggestedSkillId: null },
        { tempId: 't3', title: 'Depends on failing', agentRole: 'Worker', agentSystemPrompt: 'p', instruction: 'do C', dependsOn: ['t2'], suggestedSkillId: null },
      ],
    };

    let call = 0;
    runAgentLLMMock.mockImplementation(async (req?: AgentLLMRequest) => {
      call++;
      if (call === 1) return Ok({ text: JSON.stringify(plan), tokenUsage: usage(5, 5) });
      const text = (req?.messages ?? [])
        .flatMap((m) => m.content)
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      // Fail specifically the t2 sub-agent.
      if (text.includes('do B (fails)')) {
        return {
          ok: false,
          error: {
            kind: 'provider_error',
            classified: {
              type: 'server',
              message: 'boom',
              retryable: false,
              providerId: 'google',
            },
          },
        } as never;
      }
      return Ok({ text: `answer-${call}`, tokenUsage: usage(4, 4) });
    });

    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview'),
      memoryStore: createMemoryStub(),
    });

    const { events, result } = await collectRun(
      orchestrator,
      'Research the top 3 web frameworks and then write a comparison report.',
    );

    // The run completes (does NOT hang) despite the failed branch.
    expect(result.ok).toBe(true);

    const statuses = events
      .filter((e): e is Extract<RunEvent, { type: 'node_status' }> => e.type === 'node_status')
      .map((e) => e.status);

    expect(statuses).toContain('failed');
    expect(statuses).toContain('skipped');
    // At least one independent node reached 'done'.
    expect(statuses).toContain('done');
  });
});

describe('child workspace forks', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  const oneNodePlan = JSON.stringify({
    nodes: [{
      tempId: 't1',
      title: 'Write file',
      agentRole: 'Builder',
      agentSystemPrompt: 'p',
      instruction: 'write a file',
      dependsOn: [],
      suggestedSkillId: null,
    }],
  });

  it('routes sub-agent file tools through its fork alias and merges on success', async () => {
    let call = 0;
    runAgentLLMMock.mockImplementation(async () => {
      call++;
      if (call === 1) return Ok({ text: oneNodePlan, tokenUsage: usage(5, 5) });
      if (call === 2) {
        return Ok({
          text: '```tool\n{"tool":"write_file","args":{"path":"out.txt","content":"hi"}}\n```',
          tokenUsage: usage(2, 2),
        });
      }
      return Ok({ text: call === 3 ? 'done' : 'final answer', tokenUsage: usage(2, 2) });
    });
    const execute = vi.fn(async (toolCall: { id: string }) => ({
      toolCallId: toolCall.id,
      output: 'wrote out.txt',
      isError: false,
    }));
    const workspacePort = {
      conversationForAgent: vi.fn(async () => 'swarmfork_alias1'),
      finishAgent: vi.fn(async () => ({ applied: ['out.txt'], conflicts: [] })),
    };
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        conversationId: 'conv-parent',
        capabilities: ['files'],
        enableVerification: false,
      }),
      memoryStore: createMemoryStub(),
      toolDeps: { execute },
      workspacePort,
    });

    const { result } = await collectRun(
      orchestrator,
      'Research the top 3 web frameworks and then write a comparison report.',
    );

    expect(result.ok).toBe(true);
    expect(workspacePort.conversationForAgent).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'write_file' }), 'swarmfork_alias1');
    expect(workspacePort.finishAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ok: true }),
    );
  });

  it('discards the fork when the child fails', async () => {
    let call = 0;
    runAgentLLMMock.mockImplementation(async () => {
      call++;
      if (call === 1) return Ok({ text: oneNodePlan, tokenUsage: usage(5, 5) });
      if (call === 2) {
        return {
          ok: false,
          error: {
            kind: 'provider_error',
            classified: {
              type: 'server',
              message: 'boom',
              retryable: false,
              providerId: 'google',
            },
          },
        } as never;
      }
      return Ok({ text: 'final answer', tokenUsage: usage(2, 2) });
    });
    const workspacePort = {
      conversationForAgent: vi.fn(async () => 'swarmfork_alias2'),
      finishAgent: vi.fn(async () => ({ discarded: true })),
    };
    const orchestrator = new Orchestrator({
      config: defaultSwarmConfig('google', 'gemini-3-flash-preview', {
        conversationId: 'conv-parent',
        capabilities: ['files'],
        enableVerification: false,
        maxRetriesPerTask: 0,
      }),
      memoryStore: createMemoryStub(),
      workspacePort,
    });

    const { result } = await collectRun(
      orchestrator,
      'Research the top 3 web frameworks and then write a comparison report.',
    );

    expect(result.ok).toBe(true);
    expect(workspacePort.finishAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ok: false }),
    );
  });
});

describe('swarm citations', () => {
  it('reads the search results the tool runner nests under data.result', () => {
    const citations = citationsFromObservationData({
      category: undefined,
      attempts: 1,
      result: {
        searchResults: [
          { title: 'Release notes', url: 'https://example.com/notes', snippet: 'v2' },
          { title: '', url: '  ', snippet: 'invalid' },
        ],
      },
    });
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({
      title: 'Release notes',
      url: 'https://example.com/notes',
      snippet: 'v2',
    });
  });

  it('also accepts the legacy data.citations shape and top-level searchResults', () => {
    expect(citationsFromObservationData({
      citations: [{ title: 'A', url: 'https://a.example/', snippet: '' }],
    }).map((citation) => citation.url)).toEqual(['https://a.example/']);
    expect(citationsFromObservationData({
      searchResults: [{ title: 'B', url: 'https://b.example/', snippet: '' }],
    }).map((citation) => citation.url)).toEqual(['https://b.example/']);
    expect(citationsFromObservationData(null)).toEqual([]);
  });
});
