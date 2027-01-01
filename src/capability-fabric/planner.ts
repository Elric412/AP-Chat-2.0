import { compileEnvironmentPlan, worstNegotiationStatus, type EnvironmentCacheView } from './environment';
import { indexCapabilityGraph, nodeId, type CapabilityGraphIndex } from './graph';
import { compareVersions } from './requirements';
import {
  CAPABILITY_FABRIC_VERSION,
  type CapabilityGraph,
  type CapabilityNegotiationStatus,
  type CapabilityNode,
  type CapabilityProvenance,
  type CommandClassification,
  type DetectedEnvironment,
  type EnvironmentPlan,
  type EnvironmentPolicy,
  type EvidenceClass,
  type ExecutionPlan,
  type JsonValue,
  type PlanStage,
  type Requirement,
  type RequirementKind,
  type RequirementNegotiation,
  type SkillWorkflow,
  type WorkflowIntent,
} from './types';

export interface PlannerInput {
  readonly task: string;
  readonly graph: CapabilityGraph;
  readonly environment: DetectedEnvironment;
  readonly policy: EnvironmentPolicy;
  readonly explicitSkillId?: string;
  readonly preferredWorkflows?: Readonly<Record<string, string>>;
  readonly maxSkills?: number;
  readonly cache?: EnvironmentCacheView;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'with', 'to', 'of', 'in', 'on', 'using', 'use', 'run', 'please',
  'me', 'my', 'this', 'that', 'from', 'into', 'is', 'are', 'be', 'do', 'can', 'you', 'skill', 'workflow',
  'capability', 'task', 'agent', 'local', 'locally', 'via', 'by', 'as', 'at', 'it', 'its', 'then',
]);

const EVIDENCE_VALUES: readonly EvidenceClass[] = [
  'explicit', 'parsed', 'inferred', 'optional', 'illustrative', 'unverified', 'environment_specific',
];

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_.+-]+/)
    .map((token) => token.replace(/^[-_.]+|[-_.]+$/g, ''))
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function inferRequestedIntents(task: string): Set<WorkflowIntent> {
  const lower = task.toLowerCase();
  const intents = new Set<WorkflowIntent>();
  if (/\b(train|training|fine-?tune|finetune|lora|peft)\b/.test(lower)) intents.add('train');
  if (/\b(validat\w*|smoke|check|checks|test|tests|sanity)\b/.test(lower)) intents.add('validate');
  if (/\b(infer\w*|predict\w*|generate|transcribe|classification|run model)\b/.test(lower)) intents.add('inference');
  if (/\b(inspect|describe|environment|probe|doctor|discover)\b/.test(lower)) intents.add('inspect');
  if (/\b(evaluat\w*|benchmark|metric|score|repro\w*)\b/.test(lower)) intents.add('evaluate');
  if (/\b(export|save|reload|serialize)\b/.test(lower)) intents.add('export');
  if (/\b(process|preprocess|dataset|pipeline|audio)\b/.test(lower)) intents.add('process');
  if (/\b(install|setup|set up|dependencies)\b/.test(lower)) intents.add('install');
  if (/\b(gated|token|credential|download model|hub)\b/.test(lower)) intents.add('inference');
  return intents;
}

function scoreSkill(index: CapabilityGraphIndex, node: CapabilityNode, taskTokens: readonly string[], task: string): { score: number; matches: string[] } {
  const idLower = `${node.owner?.skillId ?? ''} ${node.id}`.toLowerCase();
  const nameLower = node.label.toLowerCase();
  const descLower = (node.description ?? '').toLowerCase();
  const workflowText = index
    .workflowsForSkill(node.owner?.skillId ?? '')
    .map((workflow) => `${workflow.label} ${String(workflow.metadata.intent ?? '')}`)
    .join(' ')
    .toLowerCase();
  let score = 0;
  const matches: string[] = [];
  const taskLower = task.toLowerCase();
  if (taskLower.includes(nameLower) && nameLower.length >= 3) {
    score += 12;
    matches.push(`name "${node.label}"`);
  }
  const skillId = node.owner?.skillId ?? '';
  if (skillId && taskLower.includes(skillId.toLowerCase())) {
    score += 10;
    matches.push(`skill id "${skillId}"`);
  }
  for (const token of taskTokens) {
    if (nameLower === token) {
      score += 10;
      matches.push(token);
    } else if (nameLower.includes(token) || idLower.includes(token)) {
      score += 5;
      matches.push(token);
    } else if (descLower.includes(token)) {
      score += 1.5;
      matches.push(token);
    } else if (workflowText.includes(token)) {
      score += 1.5;
    }
  }
  return { score, matches: [...new Set(matches)] };
}

function workflowScore(
  workflow: CapabilityNode,
  taskTokens: readonly string[],
  requestedIntents: ReadonlySet<WorkflowIntent>,
  preferredWorkflowId: string | undefined,
  skillExplicit: boolean,
): { score: number; reason: string } {
  const intent = String(workflow.metadata.intent ?? 'other') as WorkflowIntent;
  const source = String(workflow.metadata.source ?? 'inferred');
  const optional = workflow.metadata.optional === true;
  const workflowId = workflow.owner?.workflowId ?? '';
  const text = `${workflowId} ${workflow.label} ${workflow.description ?? ''}`.toLowerCase();
  let score = 0;
  const reasons: string[] = [];
  if (preferredWorkflowId && workflowId === preferredWorkflowId) {
    score += 100;
    reasons.push('explicitly preferred workflow');
  }
  for (const token of taskTokens) {
    if (workflowId.toLowerCase() === token) {
      score += 25;
      reasons.push(`workflow id ${token}`);
    } else if (workflowId.toLowerCase().includes(token) || workflow.label.toLowerCase().includes(token)) {
      score += 3;
      reasons.push(token);
    } else if (text.includes(token)) {
      score += 1;
    }
  }
  if (requestedIntents.has(intent)) {
    score += intent === 'train' || intent === 'inference' ? 8 : 6;
    reasons.push(`intent ${intent}`);
  }
  if (source === 'manifest') score += 1.5;
  if (optional) {
    const taskLower = taskTokens.join(' ');
    const optionalMentioned =
      /(audio|librosa|gated|token|credential|gpu|train|training|install|install dependencies)/.test(taskLower) ||
      (intent === 'train' && requestedIntents.has('train'));
    if (!optionalMentioned) score -= 5;
    else if (intent === 'train' && requestedIntents.has('train')) score += 2;
  }
  if (intent === 'inspect' && requestedIntents.size > 0 && !requestedIntents.has('inspect')) score -= 4;
  if (intent === 'install' && !requestedIntents.has('install')) score -= 3;
  if (requestedIntents.size === 0) {
    // A bare skill request without an action defaults to safe inspection.
    if (intent === 'inspect') score += 4;
    if (intent === 'validate') score += 2;
  }
  if (skillExplicit && requestedIntents.size === 0 && intent === 'inspect') {
    score += 4;
    reasons.push('explicit skill defaults to inspection');
  }
  return { score, reason: reasons.join(', ') || 'workflow match' };
}

interface StoredCommand {
  command: string;
  intent: string;
  risk: 'low' | 'medium' | 'high';
  network: boolean;
  installs: boolean;
  destructive: boolean;
  requires: string[];
  script?: string;
  language: string;
  illustrative: boolean;
  reason: string;
  locator: string;
  commandSource: string;
  evidence: string;
  confidence: number;
}

function parseStoredCommands(value: JsonValue | undefined): CommandClassification[] {
  if (!Array.isArray(value)) return [];
  const out: CommandClassification[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, JsonValue>;
    if (typeof record.command !== 'string' || !record.command) continue;
    const intent = typeof record.intent === 'string' ? record.intent : 'unknown';
    const risk = record.risk === 'medium' || record.risk === 'high' ? record.risk : 'low';
    const evidence = typeof record.evidence === 'string' && EVIDENCE_VALUES.includes(record.evidence as EvidenceClass)
      ? (record.evidence as EvidenceClass)
      : 'unverified';
    const source = typeof record.commandSource === 'string' ? record.commandSource : 'manifest';
    const provenance: CapabilityProvenance = {
      source: source as CapabilityProvenance['source'],
      locator: typeof record.locator === 'string' ? record.locator : 'graph:workflow.commands',
      confidence: typeof record.confidence === 'number' ? record.confidence : 0.7,
      evidence,
    };
    out.push({
      command: record.command,
      intent: intent as CommandClassification['intent'],
      risk,
      network: record.network === true,
      installs: record.installs === true,
      destructive: record.destructive === true,
      requires: Array.isArray(record.requires) ? record.requires.filter((item): item is string => typeof item === 'string') : [],
      ...(typeof record.script === 'string' ? { script: record.script } : {}),
      language: typeof record.language === 'string' ? record.language : 'text',
      illustrative: record.illustrative !== false,
      reason: typeof record.reason === 'string' ? record.reason : 'workflow command',
      provenance,
    });
  }
  return out;
}

const NODE_KIND_TO_REQUIREMENT: Partial<Record<CapabilityNode['kind'], RequirementKind>> = {
  runtime: 'runtime',
  package_manager: 'package_manager',
  dependency: 'package',
  toolchain: 'toolchain',
  system_library: 'system_library',
  hardware: 'hardware',
  credential: 'credential',
  network: 'network',
  service: 'service',
  artifact: 'artifact',
  model: 'model',
  dataset: 'dataset',
  verification: 'verification',
};

function requirementFromGraphEdge(index: CapabilityGraphIndex, edge: { to: string; required: boolean; kind: string; note?: string; provenance: readonly CapabilityProvenance[] }): Requirement | undefined {
  const node = index.node(edge.to);
  if (!node) return undefined;
  const kind = NODE_KIND_TO_REQUIREMENT[node.kind];
  if (!kind) return undefined;
  const note = edge.note ?? '';
  const evidenceToken = note.split(':')[0]?.trim() as EvidenceClass;
  const evidence: EvidenceClass = EVIDENCE_VALUES.includes(evidenceToken)
    ? evidenceToken
    : node.provenance[0]?.evidence ?? 'inferred';
  const ecosystemRaw = node.metadata.ecosystem;
  const ecosystem = typeof ecosystemRaw === 'string' ? (ecosystemRaw as Requirement['ecosystem']) : undefined;
  const optional = edge.kind === 'optional_requires' || !edge.required;
  return {
    id: `graph:${kind}:${node.id}`,
    kind,
    name: node.label,
    ...(node.version ? { spec: node.version } : {}),
    ...(ecosystem ? { ecosystem } : {}),
    optional,
    evidence,
    confidence: node.provenance[0]?.confidence ?? 0.6,
    reason: note || 'requirement edge in capability graph',
    provenance: [...edge.provenance, ...node.provenance],
  } satisfies Requirement;
}

function workflowFromGraph(index: CapabilityGraphIndex, skillId: string, workflowId: string): SkillWorkflow | undefined {
  const node = index.node(nodeId.workflow(skillId, workflowId));
  if (!node || node.kind !== 'workflow') return undefined;
  const requirements: Requirement[] = [];
  for (const edge of index.outgoing(node.id, { kinds: ['requires', 'optional_requires'], includeOptional: true })) {
    const requirement = requirementFromGraphEdge(index, edge);
    if (requirement) {
      // Prefer required edge if the same requirement node appears optional and required.
      const existingIndex = requirements.findIndex(
        (entry) => entry.kind === requirement.kind && entry.name === requirement.name && entry.spec === requirement.spec,
      );
      if (existingIndex >= 0) {
        if (requirements[existingIndex].optional && !requirement.optional) requirements[existingIndex] = requirement;
      } else {
        requirements.push(requirement);
      }
    }
  }
  const scripts = index
    .outgoing(node.id, { kinds: ['uses'] })
    .map((edge) => index.node(edge.to))
    .filter((target): target is CapabilityNode => target?.kind === 'script')
    .map((target) => String(target.metadata.path ?? target.label))
    .sort();
  const commands = parseStoredCommands(node.metadata.commands);
  const verification = index
    .outgoing(node.id, { kinds: ['verifies'] })
    .map((edge) => index.node(edge.to))
    .map((target) => (target && typeof target.metadata.command === 'string' ? target.metadata.command : undefined))
    .filter((command): command is string => Boolean(command));
  const outputs = index
    .outgoing(node.id, { kinds: ['produces'] })
    .map((edge) => index.node(edge.to))
    .map((target) => target?.label)
    .filter((output): output is string => Boolean(output));
  const environmentProfileId =
    typeof node.metadata.environmentProfileId === 'string' ? node.metadata.environmentProfileId : undefined;
  return {
    id: workflowId,
    skillId,
    title: node.label,
    intent: (typeof node.metadata.intent === 'string' ? node.metadata.intent : 'other') as WorkflowIntent,
    description: node.description ?? node.label,
    source: node.metadata.source === 'manifest' ? 'manifest' : 'inferred',
    optional: node.metadata.optional === true,
    ...(environmentProfileId ? { environmentProfileId } : {}),
    requirements: requirements.sort((a, b) => a.id.localeCompare(b.id)),
    scripts,
    commands,
    outputs,
    verification: [...new Set(verification)],
    provenance: node.provenance,
  };
}

function applySubstitutions(
  index: CapabilityGraphIndex,
  negotiation: RequirementNegotiation,
  requirement: Requirement | undefined,
): RequirementNegotiation {
  if (!requirement) return negotiation;
  if (negotiation.status !== 'unsupported' && negotiation.status !== 'missing_hardware' && negotiation.status !== 'requires_external_infrastructure') {
    return negotiation;
  }
  // Requirements reconstructed from graph carry ids shaped graph:<kind>:<nodeId>.
  const prefix = `graph:${requirement.kind}:`;
  if (!requirement.id.startsWith(prefix)) return negotiation;
  const candidateId = requirement.id.slice(prefix.length);
  const substitutes = index.outgoing(candidateId, { kinds: ['substitutes'], includeOptional: true });
  if (substitutes.length === 0) return negotiation;
  const target = index.node(substitutes[0].to);
  return {
    ...negotiation,
    status: 'substitutable',
    reason: `${negotiation.reason}; a declared substitute is available`,
    action: `Re-plan using substitute ${target?.label ?? substitutes[0].to}`,
  };
}

interface Bound {
  lower?: { version: string; inclusive: boolean };
  upper?: { version: string; inclusive: boolean };
  exact?: string;
}

function parseBounds(spec: string | undefined): Bound {
  const bound: Bound = {};
  if (!spec) return bound;
  const clauses = spec.split(',').flatMap((part) => part.trim().split(/\s+(?=[<>=!~^])/)).filter(Boolean);
  for (const raw of clauses) {
    const match = /^(>=|<=|==|=|!=|>|<|\^|~|~=)?\s*(\d+(?:\.\d+)*)(?:\+)?$/.exec(raw.trim());
    if (!match) continue;
    const op = match[1] ?? '>=';
    const version = match[2];
    if (op === '==' || op === '=') {
      bound.exact = version;
    } else if (op === '>=' || op === '^' || op === '~' || op === '~=') {
      if (!bound.lower || compareVersions(version, bound.lower.version) > 0) bound.lower = { version, inclusive: true };
    } else if (op === '>') {
      if (!bound.lower || compareVersions(version, bound.lower.version) > 0) bound.lower = { version, inclusive: false };
    } else if (op === '<=') {
      if (!bound.upper || compareVersions(version, bound.upper.version) < 0) bound.upper = { version, inclusive: true };
    } else if (op === '<') {
      if (!bound.upper || compareVersions(version, bound.upper.version) < 0) bound.upper = { version, inclusive: false };
    } else if (op === '3.10+') {
      bound.lower = { version, inclusive: true };
    }
  }
  return bound;
}

function boundsCompatible(a: Bound, b: Bound): boolean {
  if (a.exact && b.exact) return a.exact === b.exact;
  if (a.exact && b.exact === undefined) {
    if (b.lower) {
      const cmp = compareVersions(a.exact, b.lower.version);
      if (cmp < 0 || (cmp === 0 && !b.lower.inclusive)) return false;
    }
    if (b.upper) {
      const cmp = compareVersions(a.exact, b.upper.version);
      if (cmp > 0 || (cmp === 0 && !b.upper.inclusive)) return false;
    }
    return true;
  }
  if (b.exact) return boundsCompatible(b, a);
  if (a.lower && b.upper) {
    const cmp = compareVersions(a.lower.version, b.upper.version);
    if (cmp > 0) return false;
    if (cmp === 0 && !(a.lower.inclusive && b.upper.inclusive)) return false;
  }
  if (b.lower && a.upper) {
    const cmp = compareVersions(b.lower.version, a.upper.version);
    if (cmp > 0) return false;
    if (cmp === 0 && !(b.lower.inclusive && a.upper.inclusive)) return false;
  }
  return true;
}

export interface PackageConflict {
  readonly ecosystem: string;
  readonly name: string;
  readonly specs: readonly string[];
  readonly reason: string;
}

export function detectPackageConflicts(requirements: readonly Requirement[]): PackageConflict[] {
  const groups = new Map<string, Requirement[]>();
  for (const requirement of requirements) {
    if (requirement.kind !== 'package' || requirement.optional || !requirement.spec) continue;
    const key = `${requirement.ecosystem ?? 'any'}:${requirement.name.toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), requirement]);
  }
  const conflicts: PackageConflict[] = [];
  for (const [key, entries] of groups) {
    if (entries.length < 2) continue;
    const bounds = entries.map((entry) => parseBounds(entry.spec));
    let conflict = false;
    for (let i = 0; i < bounds.length && !conflict; i++) {
      for (let j = i + 1; j < bounds.length && !conflict; j++) {
        if (!boundsCompatible(bounds[i], bounds[j])) conflict = true;
      }
    }
    if (conflict) {
      const [ecosystem, name] = key.split(':');
      conflicts.push({
        ecosystem,
        name,
        specs: entries.map((entry) => `${entry.name}${entry.spec ? ` ${entry.spec}` : ''}`),
        reason: `conflicting version constraints for ${name}: ${entries.map((entry) => entry.spec).join(' vs ')}`,
      });
    }
  }
  return conflicts;
}

function buildStages(
  environmentPlans: readonly EnvironmentPlan[],
  workflowList: readonly SkillWorkflow[],
  approvals: readonly string[],
  negotiations: readonly RequirementNegotiation[],
): PlanStage[] {
  const stages: PlanStage[] = [
    {
      id: 'discover',
      title: 'Discover and select capabilities',
      kind: 'discover',
      dependsOn: [],
      approvalRequired: false,
      parallelizable: false,
    },
  ];
  const fingerprints = new Map<string, number>();
  for (const plan of environmentPlans) fingerprints.set(plan.fingerprint, (fingerprints.get(plan.fingerprint) ?? 0) + 1);
  const distinctEnvironments = fingerprints.size;

  const prepareByWorkflow = new Map<string, string>();
  const firstByFingerprint = new Map<string, string>();
  for (const plan of environmentPlans) {
    const stageId = `prepare:${plan.skillId}:${plan.workflowId}`;
    prepareByWorkflow.set(`${plan.skillId}:${plan.workflowId}`, stageId);
    const firstStageForFingerprint = firstByFingerprint.get(plan.fingerprint);
    if (!firstStageForFingerprint) firstByFingerprint.set(plan.fingerprint, stageId);
    stages.push({
      id: stageId,
      title: `Prepare environment for ${plan.workflowId}`,
      kind: 'prepare_environment',
      dependsOn: firstStageForFingerprint ? [firstStageForFingerprint] : ['discover'],
      workflowId: plan.workflowId,
      approvalRequired: plan.approvals.length > 0 && !firstStageForFingerprint,
      parallelizable: !firstStageForFingerprint && distinctEnvironments > 1,
    });
  }
  const needsApproval =
    approvals.length > 0 || negotiations.some((entry) => !entry.optional && entry.status === 'requires_authorization');
  stages.push({
    id: 'authorize',
    title: 'Authorize required capabilities',
    kind: 'authorize',
    dependsOn: ['discover'],
    approvalRequired: needsApproval,
    parallelizable: false,
  });

  const allFingerprintsDistinct = environmentPlans.length > 1 && distinctEnvironments === environmentPlans.length;
  for (const workflow of workflowList) {
    const key = `${workflow.skillId}:${workflow.id}`;
    const prepareStage = prepareByWorkflow.get(key) ?? 'authorize';
    const executeId = `execute:${workflow.skillId}:${workflow.id}`;
    const nonIllustrative = workflow.commands.filter((command) => !command.illustrative && command.intent !== 'install');
    stages.push({
      id: executeId,
      title: `Execute ${workflow.title}`,
      kind: 'execute',
      dependsOn: ['authorize', prepareStage],
      workflowId: workflow.id,
      commands: nonIllustrative.map((command) => command.command),
      approvalRequired: nonIllustrative.some((command) => command.destructive || command.intent === 'train'),
      parallelizable: allFingerprintsDistinct,
    });
    const verifyId = `verify:${workflow.skillId}:${workflow.id}`;
    stages.push({
      id: verifyId,
      title: `Verify ${workflow.title}`,
      kind: 'verify',
      dependsOn: [executeId],
      workflowId: workflow.id,
      commands: workflow.verification,
      approvalRequired: false,
      parallelizable: allFingerprintsDistinct,
    });
    stages.push({
      id: `publish:${workflow.skillId}:${workflow.id}`,
      title: `Record artifacts for ${workflow.title}`,
      kind: 'publish',
      dependsOn: [verifyId],
      workflowId: workflow.id,
      approvalRequired: false,
      parallelizable: allFingerprintsDistinct,
    });
  }
  return stages;
}

/**
 * Translate a task into a dry-run execution plan over the capability graph.
 * Selection is lexical + metadata-filtered (no LLM call), uses the smallest
 * sufficient non-optional workflow set, and never claims readiness from
 * instructions alone.
 */
export function planCapabilityExecution(input: PlannerInput): ExecutionPlan {
  const index = indexCapabilityGraph(input.graph);
  const taskTokens = tokenize(input.task);
  const requestedIntents = inferRequestedIntents(input.task);
  const taskLower = input.task.toLowerCase();
  const skillNodes = index.findByKind('skill');

  const explicitSkillIds = new Set<string>();
  if (input.explicitSkillId) explicitSkillIds.add(input.explicitSkillId);
  for (const node of skillNodes) {
    const skillId = node.owner?.skillId;
    if (!skillId) continue;
    if (node.label.length >= 3 && taskLower.includes(node.label.toLowerCase())) explicitSkillIds.add(skillId);
    if (taskLower.includes(skillId.toLowerCase())) explicitSkillIds.add(skillId);
  }

  const scored = skillNodes
    .map((node) => ({ node, skillId: node.owner?.skillId, ...scoreSkill(index, node, taskTokens, input.task) }))
    .filter((entry): entry is typeof entry & { skillId: string } => Boolean(entry.skillId))
    .sort((a, b) => b.score - a.score || a.skillId.localeCompare(b.skillId));

  const maxSkills = input.maxSkills ?? 2;
  const selectedSkillEntries: typeof scored = [];
  const seenSkills = new Set<string>();
  for (const entry of scored) {
    if (seenSkills.has(entry.skillId)) continue;
    const explicit = explicitSkillIds.has(entry.skillId);
    if (explicit) {
      selectedSkillEntries.push(entry);
      seenSkills.add(entry.skillId);
    }
  }
  const topAutoScore = scored.find((entry) => !seenSkills.has(entry.skillId))?.score ?? 0;
  for (const entry of scored) {
    if (selectedSkillEntries.length >= maxSkills) break;
    if (seenSkills.has(entry.skillId)) continue;
    const qualifies = entry.score >= 6 && entry.score >= topAutoScore * 0.85;
    if (!qualifies) continue;
    // Do not auto-add unrelated skills when an explicit skill was requested.
    if (explicitSkillIds.size > 0) break;
    selectedSkillEntries.push(entry);
    seenSkills.add(entry.skillId);
  }

  const selectedSkills: { skillId: string; score: number; reason: string }[] = [];
  const workflowList: SkillWorkflow[] = [];
  const selectedWorkflows: { skillId: string; workflowId: string; title: string }[] = [];
  const limitations: string[] = [
    'Dry-run plan only: no packages were installed and no workflow commands were executed.',
    'Environment statuses use empirical host probes; network reachability is not verified.',
    'Illustrative Markdown commands are never selected for automatic execution.',
  ];

  for (const entry of selectedSkillEntries) {
    const skillId = entry.skillId;
    const explicit = explicitSkillIds.has(skillId) || input.explicitSkillId === skillId;
    selectedSkills.push({
      skillId,
      score: entry.score,
      reason: explicit ? `explicitly requested${entry.matches.length ? ` (${entry.matches.join(', ')})` : ''}` : `lexical match: ${entry.matches.join(', ') || 'metadata'}`,
    });
    const workflowNodes = index.workflowsForSkill(skillId);
    if (workflowNodes.length === 0) {
      limitations.push(`Skill ${skillId} has no workflows in the capability graph.`);
      continue;
    }
    let ranked = workflowNodes
      .map((node) => {
        const workflowId = node.owner?.workflowId ?? '';
        const preferred = input.preferredWorkflows?.[skillId];
        const scoredWorkflow = workflowScore(node, taskTokens, requestedIntents, preferred, explicit);
        return { node, workflowId, ...scoredWorkflow };
      })
      .sort((a, b) => b.score - a.score || a.workflowId.localeCompare(b.workflowId));
    if (ranked.length > 0 && ranked[0].score <= 0) {
      // No intent match: choose the least costly non-optional workflow instead
      // of guessing an expensive one. Inspect is preferred when present.
      const inspect = ranked.find((item) => item.node.metadata.intent === 'inspect');
      if (inspect) ranked = [inspect, ...ranked.filter((item) => item !== inspect)];
    }
    const chosen = ranked[0];
    if (!chosen) continue;
    const workflow = workflowFromGraph(index, skillId, chosen.workflowId);
    if (!workflow) {
      limitations.push(`Workflow ${skillId}:${chosen.workflowId} could not be reconstructed from the graph.`);
      continue;
    }
    // Pick a declared preferred workflow only when supplied; no implicit
    // fallback to a different workflow when the user explicitly asked for one.
    workflowList.push(workflow);
    selectedWorkflows.push({ skillId, workflowId: workflow.id, title: workflow.title });
  }

  // Tool discovery is separate from skill execution and never implies authorization.
  const toolNeedTokens = taskTokens.filter((token) => !['transformers', 'pufferlib'].includes(token));
  const selectedTools = index
    .findByKind('tool', 'mcp_tool', 'generated_tool')
    .map((node) => {
      const searchable = `${node.label} ${node.description ?? ''}`.toLowerCase();
      const hits = toolNeedTokens.filter((token) => searchable.includes(token));
      return {
        name: node.label,
        kind: typeof node.metadata.toolKind === 'string' ? node.metadata.toolKind : node.kind,
        score: hits.length >= 2 ? hits.length * 2 : 0,
      };
    })
    .filter((tool) => tool.score >= 4)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 5);
  if (selectedTools.length > 0) {
    limitations.push('Discovered tools are listed for consideration; this plan does not invoke or authorize them.');
  }

  const environmentPlans: EnvironmentPlan[] = [];
  const allNegotiations: RequirementNegotiation[] = [];
  const allRequirements: Requirement[] = [];
  const approvals: string[] = [];
  const installs: string[] = [];
  const downloads: string[] = [];
  const permissions: string[] = [];
  const verification: string[] = [];
  let estimatedSetupMs = 0;

  if (workflowList.length === 0) {
    limitations.push('No matching skill workflow was selected; use tool discovery or add a skill manifest/workflow.');
  }

  for (const workflow of workflowList) {
    const compiled = compileEnvironmentPlan({
      skillId: workflow.skillId,
      workflow,
      environment: input.environment,
      policy: input.policy,
      ...(input.cache ? { cache: input.cache } : {}),
    });
    const requirementById = new Map(compiled.requirements.map((requirement) => [requirement.id, requirement]));
    const negotiated = compiled.negotiations.map((entry) => {
      const requirement = requirementById.get(entry.requirementId);
      return applySubstitutions(index, entry, requirement);
    });
    // If a graph substitution changed a required negotiation, reflect it in
    // the plan status; substitutions still require re-planning, not execution.
    let planStatus: CapabilityNegotiationStatus = compiled.plan.status;
    const substituted = negotiated.filter((entry) => entry.status === 'substitutable' && !entry.optional);
    if (substituted.length > 0 && (planStatus === 'unsupported' || planStatus === 'missing_hardware' || planStatus === 'requires_external_infrastructure')) {
      planStatus = worstNegotiationStatus(negotiated.filter((entry) => !entry.optional).map((entry) => entry.status));
      limitations.push(
        ...substituted.map((entry) => `Substitution available for ${entry.name}: ${entry.action ?? 're-plan with an alternative capability'}.`),
      );
    }
    const plan: EnvironmentPlan = { ...compiled.plan, status: planStatus };
    environmentPlans.push(plan);
    allNegotiations.push(...negotiated);
    for (const requirement of compiled.requirements) {
      if (!allRequirements.some((existing) => existing.id === requirement.id)) allRequirements.push(requirement);
    }
    for (const approval of plan.approvals) if (!approvals.includes(approval)) approvals.push(approval);
    for (const install of plan.installs) {
      const label = `${install.ecosystem}:${install.name}${install.spec ? `@${install.spec}` : ''}`;
      if (!installs.includes(label)) installs.push(label);
    }
    for (const download of plan.downloads) if (!downloads.includes(download)) downloads.push(download);
    for (const permission of plan.permissions) if (!permissions.includes(permission)) permissions.push(permission);
    for (const command of workflow.verification) if (!verification.includes(command)) verification.push(command);
    estimatedSetupMs += plan.estimatedSetupMs;
    if (plan.status !== 'available') {
      for (const reason of plan.reasons) limitations.push(`${workflow.skillId}:${workflow.id} — ${reason}`);
    }
    if (workflow.commands.filter((command) => !command.illustrative && command.intent !== 'install').length === 0) {
      limitations.push(`${workflow.skillId}:${workflow.id} has no non-illustrative execution command; the planner will not guess one from Markdown.`);
    }
    if (workflow.verification.length === 0) {
      limitations.push(`${workflow.skillId}:${workflow.id} has no explicit verification commands yet.`);
    }
  }

  const conflicts = detectPackageConflicts(allRequirements);
  for (const conflict of conflicts) {
    limitations.push(`Dependency conflict: ${conflict.reason}`);
    approvals.push(`Resolve conflicting constraints for ${conflict.name}: ${conflict.specs.join('; ')}`);
  }

  let status: CapabilityNegotiationStatus;
  if (workflowList.length === 0) {
    status = 'unsupported';
  } else if (conflicts.length > 0) {
    status = 'unsupported';
  } else {
    status = worstNegotiationStatus(environmentPlans.map((plan) => plan.status));
  }

  const requiredNegotiations = allNegotiations.filter((entry) => !entry.optional);
  if (approvals.length === 0 && requiredNegotiations.some((entry) => entry.status === 'requires_authorization')) {
    for (const entry of requiredNegotiations.filter((item) => item.status === 'requires_authorization')) {
      approvals.push(`${entry.name}: ${entry.action ?? 'authorization required'}`);
    }
  }

  const stages = buildStages(environmentPlans, workflowList, approvals, allNegotiations);
  return {
    version: CAPABILITY_FABRIC_VERSION,
    task: input.task,
    dryRun: true,
    status,
    selectedSkills,
    selectedTools,
    selectedWorkflows,
    requirements: allRequirements,
    negotiation: allNegotiations,
    environmentPlans,
    stages,
    approvals: [...new Set(approvals)],
    installs,
    downloads: [...new Set(downloads)],
    permissions: [...new Set(permissions)],
    verification: [...new Set(verification)],
    estimatedSetupMs,
    limitations: [...new Set(limitations)],
  };
}

/** Helper for tests: select one workflow from a graph without planning env. */
export function selectWorkflowFromGraph(graph: CapabilityGraph, skillId: string, workflowId: string): SkillWorkflow | undefined {
  return workflowFromGraph(indexCapabilityGraph(graph), skillId, workflowId);
}
