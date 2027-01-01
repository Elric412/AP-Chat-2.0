/**
 * Dynamic capability factory.
 *
 * Capabilities are declarative compositions of existing tools — never generated
 * code. A capability only becomes ACTIVE after static validation and contract
 * tests pass, and an activated version is immutable: changes ship as a new
 * version, and the active pointer can be rolled back.
 */

import { validateGraph, computeGraphHash, computeFingerprints, hashContent } from './graph';
import { effectAtMost, maxEffect } from './policy';
import type {
  CapabilityContractTest,
  CapabilityDefinition,
  CapabilityStatus,
  CapabilityTemplateNode,
  EffectKind,
  EffectSemantics,
  ExecutionGraph,
  GraphNode,
  RiskClass,
  ToolDescriptor,
} from './types';

export interface CapabilityDraft {
  id: string;
  version: string;
  description: string;
  createdBy: string;
  reason: string;
  /** Where the capability was discovered from before it was proposed. */
  discoveredFrom: string[];
  steps: CapabilityTemplateNode[];
  requires: { tools: string[]; capabilities?: string[]; maxEffect: EffectKind };
  effect: EffectSemantics;
  risk: RiskClass;
  verifierIds: string[];
  inputs: string[];
  outputs: string[];
  tests: CapabilityContractTest[];
}

export interface CapabilityValidationContext {
  tools: Map<string, ToolDescriptor>;
  verifierIds: Set<string>;
  /** Existing active or approved capabilities that may be composed. */
  capabilities: Map<string, CapabilityDefinition>;
  limits: { maxSteps: number };
}

const ALLOWED_TRANSITIONS: Record<CapabilityStatus, CapabilityStatus[]> = {
  PROPOSED: ['GENERATED', 'REJECTED'],
  GENERATED: ['VALIDATED', 'REJECTED'],
  VALIDATED: ['CONTRACT_TESTED', 'REJECTED'],
  CONTRACT_TESTED: ['STAGED', 'REJECTED'],
  STAGED: ['APPROVED', 'REJECTED'],
  APPROVED: ['ACTIVE', 'REJECTED'],
  ACTIVE: ['MONITORED', 'QUARANTINED', 'DEPRECATED', 'DISABLED', 'ROLLED_BACK'],
  MONITORED: ['ACTIVE', 'QUARANTINED', 'DEPRECATED', 'DISABLED', 'ROLLED_BACK'],
  REJECTED: [],
  DISABLED: ['STAGED'],
  DEPRECATED: [],
  QUARANTINED: ['STAGED', 'DISABLED'],
  ROLLED_BACK: ['STAGED', 'DISABLED'],
};

export function canTransitionCapability(from: CapabilityStatus, to: CapabilityStatus): boolean {
  if (from === to) return true;
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

export function buildCapability(draft: CapabilityDraft, status: CapabilityStatus = 'GENERATED'): CapabilityDefinition {
  const definition: CapabilityDefinition = {
    id: draft.id,
    version: draft.version,
    description: draft.description,
    provenance: {
      createdBy: draft.createdBy,
      reason: draft.reason,
      discoveredFrom: [...draft.discoveredFrom],
    },
    inputs: { requiredKeys: [...draft.inputs] },
    outputs: { requiredKeys: [...draft.outputs] },
    template: { nodes: draft.steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn], acceptance: [...step.acceptance] })) },
    requires: {
      tools: [...draft.requires.tools],
      capabilities: [...(draft.requires.capabilities ?? [])],
      maxEffect: draft.requires.maxEffect,
    },
    effect: { ...draft.effect },
    risk: draft.risk,
    limits: { timeoutMs: 120_000, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 20_000 },
    retry: draft.effect.safeToRetry,
    verification: { verifierIds: [...draft.verifierIds], mandatory: true },
    tests: draft.tests.map((test) => ({ ...test, input: { ...test.input } })),
    status,
    hash: '',
    createdAt: Date.now(),
    activatedAt: null,
    stats: { activations: 0, successes: 0, failures: 0, lastUsedAt: null },
    quarantineReason: null,
  };
  definition.hash = capabilityHash(definition);
  return definition;
}

/** Identity is (id, version) + content hash. Two different contents cannot share it. */
export function capabilityHash(definition: CapabilityDefinition): string {
  return hashContent({
    id: definition.id,
    version: definition.version,
    description: definition.description,
    inputs: definition.inputs,
    outputs: definition.outputs,
    template: definition.template,
    requires: definition.requires,
    effect: definition.effect,
    risk: definition.risk,
    tests: definition.tests,
    verifier: definition.verification,
  });
}

function capabilityKey(id: string, version: string): string {
  return `${id}@${version}`;
}

/** Materialise a capability template into an execution graph for validation. */
export function capabilityToGraph(
  definition: CapabilityDefinition,
  input: Record<string, unknown>,
  runId = 'capability_validation',
): ExecutionGraph {
  const nodes: GraphNode[] = definition.template.nodes.map((step) => {
    const tool = step.tool;
    const declared = definition.requires.tools.includes(tool ?? '');
    return {
      id: step.id,
      kind: step.kind,
      title: step.title,
      dependencies: [...step.dependsOn],
      tool,
      toolVersion: definition.version,
      input: { ...step.input, ...(step.id === 'input' ? input : {}) },
      acceptance: [...step.acceptance],
      policy: {
        timeoutMs: definition.limits.timeoutMs,
        maxAttempts: 1,
        retryOn: [],
        limits: definition.limits,
        concurrencyKey: null,
      },
      effect: declared
        ? definition.effect
        : {
            kind: 'read_only',
            nativeIdempotencyKey: true,
            canQueryStatus: false,
            canPartiallySucceed: false,
            compensationAvailable: false,
            safeToRetry: 'always',
            timeoutMeaning: 'no_effect',
          },
      risk: definition.risk,
      requiresApproval: definition.risk === 'high' || definition.risk === 'critical',
      verification: { required: definition.verification.mandatory, verifierIds: definition.verification.verifierIds },
    };
  });
  const graph: ExecutionGraph = {
    id: `capgraph_${hashContent({ id: definition.id, version: definition.version, input })}`,
    runId,
    revision: 1,
    createdAt: Date.now(),
    nodes,
    graphHash: computeGraphHash({ nodes }),
    nodeFingerprints: {},
  };
  graph.nodeFingerprints = computeFingerprints(graph, []);
  return graph;
}

export interface CapabilityValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function validateCapability(
  definition: CapabilityDefinition,
  ctx: CapabilityValidationContext,
): CapabilityValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!definition.id.trim()) errors.push('capability id is required');
  if (!definition.version.trim()) errors.push('capability version is required');
  if (definition.template.nodes.length === 0) errors.push('capability has no steps');
  if (definition.template.nodes.length > ctx.limits.maxSteps) {
    errors.push(`capability has more than ${ctx.limits.maxSteps} steps`);
  }
  if (definition.tests.length === 0) errors.push('capability has no contract tests');
  if (definition.inputs.requiredKeys.length === 0) errors.push('capability declares no inputs');
  if (definition.outputs.requiredKeys.length === 0) errors.push('capability declares no outputs');
  if (capabilityHash(definition) !== definition.hash) {
    errors.push('capability content does not match its immutable hash');
  }

  const stepIds = new Set<string>();
  for (const step of definition.template.nodes) {
    if (stepIds.has(step.id)) errors.push(`duplicate step id ${step.id}`);
    stepIds.add(step.id);
    if (!step.title.trim()) errors.push(`step ${step.id} has no title`);
    for (const dependency of step.dependsOn) {
      if (!stepIds.has(dependency) && !definition.template.nodes.some((candidate) => candidate.id === dependency)) {
        errors.push(`step ${step.id} depends on unknown step ${dependency}`);
      }
    }
    if (step.tool && !ctx.tools.has(step.tool)) errors.push(`step ${step.id} uses unknown tool ${step.tool}`);
    if (step.tool) {
      const tool = ctx.tools.get(step.tool);
      if (tool && !effectAtMost(tool.effect.kind, definition.requires.maxEffect)) {
        errors.push(`step ${step.id} effect ${tool.effect.kind} exceeds the capability maximum`);
      }
      if (tool && !definition.requires.tools.includes(step.tool)) {
        errors.push(`step ${step.id} tool ${step.tool} is missing from requires.tools`);
      }
    }
  }
  for (const toolId of definition.requires.tools) {
    if (!ctx.tools.has(toolId)) errors.push(`capability requires unknown tool ${toolId}`);
  }
  for (const capabilityId of definition.requires.capabilities) {
    if (!ctx.capabilities.has(capabilityId)) {
      errors.push(`capability requires unknown capability ${capabilityId}`);
    }
  }
  const declaredMax = maxEffect(definition.requires.tools
    .map((toolId) => ctx.tools.get(toolId)?.effect.kind)
    .filter((effect): effect is EffectKind => Boolean(effect)));
  if (!effectAtMost(declaredMax, definition.requires.maxEffect)) {
    errors.push(`capability effect maximum ${definition.requires.maxEffect} does not cover its tools`);
  }
  for (const verifierId of definition.verification.verifierIds) {
    if (!ctx.verifierIds.has(verifierId)) errors.push(`capability names unknown verifier ${verifierId}`);
  }
  if (definition.verification.mandatory && definition.verification.verifierIds.length === 0) {
    errors.push('mandatory verification is enabled without verifiers');
  }
  if (definition.risk === 'critical' && definition.effect.kind !== 'read_only') {
    warnings.push('critical-risk capability will require exact-action approval at dispatch');
  }
  for (const test of definition.tests) {
    if (!test.name.trim()) errors.push('contract test without a name');
    if (!['succeeds', 'rejected'].includes(test.expect)) errors.push(`contract test ${test.name} has an invalid expectation`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Contract tests run the template through the same static validation the kernel
 * uses. They prove the composition is executable (or rejectable) without
 * performing any external action.
 */
export function runCapabilityContractTests(
  definition: CapabilityDefinition,
  ctx: CapabilityValidationContext,
): { ok: boolean; results: Array<{ name: string; expected: string; observed: string; passed: boolean }> } {
  const results = definition.tests.map((test) => {
    const graph = capabilityToGraph(definition, test.input);
    // Acceptance criteria are the capability's own contract names; the test
    // only asks whether the composition is valid, so synthesise matching ones.
    const criteria = definition.template.nodes.flatMap((step) =>
      step.acceptance.map((criterionId) => ({
        id: criterionId,
        requirementId: 'capability',
        description: criterionId,
        criterionClass: 'deterministic' as const,
        mandatory: true,
        check: { type: 'evidence_recorded' as const, source: 'execution_result' as const },
      })),
    );
    const validation = validateGraph(graph, {
      tools: new Map(
        [...ctx.tools.entries()].map(([id, tool]) => [
          id,
          {
            effect: tool.effect.kind,
            resources: tool.resources,
            alwaysRequiresApproval: tool.alwaysRequiresApproval,
            risk: tool.risk,
            limits: tool.limits,
          },
        ]),
      ),
      criteria,
      permissions: {
        maxEffect: definition.requires.maxEffect,
        tools: definition.requires.tools,
        resources: ['.'],
        allowDelegation: false,
        maxChildAgents: 0,
      },
      budget: {
        maxToolCalls: definition.template.nodes.length + 4,
        maxRetries: 2,
        maxWallClockMs: 300_000,
        maxArtifactBytes: definition.limits.maxArtifactBytes,
        maxNodes: ctx.limits.maxSteps,
      },
      knownCapabilities: new Set([...ctx.capabilities.keys()]),
      maxNodes: ctx.limits.maxSteps,
    });
    const observed = validation.ok ? 'succeeds' : 'rejected';
    return { name: test.name, expected: test.expect, observed, passed: observed === test.expect };
  });
  return { ok: results.every((result) => result.passed), results };
}

// ─── Registry ──────────────────────────────────────────────────────────

export interface DiscoveryResult {
  kind: 'capability' | 'tool' | 'workflow';
  id: string;
  version?: string;
  description: string;
  reason: string;
}

/**
 * Registry of capability definitions with an explicit lifecycle. Definitions
 * are frozen once stored; the only mutable state is an activation pointer and
 * usage statistics.
 */
export class CapabilityRegistry {
  private readonly definitions = new Map<string, CapabilityDefinition>();
  private readonly active = new Map<string, string>();
  private readonly usage = new Map<string, CapabilityDefinition['stats']>();

  public list(): CapabilityDefinition[] {
    return [...this.definitions.values()].map((definition) => this.view(definition));
  }

  public get(id: string, version?: string): CapabilityDefinition | null {
    if (version) return this.definitions.get(capabilityKey(id, version)) ?? null;
    const activeVersion = this.active.get(id);
    if (activeVersion) return this.definitions.get(capabilityKey(id, activeVersion)) ?? null;
    const latest = [...this.definitions.values()]
      .filter((definition) => definition.id === id)
      .sort((a, b) => a.createdAt - b.createdAt)
      .pop();
    return latest ?? null;
  }

  public activeVersion(id: string): CapabilityDefinition | null {
    const version = this.active.get(id);
    return version ? this.definitions.get(capabilityKey(id, version)) ?? null : null;
  }

  public register(definition: CapabilityDefinition): CapabilityDefinition {
    const key = capabilityKey(definition.id, definition.version);
    if (this.definitions.has(key)) {
      throw new Error(`capability ${key} already exists; versions are immutable`);
    }
    const frozen = deepFreeze({ ...definition, stats: { ...definition.stats } });
    this.definitions.set(key, frozen);
    return this.view(frozen);
  }

  public transition(id: string, version: string, to: CapabilityStatus): CapabilityDefinition {
    const key = capabilityKey(id, version);
    const definition = this.definitions.get(key);
    if (!definition) throw new Error(`capability ${key} does not exist`);
    if (!canTransitionCapability(definition.status, to)) {
      throw new Error(`capability ${key} cannot move ${definition.status} -> ${to}`);
    }
    if (to === 'ACTIVE') {
      const existing = this.active.get(id);
      if (existing && existing !== version) {
        const previous = this.definitions.get(capabilityKey(id, existing));
        if (previous) this.definitions.set(capabilityKey(id, existing), { ...previous, status: 'DEPRECATED' });
      }
      this.active.set(id, version);
    }
    const next: CapabilityDefinition = {
      ...definition,
      status: to,
      activatedAt: to === 'ACTIVE' ? Date.now() : definition.activatedAt,
      quarantineReason: to === 'QUARANTINED' ? 'quarantined by operator' : definition.quarantineReason,
    };
    this.definitions.set(key, deepFreeze(next));
    return this.view(next);
  }

  public quarantine(id: string, reason: string): CapabilityDefinition {
    const active = this.activeVersion(id);
    if (!active) throw new Error(`capability ${id} has no active version`);
    this.transition(id, active.version, 'QUARANTINED');
    const key = capabilityKey(id, active.version);
    const next = { ...this.definitions.get(key)!, quarantineReason: reason };
    this.definitions.set(key, deepFreeze(next));
    this.active.delete(id);
    return this.view(next);
  }

  /** Roll back to an earlier approved/active version; latest is deprecated. */
  public rollback(id: string, toVersion: string): CapabilityDefinition {
    const target = this.definitions.get(capabilityKey(id, toVersion));
    if (!target) throw new Error(`capability ${id}@${toVersion} does not exist`);
    if (!['APPROVED', 'ACTIVE', 'MONITORED', 'DISABLED', 'DEPRECATED', 'ROLLED_BACK'].includes(target.status)) {
      throw new Error(`capability ${id}@${toVersion} is not rolled back to from ${target.status}`);
    }
    const current = this.active.get(id);
    if (current) {
      const currentDefinition = this.definitions.get(capabilityKey(id, current));
      if (currentDefinition) {
        this.definitions.set(capabilityKey(id, current), { ...currentDefinition, status: 'ROLLED_BACK' });
      }
    }
    this.active.set(id, toVersion);
    const next: CapabilityDefinition = { ...target, status: 'ACTIVE', activatedAt: Date.now() };
    this.definitions.set(capabilityKey(id, toVersion), deepFreeze(next));
    return this.view(next);
  }

  public recordUse(id: string, version: string, success: boolean): void {
    const key = capabilityKey(id, version);
    const definition = this.definitions.get(key);
    if (!definition) return;
    const stats = {
      ...definition.stats,
      activations: definition.stats.activations + 1,
      successes: definition.stats.successes + (success ? 1 : 0),
      failures: definition.stats.failures + (success ? 0 : 1),
      lastUsedAt: Date.now(),
    };
    const next = { ...definition, stats };
    this.definitions.set(key, deepFreeze(next));
  }

  /**
   * Discover before creating. Search is over capabilities, tools and existing
   * workflow templates; only a genuine gap may produce a proposal.
   */
  public discover(query: string, tools: readonly ToolDescriptor[]): DiscoveryResult[] {
    const needle = query.toLowerCase();
    const words = new Set(needle.split(/[^a-z0-9_]+/).filter((word) => word.length > 3));
    const matches: DiscoveryResult[] = [];
    for (const definition of this.definitions.values()) {
      if (definition.status !== 'ACTIVE' && definition.status !== 'MONITORED' && definition.status !== 'APPROVED') continue;
      const haystack = `${definition.id} ${definition.description} ${definition.template.nodes.map((node) => node.title).join(' ')}`.toLowerCase();
      if (haystack.includes(needle) || [...words].some((word) => haystack.includes(word))) {
        matches.push({
          kind: 'capability',
          id: definition.id,
          version: definition.version,
          description: definition.description,
          reason: `capability ${definition.id}@${definition.version} is ${definition.status} and matches the request`,
        });
      }
    }
    for (const tool of tools) {
      const haystack = `${tool.id} ${tool.description}`.toLowerCase();
      if (haystack.includes(needle) || [...words].some((word) => haystack.includes(word))) {
        matches.push({
          kind: 'tool',
          id: tool.id,
          version: tool.version,
          description: tool.description,
          reason: `tool ${tool.id} can be composed directly`,
        });
      }
    }
    for (const definition of this.definitions.values()) {
      const haystack = definition.template.nodes.map((node) => `${node.tool ?? ''} ${node.title}`).join(' ').toLowerCase();
      if (definition.status === 'CONTRACT_TESTED' && [...words].some((word) => haystack.includes(word))) {
        matches.push({
          kind: 'workflow',
          id: definition.id,
          version: definition.version,
          description: definition.description,
          reason: 'a contract-tested workflow matches; stage it instead of creating a new capability',
        });
      }
    }
    return matches;
  }

  public view(definition: CapabilityDefinition): CapabilityDefinition {
    const stats = this.usage.get(capabilityKey(definition.id, definition.version)) ?? definition.stats;
    return structuredClone({ ...definition, stats });
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
