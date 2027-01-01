/**
 * Declarative workflow compilation.
 *
 * A workflow is data: an ordered composition of capability references. It is
 * resolved by the host against the active registry generation, validated with
 * the kernel's own graph validator, and compiled into the *same* `CompileResult`
 * contract the task compiler produces — so the durable kernel, verifier and
 * replay engine handle it without a second execution engine.
 *
 * The model may author a workflow. It never chooses the provider, adds a
 * permission, or executes anything: every step is resolved and authorised here.
 */

import { uuidv7 } from '../lib/uuid';
import {
  computeFingerprints,
  computeGraphHash,
  hashContent,
  validateGraph,
} from '../execution/graph';
import { maxEffect } from '../execution/policy';
import { deriveVerificationPlan } from '../execution/verification-plan';
import type { CompileResult } from '../execution/compiler';
import type {
  AcceptanceCriterion,
  EffectKind,
  ExecutionGraph,
  GraphNode,
  IntentContract,
  PlanRevision,
  TaskSpec,
} from '../execution/types';
import { POLICY_VERSION } from '../execution/types';
import {
  effectSemanticsFor,
  riskFor,
  alwaysRequiresApproval,
  validateJsonSchema,
} from './contracts';
import type { PermissionGrantService } from './grants';
import type { ApxRegistry } from './registry';
import { isApxActiveInProfile, profileFor, scopePath } from './scopes';
import type {
  CapabilityContract,
  DeclarativeWorkflow,
  ProfileId,
  ResolvedProvider,
  ScopeRef,
} from './types';

export interface CompileWorkflowInput {
  userId: string;
  scope: ScopeRef;
  profile: ProfileId;
  workflow: DeclarativeWorkflow;
  input?: Record<string, unknown>;
  /** Previews validate structure and providers without concrete input values. */
  allowMissingInputs?: boolean;
  registry: ApxRegistry;
  grants: PermissionGrantService;
  now: number;
  preferredProviderId?: string | null;
}

export interface CompiledWorkflow {
  ok: true;
  compiled: CompileResult;
  providers: ResolvedProvider[];
  generationId: string;
}

export interface WorkflowCompileFailure {
  ok: false;
  problems: string[];
  considered: Array<{ providerId: string; kernelToolId: string; eligible: boolean; reason: string }>;
  intent: IntentContract;
}

export type WorkflowCompileResult = CompiledWorkflow | WorkflowCompileFailure;

const STEP_LIMIT = 24;

export function compileDeclarativeWorkflow(input: CompileWorkflowInput): WorkflowCompileResult {
  const problems: string[] = [];
  const workflow = input.workflow;
  const intentBase = baseIntent(input);

  if (!isApxActiveInProfile(input.profile)) {
    problems.push(`APX is inactive in profile ${input.profile}; the workflow cannot be compiled`);
  }
  if (!workflow.profiles.includes(input.profile)) {
    problems.push(`workflow ${workflow.id} is not available in profile ${input.profile}`);
  }
  const profile = profileFor(input.profile);
  if (workflow.steps.length === 0) problems.push('workflow has no steps');
  if (workflow.steps.length > STEP_LIMIT) problems.push(`workflow has more than ${STEP_LIMIT} steps`);

  const stepIds = new Set<string>();
  for (const step of workflow.steps) {
    if (stepIds.has(step.id)) problems.push(`duplicate workflow step ${step.id}`);
    stepIds.add(step.id);
  }
  for (const step of workflow.steps) {
    for (const dependency of step.dependsOn) {
      if (!stepIds.has(dependency)) problems.push(`step ${step.id} depends on unknown step ${dependency}`);
    }
  }
  if (hasCycle(workflow)) problems.push('workflow steps contain a dependency cycle');

  const values = resolveWorkflowInputs(workflow, input.input ?? {});
  if (!input.allowMissingInputs) problems.push(...values.errors);

  if (problems.length > 0) {
    return { ok: false, problems, considered: [], intent: intentBase };
  }

  const providers: ResolvedProvider[] = [];
  const considered: WorkflowCompileFailure['considered'] = [];
  for (const step of workflow.steps) {
    const resolution = input.registry.resolve({
      capabilityId: step.capability.id,
      capabilityVersion: step.capability.version,
      scope: input.scope,
      profile: input.profile,
      grants: input.grants.list(),
      now: input.now,
      preferredProviderId: input.preferredProviderId ?? null,
      intentText: `${workflow.description} ${step.title}`,
    });
    considered.push(...resolution.considered);
    if (!resolution.ok || !resolution.provider) {
      problems.push(
        `capability ${step.capability.id} could not be resolved for step ${step.id}: ${resolution.reasons.join('; ')}`,
      );
      continue;
    }
    providers.push(resolution.provider);
    if (!isEffectWithinProfile(resolution.provider.contract, profile.maxSideEffect)) {
      problems.push(
        `step ${step.id} side effect ${resolution.provider.contract.sideEffect} exceeds profile ${input.profile}`,
      );
    }
  }
  if (problems.length > 0) {
    return { ok: false, problems, considered, intent: intentBase };
  }

  const criteria: AcceptanceCriterion[] = [];
  const nodes: GraphNode[] = workflow.steps.map((step, index) => {
    const provider = providers[index];
    const contract = provider.contract;
    const stepInput = { ...step.input };
    for (const [key, value] of Object.entries(stepInput)) {
      if (isPlaceholder(value)) {
        const resolved = values.value[value.$input];
        if (resolved === undefined) delete stepInput[key];
        else stepInput[key] = resolved;
      }
    }
    const inputRefs = Object.fromEntries(
      Object.entries(step.inputRefs ?? {}).map(([key, reference]) => [
        key,
        { nodeId: reference.step, path: reference.path },
      ]),
    );
    const untrusted = step.dependsOn.some((dependency) => {
      const dependencyIndex = workflow.steps.findIndex((candidate) => candidate.id === dependency);
      return dependencyIndex >= 0 && providers[dependencyIndex]?.contract.id
        ? (input.registry.runtimeFor(providers[dependencyIndex].kernelToolId)?.runtimeType ?? 'native') === 'external'
        : false;
    });
    const criterionId = `crit_${step.id}`;
    if (workflow.verification === 'execution_result') {
      criteria.push({
        id: criterionId,
        requirementId: `req_${step.id}`,
        description: step.acceptance?.description ?? `step ${step.id} executed successfully`,
        criterionClass: 'deterministic',
        mandatory: true,
        check: { type: 'evidence_recorded', source: 'execution_result' },
      });
    }
    return {
      id: step.id,
      kind: 'tool',
      title: step.title,
      dependencies: [...step.dependsOn],
      tool: provider.kernelToolId,
      toolVersion: provider.providerVersion,
      input: { ...stepInput, ...(untrusted ? { untrusted: true } : {}) },
      ...(Object.keys(inputRefs).length > 0 ? { inputRefs } : {}),
      acceptance: workflow.verification === 'execution_result' ? [criterionId] : [],
      policy: {
        timeoutMs: Math.min(contract.timeoutMs, profile.capabilityTimeoutMs),
        maxAttempts: 1,
        retryOn: [],
        limits: {
          timeoutMs: Math.min(contract.timeoutMs, profile.capabilityTimeoutMs),
          maxArtifactBytes: 4 * 1024 * 1024,
          maxOutputChars: contract.maxOutputChars ?? 20_000,
        },
        concurrencyKey: null,
      },
      effect: effectSemanticsFor(contract),
      risk: riskFor(contract),
      requiresApproval: alwaysRequiresApproval(contract),
      verification: {
        required: workflow.verification === 'execution_result',
        verifierIds: workflow.verification === 'execution_result' ? ['execution.result_ok'] : [],
      },
    } satisfies GraphNode;
  });

  const runId = `run_${uuidv7()}`;
  const graph: ExecutionGraph = {
    id: `graph_${hashContent({ runId, workflow: `${workflow.id}@${workflow.version}` })}`,
    runId,
    revision: 1,
    createdAt: input.now,
    nodes,
    graphHash: '',
    nodeFingerprints: {},
  };
  graph.graphHash = computeGraphHash(graph);
  graph.nodeFingerprints = computeFingerprints(graph, criteria);

  const effects = providers.map((provider) => effectSemanticsFor(provider.contract).kind);
  const spec: TaskSpec = {
    id: `spec_${hashContent({ runId, workflow: `${workflow.id}@${workflow.version}` })}`,
    intentId: intentBase.id,
    originalRequest: intentBase.originalRequest,
    requiredCapabilities: providers.map((provider) => ({
      id: provider.capabilityId,
      version: provider.capabilityVersion,
    })),
    permissions: {
      maxEffect: maxEffect(effects as EffectKind[]),
      tools: [...new Set(providers.map((provider) => provider.kernelToolId))].sort(),
      resources: ['.'],
      allowDelegation: false,
      maxChildAgents: 0,
    },
    budget: {
      maxToolCalls: nodes.length + 2,
      maxRetries: 0,
      maxWallClockMs: Math.min(profile.capabilityTimeoutMs * Math.max(1, nodes.length), 900_000),
      maxArtifactBytes: 8 * 1024 * 1024,
      maxNodes: nodes.length + 2,
    },
    riskClass: maxRisk(nodes.map((node) => node.risk)),
    verificationStrategy: 'deterministic_first',
    completionPolicy: {
      minimumEvidence: 'deterministic',
      allowPartial: false,
    },
    createdAt: input.now,
  };

  const intent: IntentContract = {
    ...intentBase,
    acceptanceCriteria: criteria,
    riskClass: spec.riskClass,
    verificationRequirement: workflow.verification === 'execution_result' ? 'standard' : 'none',
  };

  const revision: PlanRevision = {
    id: `rev_${hashContent({ runId, graphHash: graph.graphHash })}`,
    runId,
    revision: 1,
    previousRevision: null,
    reason: `declarative workflow ${workflow.id}@${workflow.version}`,
    changedNodes: nodes.map((node) => ({ nodeId: node.id, change: 'added' as const })),
    preservedNodes: [],
    invalidatedNodes: [],
    addedNodes: nodes.map((node) => node.id),
    removedNodes: [],
    dependencyChanges: [],
    assumptions: [],
    approvalRequired: nodes.some((node) => node.requiresApproval),
    createdAt: input.now,
    graphHash: graph.graphHash,
  };

  const tools = new Map(
    providers.map((provider) => [
      provider.kernelToolId,
      {
        effect: effectSemanticsFor(provider.contract).kind,
        resources: ['.'],
        alwaysRequiresApproval: alwaysRequiresApproval(provider.contract),
        risk: riskFor(provider.contract),
        limits: {
          timeoutMs: Math.min(provider.contract.timeoutMs, profile.capabilityTimeoutMs),
          maxOutputChars: provider.contract.maxOutputChars ?? 20_000,
          maxArtifactBytes: 4 * 1024 * 1024,
        },
      },
    ]),
  );
  const validation = validateGraph(graph, {
    tools,
    criteria,
    permissions: spec.permissions,
    budget: spec.budget,
    maxNodes: nodes.length + 2,
  });
  if (!validation.ok) {
    return {
      ok: false,
      problems: validation.errors,
      considered,
      intent,
    };
  }

  return {
    ok: true,
    providers,
    generationId: input.registry.activeGeneration()?.id ?? '',
    compiled: {
      status: 'compiled',
      intent,
      spec,
      graph,
      revision,
      problems: [],
      warnings: validation.warnings,
      verificationPlan: deriveVerificationPlan(intent),
      discovered: providers.map((provider) => ({
        id: provider.capabilityId,
        kind: 'capability',
        reason: `resolved to ${provider.providerId}@${provider.providerVersion} in generation ${provider.generationId}`,
      })),
    },
  };
}

/** Per-step input validation against the contract the run will execute. */
export function validateWorkflowInputs(
  workflow: DeclarativeWorkflow,
  providers: readonly ResolvedProvider[],
  input: Record<string, unknown>,
): { ok: boolean; errors: string[] } {
  const values = resolveWorkflowInputs(workflow, input);
  const errors = [...values.errors];
  workflow.steps.forEach((step, index) => {
    const provider = providers[index];
    if (!provider) return;
    const stepInput = { ...step.input };
    for (const [key, value] of Object.entries(stepInput)) {
      if (isPlaceholder(value)) {
        const resolved = values.value[value.$input];
        if (resolved === undefined) delete stepInput[key];
        else stepInput[key] = resolved;
      }
    }
    const validation = validateJsonSchema(provider.contract.input, stepInput);
    if (!validation.ok) {
      errors.push(`step ${step.id} input: ${validation.errors.join('; ')}`);
    }
  });
  return { ok: errors.length === 0, errors };
}

function resolveWorkflowInputs(
  workflow: DeclarativeWorkflow,
  input: Record<string, unknown>,
): { value: Record<string, unknown>; errors: string[] } {
  const value: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const declared of workflow.inputs) {
    const present = Object.prototype.hasOwnProperty.call(input, declared.name);
    if (!present) {
      if (declared.required) errors.push(`workflow input ${declared.name} is required`);
      continue;
    }
    const validation = validateJsonSchema(declared.schema, input[declared.name]);
    if (!validation.ok) {
      errors.push(`workflow input ${declared.name}: ${validation.errors.join('; ')}`);
      continue;
    }
    value[declared.name] = input[declared.name];
  }
  for (const key of Object.keys(input)) {
    if (!workflow.inputs.some((declared) => declared.name === key)) {
      errors.push(`workflow input ${key} is not declared`);
    }
  }
  return { value, errors };
}

function baseIntent(input: CompileWorkflowInput): IntentContract {
  const request = `Run declarative workflow ${input.workflow.id}@${input.workflow.version}: ${input.workflow.description}`;
  return {
    id: `intent_${uuidv7()}`,
    version: 1,
    createdAt: input.now,
    userId: input.userId,
    originalRequest: request,
    normalizedObjective: input.workflow.description,
    requirements: input.workflow.steps.map((step) => ({
      id: `req_${step.id}`,
      text: step.acceptance?.description ?? step.title,
      kind: 'requirement' as const,
      provenance: { source: 'structured_input' as const, confidence: 1 },
      mandatory: true,
    })),
    assumptions: [],
    ambiguities: [],
    deliverables: [],
    acceptanceCriteria: [],
    riskClass: 'low',
    verificationRequirement: 'standard',
    supersedes: null,
  };
}

function isPlaceholder(value: unknown): value is { $input: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    typeof (value as Record<string, unknown>).$input === 'string'
  );
}

function isEffectWithinProfile(
  contract: CapabilityContract,
  max: import('./types').SideEffectClass,
): boolean {
  const order = ['pure', 'read_only', 'idempotent_write', 'non_idempotent_write', 'destructive'];
  return order.indexOf(contract.sideEffect) <= order.indexOf(max);
}

function maxRisk(risks: GraphNode['risk'][]): TaskSpec['riskClass'] {
  const order = ['low', 'moderate', 'high', 'critical'];
  return risks.reduce<TaskSpec['riskClass']>(
    (acc, next) => (order.indexOf(next) > order.indexOf(acc) ? next : acc),
    'low',
  );
}

function hasCycle(workflow: DeclarativeWorkflow): boolean {
  const byId = new Map(workflow.steps.map((step) => [step.id, step]));
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): boolean => {
    const current = state.get(id) ?? 0;
    if (current === 1) return true;
    if (current === 2) return false;
    state.set(id, 1);
    const step = byId.get(id);
    for (const dependency of step?.dependsOn ?? []) {
      if (visit(dependency)) return true;
    }
    state.set(id, 2);
    return false;
  };
  return workflow.steps.some((step) => visit(step.id));
}

/** Snapshot workflow identity for the execution record. */
export function workflowSnapshotIdentity(
  artifactDigest: string,
  workflow: DeclarativeWorkflow,
): { id: string; version: string; artifactDigest: string } {
  return { id: workflow.id, version: workflow.version, artifactDigest };
}
