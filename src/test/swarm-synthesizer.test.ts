import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITaskGraph, TaskNode } from '../types/swarm/task-graph';
import type { IBlackboard } from '../types/swarm/blackboard';
import { Ok } from '../types/swarm/ids';

const { runAgentLLMMock } = vi.hoisted(() => ({
  runAgentLLMMock: vi.fn(),
}));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

import { synthesize } from '../swarm/synthesizer';

type NodeOverrides = {
  id?: string;
  title?: string;
  status?: TaskNode['status'];
  result?: string | null;
  error?: TaskNode['error'];
};

function node(overrides: NodeOverrides): TaskNode {
  return {
    id: 'task',
    runId: 'run',
    title: 'Task',
    instruction: 'do it',
    status: 'done',
    depth: 0,
    dependsOn: [],
    assignedAgentId: null,
    suggestedSkillId: null,
    agentRole: 'Worker',
    agentSystemPrompt: '',
    result: null,
    error: null,
    tokenUsage: null,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  } as unknown as TaskNode;
}

function graphOf(nodes: TaskNode[]): ITaskGraph {
  return { getAllNodes: () => nodes } as unknown as ITaskGraph;
}

const usage = { inputTokens: 1, outputTokens: 1, thinkingTokens: 0, cachedTokens: 0, totalTokens: 2 };

function artifactsWith(citations: Record<string, Array<{ title: string; url: string }>>) {
  return {
    listByTask: (taskId: string) => citations[taskId]
      ? [{ citations: citations[taskId] }]
      : [],
  } as never;
}

async function run(
  nodes: TaskNode[],
  options: { answer?: string; artifacts?: ReturnType<typeof artifactsWith> } = {},
): Promise<string> {
  runAgentLLMMock.mockResolvedValue(Ok({ text: options.answer ?? 'Answer.', tokenUsage: usage }));
  const result = await synthesize({
    task: 'do the thing',
    graph: graphOf(nodes),
    blackboard: {} as unknown as IBlackboard,
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    provider: 'google',
    model: 'gemini-3-flash-preview',
    signal: new AbortController().signal,
  });
  if (!result.ok) throw new Error('synthesis failed');
  return result.value.finalAnswer;
}

function promptOf(): string {
  return runAgentLLMMock.mock.calls[0]?.[0]?.messages
    ?.flatMap((message: { content: unknown[] }) => message.content)
    .filter((part: { type: string }) => part.type === 'text')
    .map((part: { text: string }) => part.text)
    .join('\n') ?? '';
}

describe('swarm synthesis honesty', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('adds no incomplete footer when every sub-task finished', async () => {
    const answer = await run([
      node({ id: 't1', title: 'Research', status: 'done', result: 'findings' }),
      node({ id: 't2', title: 'Write', status: 'succeeded', result: 'draft' }),
    ]);
    expect(answer).toBe('Answer.');
  });

  it('names unresolved sub-tasks deterministically instead of claiming completion', async () => {
    const answer = await run([
      node({ id: 't1', title: 'Research', status: 'done', result: 'findings' }),
      node({ id: 't2', title: 'Benchmark', status: 'failed', error: { kind: 'provider_error' } as never }),
      node({ id: 't3', title: 'Review', status: 'skipped' }),
    ]);
    expect(answer).toContain('**Incomplete:** 2 of 3 sub-tasks did not finish');
    expect(answer).toContain('Benchmark (failed)');
    expect(answer).toContain('Review (skipped)');

    const prompt = promptOf();
    expect(prompt).toContain('do NOT present their work as completed');
    expect(prompt).toContain('Benchmark');
  });
});

describe('swarm synthesis grounding', () => {
  beforeEach(() => runAgentLLMMock.mockReset());

  it('gives the synthesizer the structured sources the agents retrieved', async () => {
    await run(
      [node({ id: 't1', title: 'Research', status: 'done', result: 'alpha is 10' })],
      { artifacts: artifactsWith({ t1: [{ title: 'Alpha report', url: 'https://example.com/alpha' }] }) },
    );
    const prompt = promptOf();
    expect(prompt).toContain('Sources retrieved by the sub-agents');
    expect(prompt).toContain('[S1] Alpha report — https://example.com/alpha');
    expect(prompt).toContain('cite only these');
  });

  it('removes a citation no sub-agent retrieved and keeps a real one', async () => {
    const answer = await run(
      [node({ id: 't1', title: 'Research', status: 'done', result: 'alpha is 10' })],
      {
        answer: 'Alpha is 10 ([report](https://example.com/alpha)). Beta is 20 ([made up](https://fake.example/beta)).',
        artifacts: artifactsWith({ t1: [{ title: 'Alpha report', url: 'https://example.com/alpha' }] }),
      },
    );
    expect(answer).toContain('(https://example.com/alpha)');
    expect(answer).not.toContain('fake.example');
    expect(answer).toContain('**Citations checked:** 1 link');
  });

  it('forbids citing anything when no sources were retrieved', async () => {
    const answer = await run(
      [node({ id: 't1', title: 'Research', status: 'done', result: 'alpha is 10' })],
      { answer: 'Alpha is 10 (see https://fake.example/alpha).' },
    );
    expect(promptOf()).toContain('Do not cite or link any URL');
    expect(answer).not.toContain('fake.example');
    expect(answer).toContain('**Citations checked:** 1 link');
  });
});
