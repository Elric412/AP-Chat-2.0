/**
 * End-to-end APNI lever tests against the real server executors.
 *
 * Only the provider stream, durable storage, memory service and (for swarm)
 * the orchestrator are stubbed. APNI compilation, contract resolution, the
 * executor's consumer wiring, context compilation and tool/skill selection all
 * run as they do in production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableRun, RunEvent } from '../server/types';
import type { MessageNode } from '../types/messages';
import type { AgentTaskState, RunCheckpoint } from '../agent/task-runtime';
import type { ApniTaskType, CompetenceRecord } from '../apni/types';
import type { CustomSkill } from '../types/skills';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { uuidv7 } from '../lib/uuid';
import { recordCompetenceOutcome } from '../apni/self-model';

const ALL_TASKS: readonly ApniTaskType[] = [
  'qa', 'explore', 'research', 'plan', 'architect', 'implement', 'debug',
  'review', 'security', 'verify', 'test', 'performance', 'docs', 'ui', 'orchestrate',
];

interface SwarmToolDeps {
  execute: (
    call: Record<string, unknown>,
    conversationId: string,
  ) => Promise<{ toolCallId: string; output: string; isError: boolean }>;
}

const harness = vi.hoisted(() => {
  const runs = new Map<string, Record<string, unknown>>();
  const events = new Map<string, RunEvent[]>();
  const taskStates = new Map<string, AgentTaskState>();
  const runCheckpoints = new Map<string, RunCheckpoint>();
  const messages = new Map<string, MessageNode>();
  const contractSnapshots = new Map<string, unknown>();
  const envelopeSnapshots = new Map<string, unknown>();
  const swarmCheckpoints = new Map<string, unknown>();

  const store = {
    putRun: (run: Record<string, unknown>) => {
      runs.set(run.id as string, { ...run, version: ((run.version as number) ?? 1) });
    },
    getRun: (runId: string) => runs.get(runId) ?? null,
    listRuns: () => Array.from(runs.values()),
    updateRun: (runId: string, updates: Record<string, unknown>) => {
      const current = runs.get(runId);
      if (!current) return null;
      const next = { ...current, ...updates, version: ((current.version as number) ?? 1) + 1 };
      runs.set(runId, next);
      return next;
    },
    appendEvent: (event: RunEvent) => {
      const list = events.get(event.runId) ?? [];
      list.push({ ...event, sequence: list.length + 1 });
      events.set(event.runId, list);
      return list.length;
    },
    getEvents: (runId: string, since = 0) => (events.get(runId) ?? []).filter((e) => e.sequence > since),
    putMessage: (message: MessageNode) => {
      messages.set(message.id, message);
    },
    getMessagesByConversation: (conversationId: string) =>
      Array.from(messages.values()).filter((message) => message.conversationId === conversationId),
    putMessages: () => undefined,
    getConversation: () => null,
    putConversation: () => undefined,
    putArtifact: () => undefined,
    listArtifacts: () => [],
    listCustomSkills: () => state.customSkills,
    getCustomSkill: () => null,
    getAgentTaskState: (id: string) => taskStates.get(id) ?? null,
    getRunCheckpoint: (runId: string) => runCheckpoints.get(runId) ?? null,
    putRunCheckpoint: (checkpoint: RunCheckpoint) => {
      runCheckpoints.set(checkpoint.runId, checkpoint);
    },
    putAgentTaskState: (state: AgentTaskState) => {
      taskStates.set(state.id, structuredClone(state));
    },
    getUserCredentials: () => ({}),
    putUserCredentials: () => undefined,
    getMemoryRecords: () => [],
    getPalimpsestState: () => undefined,
    putPalimpsestState: () => undefined,
    putMemoryRecord: () => undefined,
    deleteMemoryRecord: () => undefined,
    getIntelligenceRecord: () => null,
    putIntelligenceRecord: () => undefined,
    removeIntelligenceRecord: () => undefined,
    listIntelligenceRecords: () => [],
    putContractSnapshot: (runId: string, snapshot: unknown) => {
      contractSnapshots.set(runId, snapshot);
      return true;
    },
    getContractSnapshot: (runId: string) => contractSnapshots.get(runId) ?? null,
    putEnvelopeSnapshot: (runId: string, snapshot: unknown) => {
      envelopeSnapshots.set(runId, snapshot);
      return true;
    },
    getEnvelopeSnapshot: (runId: string) => envelopeSnapshots.get(runId) ?? null,
    putSwarmCheckpoint: (checkpoint: { runId: string }) => {
      swarmCheckpoints.set(checkpoint.runId, checkpoint);
    },
    getSwarmCheckpoint: (runId: string) => swarmCheckpoints.get(runId) ?? null,
    clearSwarmCheckpoint: (runId: string) => {
      swarmCheckpoints.delete(runId);
    },
    flush: async () => undefined,
    putBlackboardEntry: () => undefined,
    putAgentMessage: () => undefined,
  };

  const state = {
    memoryBlock: '',
    recallCalls: [] as Array<Record<string, unknown>>,
    learnCalls: [] as Array<Record<string, unknown>>,
    customSkills: [] as CustomSkill[],
    stream: null as null | (() => AsyncGenerator<unknown>),
    requests: [] as unknown[],
    toolExecutions: [] as string[],
  };

  const recall = async (input: Record<string, unknown>) => {
    state.recallCalls.push(input);
    return { block: state.memoryBlock, tokens: 16 };
  };
  const learnTurn = async (input: Record<string, unknown>) => {
    state.learnCalls.push(input);
  };
  const rememberSummary = async () => undefined;

  const adapter = {
    stream: (_apiKey: string, request: unknown) => {
      state.requests.push(request);
      if (!state.stream) throw new Error('test stream not configured');
      return state.stream();
    },
  };

  const swarm = {
    options: null as null | {
      config?: { capabilities?: string[] };
      toolDeps?: SwarmToolDeps;
    },
    nodes: [] as Array<Record<string, unknown>>,
    toolCalls: [] as Array<{
      kind: 'withheld' | 'allowed';
      result: { toolCallId: string; output: string; isError: boolean };
    }>,
    onRun: null as null | ((toolDeps: SwarmToolDeps) => Promise<void>),
  };

  return { runs, events, store, state, recall, learnTurn, rememberSummary, adapter, swarm };
});

vi.mock('../server/storage/durable-store', () => ({
  durableStore: harness.store,
  DurableStore: class {},
}));

vi.mock('../server/security/credentials', () => ({
  serverCredentials: {
    resolveApiKey: () => 'test-key',
    isConfigured: () => false,
    setKey: () => undefined,
  },
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => harness.adapter,
  getAvailableProviders: () => ['google'],
}));

vi.mock('../memory/palimpsest/server-service', () => ({
  serverMemoryService: () => ({
    recall: harness.recall,
    learnTurn: harness.learnTurn,
    rememberSummary: harness.rememberSummary,
  }),
}));

vi.mock('../server/tools/server-tool-executor', () => ({
  serverToolExecutor: {
    executeTool: async (call: { id: string; toolName: string }) => {
      harness.state.toolExecutions.push(call.toolName);
      return { toolCallId: call.id, output: 'tool output', isError: false };
    },
  },
}));

vi.mock('../swarm/orchestrator', () => ({
  defaultSwarmConfig: (provider: string, model: string, options: Record<string, unknown>) => ({
    ...options,
    decomposeModel: { provider, model },
    synthesizeModel: { provider, model },
  }),
  Orchestrator: class {
    constructor(options: Record<string, unknown>) {
      harness.swarm.options = options as typeof harness.swarm.options;
    }
    async *run() {
      const toolDeps = harness.swarm.options?.toolDeps;
      if (toolDeps && harness.swarm.onRun) await harness.swarm.onRun(toolDeps);
      yield {
        type: 'final',
        answer: 'Swarm final answer',
        cost: { costEstimate: { totalCost: 0.01 }, tokenCounts: { input: 10, output: 20 } },
      };
    }
    getRun() {
      return {
        status: 'completed',
        finalAnswer: 'Swarm final answer',
        cost: { costEstimate: { totalCost: 0.01 }, tokenCounts: { input: 10, output: 20 } },
      };
    }
    getGraph() {
      return { getCompletedNodes: () => harness.swarm.nodes };
    }
    getDesignArtifacts() {
      return [];
    }
  },
}));

import { runManager } from '../server/runtime/run-manager';
import { executeChatRun } from '../server/executors/chat-executor';
import { executeSwarmRun } from '../server/executors/swarm-executor';
import {
  beginServerApniTurn,
  configureServerApniStore,
  getOrCreateServerApniEngine,
  resetServerApni,
} from '../apni/chat-bridge';
import { apniAdaptationForContract } from '../apni/execution-adaptation';
import { MemoryApniStore } from '../apni/store';
import {
  attenuateContract,
  deserializeContract,
  resolveExecutionContract,
} from '../execution/contract';
import type { HarnessContext } from '../harness/types';

const USER = 'u-consumer-integration';
const MODEL = 'gemini-3.8-flash';
const PROVIDER = 'google';

function progressEvents(runId: string): Array<Record<string, unknown>> {
  return (harness.events.get(runId) ?? [])
    .filter((event) => event.type === 'run_progress')
    .map((event) => event.payload as Record<string, unknown>);
}

function collectToolNames(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) collectToolNames(entry, out);
    return out;
  }
  if (value && typeof value === 'object') {
    const name = (value as { name?: unknown }).name;
    if (typeof name === 'string') out.push(name);
    for (const nested of Object.values(value)) collectToolNames(nested, out);
  }
  return out;
}

function seedContextFailures(store: MemoryApniStore): void {
  const at = Date.now() - 1_000;
  for (const taskType of ALL_TASKS) {
    for (let index = 0; index < 4; index += 1) {
      const id = `ctx-memory-${taskType}-${index}`;
      store.put('context', id, {
        id,
        ownerId: USER,
        policyId: null,
        surface: 'chat',
        taskType,
        projectId: null,
        sourceKind: 'memory',
        tokens: 400,
        useful: false,
        verifiedOutcome: true,
        outcomeKind: 'failure',
        at: at - index,
        evidenceIds: [`ev-${id}`],
      });
    }
  }
}

function seedWithheldTool(store: MemoryApniStore, tool = 'web_search'): void {
  const at = Date.now();
  const id = `rel-withhold-${tool}`;
  store.put('relationships', id, {
    id,
    ownerId: USER,
    type: 'INVALIDATED_BY',
    from: { kind: 'tool', id: tool, label: tool },
    to: { kind: 'outcome', id: 'tool-failure', label: 'tool failure' },
    scope: { taskType: null, projectId: null, interactionMode: null, executionStage: null },
    evidenceIds: ['ev-tool-failure'],
    observations: 5,
    successes: 0,
    failures: 5,
    strength: 0.1,
    confidence: 0.9,
    causal: 'verified',
    status: 'active',
    validFrom: at - 10_000,
    validUntil: null,
    lastEvaluatedAt: at,
    history: [],
  });
}

function seedCompetence(
  store: MemoryApniStore,
  kind: CompetenceRecord['componentKind'],
  componentId: string,
  successes = 12,
): void {
  const at = Date.now() - 2_000;
  for (const taskType of ALL_TASKS) {
    const conditions = { taskType, projectId: null, environment: null, modelId: null };
    let record: CompetenceRecord | null = null;
    for (let index = 0; index < successes; index += 1) {
      record = recordCompetenceOutcome(record, USER, kind, componentId, null, conditions, {
        at: at + index,
        completed: true,
        verified: true,
        verificationMethod: 'tests',
        costUsd: 0,
        latencyMs: 50,
        evidenceId: `ev-${kind}-${componentId}-${taskType}-${index}`,
        correctness: true,
      });
    }
    if (record) store.put('competence', record.id, record);
  }
}

function setupApni(mode: 'off' | 'shadow' | 'advisory' | 'adaptive') {
  const store = new MemoryApniStore();
  configureServerApniStore(() => store);
  const engine = getOrCreateServerApniEngine(USER);
  engine.setMode(mode, USER);
  return { store, engine };
}

async function runChat(
  config: Partial<DurableRun['config']>,
  text: string,
  options: { streamText?: string } = {},
) {
  harness.state.requests = [];
  harness.state.recallCalls.length = 0;
  harness.state.stream = async function* () {
    yield { type: 'delta_text', content: options.streamText ?? 'Answer text.' };
  };
  const run = runManager.createRun({
    conversationId: `conv-${uuidv7()}`,
    type: config.agentMode ? 'agent' : 'chat',
    config: {
      modelId: MODEL,
      providerId: PROVIDER,
      parameters: DEFAULT_PARAMETERS,
      credentials: { google: 'test-key' },
      ...config,
    },
    input: {
      text,
      parentId: null,
      rootNodeId: 'root',
      placeholderMessageId: `assistant-${uuidv7()}`,
    },
  }, USER);
  await executeChatRun(runManager.hydrateRun(run), new AbortController().signal);
  const request = harness.state.requests[0] as { tools?: unknown; messages?: unknown } | undefined;
  return {
    run,
    events: progressEvents(run.id),
    request,
    wireTools: collectToolNames(request?.tools),
    recallCalls: [...harness.state.recallCalls],
  };
}

function eventWithStatus(events: Array<Record<string, unknown>>, status: string) {
  return events.find((event) => event.status === status) as Record<string, unknown> | undefined;
}

function eventPayload(runId: string, type: string): Record<string, unknown> | undefined {
  const event = (harness.events.get(runId) ?? []).find((entry) => entry.type === type);
  return event?.payload as Record<string, unknown> | undefined;
}

function contractEvent(events: Array<Record<string, unknown>>) {
  return eventWithStatus(events, 'execution_contract') as
    | {
      contract?: {
        fingerprint?: string;
        mode?: string;
        capabilities?: { tools?: string[] };
        apni?: {
          enabled?: boolean;
          mode?: string;
          memoryBudgetChars?: number | null;
          withheldTools?: string[];
          recommendedTools?: string[];
          recommendedSkills?: string[];
          directive?: string;
          adaptations?: Array<{ lever: string; decision: string; detail: string }>;
        };
      };
    }
    | undefined;
}

function snapshotEvent(events: Array<Record<string, unknown>>) {
  return eventWithStatus(events, 'context_snapshot') as
    | {
      snapshotId?: string;
      components?: Array<{ id: string; sourceType: string; relevance: number; value: number; tokens: number; mandatory: boolean }>;
      selection?: { included?: Array<{ id: string; reason: string }>; omitted?: Array<{ id: string }> };
    }
    | undefined;
}

function diagnosticsEvent(events: Array<Record<string, unknown>>) {
  return eventWithStatus(events, 'execution_diagnostics') as
    | {
      diagnostics?: {
        kind?: string;
        surface?: string;
        simulatedBenchmark?: boolean;
        note?: string;
        timingsMs?: Record<string, number>;
        usage?: {
          providerId?: string | null;
          modelId?: string | null;
          tokens?: number | null;
          toolsInvoked?: string[];
          resources?: string[];
        };
      };
    }
    | undefined;
}

beforeEach(() => {
  resetServerApni();
  harness.events.clear();
  harness.state.requests = [];
  harness.state.recallCalls = [];
  harness.state.learnCalls = [];
  harness.state.toolExecutions = [];
  harness.state.customSkills = [];
  harness.state.memoryBlock = '';
  harness.swarm.options = null;
  harness.swarm.nodes = [];
  harness.swarm.toolCalls = [];
  harness.swarm.onRun = null;
});

afterEach(() => {
  resetServerApni();
  harness.state.customSkills = [];
});

describe('server chat executor consumes the APNI contract end to end', () => {
  it('passes the narrowed memory budget to real recall and weights memory before context compilation', async () => {
    const { store, engine } = setupApni('off');
    seedContextFailures(store);
    harness.state.memoryBlock = 'Memory block: the release changed storage retry behavior.';
    const chatConfig = {
      agentMode: false,
      memoryEnabled: true,
      webSearchEnabled: false,
      sandboxEnabled: false,
    };
    const baseline = await runChat(chatConfig, 'Explain the release changes briefly.');
    expect(baseline.recallCalls).toHaveLength(1);
    expect(baseline.recallCalls[0]!.budgetChars).toBe(3000);
    const baselineSnapshot = snapshotEvent(baseline.events);
    const baselineMemory = baselineSnapshot?.components?.find((component) => component.id === 'memory');
    expect(baselineMemory).toBeDefined();
    expect(baselineMemory!.relevance).toBeCloseTo(0.5, 2);

    engine.setMode('adaptive', USER);
    const adaptive = await runChat(chatConfig, 'Explain the release changes briefly.');
    const contract = contractEvent(adaptive.events)?.contract;
    expect(contract?.apni?.memoryBudgetChars).toBeLessThan(3000);
    expect(adaptive.recallCalls).toHaveLength(1);
    expect(adaptive.recallCalls[0]!.budgetChars).toBe(contract?.apni?.memoryBudgetChars);
    expect(Number(adaptive.recallCalls[0]!.budgetChars)).toBeLessThan(Number(baseline.recallCalls[0]!.budgetChars));
    const adaptations = Object.fromEntries(
      (contract?.apni?.adaptations ?? []).map((entry) => [entry.lever, entry.decision]),
    );
    expect(adaptations.memory_budget).toBe('applied');
    expect(adaptations.context_retrieval).toBe('applied');

    const adaptiveSnapshot = snapshotEvent(adaptive.events);
    const adaptiveMemory = adaptiveSnapshot?.components?.find((component) => component.id === 'memory');
    expect(adaptiveMemory).toBeDefined();
    expect(adaptiveMemory!.relevance).toBeLessThan(baselineMemory!.relevance);
    expect(adaptiveMemory!.relevance).toBeCloseTo(0.3, 2);
    expect(adaptiveSnapshot?.snapshotId).not.toBe(baselineSnapshot?.snapshotId);

    const diagnostics = diagnosticsEvent(adaptive.events)?.diagnostics;
    expect(diagnostics?.kind).toBe('measured-runtime-overhead');
    expect(diagnostics?.surface).toBe('chat');
    expect(diagnostics?.simulatedBenchmark).toBe(false);
    expect(diagnostics?.note).toMatch(/not a simulated benchmark/i);
    expect(diagnostics?.note).toMatch(/no claim about answer quality/i);
    expect(diagnostics?.usage?.providerId).toBe(PROVIDER);
    expect(diagnostics?.usage?.modelId).toBe(MODEL);
    expect(diagnostics?.usage?.toolsInvoked).toEqual([]);
    for (const key of [
      'contractPreparationMs',
      'apniAdaptationMs',
      'contextCompilationMs',
      'memoryRetrievalMs',
      'outcomeFinalizationDelayMs',
    ]) {
      expect(typeof diagnostics?.timingsMs?.[key]).toBe('number');
      expect(diagnostics?.timingsMs?.[key]).toBeGreaterThanOrEqual(0);
    }
  });

  it('removes a withheld tool from the parent wire request and persisted contract', async () => {
    const { store, engine } = setupApni('adaptive');
    seedWithheldTool(store, 'web_search');
    const result = await runChat(
      { agentMode: false, webSearchEnabled: true, sandboxEnabled: false, memoryEnabled: false },
      'Search the web for release notes.',
    );
    // APNI is adaptive: the withheld tool must be absent, not just hidden.
    expect(result.wireTools).not.toContain('web_search');
    const contract = contractEvent(result.events)?.contract;
    expect(contract?.apni?.withheldTools).toContain('web_search');
    expect(contract?.capabilities?.tools).not.toContain('web_search');
    expect(contract?.apni?.adaptations?.find((entry) => entry.lever === 'tool_withholding')?.decision).toBe('applied');
    const persisted = harness.store.getContractSnapshot(result.run.id) as
      | { capabilities?: { tools?: string[] }; apni?: { withheldTools?: string[] } }
      | undefined
      | null;
    expect(persisted?.capabilities?.tools).not.toContain('web_search');
    expect(persisted?.apni?.withheldTools).toContain('web_search');
    const diagnostics = diagnosticsEvent(result.events)?.diagnostics;
    expect(diagnostics?.usage?.toolsInvoked).toEqual([]);
    expect(diagnostics?.usage?.resources).toContain('web_search');
  });

  it('orders tools by APNI recommendation and injects the directive into the compiled prompt', async () => {
    const { store, engine } = setupApni('adaptive');
    seedCompetence(store, 'tool', 'read_file', 12);
    engine.setExplicitPreference({ userId: USER, dimension: 'detail_level', value: 'concise' });
    const result = await runChat(
      { agentMode: false, webSearchEnabled: true, sandboxEnabled: true, memoryEnabled: false },
      'Read the file notes.txt and search the web for release notes.',
    );
    const contract = contractEvent(result.events)?.contract;
    expect(contract?.apni?.recommendedTools).toContain('read_file');
    expect(contract?.capabilities?.tools).toContain('read_file');
    expect(result.wireTools[0]).toBe('read_file');
    expect(contract?.apni?.directive ?? '').toContain('<adaptive_policy');
    expect(contract?.apni?.adaptations?.find((entry) => entry.lever === 'directive')?.decision).toBe('applied');
    const messages = JSON.stringify(result.request?.messages ?? []);
    expect(messages).toContain('<adaptive_policy');
    expect(messages).toContain('Keep explanations short');
  });

  it('reorders already-selected skills without auto-loading an APNI recommendation', async () => {
    const { store, engine } = setupApni('off');
    seedCompetence(store, 'skill', 'Beta', 12);
    harness.state.customSkills = [
      {
        id: 'skill-alpha',
        userId: USER,
        name: 'Alpha',
        description: 'Alpha test skill',
        instructions: 'Alpha instructions.',
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'skill-beta',
        userId: USER,
        name: 'Beta',
        description: 'Beta test skill',
        instructions: 'Beta instructions.',
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const config = { agentMode: false, memoryEnabled: false, webSearchEnabled: false, sandboxEnabled: false };
    const prompt = '@alpha @beta summarize the note.';
    const baseline = await runChat(config, prompt);
    const baselineSkills = eventPayload(baseline.run.id, 'skills_selected') as
      | { selected?: Array<{ id: string; name: string }> }
      | undefined;
    expect(baselineSkills?.selected?.map((skill) => skill.id)).toEqual(
      expect.arrayContaining(['skill-alpha', 'skill-beta']),
    );
    expect(baselineSkills?.selected?.[0]?.id).not.toBe('skill-beta');

    engine.setMode('adaptive', USER);
    // Without an explicit @ mention the recommendation must not load a skill.
    const noMention = await runChat(config, 'Summarize the note.');
    const noMentionSkills = eventPayload(noMention.run.id, 'skills_selected') as
      | { selected?: Array<{ id: string; name: string }> }
      | undefined;
    expect(noMentionSkills?.selected?.some((skill) => skill.id === 'skill-beta')).toBe(false);
    expect(contractEvent(noMention.events)?.contract?.apni?.recommendedSkills).toContain('Beta');

    const adaptive = await runChat(config, prompt);
    const adaptiveSkills = eventPayload(adaptive.run.id, 'skills_selected') as
      | { selected?: Array<{ id: string; name: string }> }
      | undefined;
    expect(adaptiveSkills?.selected?.map((skill) => skill.id).sort()).toEqual(
      [...(baselineSkills?.selected ?? [])].map((skill) => skill.id).sort(),
    );
    expect(adaptiveSkills?.selected?.[0]?.id).toBe('skill-beta');
    const contract = contractEvent(adaptive.events)?.contract;
    expect(contract?.apni?.recommendedSkills).toContain('Beta');
    expect(contract?.apni?.adaptations?.find((entry) => entry.lever === 'skills')?.decision).toBe('advisory');
  });

  it('keeps shadow mode behavior identical to the static baseline across real consumers', async () => {
    const { store, engine } = setupApni('off');
    seedContextFailures(store);
    seedWithheldTool(store, 'web_search');
    seedCompetence(store, 'tool', 'read_file', 12);
    seedCompetence(store, 'skill', 'Beta', 12);
    harness.state.memoryBlock = 'Memory block: shadow parity memory.';
    harness.state.customSkills = [
      {
        id: 'skill-beta',
        userId: USER,
        name: 'Beta',
        description: 'Beta test skill',
        instructions: 'Beta instructions.',
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const config = {
      agentMode: false,
      memoryEnabled: true,
      webSearchEnabled: true,
      sandboxEnabled: true,
    };
    const prompt = 'Read the file and search the web for release notes.';
    const baseline = await runChat(config, prompt);
    engine.setMode('shadow', USER);
    const shadow = await runChat(config, prompt);

    expect(shadow.wireTools).toEqual(baseline.wireTools);
    expect(shadow.wireTools).toContain('web_search');
    expect(JSON.stringify(shadow.request?.messages ?? [])).toBe(JSON.stringify(baseline.request?.messages ?? []));
    const recallShape = (calls: Array<Record<string, unknown>>) => calls.map((call) => ({
      text: call.text,
      mode: call.mode,
      budgetChars: call.budgetChars,
      executionMode: (call.activation as Record<string, unknown> | undefined)?.executionMode,
      objective: (call.activation as Record<string, unknown> | undefined)?.objective,
    }));
    expect(recallShape(shadow.recallCalls)).toEqual(recallShape(baseline.recallCalls));
    expect(shadow.recallCalls[0]!.budgetChars).toBe(3000);
    const baselineSnapshot = snapshotEvent(baseline.events);
    const shadowSnapshot = snapshotEvent(shadow.events);
    expect(shadowSnapshot?.selection).toEqual(baselineSnapshot?.selection);
    expect(shadowSnapshot?.components).toEqual(baselineSnapshot?.components);

    const baselineContract = contractEvent(baseline.events)?.contract;
    const shadowContract = contractEvent(shadow.events)?.contract;
    expect(baselineContract?.apni?.enabled).toBe(false);
    expect(shadowContract?.apni?.enabled).toBe(true);
    expect(shadowContract?.apni?.mode).toBe('shadow');
    expect(shadowContract?.apni?.withheldTools).toEqual([]);
    expect(shadowContract?.apni?.recommendedTools).toEqual([]);
    expect(shadowContract?.apni?.recommendedSkills).toEqual([]);
    expect(shadowContract?.apni?.memoryBudgetChars).toBe(baselineContract?.apni?.memoryBudgetChars);
    expect(shadowContract?.capabilities?.tools).toEqual(baselineContract?.capabilities?.tools);
    expect((shadowContract?.apni?.adaptations ?? []).some((entry) => entry.decision === 'applied')).toBe(false);
    const decisions = Object.fromEntries(
      (shadowContract?.apni?.adaptations ?? []).map((entry) => [entry.lever, entry.decision]),
    );
    expect(decisions.tool_withholding ?? 'not_applied').not.toBe('applied');
    expect(decisions.tool_ordering ?? 'not_applied').not.toBe('applied');
    expect(decisions.memory_budget ?? 'not_applied').not.toBe('applied');
    expect(decisions.context_retrieval).toBe('not_applied');

    const diagnostics = diagnosticsEvent(shadow.events)?.diagnostics;
    expect(diagnostics?.surface).toBe('chat');
    expect(diagnostics?.simulatedBenchmark).toBe(false);
  });

  it('marks skills as not_supported on surfaces without a skill-selection consumer', () => {
    const { store, engine } = setupApni('adaptive');
    seedCompetence(store, 'skill', 'Beta', 12);
    const identity: HarnessContext = {
      tenantId: USER,
      userId: USER,
      workspaceId: 'conv-surface',
      conversationId: 'conv-surface',
      sessionId: 'conv-surface',
      runId: 'run-surface',
      agentId: 'agent-surface',
      surface: 'server',
      mode: 'agent',
      policyVersion: 'execution-policy/1',
      workspaceRevision: '0',
      correlationId: 'corr-surface',
    };
    for (const surface of ['research', 'swarm', 'job', 'mission'] as const) {
      const begun = beginServerApniTurn({
        userId: USER,
        tenantId: USER,
        conversationId: 'conv-surface',
        projectId: null,
        missionId: null,
        surface,
        surfaceIdentity: `${surface}-consumer`,
        category: surface === 'research' ? 'research' : 'orchestrate',
        complexity: 'high',
        stage: surface === 'research' ? 'explore' : 'build',
        prompt: `Run a ${surface} task with the available tools.`,
        modelId: MODEL,
        providerId: PROVIDER,
        profileId: 'general',
        availableTools: ['web_search', 'read_file'],
        candidateModelIds: [MODEL],
        baseMemoryBudgetChars: 2000,
        authorizationCeiling: 'workspace_write',
        memoryConsent: true,
      });
      expect(begun.recommendedSkills).toContain('Beta');
      const contract = resolveExecutionContract({
        identity: { ...identity, runId: `run-${surface}` },
        mode: surface === 'research' ? 'research' : surface === 'swarm' ? 'swarm' : 'agent',
        surface,
        target: 'server',
        memoryEnabled: true,
        webSearchEnabled: true,
        offeredTools: [{ name: 'web_search', capability: 'web_search' }, { name: 'read_file', capability: 'files' }],
        memoryBudgetChars: 2000,
        apni: apniAdaptationForContract(begun, {
          surface,
          baselineMemoryBudgetChars: 2000,
          rlmSupported: false,
          memoryBudgetSupported: surface !== 'job' && surface !== 'mission',
          contextAdviceSupported: surface !== 'mission',
          skillsSupported: false,
        }),
      });
      expect(contract.apni.recommendedSkills).toEqual([]);
      expect(contract.apni.adaptations.find((entry) => entry.lever === 'skills')?.decision).toBe('not_supported');
    }
  });
});

describe('swarm executor consumes the parent contract and attenuates child authority', () => {
  it('withholds tools from sub-agents, rejects withheld child calls, records no skill support and emits diagnostics', async () => {
    const { store, engine } = setupApni('adaptive');
    seedWithheldTool(store, 'web_search');
    seedCompetence(store, 'skill', 'Beta', 12);
    harness.state.customSkills = [];
    harness.swarm.nodes = [{
      id: 'node-1',
      title: 'Child research',
      assignedAgentId: 'child-agent-1',
      agentRole: 'researcher',
      status: 'succeeded',
      verificationState: 'accepted',
      instruction: 'Research the release notes.',
      result: 'Child found the release notes.',
      startedAt: Date.now() - 20,
      finishedAt: Date.now() - 5,
    }];
    harness.swarm.onRun = async (toolDeps) => {
      const withheld = await toolDeps.execute(
        { id: 'call-withheld', toolName: 'web_search', arguments: { query: 'release notes' }, status: 'executing' },
        'conv-swarm',
      );
      harness.swarm.toolCalls.push({ kind: 'withheld', result: withheld });
      const allowed = await toolDeps.execute(
        { id: 'call-allowed', toolName: 'files', arguments: { path: 'notes.txt' }, status: 'executing' },
        'conv-swarm',
      );
      harness.swarm.toolCalls.push({ kind: 'allowed', result: allowed });
    };

    const runId = `run-swarm-${uuidv7()}`;
    const now = Date.now();
    const run: DurableRun = {
      id: runId,
      userId: USER,
      conversationId: `conv-swarm-${uuidv7()}`,
      type: 'swarm',
      status: 'running',
      createdAt: now - 100,
      startedAt: now - 100,
      updatedAt: now - 100,
      finishedAt: null,
      leaseExpiresAt: null,
      workerId: null,
      version: 1,
      error: null,
      cancellationRequested: false,
      paused: false,
      config: {
        modelId: MODEL,
        providerId: PROVIDER,
        parameters: DEFAULT_PARAMETERS,
        credentials: { google: 'test-key' },
        webSearchEnabled: true,
        sandboxEnabled: true,
        memoryEnabled: false,
      },
      input: { text: 'Research the release notes with the team.', parentId: 'user-1', rootNodeId: 'root', placeholderMessageId: `assistant-${uuidv7()}` },
      output: {},
      tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
      cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    };
    harness.store.putRun(run as unknown as Record<string, unknown>);
    await executeSwarmRun(run, new AbortController().signal);

    // Parent contract configuration handed to the orchestrator excludes the withheld capability.
    expect(harness.swarm.options?.config?.capabilities).not.toContain('web_search');
    expect(harness.swarm.options?.config?.capabilities).toContain('files');
    const contract = contractEvent(progressEvents(runId))?.contract;
    expect(contract?.apni?.withheldTools).toContain('web_search');
    expect(contract?.capabilities?.tools).not.toContain('web_search');
    expect(contract?.apni?.recommendedSkills).toEqual([]);
    expect(contract?.apni?.adaptations?.find((entry) => entry.lever === 'skills')?.decision).toBe('not_supported');
    expect(contract?.apni?.adaptations?.find((entry) => entry.lever === 'tool_withholding')?.decision).toBe('applied');

    // Child tool path: withheld rejected by the contract authority, allowed executes.
    const withheldResult = harness.swarm.toolCalls.find((entry) => entry.kind === 'withheld')?.result;
    expect(withheldResult?.isError).toBe(true);
    expect(withheldResult?.output).toMatch(/not authorized/i);
    const allowedResult = harness.swarm.toolCalls.find((entry) => entry.kind === 'allowed')?.result;
    expect(allowedResult?.isError).toBe(false);
    expect(harness.state.toolExecutions).toEqual(['files']);

    // Child contract attenuation: the persisted parent contract cannot be widened.
    const parentContract = deserializeContract(run.contractSnapshot);
    expect(parentContract.capabilities.tools).not.toContain('web_search');
    const childBase = {
      identity: {
        ...parentContract.identity,
        runId: `${runId}:node-1`,
        agentId: 'child-agent-1',
      },
      mode: 'swarm' as const,
      surface: 'swarm' as const,
      target: 'server' as const,
      memoryEnabled: false,
    };
    expect(() => attenuateContract(parentContract, {
      ...childBase,
      offeredTools: [{ name: 'web_search', capability: 'web_search' }],
    })).toThrow(/exceeds parent/i);
    const child = attenuateContract(parentContract, {
      ...childBase,
      offeredTools: [{ name: 'files', capability: 'files' }],
      maxParallelism: 1,
      maxChildAgents: 0,
      maxChildDepth: 0,
    });
    expect(child.capabilities.tools).toEqual(['files']);
    expect(child.capabilities.tools).not.toContain('web_search');
    expect(child.apni.withheldTools).not.toContain('web_search');

    // The real executor also recorded one child outcome inside the attenuated contract path.
    expect(engine.childOutcomes(USER)).toHaveLength(1);

    const diagnostics = diagnosticsEvent(progressEvents(runId))?.diagnostics;
    expect(diagnostics?.kind).toBe('measured-runtime-overhead');
    expect(diagnostics?.surface).toBe('swarm');
    expect(diagnostics?.simulatedBenchmark).toBe(false);
    expect(diagnostics?.usage?.providerId).toBe(PROVIDER);
    expect(diagnostics?.usage?.modelId).toBe(MODEL);
    expect(diagnostics?.usage?.toolsInvoked).toEqual(['files']);
    expect(diagnostics?.usage?.resources).toContain('web_search');
    expect(diagnostics?.usage?.resources).toContain('sandbox');
    for (const key of [
      'contractPreparationMs',
      'apniAdaptationMs',
      'contextCompilationMs',
      'memoryRetrievalMs',
      'outcomeFinalizationDelayMs',
    ]) {
      expect(typeof diagnostics?.timingsMs?.[key]).toBe('number');
      expect(diagnostics?.timingsMs?.[key]).toBeGreaterThanOrEqual(0);
    }
  });
});
