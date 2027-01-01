/**
 * Autonomous task compiler.
 *
 * A structured pipeline, not one prompt: normalise, extract, associate
 * provenance, analyse ambiguity, define deliverables and acceptance criteria,
 * discover capabilities, check feasibility, assess risk, synthesise the graph,
 * validate it statically, then hand a TaskSpec + graph to the durable kernel.
 *
 * The deterministic path compiles explicit structured deliverables. When a
 * request names artifacts but supplies no content, the compiler says so as an
 * ambiguity rather than inventing work — a model-backed synthesiser can then
 * fill that gap, and its output passes through this same validation.
 */

import { uuidv7 } from '../lib/uuid';
import { CapabilityRegistry } from './capabilities';
import {
  computeFingerprints,
  computeGraphHash,
  diffGraphs,
  validateGraph,
  type ValidationContext,
} from './graph';
import { maxEffect, riskAtLeast } from './policy';
import { analyzeIntent } from './intent-analysis';
import { deriveVerificationPlan, type VerificationPlan } from './verification-plan';
import type {
  AcceptanceCheck,
  AcceptanceCriterion,
  Ambiguity,
  Assumption,
  Budget,
  CapabilityId,
  CompletionVerdict,
  Deliverable,
  ExecutionGraph,
  ExecutionRequestInput,
  GraphNode,
  IntentContract,
  PermissionEnvelope,
  PlanRevision,
  Requirement,
  RiskClass,
  TaskSpec,
  ToolDescriptor,
  VerificationRequirement,
} from './types';

const FILE_RE = /(?:^|[\s"'`(])((?:[\w.-]+\/)*[\w.-]+\.(?:json|md|txt|csv|ts|tsx|js|jsx|py|html|yml|yaml))/g;
const HARD_RE = /\b(must|must not|only|never|exactly|without|do not|don't|shall)\b/i;
const SOFT_RE = /\b(prefer|ideally|if possible|nice to have|would like)\b/i;
const REQUIREMENT_RE = /\b(include|includes|contain|contains|provide|write|create|add|ensure|report|list|generate|produce)\b/i;
const VAGUE_RE = /\b(something|some stuff|whatever|as needed|appropriate|etc\.?)\b/i;
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/;

export interface CompileInput {
  userId: string;
  request: ExecutionRequestInput;
  tools: readonly ToolDescriptor[];
  capabilities?: CapabilityRegistry;
  permissions?: Partial<PermissionEnvelope>;
  budget?: Partial<Budget>;
  verifierIds?: readonly string[];
  now?: number;
}

export interface CompileResult {
  status: 'compiled' | 'needs_clarification' | 'infeasible';
  intent: IntentContract;
  spec: TaskSpec | null;
  graph: ExecutionGraph | null;
  revision: PlanRevision | null;
  problems: string[];
  warnings: string[];
  discovered: Array<{ id: string; kind: string; reason: string }>;
  /** What would establish the contract, derived from the contract alone. */
  verificationPlan: VerificationPlan;
  /** Present only when a model proposed artifact content that was recompiled. */
  synthesis?: {
    source: 'model';
    deliverables: number;
    paths: string[];
    omitted: string[];
    elapsedMs: number;
  };
}

interface DerivedCriterion {
  criterion: AcceptanceCriterion;
  verifierIds: string[];
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'node';
}

function normalizeObjective(request: string): string {
  return request.replace(/\s+/g, ' ').trim();
}

function sentencesOf(request: string): string[] {
  return request
    .split(SENTENCE_SPLIT)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function extractPaths(request: string): string[] {
  const paths: string[] = [];
  for (const match of request.matchAll(FILE_RE)) {
    const path = match[1].replace(/^\.\//, '');
    if (!path.includes('..')) paths.push(path);
  }
  return unique(paths);
}

/**
 * Artifact paths the request names but no structured deliverable supplies yet.
 * This is the bounded surface a model synthesiser may propose content for.
 */
export function missingDeliverablePaths(request: ExecutionRequestInput): string[] {
  const structured = request.deliverables ?? [];
  return extractPaths(normalizeObjective(request.request)).filter(
    (path) => !structured.some((item) => item.path === path || item.path.endsWith(`/${path}`)),
  );
}

function requirementKind(sentence: string): Requirement['kind'] {
  if (HARD_RE.test(sentence)) return 'constraint_hard';
  if (SOFT_RE.test(sentence)) return 'constraint_soft';
  return 'requirement';
}

function buildRequirements(input: ExecutionRequestInput, normalized: string): Requirement[] {
  const requirements: Requirement[] = [];
  sentencesOf(normalized).forEach((sentence, index) => {
    if (!REQUIREMENT_RE.test(sentence) && !HARD_RE.test(sentence) && !SOFT_RE.test(sentence)) return;
    const kind = requirementKind(sentence);
    requirements.push({
      id: `req_${index + 1}`,
      text: sentence.slice(0, 500),
      kind,
      provenance: {
        source: 'user_explicit',
        quote: sentence.slice(0, 240),
        confidence: 1,
      },
      // Only explicit requirement/constraint sentences gate completion.
      mandatory: kind === 'requirement' || kind === 'constraint_hard',
    });
  });
  for (const [index, constraint] of (input.constraints ?? []).entries()) {
    const kind = constraint.kind ?? 'constraint_hard';
    requirements.push({
      id: `req_constraint_${index + 1}`,
      text: constraint.text.slice(0, 500),
      kind,
      provenance: { source: 'structured_input', confidence: 1 },
      mandatory: kind === 'constraint_hard' || kind === 'requirement',
    });
  }
  if (requirements.length === 0) {
    requirements.push({
      id: 'req_1',
      text: normalized.slice(0, 500),
      kind: 'requirement',
      provenance: { source: 'user_explicit', quote: normalized.slice(0, 240), confidence: 1 },
      mandatory: true,
    });
  }
  return requirements;
}

function deliverableKind(path: string): Deliverable['kind'] {
  if (path.endsWith('.json') || path.endsWith('.csv')) return 'dataset';
  if (path.endsWith('.md') || path.endsWith('.txt')) return 'report';
  if (/\.(ts|tsx|js|jsx|py|html)$/.test(path)) return 'code';
  return 'file';
}

function defaultPermissions(paths: string[], tools: string[], effects: string[]): PermissionEnvelope {
  const resources = unique(
    paths.map((path) => {
      const index = path.lastIndexOf('/');
      return index === -1 ? '.' : path.slice(0, index);
    }),
  );
  return {
    maxEffect: maxEffect(effects as never),
    tools: unique(tools),
    resources: resources.length > 0 ? resources : ['.'],
    allowDelegation: false,
    maxChildAgents: 0,
  };
}

function defaultBudget(): Budget {
  return {
    maxToolCalls: 32,
    maxRetries: 4,
    maxWallClockMs: 5 * 60_000,
    maxArtifactBytes: 8 * 1024 * 1024,
    maxNodes: 24,
  };
}

function parseContains(criterion: string | undefined): string[] {
  if (!criterion) return [];
  const match = /contains?\s*:\s*(.+)$/i.exec(criterion);
  if (!match) return [];
  return match[1]
    .split(/,|;|\band\b/)
    .map((part) => part.trim().replace(/^["']|["']$/g, ''))
    .filter((part) => part.length > 0)
    .slice(0, 8);
}

function parseJsonKeys(criterion: string | undefined, content: string): string[] {
  const declared = criterion ? /json[_\s-]?keys?\s*:\s*(.+)$/i.exec(criterion) : null;
  if (declared) {
    return declared[1]
      .split(/,|;|\band\b/)
      .map((part) => part.trim())
      .filter(Boolean)
      .slice(0, 12);
  }
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.keys(parsed as Record<string, unknown>).slice(0, 12);
    }
  } catch {
    // A malformed JSON deliverable is caught by the json_shape verifier.
  }
  return [];
}

function verifierForCheck(check: AcceptanceCheck): string {
  switch (check.type) {
    case 'file_exists':
    case 'artifact_exists':
      return 'artifact.file_exists';
    case 'file_contains':
      return 'artifact.file_contains';
    case 'json_shape':
      return 'artifact.json_shape';
    case 'file_sha256':
      return 'artifact.sha256';
    case 'external_operation':
      return 'external.operation_receipt';
    case 'evidence_recorded':
      return 'execution.result_ok';
  }
}

function criteriaForDeliverable(
  deliverable: { path: string; content: string; criterion?: string },
  requirementId: string,
  index: number,
): DerivedCriterion[] {
  const derived: DerivedCriterion[] = [];
  const fileCriterion: AcceptanceCriterion = {
    id: `crit_file_${index + 1}`,
    requirementId,
    description: `${deliverable.path} exists with committed artifact metadata`,
    criterionClass: 'deterministic',
    mandatory: true,
    check: { type: 'file_exists', path: deliverable.path },
  };
  derived.push({ criterion: fileCriterion, verifierIds: ['artifact.file_exists'] });

  const executionCriterion: AcceptanceCriterion = {
    id: `crit_exec_${index + 1}`,
    requirementId,
    description: `the activity that produced ${deliverable.path} reported success`,
    criterionClass: 'deterministic',
    mandatory: true,
    check: { type: 'evidence_recorded', source: 'execution_result' },
  };
  derived.push({ criterion: executionCriterion, verifierIds: ['execution.result_ok'] });

  if (deliverable.path.endsWith('.json')) {
    const keys = parseJsonKeys(deliverable.criterion, deliverable.content);
    if (keys.length > 0) {
      derived.push({
        criterion: {
          id: `crit_json_${index + 1}`,
          requirementId,
          description: `${deliverable.path} is a JSON object with keys ${keys.join(', ')}`,
          criterionClass: 'deterministic',
          mandatory: true,
          check: { type: 'json_shape', path: deliverable.path, requiredKeys: keys },
        },
        verifierIds: ['artifact.json_shape'],
      });
    }
  }

  for (const [position, text] of parseContains(deliverable.criterion).entries()) {
    derived.push({
      criterion: {
        id: `crit_text_${index + 1}_${position + 1}`,
        requirementId,
        description: `${deliverable.path} contains ${JSON.stringify(text)}`,
        criterionClass: 'deterministic',
        mandatory: true,
        check: { type: 'file_contains', path: deliverable.path, text },
      },
      verifierIds: ['artifact.file_contains'],
    });
  }
  return derived;
}

interface PlannedDeliverable {
  deliverable: Deliverable;
  node: GraphNode;
  criteria: DerivedCriterion[];
}

export function compileTask(input: CompileInput): CompileResult {
  const now = input.now ?? Date.now();
  const original = input.request.request;
  const normalized = normalizeObjective(original);
  const problems: string[] = [];
  const warnings: string[] = [];
  const requirements = buildRequirements(input.request, normalized);
  const mentionedPaths = extractPaths(normalized);
  const structured = input.request.deliverables ?? [];
  const structuredPaths = new Set(structured.map((deliverable) => deliverable.path));
  const ambiguities: Ambiguity[] = [];
  const assumptions: Assumption[] = [];
  const discovered: CompileResult['discovered'] = [];

  // A contradiction or an unbounded destructive scope is an ambiguity the
  // request itself created, so no plan is built until the user answers it.
  const analysis = analyzeIntent(requirements);
  ambiguities.push(...analysis.ambiguities);

  if (normalized.length < 8) {
    ambiguities.push({
      id: 'ambiguity_request',
      question: 'What exactly should be produced?',
      impact: 'deliverable',
      resolved: false,
    });
  }

  for (const mentionedPath of mentionedPaths) {
    // "alpha.json" in prose refers to "reports/alpha.json" when that is the
    // supplied deliverable; compare on the path as a suffix, not exact text.
    const satisfied = [...structuredPaths].some(
      (candidate) => candidate === mentionedPath || candidate.endsWith(`/${mentionedPath}`),
    );
    if (!satisfied) {
      ambiguities.push({
        id: `ambiguity_content_${slug(mentionedPath)}`,
        question: `What content should ${mentionedPath} contain? No content was supplied, so it cannot be written deterministically.`,
        impact: 'deliverable',
        resolved: false,
      });
    }
  }
  if (structured.length === 0) {
    ambiguities.push({
      id: 'ambiguity_deliverables',
      question: 'Which concrete deliverables should this task produce?',
      impact: 'deliverable',
      resolved: false,
    });
  }
  if (VAGUE_RE.test(normalized) && structured.length === 0) {
    ambiguities.push({
      id: 'ambiguity_vague',
      question: 'The request uses open-ended wording; specify the artifacts that make it complete.',
      impact: 'deliverable',
      resolved: false,
    });
  }

  assumptions.push({
    id: 'assumption_workspace',
    text: 'All file deliverables are written inside the run workspace; no path outside it is touched.',
    provenance: { source: 'repo_context', confidence: 1 },
  });
  if (!input.request.approvalsRequired) {
    assumptions.push({
      id: 'assumption_approval',
      text: 'Low-risk idempotent writes do not require per-action approval; high-impact effects always do.',
      provenance: { source: 'repo_context', confidence: 1 },
    });
  }

  // ── Deliverables and acceptance criteria ─────────────────────────────
  const deliverables: Deliverable[] = structured.map((item, index) => ({
    id: `deliverable_${index + 1}`,
    kind: deliverableKind(item.path),
    description: `${item.path} written with the supplied content`,
    path: item.path,
  }));

  const toolsById = new Map(input.tools.map((tool) => [tool.id, tool]));
  const planned: PlannedDeliverable[] = [];
  const criteria: AcceptanceCriterion[] = [];
  const requirementForDeliverable = requirements[0]?.id ?? 'req_1';

  structured.forEach((item, index) => {
    const derived = criteriaForDeliverable(item, requirementForDeliverable, index);
    criteria.push(...derived.map((entry) => entry.criterion));
    const sources = [...item.content.matchAll(/\{\{\s*source:([^}]+?)\s*\}\}/g)]
      .map((match) => match[1].trim())
      .filter((path) => path.length > 0);
    const isRender = sources.length > 0;
    const toolId = isRender ? 'text.render' : 'fs.write';
    const tool = toolsById.get(toolId);
    if (!tool) {
      problems.push(`required tool ${toolId} is not registered`);
      return;
    }
    const nodeId = `node_${slug(item.path)}_${index + 1}`;
    const node: GraphNode = {
      id: nodeId,
      kind: isRender ? 'render' : 'tool',
      title: isRender ? `Render ${item.path}` : `Write ${item.path}`,
      dependencies: [],
      tool: toolId,
      toolVersion: tool.version,
      input: isRender
        ? { path: item.path, template: item.content, sources }
        : { path: item.path, content: item.content, mime: item.mime ?? (item.path.endsWith('.json') ? 'application/json' : 'text/plain') },
      acceptance: derived.map((entry) => entry.criterion.id),
      policy: {
        timeoutMs: Math.min(tool.limits.timeoutMs, 30_000),
        maxAttempts: tool.effect.kind === 'read_only' || tool.effect.kind === 'idempotent_write' ? 2 : 1,
        retryOn: ['transient', 'timeout'],
        limits: tool.limits,
        concurrencyKey: `resource:${item.path}`,
      },
      effect: tool.effect,
      risk: input.request.riskClass ?? tool.risk,
      requiresApproval:
        input.request.approvalsRequired === true ||
        tool.alwaysRequiresApproval ||
        riskAtLeast(input.request.riskClass ?? tool.risk, 'high') ||
        tool.effect.kind === 'non_idempotent_write',
      verification: {
        required: true,
        verifierIds: unique(derived.flatMap((entry) => entry.verifierIds)),
      },
    };
    planned.push({ deliverable: deliverables[index], node, criteria: derived });
  });

  // Rendering depends on the writers of every source file it reads.
  for (const entry of planned) {
    if (entry.node.kind !== 'render') continue;
    const sources = entry.node.input.sources as string[];
    const dependencies: string[] = [];
    for (const source of sources) {
      const producer = planned.find((candidate) => candidate.node.input.path === source);
      if (!producer) {
        problems.push(`render ${String(entry.node.input.path)} references ${source}, which no deliverable produces`);
        continue;
      }
      dependencies.push(producer.node.id);
    }
    entry.node.dependencies = unique(dependencies);
  }

  const nodes = planned.map((entry) => entry.node);
  const verificationNode: GraphNode | null =
    nodes.length > 0
      ? {
          id: 'node_verify_all',
          kind: 'verification',
          title: 'Verify every acceptance criterion',
          dependencies: nodes.map((node) => node.id),
          input: { criteria: criteria.map((criterion) => criterion.id) },
          acceptance: criteria.map((criterion) => criterion.id),
          policy: {
            timeoutMs: 30_000,
            maxAttempts: 1,
            retryOn: [],
            limits: { timeoutMs: 30_000, maxArtifactBytes: 1024, maxOutputChars: 4000 },
            concurrencyKey: null,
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
          risk: 'low',
          requiresApproval: false,
          verification: {
            required: true,
            verifierIds: unique(planned.flatMap((entry) => entry.node.verification.verifierIds)),
          },
        }
      : null;
  if (verificationNode) nodes.push(verificationNode);

  const usedToolIds = unique(nodes.map((node) => node.tool).filter((toolId): toolId is string => Boolean(toolId)));
  const usedEffects = unique(
    nodes.map((node) => node.effect.kind),
  );
  const derivedPermissions = defaultPermissions(deliverables.map((deliverable) => deliverable.path ?? ''), usedToolIds, usedEffects);
  const permissions: PermissionEnvelope = {
    maxEffect: input.permissions?.maxEffect ?? derivedPermissions.maxEffect,
    tools: input.permissions?.tools ?? derivedPermissions.tools,
    resources: input.permissions?.resources ?? derivedPermissions.resources,
    allowDelegation: input.permissions?.allowDelegation ?? false,
    maxChildAgents: input.permissions?.maxChildAgents ?? 0,
  };
  const budget: Budget = { ...defaultBudget(), ...(input.budget ?? {}) };

  // ── Capability discovery ─────────────────────────────────────────────
  if (input.capabilities) {
    for (const match of input.capabilities.discover(normalized, input.tools)) {
      discovered.push({ id: match.id, kind: match.kind, reason: match.reason });
    }
  }

  // ── Risk ─────────────────────────────────────────────────────────────
  const riskFromNodes = nodes.reduce<RiskClass>(
    (acc, node) => (riskAtLeast(node.risk, acc) ? node.risk : acc),
    'low',
  );
  const riskClass: RiskClass = input.request.riskClass ?? riskFromNodes;
  const verificationRequirement: VerificationRequirement =
    riskAtLeast(riskClass, 'high') ? 'independent' : 'standard';

  const unresolvedDeliverableAmbiguity = ambiguities.some(
    (ambiguity) => !ambiguity.resolved && (ambiguity.impact === 'deliverable' || ambiguity.impact === 'both'),
  );

  const intent: IntentContract = {
    id: `intent_${uuidv7()}`,
    version: 1,
    createdAt: now,
    userId: input.userId,
    originalRequest: original,
    normalizedObjective: normalized,
    requirements,
    assumptions,
    ambiguities,
    deliverables,
    acceptanceCriteria: criteria,
    riskClass,
    verificationRequirement,
  };

  const verificationPlan = deriveVerificationPlan(intent);

  const spec: TaskSpec | null =
    unresolvedDeliverableAmbiguity || analysis.blocksCompilation || nodes.length === 0
      ? null
      : {
          id: `spec_${uuidv7()}`,
          intentId: intent.id,
          originalRequest: original,
          requiredCapabilities: [],
          permissions,
          budget,
          riskClass,
          verificationStrategy: verificationRequirement === 'independent' ? 'independent_review' : 'deterministic_first',
          completionPolicy: {
            minimumEvidence: verificationRequirement === 'independent' ? 'independent' : 'deterministic',
            allowPartial: true,
          },
          createdAt: now,
        };

  if (problems.length > 0) {
    return { status: 'infeasible', intent, spec: null, graph: null, revision: null, problems, warnings, discovered, verificationPlan };
  }
  if (unresolvedDeliverableAmbiguity || analysis.blocksCompilation || !spec) {
    return {
      status: 'needs_clarification',
      intent,
      spec,
      graph: null,
      revision: null,
      problems: ambiguities.filter((ambiguity) => !ambiguity.resolved).map((ambiguity) => ambiguity.question),
      warnings,
      discovered,
      verificationPlan,
    };
  }

  const graphId = `graph_${uuidv7()}`;
  const graph: ExecutionGraph = {
    id: graphId,
    runId: `run_${uuidv7()}`,
    revision: 1,
    createdAt: now,
    nodes,
    graphHash: computeGraphHash({ nodes }),
    nodeFingerprints: {},
  };
  graph.nodeFingerprints = computeFingerprints(graph, criteria);

  const validation = validateGraph(graph, validationContext(input.tools, criteria, permissions, budget, input.verifierIds));
  if (!validation.ok) {
    return {
      status: 'infeasible',
      intent,
      spec,
      graph,
      revision: null,
      problems: validation.errors,
      warnings: [...warnings, ...validation.warnings],
      discovered,
      verificationPlan,
    };
  }
  warnings.push(...validation.warnings);

  const revision: PlanRevision = {
    id: `rev_${uuidv7()}`,
    runId: graph.runId,
    revision: 1,
    previousRevision: null,
    reason: 'initial compilation',
    changedNodes: nodes.map((node) => ({ nodeId: node.id, change: 'added' as const })),
    preservedNodes: [],
    invalidatedNodes: [],
    addedNodes: nodes.map((node) => node.id),
    removedNodes: [],
    dependencyChanges: [],
    assumptions,
    approvalRequired: nodes.some((node) => node.requiresApproval),
    createdAt: now,
    graphHash: graph.graphHash,
  };

  return {
    status: 'compiled',
    intent,
    spec,
    graph,
    revision,
    problems: [],
    warnings,
    discovered,
    verificationPlan,
  };
}

export function validationContext(
  tools: readonly ToolDescriptor[],
  criteria: readonly AcceptanceCriterion[],
  permissions: PermissionEnvelope,
  budget: Budget,
  verifierIds: readonly string[] = [],
): ValidationContext {
  return {
    tools: new Map(
      tools
        .filter((tool) => verifierIds.length === 0 || tool.id !== '__never__')
        .map((tool) => [
          tool.id,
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
    permissions,
    budget,
  };
}

// ─── Adaptive recompilation ────────────────────────────────────────────

export interface RecompileInput {
  previousGraph: ExecutionGraph;
  previousRevision: PlanRevision;
  intent: IntentContract;
  spec: TaskSpec;
  /** Node whose definition must change, and the new node definition. */
  patch: { nodeId: string; reason: string; node?: Partial<GraphNode>; remove?: boolean };
  tools: readonly ToolDescriptor[];
  now?: number;
}

export interface RecompileResult {
  status: 'revised' | 'rejected';
  graph: ExecutionGraph | null;
  revision: PlanRevision | null;
  preserved: string[];
  invalidated: string[];
  problems: string[];
}

/**
 * Recompile the smallest affected region. Completed results survive only when
 * a node's fingerprint is unchanged; a mandatory deliverable can never be
 * silently removed to make a run pass.
 */
export function recompileTask(input: RecompileInput): RecompileResult {
  const now = input.now ?? Date.now();
  const previous = input.previousGraph;
  const target = previous.nodes.find((node) => node.id === input.patch.nodeId);
  if (!target) {
    return { status: 'rejected', graph: null, revision: null, preserved: [], invalidated: [], problems: [`unknown node ${input.patch.nodeId}`] };
  }
  const targetCriteria = input.intent.acceptanceCriteria.filter((criterion) =>
    target.acceptance.includes(criterion.id),
  );
  if (input.patch.remove && targetCriteria.some((criterion) => criterion.mandatory)) {
    return {
      status: 'rejected',
      graph: null,
      revision: null,
      preserved: [],
      invalidated: [],
      problems: [`cannot remove ${target.id}: it satisfies mandatory acceptance criteria`],
    };
  }

  let nodes: GraphNode[];
  if (input.patch.remove) {
    nodes = previous.nodes.filter((node) => node.id !== target.id);
    nodes = nodes.map((node) => ({
      ...node,
      dependencies: node.dependencies.filter((dependency) => dependency !== target.id),
    }));
  } else {
    nodes = previous.nodes.map((node) =>
      node.id === target.id
        ? {
            ...node,
            ...input.patch.node,
            id: node.id,
            dependencies: input.patch.node?.dependencies ?? node.dependencies,
            input: { ...node.input, ...(input.patch.node?.input ?? {}) },
            policy: { ...node.policy, ...(input.patch.node?.policy ?? {}) },
          }
        : node,
    );
  }

  const nextGraph: ExecutionGraph = {
    ...previous,
    revision: previous.revision + 1,
    createdAt: now,
    nodes,
    graphHash: computeGraphHash({ nodes, compensations: previous.compensations }),
    nodeFingerprints: {},
  };
  nextGraph.nodeFingerprints = computeFingerprints(nextGraph, input.intent.acceptanceCriteria);

  const validation = validateGraph(
    nextGraph,
    validationContext(input.tools, input.intent.acceptanceCriteria, input.spec.permissions, input.spec.budget),
  );
  if (!validation.ok) {
    return { status: 'rejected', graph: null, revision: null, preserved: [], invalidated: [], problems: validation.errors };
  }

  const diff = diffGraphs(previous, nextGraph);
  const revision: PlanRevision = {
    id: `rev_${uuidv7()}`,
    runId: previous.runId,
    revision: nextGraph.revision,
    previousRevision: input.previousRevision.id,
    reason: input.patch.reason,
    changedNodes: diff.changes,
    preservedNodes: diff.preserved,
    invalidatedNodes: diff.invalidated,
    addedNodes: diff.added,
    removedNodes: diff.removed,
    dependencyChanges: diff.dependencyChanges,
    assumptions: input.intent.assumptions,
    approvalRequired: nodes.some((node) => node.requiresApproval),
    createdAt: now,
    graphHash: nextGraph.graphHash,
  };
  return {
    status: 'revised',
    graph: nextGraph,
    revision,
    preserved: diff.preserved,
    invalidated: diff.invalidated,
    problems: [],
  };
}

/** The set of criteria the compiler considers mandatory for completion. */
export function mandatoryCriteria(intent: IntentContract): AcceptanceCriterion[] {
  return intent.acceptanceCriteria.filter((criterion) => criterion.mandatory);
}

export function summarizeCompile(result: CompileResult): {
  status: CompileResult['status'];
  nodes: number;
  criteria: number;
  warnings: string[];
  problems: string[];
} {
  return {
    status: result.status,
    nodes: result.graph?.nodes.length ?? 0,
    criteria: result.intent.acceptanceCriteria.length,
    warnings: result.warnings,
    problems: result.problems,
  };
}

export type { CompletionVerdict, CapabilityId };
