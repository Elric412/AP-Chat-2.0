// @vitest-environment jsdom
/**
 * Bounded multi-agent delegation.
 *
 * A delegate node may create at most the children its contract allows, the
 * child receives an attenuated envelope, and the parent never merges a child's
 * claim without the child's own verified verdict.
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uuidv7 } from '../lib/uuid';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask, type CompileResult } from '../execution/compiler';
import { computeFingerprints, computeGraphHash } from '../execution/graph';
import { deriveVerificationPlan } from '../execution/verification-plan';
import type {
  AcceptanceCriterion,
  ExecutionGraph,
  GraphNode,
  IntentContract,
  PermissionEnvelope,
  TaskSpec,
} from '../execution/types';

const NOW = 1_700_000_000_000;
const cleanup: string[] = [];
const tools = new ToolRegistry();

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function parentPlan(options: { allowDelegation: boolean }): CompileResult {
  const criterion: AcceptanceCriterion = {
    id: 'crit_delegate',
    requirementId: 'req_1',
    description: 'the delegated work is completed and verified by its own run',
    criterionClass: 'independent',
    mandatory: true,
    check: { type: 'evidence_recorded', source: 'execution_result' },
  };
  const intent: IntentContract = {
    id: `intent_${uuidv7()}`,
    version: 1,
    createdAt: NOW,
    userId: 'user_delegation',
    originalRequest: 'Coordinate a child worker to write the inventory report.',
    normalizedObjective: 'Coordinate a child worker to write the inventory report.',
    requirements: [
      {
        id: 'req_1',
        text: 'A child worker writes and verifies the report.',
        kind: 'requirement',
        provenance: { source: 'user_explicit', confidence: 1 },
        mandatory: true,
      },
    ],
    assumptions: [],
    ambiguities: [],
    deliverables: [{ id: 'd1', kind: 'file', description: 'reports/child.md', path: 'reports/child.md' }],
    acceptanceCriteria: [criterion],
    riskClass: 'moderate',
    verificationRequirement: 'independent',
  };
  const permissions: PermissionEnvelope = {
    maxEffect: 'idempotent_write',
    tools: ['fs.write', 'text.render'],
    resources: ['.', 'reports'],
    allowDelegation: options.allowDelegation,
    maxChildAgents: options.allowDelegation ? 2 : 0,
  };
  const spec: TaskSpec = {
    id: `spec_${uuidv7()}`,
    intentId: intent.id,
    originalRequest: intent.originalRequest,
    requiredCapabilities: [],
    permissions,
    budget: { maxToolCalls: 20, maxRetries: 2, maxWallClockMs: 120_000, maxArtifactBytes: 1e6, maxNodes: 10 },
    riskClass: 'moderate',
    verificationStrategy: 'independent_review',
    completionPolicy: { minimumEvidence: 'deterministic', allowPartial: true },
    createdAt: NOW,
  };
  const delegate: GraphNode = {
    id: 'node_delegate',
    kind: 'delegate',
    title: 'Delegate the report to a child worker',
    dependencies: [],
    input: {},
    delegation: {
      objective: 'write the inventory report',
      role: 'report-writer',
      request: JSON.stringify({
        request: 'Write the child inventory report.',
        deliverables: [{ path: 'reports/child.md', content: '# Child inventory\n', criterion: 'contains: Child inventory' }],
      }),
      maxChildren: 1,
      childDepth: 1,
    },
    acceptance: ['crit_delegate'],
    policy: {
      timeoutMs: 60_000,
      maxAttempts: 1,
      retryOn: [],
      limits: { timeoutMs: 60_000, maxArtifactBytes: 1e6, maxOutputChars: 4_000 },
      concurrencyKey: 'delegate',
    },
    effect: {
      kind: 'read_only',
      nativeIdempotencyKey: true,
      canQueryStatus: false,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'always',
      timeoutMeaning: 'no_effect',
    },
    risk: 'moderate',
    requiresApproval: false,
    verification: { required: true, verifierIds: ['execution.result_ok'] },
  };
  const verify: GraphNode = {
    ...delegate,
    id: 'node_verify_all',
    kind: 'verification',
    title: 'Verify the delegated result',
    dependencies: ['node_delegate'],
    delegation: undefined,
    risk: 'low',
  };
  const graph: ExecutionGraph = {
    id: `graph_${uuidv7()}`,
    runId: `run_${uuidv7()}`,
    revision: 1,
    createdAt: NOW,
    nodes: [delegate, verify],
    graphHash: computeGraphHash({ nodes: [delegate, verify] }),
    nodeFingerprints: {},
  };
  graph.nodeFingerprints = computeFingerprints(graph, [criterion]);
  return {
    status: 'compiled',
    intent,
    spec,
    graph,
    verificationPlan: deriveVerificationPlan(intent),
    revision: {
      id: `rev_${uuidv7()}`,
      runId: graph.runId,
      revision: 1,
      previousRevision: null,
      reason: 'delegation fixture',
      changedNodes: [
        { nodeId: delegate.id, change: 'added' },
        { nodeId: verify.id, change: 'added' },
      ],
      preservedNodes: [],
      invalidatedNodes: [],
      addedNodes: [delegate.id, verify.id],
      removedNodes: [],
      dependencyChanges: [],
      assumptions: [],
      approvalRequired: false,
      createdAt: NOW,
      graphHash: graph.graphHash,
    },
    problems: [],
    warnings: [],
    discovered: [],
  };
}

function setup(options: { allowDelegation: boolean; childFails?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-delegation-'));
  cleanup.push(dir);
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  let compiledChildren = 0;
  const kernel = new ExecutionKernel({
    store,
    tools,
    verifiers: new VerifierRegistry(),
    dataDir: dir,
    now: () => NOW,
    childCompiler: (input) => {
      compiledChildren += 1;
      expect(input.permissions.allowDelegation).toBe(false);
      expect(input.permissions.maxChildAgents).toBe(0);
      const parsed = JSON.parse(input.request) as {
        request: string;
        deliverables: Array<{ path: string; content: string; criterion?: string }>;
      };
      return compileTask({
        userId: 'user_delegation',
        request: {
          request: parsed.request,
          deliverables: options.childFails
            ? parsed.deliverables.map((deliverable) => ({ ...deliverable, content: 'wrong content' }))
            : parsed.deliverables,
        },
        tools: tools.descriptors(),
        permissions: input.permissions,
        now: NOW,
      });
    },
  });
  const created = kernel.createRun(parentPlan(options));
  return { dir, store, kernel, created, compiledChildren: () => compiledChildren };
}

async function settle(kernel: ExecutionKernel): Promise<void> {
  for (let pass = 0; pass < 8; pass += 1) {
    await kernel.pump('worker-a', { maxConcurrent: 2, maxSteps: 50 });
  }
}

describe('multi-agent delegation', () => {
  it('creates one bounded child with an attenuated envelope and merges its verified result', async () => {
    const { store, kernel, created, compiledChildren } = setup({ allowDelegation: true });
    await settle(kernel);
    const parent = kernel.snapshot(created.runId)!;
    expect(parent.run.status).toBe('SUCCEEDED');
    expect(parent.run.verdict).toBe('VERIFIED');
    expect(compiledChildren()).toBe(1);

    const children = store.listChildRuns(created.runId, 'node_delegate');
    expect(children).toHaveLength(1);
    const child = kernel.snapshot(children[0].id)!;
    expect(child.run.status).toBe('SUCCEEDED');
    expect(child.run.verdict).toBe('VERIFIED');
    expect(child.run.parentRunId).toBe(created.runId);
    expect(child.run.parentNodeId).toBe('node_delegate');
    expect(child.run.spec.permissions.allowDelegation).toBe(false);
    expect(child.run.spec.permissions.maxChildAgents).toBe(0);
    expect(child.graph.nodes.every((node) => node.kind !== 'delegate')).toBe(true);

    const delegationEvidence = parent.evidence.find((entry) => entry.verifierId === 'delegation.child_verdict');
    expect(delegationEvidence?.result).toBe('pass');
    expect(delegationEvidence?.source).toBe('execution_result');
    expect(parent.journal.filter((entry) => entry.payload.delegation === 'child run created')).toHaveLength(1);
    store.close();
  });

  it('never creates a child when the parent envelope forbids delegation', async () => {
    const { store, kernel, created, compiledChildren } = setup({ allowDelegation: false });
    await settle(kernel);
    const parent = kernel.snapshot(created.runId)!;
    expect(parent.run.status).toBe('FAILED');
    expect(compiledChildren()).toBe(0);
    expect(store.listChildRuns(created.runId, 'node_delegate')).toHaveLength(0);
    expect(parent.attempts).toHaveLength(0);
    expect(parent.run.error).toContain('parent envelope forbids delegation');
    expect(
      parent.journal.some((entry) => JSON.stringify(entry.payload).includes('parent envelope forbids delegation')),
    ).toBe(true);
    store.close();
  });

  it('fails the parent when the child cannot verify, instead of trusting its output', async () => {
    const { store, kernel, created } = setup({ allowDelegation: true, childFails: true });
    await settle(kernel);
    const parent = kernel.snapshot(created.runId)!;
    const children = store.listChildRuns(created.runId, 'node_delegate');
    expect(children).toHaveLength(1);
    const child = kernel.snapshot(children[0].id)!;
    expect(child.run.verdict).not.toBe('VERIFIED');
    expect(parent.run.status).toBe('FAILED');
    const delegationEvidence = parent.evidence.find((entry) => entry.verifierId === 'delegation.child_verdict');
    expect(delegationEvidence?.result).toBe('fail');
    store.close();
  });
});
