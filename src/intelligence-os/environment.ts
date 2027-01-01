/**
 * Pillar 2 — Environment Twin.
 *
 * A versioned, evidence-backed graph of a workspace. Project Brain owns source
 * indexing and retrieval; this module owns the *typed* relationships and their
 * provenance, plus the questions agents actually ask: what changed, what does
 * it affect, which tests must rerun, and which stored facts went stale.
 *
 * Change detection compares content hashes, never size or mtime alone. A
 * same-size edit with a preserved mtime is still a change.
 */

import type {
  ChangeImpact,
  EnvironmentEdge,
  EnvironmentEdgeKind,
  EnvironmentGraph,
  EnvironmentNode,
  EnvironmentNodeKind,
  EnvironmentScanInput,
  FileFingerprint,
  Freshness,
  Provenance,
} from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { hashJson, hashText, refusal, unique } from './util';

const TRANSITIVE_EDGES: readonly EnvironmentEdgeKind[] = ['imports', 'depends_on', 'calls', 'implements', 'affects', 'contains', 'configures'];

export interface EnvironmentChangeSet {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly modified: readonly string[];
  readonly unchanged: readonly string[];
  /** Paths whose metadata looked equal but content differed. */
  readonly metadataTrap: readonly string[];
}

export function fingerprint(path: string, content: string, mtimeMs: number): FileFingerprint {
  return { path, sha256: hashText(content), bytes: content.length, mtimeMs };
}

export function detectEnvironmentChanges(
  previous: readonly FileFingerprint[],
  current: readonly FileFingerprint[],
): EnvironmentChangeSet {
  const before = new Map(previous.map((file) => [file.path, file]));
  const after = new Map(current.map((file) => [file.path, file]));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  const unchanged: string[] = [];
  const metadataTrap: string[] = [];
  for (const [path, file] of after) {
    const old = before.get(path);
    if (!old) {
      added.push(path);
      continue;
    }
    if (old.sha256 === file.sha256) {
      unchanged.push(path);
      continue;
    }
    modified.push(path);
    if (old.bytes === file.bytes && old.mtimeMs === file.mtimeMs) metadataTrap.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) removed.push(path);
  return { added, removed, modified, unchanged, metadataTrap };
}

export function buildEnvironment(input: EnvironmentScanInput, id: string): EnvironmentGraph {
  const revision = input.revision;
  const nodes = input.nodes.map((node) => ({ ...node, revision }));
  const edges = input.edges.map((edge) => ({ ...edge }));
  return {
    id,
    projectId: input.projectId,
    tenantId: input.tenantId,
    revision,
    createdAt: input.now,
    files: [...input.files],
    nodes,
    edges,
  };
}

export function environmentNode(
  kind: EnvironmentNodeKind,
  key: string,
  label: string,
  path: string | null,
  provenance: Provenance,
  revision: string,
  data: EnvironmentNode['data'] = {},
): EnvironmentNode {
  return {
    id: `env_${kind}_${hashText(`${kind}\u0000${key}`).slice(0, 12)}`,
    kind,
    key,
    label,
    path,
    provenance,
    revision,
    data,
  };
}

export function environmentEdge(
  kind: EnvironmentEdgeKind,
  from: string,
  to: string,
  provenance: Provenance,
): EnvironmentEdge {
  return {
    id: `edge_${kind}_${hashText(`${kind}\u0000${from}\u0000${to}`).slice(0, 12)}`,
    kind,
    from,
    to,
    provenance,
  };
}

export function outbound(graph: EnvironmentGraph, nodeId: string, kinds?: readonly EnvironmentEdgeKind[]): readonly EnvironmentEdge[] {
  return graph.edges.filter((edge) => edge.from === nodeId && (!kinds || kinds.includes(edge.kind)));
}

export function inbound(graph: EnvironmentGraph, nodeId: string, kinds?: readonly EnvironmentEdgeKind[]): readonly EnvironmentEdge[] {
  return graph.edges.filter((edge) => edge.to === nodeId && (!kinds || kinds.includes(edge.kind)));
}

/** Transitive closure along forward edges. Cycles terminate via the visited set. */
export function dependenciesOf(graph: EnvironmentGraph, nodeId: string): readonly string[] {
  const seen = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    for (const edge of floatEdges(graph, current, 'forward')) {
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return [...seen];
}

function floatEdges(graph: EnvironmentGraph, nodeId: string, direction: 'forward' | 'back'): readonly EnvironmentEdge[] {
  const relevant = graph.edges.filter((edge) =>
    TRANSITIVE_EDGES.includes(edge.kind) &&
    (direction === 'forward' ? edge.from === nodeId : edge.to === nodeId),
  );
  return relevant;
}

/** Everything that could be affected by a change to `nodeId`. */
export function dependentsOf(graph: EnvironmentGraph, nodeId: string): readonly string[] {
  const seen = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    for (const edge of floatEdges(graph, current, 'back')) {
      if (seen.has(edge.from)) continue;
      seen.add(edge.from);
      queue.push(edge.from);
    }
  }
  return [...seen];
}

/**
 * Deterministic impact analysis. Model reasoning may interpret this, but the
 * graph itself is derived from imports/tests; a model never invents an edge.
 */
export function predictImpact(graph: EnvironmentGraph, changedPaths: readonly string[]): ChangeImpact {
  const changedNodes = graph.nodes.filter((node) => node.path !== null && changedPaths.includes(node.path));
  const changedIds = new Set(changedNodes.map((node) => node.id));
  const affected = new Set<string>();
  const reasons: string[] = [];
  for (const node of changedNodes) {
    for (const dependent of dependentsOf(graph, node.id)) {
      affected.add(dependent);
    }
    reasons.push(`${node.key} changed`);
  }
  for (const edge of graph.edges) {
    if (edge.kind === 'affects' && changedIds.has(edge.from)) {
      affected.add(edge.to);
      reasons.push(`${edge.from} affects ${edge.to}`);
    }
  }
  const affectedIds = new Set([...changedIds, ...affected]);
  const testsToRun = graph.nodes
    .filter((node) => node.kind === 'test')
    .filter((test) => {
      if (affectedIds.has(test.id)) return true;
      // A test covers its target: the edge points from the test to the code.
      return outbound(graph, test.id, ['tests']).some((edge) => affectedIds.has(edge.to));
    })
    .map((test) => test.key);
  const staleFacts = graph.nodes
    .filter((node) => node.provenance.sourceRevision !== graph.revision)
    .map((node) => node.id);
  return {
    changed: [...changedIds],
    affected: [...affected],
    testsToRun: unique(testsToRun),
    staleFacts,
    reasons: unique(reasons),
  };
}

export function freshnessOf(graph: EnvironmentGraph, current: readonly FileFingerprint[]): Freshness {
  const now = new Map(current.map((file) => [file.path, file.sha256]));
  if (graph.files.length === 0 && current.length === 0) return 'fresh';
  for (const file of graph.files) {
    const actual = now.get(file.path);
    if (actual === undefined || actual !== file.sha256) return 'stale';
  }
  if (current.length !== graph.files.length) return 'stale';
  if (graph.nodes.some((node) => node.provenance.sourceRevision !== graph.revision)) return 'stale';
  return 'fresh';
}

export interface EnvironmentQuery {
  readonly kinds?: readonly EnvironmentNodeKind[];
  readonly pathPrefix?: string;
  readonly text?: string;
  readonly limit?: number;
}

/** Revision-aware retrieval for agent use: structured, bounded, evidence-tagged. */
export function queryEnvironment(graph: EnvironmentGraph, query: EnvironmentQuery): readonly EnvironmentNode[] {
  const text = query.text?.toLowerCase();
  return graph.nodes
    .filter((node) => !query.kinds || query.kinds.includes(node.kind))
    .filter((node) => !query.pathPrefix || (node.path ?? '').startsWith(query.pathPrefix))
    .filter((node) => !text || `${node.key} ${node.label}`.toLowerCase().includes(text))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, query.limit ?? 50);
}

export function resolveSymbol(graph: EnvironmentGraph, symbol: string): readonly EnvironmentNode[] {
  return graph.nodes.filter(
    (node) => node.kind === 'symbol' && (node.key === symbol || node.key.endsWith(`#${symbol}`) || node.label === symbol),
  );
}

export function diffEnvironments(before: EnvironmentGraph, after: EnvironmentGraph): EnvironmentChangeSet {
  return detectEnvironmentChanges(before.files, after.files);
}

export class EnvironmentTwin {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
  ) {}

  record(input: EnvironmentScanInput): EnvironmentGraph {
    const previous = this.latest(input.projectId, input.tenantId);
    const graph = buildEnvironment(input, this.ports.nextId('env'));
    this.store.put('environments', graph.id, graph);
    const changes = previous ? detectEnvironmentChanges(previous.files, graph.files) : null;
    journalEvent(this.store, input.now, 'environment_updated', `Environment ${input.projectId} @ ${input.revision}`, {
      payload: {
        nodes: graph.nodes.length,
        edges: graph.edges.length,
        added: changes?.added.length ?? graph.files.length,
        modified: changes?.modified.length ?? 0,
        metadataTrap: changes?.metadataTrap.length ?? 0,
      },
    });
    return graph;
  }

  latest(projectId: string, tenantId: string): EnvironmentGraph | null {
    const graphs = this.store
      .list('environments')
      .filter((graph) => graph.projectId === projectId && graph.tenantId === tenantId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return graphs[0] ?? null;
  }

  get(graphId: string, tenantId: string): EnvironmentGraph | null {
    const graph = this.store.get('environments', graphId);
    return graph && graph.tenantId === tenantId ? graph : null;
  }

  impact(graphId: string, tenantId: string, changedPaths: readonly string[]): ChangeImpact | null {
    const graph = this.get(graphId, tenantId);
    return graph ? predictImpact(graph, changedPaths) : null;
  }

  freshness(graphId: string, tenantId: string, current: readonly FileFingerprint[]): Freshness {
    const graph = this.get(graphId, tenantId);
    if (!graph) return 'unknown';
    return freshnessOf(graph, current);
  }

  /** Record a model hypothesis as a node without promoting it to observed fact. */
  hypothesize(projectId: string, tenantId: string, key: string, label: string, confidence: number): EnvironmentNode | null {
    const graph = this.latest(projectId, tenantId);
    if (!graph) return null;
    const at = this.ports.clock.now();
    const node = environmentNode('observation', key, label, null, {
      fact: 'hypothesis',
      method: 'model_interpretation',
      confidence,
      observedAt: at,
      sourceRevision: graph.revision,
      contentHash: null,
    }, graph.revision);
    this.store.put('environments', graph.id, { ...graph, nodes: [...graph.nodes, node] });
    return node;
  }
}
