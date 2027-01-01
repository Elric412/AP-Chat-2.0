import {
  CAPABILITY_FABRIC_VERSION,
  type CapabilityEdge,
  type CapabilityEdgeKind,
  type CapabilityGraph,
  type CapabilityNode,
  type CapabilityNodeKind,
  type CapabilityProvenance,
  type CapabilityToolDescriptor,
  type JsonValue,
  type Requirement,
  type RequirementAnalysis,
  type SkillSourceFile,
  type SkillWorkflow,
} from './types';
import { workflowScripts } from './requirements';

export interface SkillCapabilityPackage {
  readonly skillId: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly pluginId?: string;
  readonly files: readonly SkillSourceFile[];
  readonly manifest?: unknown;
  readonly analysis: RequirementAnalysis;
  readonly workflows: readonly SkillWorkflow[];
}

export interface CapabilityGraphInput {
  readonly skills: readonly SkillCapabilityPackage[];
  readonly tools?: readonly CapabilityToolDescriptor[];
  readonly plugins?: readonly { readonly id: string; readonly name?: string; readonly version?: string }[];
  readonly generatedAt?: string;
}

export const nodeId = {
  skill: (skillId: string) => `skill:${skillId}`,
  workflow: (skillId: string, workflowId: string) => `workflow:${skillId}:${workflowId}`,
  script: (skillId: string, path: string) => `script:${skillId}:${path}`,
  reference: (skillId: string, path: string) => `reference:${skillId}:${path}`,
  asset: (skillId: string, path: string) => `asset:${skillId}:${path}`,
  template: (skillId: string, path: string) => `template:${skillId}:${path}`,
  plugin: (pluginId: string) => `plugin:${pluginId}`,
  tool: (kind: string, name: string) => `tool:${kind}:${name}`,
  runtime: (name: string, spec?: string) => `runtime:${name}${spec ? `@${spec.replace(/\s+/g, '')}` : ''}`,
  packageManager: (name: string) => `package_manager:${name}`,
  toolchain: (name: string) => `toolchain:${name}`,
  dependency: (ecosystem: string | undefined, name: string, spec?: string) =>
    `dependency:${ecosystem ?? 'any'}:${name}${spec ? `@${spec.replace(/\s+/g, '')}` : ''}`,
  systemLibrary: (name: string) => `system_library:${name}`,
  hardware: (name: string, spec?: string) => `hardware:${name}${spec ? `@${spec.replace(/\s+/g, '')}` : ''}`,
  credential: (name: string) => `credential:${name}`,
  network: (name: string) => `network:${name}`,
  service: (name: string) => `service:${name}`,
  artifact: (name: string) => `artifact:${name}`,
  model: (name: string) => `model:${name}`,
  dataset: (name: string) => `dataset:${name}`,
  verification: (skillId: string, workflowId: string, index: number) => `verification:${skillId}:${workflowId}:${index}`,
  environmentProfile: (skillId: string, workflowId: string, id: string) =>
    `environment_profile:${skillId}:${workflowId}:${id}`,
  capsule: (capsuleId: string) => `capsule:${capsuleId}`,
};

const REQUIREMENT_KIND_TO_NODE: Record<Requirement['kind'], CapabilityNodeKind> = {
  runtime: 'runtime',
  package: 'dependency',
  package_manager: 'package_manager',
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

export function requirementNodeId(requirement: Requirement): string {
  switch (requirement.kind) {
    case 'runtime':
      return nodeId.runtime(requirement.name, requirement.spec);
    case 'package_manager':
      return nodeId.packageManager(requirement.name);
    case 'toolchain':
      return nodeId.toolchain(requirement.name);
    case 'package':
      return nodeId.dependency(requirement.ecosystem, requirement.name, requirement.spec);
    case 'system_library':
      return nodeId.systemLibrary(requirement.name);
    case 'hardware':
      return nodeId.hardware(requirement.name, requirement.spec);
    case 'credential':
      return nodeId.credential(requirement.name);
    case 'network':
      return nodeId.network(requirement.name);
    case 'service':
      return nodeId.service(requirement.name);
    case 'artifact':
      return nodeId.artifact(requirement.spec ? `${requirement.name}@${requirement.spec}` : requirement.name);
    case 'model':
      return nodeId.model(requirement.name);
    case 'dataset':
      return nodeId.dataset(requirement.name);
    case 'verification':
      return nodeId.artifact(`verification:${requirement.name}`);
  }
}

function resourceKind(path: string): 'script' | 'reference' | 'asset' | 'template' | null {
  if (/^(scripts|bin|tools)\//.test(path) || /\.(py|js|mjs|cjs|ts|sh|ps1|rb|go|rs)$/.test(path)) return 'script';
  if (/^references\//.test(path) || path.endsWith('.md')) return 'reference';
  if (/^assets\//.test(path)) return 'asset';
  if (/^(templates|template)\//.test(path)) return 'template';
  return null;
}

function metadata(record: Record<string, JsonValue>): Record<string, JsonValue> {
  return record;
}

function provenanceForRequirement(requirement: Requirement): CapabilityProvenance[] {
  return [...requirement.provenance];
}

function describeRequirement(requirement: Requirement): JsonValue {
  return {
    kind: requirement.kind,
    name: requirement.name,
    ...(requirement.spec ? { spec: requirement.spec } : {}),
    ...(requirement.ecosystem ? { ecosystem: requirement.ecosystem } : {}),
    optional: requirement.optional,
    evidence: requirement.evidence,
    confidence: requirement.confidence,
  };
}

interface GraphDraft {
  nodes: Map<string, CapabilityNode>;
  edges: Map<string, CapabilityEdge>;
}

function addNode(draft: GraphDraft, node: CapabilityNode): void {
  const existing = draft.nodes.get(node.id);
  if (!existing) {
    draft.nodes.set(node.id, node);
    return;
  }
  // Merge provenance and prefer non-empty metadata without erasing detail.
  const provenanceById = new Map<string, CapabilityProvenance>();
  for (const entry of [...existing.provenance, ...node.provenance]) {
    provenanceById.set(
      `${entry.source}|${entry.locator}|${entry.evidence}`,
      provenanceById.get(`${entry.source}|${entry.locator}|${entry.evidence}`) ?? entry,
    );
  }
  draft.nodes.set(node.id, {
    ...existing,
    ...(existing.description ? {} : node.description ? { description: node.description } : {}),
    ...(existing.version ? {} : node.version ? { version: node.version } : {}),
    metadata: { ...existing.metadata, ...node.metadata },
    provenance: [...provenanceById.values()],
  });
}

function addEdge(
  draft: GraphDraft,
  from: string,
  to: string,
  kind: CapabilityEdgeKind,
  provenance: readonly CapabilityProvenance[],
  options: { required?: boolean; note?: string } = {},
): void {
  const id = `${from}->${kind}->${to}`;
  const existing = draft.edges.get(id);
  const mergedProv = new Map<string, CapabilityProvenance>();
  for (const entry of [...(existing?.provenance ?? []), ...provenance]) {
    mergedProv.set(`${entry.source}|${entry.locator}|${entry.evidence}`, entry);
  }
  draft.edges.set(id, {
    id,
    from,
    to,
    kind,
    required: existing?.required ?? options.required ?? true,
    ...(options.note ?? existing?.note ? { note: options.note ?? existing?.note } : {}),
    provenance: [...mergedProv.values()],
  });
}

function addRequirementNode(
  draft: GraphDraft,
  requirement: Requirement,
): { id: string; kind: CapabilityNodeKind } {
  const id = requirementNodeId(requirement);
  const kind = REQUIREMENT_KIND_TO_NODE[requirement.kind];
  addNode(draft, {
    id,
    kind,
    label: requirement.name,
    ...(requirement.spec ? { version: requirement.spec } : {}),
    metadata: metadata({
      ...(requirement.ecosystem ? { ecosystem: requirement.ecosystem } : {}),
      ...(requirement.spec ? { constraint: requirement.spec } : {}),
      ...(requirement.kind === 'hardware' && requirement.spec ? { requirement: requirement.spec } : {}),
    }),
    provenance: provenanceForRequirement(requirement),
  });
  return { id, kind };
}

function refToNode(draft: GraphDraft, ref: string, source: string): string {
  const [prefix, ...rest] = ref.split(':');
  const name = rest.join(':') || prefix;
  if (prefix === 'runtime') {
    const id = nodeId.runtime(name);
    addNode(draft, {
      id, kind: 'runtime', label: name, metadata: {},
      provenance: [{ source: 'existing_catalog', locator: source, confidence: 0.8, evidence: 'explicit' }],
    });
    return id;
  }
  if (prefix === 'dependency' || prefix === 'package') {
    const ecosystem = rest.length >= 2 ? rest[0] : 'any';
    const pkgName = rest.length >= 2 ? rest.slice(1).join(':') : name;
    const id = nodeId.dependency(ecosystem, pkgName);
    addNode(draft, {
      id, kind: 'dependency', label: pkgName, metadata: { ecosystem },
      provenance: [{ source: 'existing_catalog', locator: source, confidence: 0.8, evidence: 'explicit' }],
    });
    return id;
  }
  const kindMap: Record<string, CapabilityNodeKind> = {
    tool: 'tool', script: 'script', credential: 'credential', hardware: 'hardware', service: 'service',
    network: 'network', toolchain: 'toolchain', package_manager: 'package_manager', reference: 'reference',
    artifact: 'artifact', verification: 'verification',
  };
  const kind = kindMap[prefix] ?? 'dependency';
  const id = `${kind}:${name}`;
  addNode(draft, {
    id, kind, label: name, metadata: {},
    provenance: [{ source: 'existing_catalog', locator: source, confidence: 0.8, evidence: 'explicit' }],
  });
  return id;
}

/**
 * Build a queryable capability graph from analyzed skills and registered tools.
 * Relationships come from manifests, parsed files, script imports, prose
 * evidence, and tool descriptors. Every node and edge carries provenance.
 */
export function buildCapabilityGraph(input: CapabilityGraphInput): CapabilityGraph {
  const draft: GraphDraft = { nodes: new Map(), edges: new Map() };

  for (const plugin of input.plugins ?? []) {
    addNode(draft, {
      id: nodeId.plugin(plugin.id),
      kind: 'plugin',
      label: plugin.name ?? plugin.id,
      ...(plugin.version ? { version: plugin.version } : {}),
      metadata: {},
      provenance: [{ source: 'existing_catalog', locator: `plugin:${plugin.id}`, confidence: 0.9, evidence: 'explicit' }],
    });
  }

  for (const skill of input.skills) {
    const skillNode = nodeId.skill(skill.skillId);
    const baseProv: CapabilityProvenance[] = [
      { source: 'existing_catalog', locator: `skill:${skill.skillId}`, confidence: 0.9, evidence: 'explicit' },
    ];
    addNode(draft, {
      id: skillNode,
      kind: 'skill',
      label: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      ...(skill.version ? { version: skill.version } : {}),
      owner: { skillId: skill.skillId, ...(skill.pluginId ? { pluginId: skill.pluginId } : {}) },
      metadata: metadata({
        ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
        workflowCount: skill.workflows.length,
        requirementCount: skill.analysis.requirements.length,
      }),
      provenance: baseProv,
    });

    if (skill.pluginId) {
      const pluginNode = nodeId.plugin(skill.pluginId);
      addNode(draft, {
        id: pluginNode,
        kind: 'plugin',
        label: skill.pluginId,
        metadata: {},
        provenance: baseProv,
      });
      addEdge(draft, pluginNode, skillNode, 'owns', baseProv);
    }

    // Resource files from the skill package plus explicit resource lists.
    const seenScripts = new Set<string>();
    for (const file of skill.files) {
      if (file.path === 'SKILL.md' || file.path === 'apchat.skill.yaml') continue;
      const kind = resourceKind(file.path);
      if (!kind) continue;
      const id =
        kind === 'script' ? nodeId.script(skill.skillId, file.path)
          : kind === 'reference' ? nodeId.reference(skill.skillId, file.path)
            : kind === 'asset' ? nodeId.asset(skill.skillId, file.path)
              : nodeId.template(skill.skillId, file.path);
      addNode(draft, {
        id,
        kind,
        label: file.path.split('/').pop() ?? file.path,
        metadata: { path: file.path },
        owner: { skillId: skill.skillId, ...(skill.pluginId ? { pluginId: skill.pluginId } : {}) },
        provenance: [{ source: 'existing_catalog', locator: `${skill.skillId}/${file.path}`, confidence: 0.85, evidence: 'explicit' }],
      });
      addEdge(draft, skillNode, id, 'contains', baseProv);
      if (kind === 'script') {
        seenScripts.add(file.path);
        // Script imports -> dependency edges.
        for (const requirement of skill.analysis.requirements) {
          if (
            requirement.kind === 'package' &&
            requirement.provenance.some((p) => p.source === 'script_analysis' && p.locator.startsWith(file.path))
          ) {
            const target = addRequirementNode(draft, requirement);
            addEdge(draft, id, target.id, requirement.optional ? 'optional_requires' : 'requires', requirement.provenance, {
              required: !requirement.optional,
              note: requirement.spec,
            });
          }
        }
      }
    }
    for (const script of workflowScripts(skill.files)) {
      if (seenScripts.has(script)) continue;
      const id = nodeId.script(skill.skillId, script);
      addNode(draft, {
        id, kind: 'script', label: script.split('/').pop() ?? script, metadata: { path: script },
        owner: { skillId: skill.skillId, ...(skill.pluginId ? { pluginId: skill.pluginId } : {}) },
        provenance: [{ source: 'existing_catalog', locator: `${skill.skillId}/${script}`, confidence: 0.75, evidence: 'inferred' }],
      });
      addEdge(draft, skillNode, id, 'contains', baseProv);
    }

    for (const workflow of skill.workflows) {
      const workflowNode = nodeId.workflow(skill.skillId, workflow.id);
      addNode(draft, {
        id: workflowNode,
        kind: 'workflow',
        label: workflow.title,
        description: workflow.description,
        owner: { skillId: skill.skillId, workflowId: workflow.id, ...(skill.pluginId ? { pluginId: skill.pluginId } : {}) },
        metadata: metadata({
          intent: workflow.intent,
          source: workflow.source,
          optional: workflow.optional,
          scriptCount: workflow.scripts.length,
          ...(workflow.environmentProfileId ? { environmentProfileId: workflow.environmentProfileId } : {}),
          scripts: [...workflow.scripts],
          outputs: [...workflow.outputs],
          verification: [...workflow.verification],
          commands: workflow.commands.slice(0, 20).map((command) => ({
            command: command.command,
            intent: command.intent,
            risk: command.risk,
            network: command.network,
            installs: command.installs,
            destructive: command.destructive,
            requires: [...command.requires],
            ...(command.script ? { script: command.script } : {}),
            language: command.language,
            illustrative: command.illustrative,
            reason: command.reason,
            locator: command.provenance.locator,
            commandSource: command.provenance.source,
            evidence: command.provenance.evidence,
            confidence: command.provenance.confidence,
          })),
        }),
        provenance: workflow.provenance,
      });
      addEdge(draft, skillNode, workflowNode, 'provides', workflow.provenance);
      addEdge(draft, workflowNode, skillNode, 'depends_on', workflow.provenance, { required: false });

      for (const requirement of workflow.requirements) {
        const target = addRequirementNode(draft, requirement);
        addEdge(draft, workflowNode, target.id, requirement.optional ? 'optional_requires' : 'requires', requirement.provenance, {
          required: !requirement.optional,
          note: `${requirement.evidence}: ${requirement.reason}${requirement.spec ? ` (${requirement.spec})` : ''}`,
        });
      }
      for (const script of workflow.scripts) {
        const scriptNode = nodeId.script(skill.skillId, script);
        addNode(draft, {
          id: scriptNode,
          kind: 'script',
          label: script.split('/').pop() ?? script,
          metadata: { path: script },
          owner: { skillId: skill.skillId, workflowId: workflow.id, ...(skill.pluginId ? { pluginId: skill.pluginId } : {}) },
          provenance: [{ source: 'existing_catalog', locator: `${skill.skillId}/${script}`, confidence: 0.8, evidence: 'explicit' }],
        });
        addEdge(draft, workflowNode, scriptNode, 'uses', workflow.provenance);
        addEdge(draft, skillNode, scriptNode, 'contains', baseProv);
      }
      workflow.verification.forEach((command, index) => {
        const verificationNode = nodeId.verification(skill.skillId, workflow.id, index);
        addNode(draft, {
          id: verificationNode,
          kind: 'verification',
          label: command.length > 80 ? `${command.slice(0, 77)}...` : command,
          metadata: { command },
          owner: { skillId: skill.skillId, workflowId: workflow.id },
          provenance: workflow.provenance,
        });
        addEdge(draft, workflowNode, verificationNode, 'verifies', workflow.provenance);
      });
      workflow.outputs.forEach((output) => {
        const artifactNode = nodeId.artifact(`${skill.skillId}:${output}`);
        addNode(draft, {
          id: artifactNode,
          kind: 'artifact',
          label: output,
          metadata: { path: output },
          owner: { skillId: skill.skillId, workflowId: workflow.id },
          provenance: workflow.provenance,
        });
        addEdge(draft, workflowNode, artifactNode, 'produces', workflow.provenance);
      });

      // Link manifest environment profiles when declared.
      if (workflow.environmentProfileId) {
        const profileId = workflow.environmentProfileId;
        const profileNode = nodeId.environmentProfile(skill.skillId, workflow.id, profileId);
        addNode(draft, {
          id: profileNode,
          kind: 'environment_profile',
          label: profileId,
          owner: { skillId: skill.skillId, workflowId: workflow.id },
          metadata: { id: profileId },
          provenance: workflow.provenance,
        });
        addEdge(draft, workflowNode, profileNode, 'uses', workflow.provenance);
      }
    }
  }

  for (const tool of input.tools ?? []) {
    const id = nodeId.tool(tool.kind, tool.name);
    const prov: CapabilityProvenance[] = [{
      source: 'existing_catalog',
      locator: tool.source ?? `tool:${tool.kind}:${tool.name}`,
      confidence: 0.9,
      evidence: 'explicit',
    }];
    addNode(draft, {
      id,
      kind: tool.kind === 'mcp' ? 'mcp_tool' : tool.kind === 'generated' ? 'generated_tool' : 'tool',
      label: tool.name,
      description: tool.description,
      ...(tool.version ? { version: tool.version } : {}),
      metadata: metadata({
        toolKind: tool.kind,
        ...(tool.runtime ? { runtime: tool.runtime } : {}),
        ...(tool.approval ? { approval: tool.approval } : {}),
        ...(tool.timeoutMs ? { timeoutMs: tool.timeoutMs } : {}),
        ...(typeof tool.idempotent === 'boolean' ? { idempotent: tool.idempotent } : {}),
        ...(tool.testStatus ? { testStatus: tool.testStatus } : {}),
        ...(tool.health ? { health: tool.health } : {}),
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      }),
      provenance: prov,
    });
    for (const capability of tool.capabilities ?? []) {
      const target = refToNode(draft, capability, tool.source ?? `tool:${tool.kind}:${tool.name}`);
      addEdge(draft, id, target, 'provides', prov);
    }
    for (const dependency of tool.dependencies ?? []) {
      const target = dependency.includes(':')
        ? refToNode(draft, dependency, tool.source ?? `tool:${tool.kind}:${tool.name}`)
        : refToNode(draft, `dependency:any:${dependency}`, tool.source ?? `tool:${tool.kind}:${tool.name}`);
      addEdge(draft, id, target, 'requires', prov, { required: true });
    }
  }

  // Promise-like compatibility notes: tool capabilities can substitute tool
  // dependencies with the same label only when explicitly marked by callers;
  // none are invented here.

  const nodeOrder = [...draft.nodes.keys()].sort();
  const nodes: Record<string, CapabilityNode> = {};
  for (const id of nodeOrder) nodes[id] = draft.nodes.get(id)!;
  const edges = [...draft.edges.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    version: CAPABILITY_FABRIC_VERSION,
    ...(input.generatedAt ? { generatedAt: input.generatedAt } : {}),
    nodes,
    edges,
    nodeOrder,
  };
}

// ---------------------------------------------------------------------------
// Query API
// ---------------------------------------------------------------------------

export interface GraphQueryOptions {
  readonly kinds?: readonly CapabilityEdgeKind[];
  readonly transitive?: boolean;
  readonly includeOptional?: boolean;
}

export class CapabilityGraphIndex {
  private readonly outgoingMap = new Map<string, CapabilityEdge[]>();
  private readonly incomingMap = new Map<string, CapabilityEdge[]>();

  constructor(readonly graph: CapabilityGraph) {
    for (const edge of graph.edges) {
      const out = this.outgoingMap.get(edge.from) ?? [];
      out.push(edge);
      this.outgoingMap.set(edge.from, out);
      const inc = this.incomingMap.get(edge.to) ?? [];
      inc.push(edge);
      this.incomingMap.set(edge.to, inc);
    }
  }

  node(id: string): CapabilityNode | undefined {
    return this.graph.nodes[id];
  }

  allNodes(): CapabilityNode[] {
    return this.graph.nodeOrder.map((id) => this.graph.nodes[id]).filter(Boolean);
  }

  outgoing(id: string, options: GraphQueryOptions = {}): CapabilityEdge[] {
    return (this.outgoingMap.get(id) ?? []).filter((edge) => this.edgeAllowed(edge, options));
  }

  incoming(id: string, options: GraphQueryOptions = {}): CapabilityEdge[] {
    return (this.incomingMap.get(id) ?? []).filter((edge) => this.edgeAllowed(edge, options));
  }

  private edgeAllowed(edge: CapabilityEdge, options: GraphQueryOptions): boolean {
    if (options.includeOptional === false && (!edge.required || edge.kind === 'optional_requires')) return false;
    if (options.kinds && !options.kinds.includes(edge.kind)) return false;
    return true;
  }

  dependenciesOf(id: string, options: GraphQueryOptions = {}): CapabilityNode[] {
    const kinds = options.kinds ?? (['requires', 'optional_requires', 'uses'] as CapabilityEdgeKind[]);
    const seen = new Set<string>();
    const result: CapabilityNode[] = [];
    const queue = [id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of this.outgoing(current, { ...options, kinds })) {
        if (seen.has(edge.to)) continue;
        seen.add(edge.to);
        const node = this.node(edge.to);
        if (node) result.push(node);
        if (options.transitive !== false) queue.push(edge.to);
      }
    }
    return result;
  }

  dependentsOf(id: string, options: GraphQueryOptions = {}): CapabilityNode[] {
    const seen = new Set<string>();
    const result: CapabilityNode[] = [];
    const queue = [id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of this.incoming(current, options)) {
        if (seen.has(edge.from)) continue;
        seen.add(edge.from);
        const node = this.node(edge.from);
        if (node) result.push(node);
        if (options.transitive !== false) queue.push(edge.from);
      }
    }
    return result;
  }

  findByKind(...kinds: CapabilityNodeKind[]): CapabilityNode[] {
    return this.allNodes().filter((node) => kinds.includes(node.kind));
  }

  /** Lexical discovery with exact/name boosts; deterministic ordering. */
  findByText(query: string, options: { kinds?: readonly CapabilityNodeKind[]; limit?: number } = {}): CapabilityNode[] {
    const tokens = query.toLowerCase().split(/[^a-z0-9_.+-]+/).filter((token) => token.length > 1);
    if (tokens.length === 0) return [];
    const scored: { node: CapabilityNode; score: number }[] = [];
    for (const node of this.allNodes()) {
      if (options.kinds && !options.kinds.includes(node.kind)) continue;
      const haystack = `${node.id} ${node.label} ${node.description ?? ''} ${JSON.stringify(node.metadata)}`.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (node.label.toLowerCase() === token) score += 8;
        else if (node.label.toLowerCase().includes(token)) score += 4;
        if (node.id.toLowerCase().includes(token)) score += 2;
        if ((node.description ?? '').toLowerCase().includes(token)) score += 1;
        if (haystack.includes(token)) score += 0.5;
      }
      if (score > 0) scored.push({ node, score });
    }
    return scored
      .sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id))
      .slice(0, options.limit ?? 20)
      .map((entry) => entry.node);
  }

  workflowsForSkill(skillId: string): CapabilityNode[] {
    return this.outgoing(nodeId.skill(skillId), { kinds: ['provides'] })
      .map((edge) => this.node(edge.to))
      .filter((node): node is CapabilityNode => node?.kind === 'workflow');
  }

  validate(): string[] {
    const issues: string[] = [];
    for (const edge of this.graph.edges) {
      if (!this.graph.nodes[edge.from]) issues.push(`dangling edge source: ${edge.id}`);
      if (!this.graph.nodes[edge.to]) issues.push(`dangling edge target: ${edge.id}`);
    }
    for (const node of this.allNodes()) {
      if (node.kind === 'workflow' && !node.owner?.skillId) issues.push(`workflow without owner: ${node.id}`);
      if (node.kind !== 'workflow' && node.kind !== 'verification' && !node.provenance.length) {
        issues.push(`node without provenance: ${node.id}`);
      }
    }
    return issues;
  }

  stats(): Record<string, number> {
    const byKind: Record<string, number> = {};
    for (const node of this.allNodes()) byKind[node.kind] = (byKind[node.kind] ?? 0) + 1;
    byKind.edges = this.graph.edges.length;
    return byKind;
  }

  subgraph(rootIds: readonly string[], depth = 2): CapabilityGraph {
    const selected = new Set<string>();
    let frontier = [...rootIds].filter((id) => Boolean(this.graph.nodes[id]));
    for (const id of frontier) selected.add(id);
    for (let level = 0; level < depth; level++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of this.outgoing(id, { includeOptional: true })) {
          if (!selected.has(edge.to) && this.graph.nodes[edge.to]) {
            selected.add(edge.to);
            next.push(edge.to);
          }
        }
        for (const edge of this.incoming(id, { includeOptional: true })) {
          if (!selected.has(edge.from) && this.graph.nodes[edge.from]) {
            selected.add(edge.from);
            next.push(edge.from);
          }
        }
      }
      frontier = next;
    }
    const nodeOrder = [...selected].sort();
    const nodes: Record<string, CapabilityNode> = {};
    for (const id of nodeOrder) nodes[id] = this.graph.nodes[id];
    return {
      ...this.graph,
      nodes,
      nodeOrder,
      edges: this.graph.edges.filter((edge) => selected.has(edge.from) && selected.has(edge.to)),
    };
  }
}

export function indexCapabilityGraph(graph: CapabilityGraph): CapabilityGraphIndex {
  return new CapabilityGraphIndex(graph);
}

/** Parse a tool capability reference without inventing dependencies. */
export function parseCapabilityReference(ref: string): { kind: CapabilityNodeKind; name: string; ecosystem?: string } | undefined {
  const [prefix, ...rest] = ref.split(':');
  if (!prefix || rest.length === 0) return undefined;
  if (prefix === 'runtime') return { kind: 'runtime', name: rest.join(':') };
  if (prefix === 'dependency' || prefix === 'package') {
    return rest.length >= 2
      ? { kind: 'dependency', ecosystem: rest[0], name: rest.slice(1).join(':') }
      : { kind: 'dependency', ecosystem: 'any', name: rest.join(':') };
  }
  if (prefix === 'credential') return { kind: 'credential', name: rest.join(':') };
  if (prefix === 'hardware') return { kind: 'hardware', name: rest.join(':') };
  if (prefix === 'network') return { kind: 'network', name: rest.join(':') };
  if (prefix === 'service') return { kind: 'service', name: rest.join(':') };
  if (prefix === 'toolchain') return { kind: 'toolchain', name: rest.join(':') };
  if (prefix === 'package_manager') return { kind: 'package_manager', name: rest.join(':') };
  return undefined;
}

export function allFilesKindForDoctor(path: string): ReturnType<typeof resourceKind> {
  return resourceKind(path);
}
