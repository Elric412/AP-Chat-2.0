// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { compileTask, recompileTask } from '../execution/compiler';
import {
  authorizeAction,
  attenuatePermissions,
  approvalBindingKey,
  approvalIsUsable,
  retryDecision,
} from '../execution/policy';
import { validateGraph, computeGraphHash, computeFingerprints, hashContent } from '../execution/graph';
import { ToolRegistry } from '../execution/tools';
import type { ApprovalRecord, ExecutionGraph, PermissionEnvelope, ToolDescriptor } from '../execution/types';

const tools = new ToolRegistry();
const descriptors = tools.descriptors();

function authorizationFixture(toolId: string): { descriptor: ToolDescriptor; envelope: PermissionEnvelope } {
  const descriptor = tools.require(toolId).descriptor;
  return {
    descriptor,
    envelope: {
      maxEffect: descriptor.effect.kind,
      tools: [descriptor.id],
      resources: ['.', '.external', 'reports'],
      allowDelegation: false,
      maxChildAgents: 0,
    },
  };
}

function compile(request: string, deliverables: Array<{ path: string; content: string; criterion?: string }>) {
  return compileTask({
    userId: 'user_compiler',
    request: { request, deliverables },
    tools: descriptors,
    now: 1,
  });
}

const DELIVERABLES = [
  { path: 'reports/alpha.json', content: '{"name":"Alpha","qty":2}', criterion: 'json_keys: name, qty' },
  { path: 'reports/beta.json', content: '{"name":"Beta","qty":7}', criterion: 'json_keys: name, qty' },
  {
    path: 'reports/summary.md',
    content: '# Summary\n\n{{source:reports/alpha.json}}\n{{source:reports/beta.json}}\n',
    criterion: 'contains: Alpha, Beta',
  },
];

describe('task compiler', () => {
  it('preserves the original request and derives requirements with provenance', () => {
    const request = 'Write alpha.json and beta.json under reports/. You must include both products. Prefer short names.';
    const compiled = compile(request, DELIVERABLES.slice(0, 2));
    expect(compiled.status).toBe('compiled');
    expect(compiled.intent.originalRequest).toBe(request);
    expect(compiled.intent.normalizedObjective).toBe(request);
    const hard = compiled.intent.requirements.filter((requirement) => requirement.kind === 'constraint_hard');
    const soft = compiled.intent.requirements.filter((requirement) => requirement.kind === 'constraint_soft');
    expect(hard.length).toBeGreaterThan(0);
    expect(soft.length).toBeGreaterThan(0);
    expect(hard.every((requirement) => requirement.provenance.source === 'user_explicit')).toBe(true);
    expect(hard.every((requirement) => requirement.mandatory)).toBe(true);
    expect(soft.every((requirement) => !requirement.mandatory)).toBe(true);
  });

  it('asks for clarification instead of inventing deliverable content', () => {
    const compiled = compile('Write reports/missing.md with a full analysis.', []);
    expect(compiled.status).toBe('needs_clarification');
    expect(compiled.graph).toBeNull();
    const questions = compiled.intent.ambiguities.filter((ambiguity) => !ambiguity.resolved);
    expect(questions.length).toBeGreaterThan(0);
    expect(questions.every((question) => question.impact === 'deliverable')).toBe(true);
  });

  it('builds deterministic acceptance criteria and a validated graph', () => {
    const compiled = compile('Write the inventory report.', DELIVERABLES);
    expect(compiled.status).toBe('compiled');
    const criteria = compiled.intent.acceptanceCriteria;
    expect(criteria.every((criterion) => criterion.criterionClass === 'deterministic')).toBe(true);
    expect(criteria.every((criterion) => criterion.check !== undefined)).toBe(true);
    const jsonCriteria = criteria.filter((criterion) => criterion.check?.type === 'json_shape');
    expect(jsonCriteria).toHaveLength(2);
    expect((jsonCriteria[0].check as { requiredKeys: string[] }).requiredKeys).toEqual(['name', 'qty']);

    const graph = compiled.graph!;
    const renderNode = graph.nodes.find((node) => node.kind === 'render')!;
    expect(renderNode.dependencies.sort()).toEqual(
      graph.nodes
        .filter((node) => node.kind === 'tool')
        .map((node) => node.id)
        .sort(),
    );
    expect(graph.nodeFingerprints[renderNode.id].dependencyHash).toBe(
      hashContent([...renderNode.dependencies].sort()),
    );
  });

  it('rejects invalid graphs before they can become runs', () => {
    const compiled = compile('Write the inventory report.', DELIVERABLES);
    const graph = compiled.graph!;
    const cyclic: ExecutionGraph = {
      ...graph,
      nodes: graph.nodes.map((node, index) => ({
        ...node,
        dependencies:
          index === 0
            ? [graph.nodes[1].id]
            : index === 1
              ? [graph.nodes[0].id]
              : node.dependencies,
      })),
    };
    cyclic.graphHash = computeGraphHash(cyclic);
    cyclic.nodeFingerprints = computeFingerprints(cyclic, compiled.intent.acceptanceCriteria);
    const validation = validateGraph(cyclic, {
      tools: new Map(
        descriptors.map((descriptor) => [
          descriptor.id,
          {
            effect: descriptor.effect.kind,
            resources: descriptor.resources,
            alwaysRequiresApproval: descriptor.alwaysRequiresApproval,
            risk: descriptor.risk,
            limits: descriptor.limits,
          },
        ]),
      ),
      criteria: compiled.intent.acceptanceCriteria,
      permissions: compiled.spec!.permissions,
      budget: compiled.spec!.budget,
    });
    expect(validation.ok).toBe(false);
    expect(validation.errors.some((error) => error.includes('dependency cycle'))).toBe(true);

    const unknownDependency = {
      ...graph,
      nodes: graph.nodes.map((node, index) =>
        index === 0 ? { ...node, dependencies: ['does_not_exist'] } : node,
      ),
    };
    const result = validateGraph(unknownDependency, {
      tools: new Map(
        descriptors.map((descriptor) => [
          descriptor.id,
          {
            effect: descriptor.effect.kind,
            resources: descriptor.resources,
            alwaysRequiresApproval: descriptor.alwaysRequiresApproval,
            risk: descriptor.risk,
            limits: descriptor.limits,
          },
        ]),
      ),
      criteria: compiled.intent.acceptanceCriteria,
      permissions: compiled.spec!.permissions,
      budget: compiled.spec!.budget,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes('unknown node'))).toBe(true);
  });

  it('recompiles only the affected region and preserves valid work', () => {
    const compiled = compile('Write the inventory report.', DELIVERABLES);
    const graph = compiled.graph!;
    const alpha = graph.nodes.find((node) => node.input.path === 'reports/alpha.json')!;
    const beta = graph.nodes.find((node) => node.input.path === 'reports/beta.json')!;

    const revised = recompileTask({
      previousGraph: graph,
      previousRevision: compiled.revision!,
      intent: compiled.intent,
      spec: compiled.spec!,
      tools: descriptors,
      patch: {
        nodeId: alpha.id,
        reason: 'corrected the alpha quantity',
        node: { input: { content: '{"name":"Alpha","qty":9}' } },
      },
      now: 2,
    });
    expect(revised.status).toBe('revised');
    expect(revised.revision!.revision).toBe(2);
    expect(revised.preserved).toContain(beta.id);
    expect(revised.invalidated).toContain(alpha.id);
    expect(revised.revision!.previousRevision).toBe(compiled.revision!.id);
    expect(revised.revision!.changedNodes.some((change) => change.change === 'changed')).toBe(true);
    // The verification gate depends on the changed node and is invalidated.
    expect(revised.invalidated).toContain('node_verify_all');
    // A preserved node keeps its fingerprint.
    expect(revised.graph!.nodeFingerprints[beta.id]).toEqual(graph.nodeFingerprints[beta.id]);
  });

  it('refuses to remove a node that satisfies a mandatory criterion', () => {
    const compiled = compile('Write the inventory report.', DELIVERABLES);
    const alpha = compiled.graph!.nodes.find((node) => node.input.path === 'reports/alpha.json')!;
    const revised = recompileTask({
      previousGraph: compiled.graph!,
      previousRevision: compiled.revision!,
      intent: compiled.intent,
      spec: compiled.spec!,
      tools: descriptors,
      patch: { nodeId: alpha.id, reason: 'drop it', remove: true },
    });
    expect(revised.status).toBe('rejected');
    expect(revised.problems[0]).toContain('mandatory acceptance criteria');
  });
});

describe('execution policy', () => {
  it('denies an effect driven by untrusted content', () => {
    const { descriptor, envelope } = authorizationFixture('fs.write');
    const verdict = authorizeAction({ descriptor, envelope, target: 'reports/a.md', untrusted: true, requestedBy: 'model' });
    expect(verdict.decision).toBe('deny');
    expect(verdict.reasons[0]).toContain('untrusted');
  });

  it('denies tools and effects outside the envelope', () => {
    const { descriptor, envelope } = authorizationFixture('fs.write');
    const noTool = authorizeAction({
      descriptor,
      envelope: { ...envelope, tools: ['fs.read'] },
      target: 'reports/a.md',
      untrusted: false,
      requestedBy: 'compiler',
    });
    expect(noTool.decision).toBe('deny');
    const tooStrong = authorizeAction({
      descriptor,
      envelope: { ...envelope, maxEffect: 'read_only' },
      target: 'reports/a.md',
      untrusted: false,
      requestedBy: 'compiler',
    });
    expect(tooStrong.decision).toBe('deny');
    const outside = authorizeAction({
      descriptor,
      envelope: { ...envelope, resources: ['other'] },
      target: 'reports/a.md',
      untrusted: false,
      requestedBy: 'compiler',
    });
    expect(outside.decision).toBe('deny');
  });

  it('requires approval for non-idempotent actions and narrowed child envelopes', () => {
    const { descriptor, envelope } = authorizationFixture('external.ticket');
    const verdict = authorizeAction({ descriptor, envelope, target: '.external', untrusted: false, requestedBy: 'compiler' });
    expect(verdict.decision).toBe('approval_required');

    const child = attenuatePermissions(
      {
        ...envelope,
        tools: ['fs.write', 'external.ticket'],
        resources: ['reports'],
        allowDelegation: true,
        maxChildAgents: 2,
      },
      { tools: ['fs.write'], resources: ['reports'], maxEffect: 'idempotent_write', maxChildAgents: 1 },
    );
    expect(child.ok).toBe(true);
    if (child.ok) {
      expect(child.envelope.tools).toEqual(['fs.write']);
      expect(child.envelope.maxEffect).toBe('idempotent_write');
      expect(child.envelope.allowDelegation).toBe(false);
    }
    const escalation = attenuatePermissions(
      { ...envelope, tools: ['fs.read'], allowDelegation: true, maxChildAgents: 1 },
      { tools: ['fs.write'], resources: ['reports'], maxEffect: 'non_idempotent_write', maxChildAgents: 1 },
    );
    expect(escalation.ok).toBe(false);
  });

  it('never retries an unknown non-idempotent outcome without reconciliation', () => {
    const { descriptor } = authorizationFixture('external.ticket');
    const decision = retryDecision(
      descriptor.effect,
      { class: 'unknown_outcome', retryable: false },
      { attemptsUsed: 1, maxAttempts: 3 },
    );
    expect(decision).toBe('do_not_retry');
  });

  it('binds approvals to the exact action and consumes them once', () => {
    const binding = {
      principal: 'user',
      toolId: 'fs.write',
      operation: 'node_a',
      target: 'reports/a.md',
      paramsHash: 'hash-1',
      scope: 'envelope:run',
      policyVersion: 'v1',
    };
    const record: ApprovalRecord = {
      id: 'approval_1',
      runId: 'run_1',
      nodeId: 'node_a',
      attemptId: 'attempt_1',
      ...binding,
      expiresAt: 200,
      consumedAt: null,
      decision: 'approved',
      decidedBy: 'user',
      createdAt: 100,
    };
    expect(approvalIsUsable(record, binding, 150).ok).toBe(true);
    expect(approvalIsUsable({ ...record, consumedAt: 120 }, binding, 150).ok).toBe(false);
    expect(approvalIsUsable({ ...record, paramsHash: 'other' }, binding, 150).ok).toBe(false);
    expect(approvalIsUsable(record, binding, 201).ok).toBe(false);
    expect(approvalBindingKey(binding)).toContain('reports/a.md');
  });
});
