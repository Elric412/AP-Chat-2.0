import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveExecutionContract,
  attenuateContract,
  orderToolsForContract,
  serializeContract,
  SharedBudgetAccountant,
  type ApniAdaptationInput,
  type ResolveExecutionContractInput,
} from '../execution/contract';
import type { HarnessContext } from '../harness/types';
import {
  beginServerApniTurn,
  finishServerApniTurn,
  getOrCreateServerApniEngine,
  configureServerApniStore,
  resetServerApni,
} from '../apni/chat-bridge';
import { MemoryApniStore } from '../apni/store';
import type { InteractionSurface } from '../apni/types';
import { DurableStore } from '../server/storage/durable-store';
import type { DurableRun } from '../server/types';
import { finalizeRunApniOutcome, reconcileTerminalApniOutcomes } from '../server/apni-outcome-recovery';

const USER = 'u-integration';

function identity(surface: HarnessContext['surface'] = 'server', mode: 'chat' | 'agent' = 'agent'): HarnessContext {
  return {
    tenantId: 't1',
    userId: USER,
    workspaceId: 'w1',
    conversationId: 'c1',
    sessionId: 's1',
    runId: 'r1',
    agentId: 'a1',
    surface,
    mode,
    policyVersion: 'execution-policy/1',
    workspaceRevision: 'rev1',
    correlationId: 'corr1',
  };
}

function adaptation(patch: Partial<ApniAdaptationInput> = {}): ApniAdaptationInput {
  return {
    enabled: true,
    mode: 'adaptive',
    policyId: 'policy-1',
    policyFingerprint: 'policy-fp-1',
    surface: 'agent',
    surfaceIdentity: 'server-agent',
    taskType: 'implement',
    complexity: 'medium',
    directive: 'Keep changes focused.',
    withheldTools: [],
    recommendedTools: [],
    recommendedSkills: [],
    memoryBudgetChars: null,
    recommendedModelId: null,
    contextAdvice: null,
    rlmRecommendation: null,
    allowModelRecommendation: false,
    currentModelId: 'model-a',
    rlmSupported: false,
    ...patch,
  };
}

function resolve(apni: ApniAdaptationInput | null, patch: Partial<ResolveExecutionContractInput> = {}) {
  return resolveExecutionContract({
    identity: identity(),
    mode: 'agent',
    surface: 'agent',
    target: 'server',
    memoryEnabled: true,
    webSearchEnabled: true,
    sandboxEnabled: true,
    offeredTools: [
      { name: 'web_search', capability: 'web_search' },
      { name: 'read_file', capability: 'files' },
      { name: 'write_file', capability: 'files' },
      { name: 'execute_code', capability: 'code' },
    ],
    memoryBudgetChars: 2500,
    maxParallelism: 4,
    maxChildAgents: 3,
    maxChildDepth: 2,
    apni,
    ...(patch ?? {}),
  });
}

function beginInput(surface: InteractionSurface, overrides: Record<string, unknown> = {}) {
  return {
    userId: USER,
    tenantId: USER,
    conversationId: 'conv-1',
    projectId: null,
    missionId: null,
    surface,
    surfaceIdentity: `${surface}-surface`,
    category: 'implement' as const,
    complexity: 'medium' as const,
    stage: 'build' as const,
    prompt: `Run a ${surface} task`,
    modelId: 'model-a',
    providerId: 'openai' as const,
    profileId: 'general',
    availableTools: ['web_search', 'read_file', 'write_file'],
    candidateModelIds: ['model-a'],
    baseMemoryBudgetChars: 2500,
    authorizationCeiling: 'workspace_write' as const,
    memoryConsent: true,
    ...overrides,
  };
}

afterEach(() => {
  resetServerApni();
});

describe('APNI constrained adaptation reaches the contract', () => {
  it('withholds only offered tools, orders recommendations without granting, and clamps memory', () => {
    const baseline = resolve(null);
    const contract = resolve(adaptation({
      withheldTools: ['execute_code', 'not_offered'],
      recommendedTools: ['read_file', 'not_offered', 'web_search'],
      memoryBudgetChars: 5000,
    }));
    expect(baseline.capabilities.tools).toContain('execute_code');
    expect(contract.capabilities.tools).not.toContain('execute_code');
    expect(contract.capabilities.tools).not.toContain('not_offered');
    expect(contract.capabilities.tools).toEqual(['web_search', 'read_file', 'write_file']);
    expect(orderToolsForContract(contract, contract.capabilities.tools)).toEqual(['read_file', 'web_search', 'write_file']);
    expect(contract.memoryBudgetChars).toBe(2500);
    expect(contract.apni.memoryBudgetChars).toBe(2500);
    const applied = contract.apni.adaptations.filter((entry) => entry.decision === 'applied').map((entry) => entry.lever);
    expect(applied).toEqual(expect.arrayContaining(['tool_withholding', 'tool_ordering', 'memory_budget', 'directive']));
    expect(contract.apni.withheldTools).toEqual(['execute_code']);

    const narrowed = resolve(adaptation({ memoryBudgetChars: 1800 }));
    expect(narrowed.memoryBudgetChars).toBe(1800);
    expect(narrowed.memoryBudgetChars).toBeLessThanOrEqual(baseline.memoryBudgetChars ?? 2500);
    expect(narrowed.fingerprint).not.toBe(baseline.fingerprint);
  });

  it('shadow mode observes without changing tool authority, ordering, memory, context or RLM state', () => {
    const baseline = resolve(null);
    const shadow = resolve(adaptation({
      mode: 'shadow',
      directive: '',
      withheldTools: ['execute_code'],
      recommendedTools: ['read_file', 'web_search'],
      memoryBudgetChars: 1200,
      contextAdvice: {
        learned: true,
        memoryBudgetMultiplier: 0.5,
        sourcePriority: ['memory'],
        sourceWeights: { memory: 0.6 },
        memoryUtility: 0.1,
        depthCap: 'shallow',
        note: 'learned priority',
      },
      rlmRecommendation: { mode: 'recommended', strategy: 'hierarchical', reason: 'learned', thresholdOffset: -0.2 },
    }), {
      apni: adaptation({
        mode: 'shadow',
        directive: '',
        withheldTools: ['execute_code'],
        recommendedTools: ['read_file', 'web_search'],
        memoryBudgetChars: 1200,
        contextAdvice: {
          learned: true,
          memoryBudgetMultiplier: 0.5,
          sourcePriority: ['memory'],
          sourceWeights: { memory: 0.6 },
          memoryUtility: 0.1,
          depthCap: 'shallow',
          note: 'learned priority',
        },
        rlmRecommendation: { mode: 'recommended', strategy: 'hierarchical', reason: 'learned', thresholdOffset: -0.2 },
      }),
    });
    expect(shadow.capabilities.tools).toEqual(baseline.capabilities.tools);
    expect(orderToolsForContract(shadow, shadow.capabilities.tools)).toEqual(baseline.capabilities.tools);
    expect(shadow.memoryBudgetChars).toBe(2500);
    expect(shadow.apni.memoryBudgetChars).toBeNull();
    expect(shadow.apni.contextAdvice?.learned).toBe(false);
    expect(shadow.apni.contextAdvice?.memoryBudgetMultiplier).toBe(1);
    expect(shadow.apni.contextAdvice?.depthCap).toBe('deep');
    expect(shadow.apni.rlm?.thresholdOffset).toBe(0);
    const decisions = Object.fromEntries(shadow.apni.adaptations.map((entry) => [entry.lever, entry.decision]));
    expect(decisions.tool_withholding).toBe('not_applied');
    expect(decisions.tool_ordering).toBe('not_applied');
    expect(decisions.memory_budget).toBe('not_applied');
    expect(decisions.context_retrieval).toBe('not_applied');
  });

  it('records model and RLM recommendations as advisory or not supported', () => {
    const contract = resolve(adaptation({
      recommendedModelId: 'model-b',
      rlmRecommendation: { mode: 'recommended', strategy: 'hierarchical', reason: 'learned', thresholdOffset: -0.1 },
      rlmSupported: false,
    }));
    expect(contract.apni.model.recommendedModelId).toBe('model-b');
    expect(contract.apni.model.decision).toBe('advisory');
    expect(contract.apni.model.reason).toContain('user-selected model');
    const rlm = contract.apni.adaptations.find((entry) => entry.lever === 'rlm_strategy');
    expect(rlm?.decision).toBe('not_supported');
  });

  it('a child cannot re-add a withheld tool or widen memory, learning or delegation', () => {
    const parent = resolve(adaptation({
      withheldTools: ['execute_code'],
      memoryBudgetChars: 1200,
    }));
    const childBase = {
      identity: { ...identity(), runId: 'r2', agentId: 'a2' },
      mode: 'agent' as const,
      surface: 'agent' as const,
      target: 'server' as const,
      memoryEnabled: true,
    };
    expect(() => attenuateContract(parent, {
      ...childBase,
      offeredTools: [{ name: 'execute_code', capability: 'code' }],
    })).toThrow();
    const noMemoryChild = attenuateContract(parent, {
      ...childBase,
      offeredTools: [{ name: 'read_file', capability: 'files' }],
      memoryEnabled: false,
    });
    expect(noMemoryChild.memory.recallAllowed).toBe(false);
    expect(noMemoryChild.learning.recordExperience).toBe(false);
    const child = attenuateContract(parent, {
      ...childBase,
      offeredTools: [{ name: 'read_file', capability: 'files' }],
      memoryEnabled: true,
      maxChildAgents: 0,
      maxChildDepth: 0,
      maxParallelism: 1,
    });
    expect(child.capabilities.tools).toEqual(['read_file']);
    expect(child.memoryBudgetChars).toBe(1200);
    expect(child.capabilities.maxChildAgents).toBe(0);
    expect(child.capabilities.maxChildDepth).toBe(0);
    expect(child.learning.recordExperience).toBe(parent.learning.recordExperience);
    expect(parent.capabilities.tools).not.toContain('execute_code');
  });

  it('shared budget accountant enforces the aggregate limit across children', () => {
    const contract = resolve(null);
    const accountant = new SharedBudgetAccountant({ ...contract.budget, maxToolCalls: 3 });
    const first = accountant.reserve(0, 1, 0);
    const second = accountant.reserve(0, 1, 0);
    const third = accountant.reserve(0, 1, 0);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(third).not.toBeNull();
    accountant.consume(first!.id, 0, 1, 0);
    accountant.consume(second!.id, 0, 1, 0);
    accountant.consume(third!.id, 0, 1, 0);
    expect(accountant.reserve(0, 1, 0)).toBeNull();
  });
});

describe('explicit APNI surfaces', () => {
  it('records the actual surface on every episode', () => {
    configureServerApniStore(() => new MemoryApniStore());
    const engine = getOrCreateServerApniEngine(USER);
    engine.setMode('adaptive', USER);
    const surfaces: InteractionSurface[] = ['chat', 'agent', 'research', 'swarm', 'job', 'mission'];
    for (const surface of surfaces) {
      const begun = beginServerApniTurn(beginInput(surface));
      expect(begun.enabled).toBe(true);
      expect(begun.surface).toBe(surface);
      finishServerApniTurn({
        userId: USER,
        policyId: begun.policyId!,
        conversationId: 'conv-1',
        projectId: null,
        missionId: null,
        category: 'implement',
        complexity: 'medium',
        prompt: `Run a ${surface} task`,
        components: { modelId: 'model-a', providerId: 'openai', profileId: 'general', skills: [], tools: ['read_file'], strategy: 'direct' },
        outcome: {
          completed: true,
          verified: true,
          verificationMethod: 'tests',
          userCorrected: false,
          userAccepted: null,
          tokens: 100,
          latencyMs: 50,
          costUsd: 0,
        },
        startedAt: Date.now() - 50,
        evidenceIds: [`run:${surface}`],
        surfaceIdentity: `${surface}-surface`,
        runId: `run-${surface}`,
        logicalRunId: `${surface}:run-${surface}`,
      });
    }
    const episodes = engine.episodes(USER);
    expect(episodes).toHaveLength(surfaces.length);
    for (const surface of surfaces) {
      const episode = episodes.find((entry) => entry.logicalRunId === `${surface}:run-${surface}`);
      expect(episode).toBeDefined();
      expect(episode?.surface).toBe(surface);
      expect(episode?.surfaceIdentity).toBe(`${surface}-surface`);
    }
  });

  it('streams the memory budget through the contract and records not_supported where no recall exists', () => {
    configureServerApniStore(() => new MemoryApniStore());
    const engine = getOrCreateServerApniEngine(USER);
    engine.setMode('adaptive', USER);
    const begun = beginServerApniTurn(beginInput('job'));
    const contract = resolveExecutionContract({
      identity: identity(),
      mode: 'agent',
      surface: 'job',
      target: 'server',
      memoryEnabled: true,
      offeredTools: [{ name: 'read_file', capability: 'files' }],
      memoryBudgetChars: 3000,
      apni: {
        enabled: true,
        mode: begun.mode,
        policyId: begun.policyId,
        policyFingerprint: begun.policyFingerprint,
        surface: 'job',
        surfaceIdentity: 'job-turn-driver',
        taskType: begun.taskType ?? undefined,
        complexity: begun.complexity ?? undefined,
        directive: begun.directive,
        withheldTools: [...begun.withheldTools],
        recommendedTools: [...begun.recommendedTools],
        recommendedSkills: [...begun.recommendedSkills],
        memoryBudgetChars: 500,
        memoryBudgetSupported: false,
        recommendedModelId: null,
        contextAdvice: null,
        rlmRecommendation: null,
        allowModelRecommendation: false,
        currentModelId: 'model-a',
        rlmSupported: false,
      },
    });
    expect(contract.memoryBudgetChars).toBe(3000);
    expect(contract.apni.adaptations.find((entry) => entry.lever === 'memory_budget')?.decision).toBe('not_supported');
    const serialized = serializeContract(contract);
    expect(JSON.stringify(serialized)).not.toMatch(/apiKey|secret|password/i);
  });
});

function makeRun(id: string, status: DurableRun['status'], startedAt: number, finishedAt: number): DurableRun {
  return {
    id,
    userId: USER,
    conversationId: 'conv-1',
    type: 'research',
    status,
    createdAt: startedAt,
    startedAt,
    updatedAt: finishedAt,
    finishedAt,
    leaseExpiresAt: null,
    workerId: 'worker-1',
    version: 1,
    error: status === 'failed' ? 'provider failed' : null,
    cancellationRequested: false,
    paused: false,
    config: { modelId: 'model-a', providerId: 'openai', profileId: 'general', parameters: {} },
    input: { text: 'Investigate the storage layer', parentId: null, rootNodeId: 'root' },
    output: {},
    tokenUsage: { inputTokens: 10, outputTokens: 5, thinkingTokens: 0, cachedTokens: 0 },
    cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
  } as unknown as DurableRun;
}

describe('durable APNI outcome finalization', () => {
  it('finalizes a failed run once from durable state and dedupes recovery', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apni-outcome-'));
    const store = new DurableStore(dir);
    configureServerApniStore(() => new MemoryApniStore());
    const engine = getOrCreateServerApniEngine(USER);
    engine.setMode('adaptive', USER);
    const startedAt = Date.now() - 1000;
    const begun = beginServerApniTurn(beginInput('research'));
    const contract = resolveExecutionContract({
      identity: { ...identity('server', 'agent'), runId: 'run-fail' },
      mode: 'research',
      surface: 'research',
      target: 'server',
      memoryEnabled: true,
      offeredTools: [],
      memoryBudgetChars: 1600,
      apni: {
        enabled: true,
        mode: begun.mode,
        policyId: begun.policyId,
        policyFingerprint: begun.policyFingerprint,
        surface: 'research',
        surfaceIdentity: 'research-executor',
        taskType: 'research',
        complexity: 'medium',
        directive: begun.directive,
        withheldTools: [],
        recommendedTools: [],
        recommendedSkills: [],
        memoryBudgetChars: null,
        recommendedModelId: null,
        contextAdvice: null,
        rlmRecommendation: null,
        allowModelRecommendation: false,
        currentModelId: 'model-a',
        rlmSupported: false,
      },
    });
    const run = makeRun('run-fail', 'failed', startedAt, startedAt + 500);
    store.putRun(run);
    store.putContractSnapshot(run.id, serializeContract(contract));

    const first = finalizeRunApniOutcome(run, store);
    expect(first.status).toBe('recorded');
    const second = finalizeRunApniOutcome(run, store);
    expect(second.status).toBe('duplicate');
    const reconciled = reconcileTerminalApniOutcomes(store);
    expect(reconciled.recorded).toBe(0);
    expect(reconciled.duplicate).toBeGreaterThanOrEqual(1);

    const episodes = engine.episodes(USER).filter((episode) => episode.logicalRunId === 'research:run-fail');
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.surface).toBe('research');
    expect(episodes[0]!.surfaceIdentity).toBe('research-executor');
    expect(episodes[0]!.outcome.completed).toBe(false);
    expect(episodes[0]!.outcome.lifecycle).toBe('failed');
    expect(episodes[0]!.outcome.verified).toBe(false);
  });
});
