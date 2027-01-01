// @vitest-environment jsdom
/**
 * Tests for Swarm Adaptive Runtime:
 * - ArtifactStore & typed artifacts
 * - Task contracts & fingerprinting
 * - Verification engine & heuristic checks
 * - Adaptive replanning & remediation graph mutations
 * - Telemetry recording & metrics
 */
import { describe, expect, it } from 'vitest';
import { ArtifactStore } from '../swarm/artifacts/artifact-store';
import { Verifier } from '../swarm/verification/verifier';
import { AdaptiveReplanner } from '../swarm/replanning/replanner';
import { TelemetryRecorder } from '../swarm/telemetry/telemetry-recorder';
import { TaskGraph, computeTaskFingerprint } from '../swarm/task-graph';
import {
  newAgentId,
  newGraphId,
  newRunId,
  newTaskId,
} from '../types/swarm/ids';
import type { TaskNode } from '../types/swarm/task-graph';
import type { SwarmArtifact } from '../types/swarm/artifacts';
import type { SwarmRun } from '../types/swarm/run';
import { EMPTY_COST } from '../types/swarm/run';

describe('ArtifactStore', () => {
  it('stores, retrieves, and updates validation state of artifacts', async () => {
    const store = new ArtifactStore();
    const runId = newRunId();
    const taskId = newTaskId();
    const agentId = newAgentId();

    const artifact: SwarmArtifact = {
      id: 'art-1',
      runId,
      taskId,
      agentId,
      type: 'research.findings',
      schemaVersion: 1,
      payload: 'Found 3 core findings on system resilience.',
      sourceArtifactIds: [],
      timestamp: Date.now(),
      validationState: 'unvalidated',
      citations: [{ title: 'Paper A', url: 'https://example.com/a' }],
    };

    await store.store(artifact);
    expect(store.get('art-1')).toBeDefined();
    expect(store.getArtifactsForRun(runId)).toHaveLength(1);
    expect(store.getArtifactsForTask(taskId)).toHaveLength(1);

    store.updateValidation('art-1', 'valid');
    expect(store.get('art-1')?.validationState).toBe('valid');
  });

  it('filters artifacts by type correctly', async () => {
    const store = new ArtifactStore();
    const runId = newRunId();

    await store.store({
      id: 'art-code',
      runId,
      taskId: newTaskId(),
      agentId: newAgentId(),
      type: 'code.patch',
      schemaVersion: 1,
      payload: 'function test() {}',
      sourceArtifactIds: [],
      timestamp: Date.now(),
      validationState: 'valid',
    });

    await store.store({
      id: 'art-research',
      runId,
      taskId: newTaskId(),
      agentId: newAgentId(),
      type: 'research.findings',
      schemaVersion: 1,
      payload: 'Research notes...',
      sourceArtifactIds: [],
      timestamp: Date.now(),
      validationState: 'valid',
    });

    expect(store.getArtifactsByType('code.patch')).toHaveLength(1);
    expect(store.getArtifactsByType('research.findings')).toHaveLength(1);
  });
});

describe('TaskGraph Fingerprinting & Contracts', () => {
  it('generates consistent fingerprints for identical inputs', () => {
    const fp1 = computeTaskFingerprint('Scout', 'Gather requirements', { lang: 'ts' });
    const fp2 = computeTaskFingerprint('Scout', 'Gather requirements', { lang: 'ts' });
    const fp3 = computeTaskFingerprint('Builder', 'Gather requirements', { lang: 'ts' });

    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it('supports mutating graph with add_task, add_dependency, and retry_task', () => {
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const nodeA: TaskNode = {
      id: newTaskId(),
      runId,
      title: 'Node A',
      instruction: 'Do A',
      status: 'pending',
      depth: 0,
      dependsOn: [],
      assignedAgentId: null,
      suggestedSkillId: null,
      agentRole: 'Worker',
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    };
    graph.addNode(nodeA);

    const nodeBId = newTaskId();
    const mutResult = graph.mutateGraph({
      type: 'add_task',
      node: {
        id: nodeBId,
        runId,
        title: 'Node B',
        instruction: 'Do B',
        status: 'pending',
        depth: 0,
        dependsOn: [],
        assignedAgentId: null,
        suggestedSkillId: null,
        agentRole: 'Worker',
        agentSystemPrompt: null,
        result: null,
        error: null,
        tokenUsage: null,
        startedAt: null,
        finishedAt: null,
      },
      dependencies: [nodeA.id],
    });

    expect(mutResult.ok).toBe(true);
    expect(graph.getAllNodes()).toHaveLength(2);
    expect(graph.getNode(nodeBId)?.dependsOn).toContain(nodeA.id);

    // Record attempt & retry
    graph.markStatus(nodeA.id, 'failed');
    const retryResult = graph.mutateGraph({
      type: 'retry_task',
      taskId: nodeA.id,
      reason: 'Transient failure',
    });
    expect(retryResult.ok).toBe(true);
    expect(graph.getNode(nodeA.id)?.status).toBe('ready');
  });
});

describe('Verifier', () => {
  const verifier = new Verifier({ config: { enabled: false } });

  it('accepts well-formed output satisfying quality criteria', async () => {
    const runId = newRunId();
    const taskId = newTaskId();
    const agentId = newAgentId();

    const node: TaskNode = {
      id: taskId,
      runId,
      title: 'Implement sort',
      instruction: 'Write quicksort in TypeScript',
      status: 'running',
      depth: 0,
      dependsOn: [],
      assignedAgentId: agentId,
      suggestedSkillId: null,
      agentRole: 'Builder',
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    };

    const codeOutput = '```typescript\nfunction quicksort(arr: number[]): number[] {\n  if (arr.length <= 1) return arr;\n  const pivot = arr[0];\n  return [...quicksort(arr.filter(x => x < pivot)), pivot, ...quicksort(arr.filter(x => x > pivot))];\n}\n```';

    const verdict = await verifier.verifyTask(node, agentId, codeOutput);
    expect(verdict.status).toBe('accepted');
    expect(verdict.overallScore).toBeGreaterThanOrEqual(0.8);
  });

  it('rejects empty or contradictory outputs', async () => {
    const runId = newRunId();
    const taskId = newTaskId();
    const agentId = newAgentId();

    const node: TaskNode = {
      id: taskId,
      runId,
      title: 'Analyze feasibility',
      instruction: 'Explain if X is feasible',
      status: 'running',
      depth: 0,
      dependsOn: [],
      assignedAgentId: agentId,
      suggestedSkillId: null,
      agentRole: 'Scout',
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    };

    const emptyVerdict = await verifier.verifyTask(node, agentId, '   ');
    expect(emptyVerdict.status).toBe('rejected');
    expect(emptyVerdict.deterministicChecks.some((c) => c.name === 'non_empty_output' && !c.passed)).toBe(true);

    const contradictoryOutput = 'On one hand it is true that feature X works, but it is strictly false that feature X works in any capacity.';
    const contradictoryVerdict = await verifier.verifyTask(node, agentId, contradictoryOutput);
    expect(contradictoryVerdict.deterministicChecks.some((c) => c.name === 'no_contradictions' && !c.passed)).toBe(true);
  });
});

describe('AdaptiveReplanner', () => {
  it('generates targeted remediation task when verification fails with gaps', () => {
    const replanner = new AdaptiveReplanner(2);
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const taskId = newTaskId();
    const agentId = newAgentId();

    const node: TaskNode = {
      id: taskId,
      runId,
      title: 'Fetch Market Data',
      instruction: 'Get real-time rates',
      status: 'failed',
      depth: 0,
      dependsOn: [],
      assignedAgentId: agentId,
      suggestedSkillId: null,
      agentRole: 'Scout',
      agentSystemPrompt: null,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
    };
    graph.addNode(node);

    const decision = replanner.evaluateReplan(runId, graph, [{
      taskId,
      agentId,
      runId,
      status: 'rejected',
      overallScore: 0.3,
      deterministicChecks: [{ name: 'citation_evidence', passed: false, score: 0.2, message: 'Missing sources' }],
      id: 'v1',
      criteriaScores: [],
      decision: 'needs_replan',
      strengths: [],
      weaknesses: [],
      evaluations: 1,
      latencyMs: 0,
      scoreMethod: 'heuristic_deterministic',
      calibrated: false,
      feedback: 'Failed verification',
      gaps: ['Missing reliable live market sources'],
      verifiedAt: Date.now(),
    }], 0);

    expect(decision.shouldReplan).toBe(true);
    expect(decision.newNodes).toHaveLength(1);
    expect(decision.newNodes[0].title).toContain('Remediate');
    expect(decision.newEdges[0].to).toBe(decision.newNodes[0].id);
  });

  it('respects maximum replan budget', () => {
    const replanner = new AdaptiveReplanner(1);
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const taskId = newTaskId();

    const decision = replanner.evaluateReplan(runId, graph, [{
      taskId,
      agentId: newAgentId(),
      runId,
      status: 'rejected',
      overallScore: 0.2,
      deterministicChecks: [],
      id: 'v2',
      criteriaScores: [],
      decision: 'needs_replan',
      strengths: [],
      weaknesses: [],
      evaluations: 1,
      latencyMs: 0,
      scoreMethod: 'heuristic_deterministic',
      calibrated: false,
      feedback: 'Fail',
      gaps: ['Gap A'],
      verifiedAt: Date.now(),
    }], 1); // current count 1 >= maxReplanCount 1

    expect(decision.shouldReplan).toBe(false);
    expect(decision.reason).toContain('budget exhausted');
  });
});

describe('TelemetryRecorder', () => {
  it('records run metrics, performance, and node counts', () => {
    const recorder = new TelemetryRecorder();
    const runId = newRunId();
    const graph = new TaskGraph(newGraphId(), runId);
    const artifacts = new ArtifactStore();

    const node: TaskNode = {
      id: newTaskId(),
      runId,
      title: 'Task 1',
      instruction: 'Do work',
      status: 'done',
      depth: 0,
      dependsOn: [],
      assignedAgentId: newAgentId(),
      suggestedSkillId: null,
      agentRole: 'Worker',
      agentSystemPrompt: null,
      result: 'Completed work',
      error: null,
      tokenUsage: null,
      startedAt: Date.now() - 500,
      finishedAt: Date.now(),
    };
    graph.addNode(node);

    const swarmRun: SwarmRun = {
      id: runId,
      graphId: graph.id,
      rootTask: 'User root objective',
      status: 'done',
      finalAnswer: 'Final synthesized answer',
      cost: { ...EMPTY_COST, perAgent: {} },
      createdAt: Date.now() - 1000,
      finishedAt: Date.now(),
      error: null,
    };

    const report = recorder.recordRun(swarmRun, graph, artifacts, 'swarm', {
      initialNodesCount: 1,
      spawnedNodesCount: 0,
      replanCount: 0,
      verificationPassCount: 1,
      verificationFailCount: 0,
      retriesCount: 0,
      toolCallsCount: 2,
      llmCallsCount: 3,
    });

    expect(report.runId).toBe(runId);
    expect(report.outcome).toBe('success');
    expect(report.totalNodesCount).toBe(1);
    expect(report.succeededNodesCount).toBe(1);
    expect(report.verificationPassCount).toBe(1);
    expect(report.llmCallsCount).toBe(3);
    expect(recorder.getReport(runId)).toBeDefined();
  });
});
