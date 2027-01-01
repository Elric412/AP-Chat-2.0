/**
 * Versioned Swarm checkpoint (Phase 0).
 *
 * One checkpoint belongs to one logical run. It restores the graph,
 * artifacts, verdicts and blackboard so a downstream node sees the same
 * accepted evidence it would have seen without an interruption.
 *
 * Version 1 checkpoints (task+model keyed, bare text) are never trusted:
 * they carry no verdict or artifact, so parsing rejects them and the run
 * starts fresh. That is the deliberate invalidation policy.
 *
 * A fingerprint proves identity, not authorization. Ownership is checked
 * against the durable run record on the server and the run id on the client.
 */

import type { TokenUsage } from '../types/adapters';
import type { SwarmArtifact } from '../types/swarm/artifacts';
import type { BlackboardEntry } from '../types/swarm/blackboard';
import type { RunId, TaskId } from '../types/swarm/ids';
import type { SerializedGraph, TaskAttempt } from '../types/swarm/task-graph';
import type { VerificationResult } from '../types/swarm/verification';
import type { AgentNameAssignment } from '../types/swarm/agent-identity';
import { isVerifiedAccept } from '../types/swarm/verification';

export const SWARM_CHECKPOINT_VERSION = 2 as const;

/** Legacy v1 shape, kept only so old blobs are recognised and rejected. */
export interface LegacySwarmCheckpointV1 {
  version: 1;
  key: string;
  task: string;
  modelId: string;
  entries: Array<{ key: string; output: string }>;
  updatedAt: number;
}

export interface SwarmCheckpointEntry {
  taskId: TaskId;
  title: string;
  role: string | null;
  instruction: string;
  output: string;
  /** Canonical hash of the output; a mismatch rejects the entry on restore. */
  outputHash: string;
  tokenUsage: TokenUsage;
  finishedAt: number;
  artifact: SwarmArtifact | null;
  verdict: VerificationResult | null;
  /** True when verification produced no verdict (verification was off). */
  unverified?: boolean;
  attempts: TaskAttempt[];
  /** Organizer-assigned display name; optional for older checkpoints. */
  agentName?: AgentNameAssignment;
  /** Worker attempt fingerprint for the side-effect safety of a retry. */
  attemptFingerprint?: string;
  priorToolSideEffectsUnknown?: boolean;
}

export interface SwarmCheckpoint {
  version: typeof SWARM_CHECKPOINT_VERSION;
  runId: string;
  ownerUserId: string;
  isolationScope: string;
  rootTaskFingerprint: string;
  graphFingerprint: string;
  executionFingerprint: string;
  verificationPolicyFingerprint: string;
  sequence: number;
  updatedAt: number;
  // Legacy fields kept optional for type compatibility with older callers.
  key?: string;
  task?: string;
  modelId?: string;
  outputHashGuard?: string;
  entries: SwarmCheckpointEntry[];
  graph: SerializedGraph;
  blackboard: BlackboardEntry[];
  artifacts: SwarmArtifact[];
}

export interface SwarmCheckpointStore {
  load(id: string): Promise<SwarmCheckpoint | null>;
  save(checkpoint: SwarmCheckpoint): Promise<void>;
  clear(id: string): Promise<void>;
}

export interface CheckpointContext {
  runId: string;
  ownerUserId: string;
  rootTaskFingerprint: string;
  executionFingerprint: string;
  graphFingerprint: string;
}

const MAX_ENTRIES = 200;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function hashString(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
}

export function buildExecutionFingerprint(args: {
  parts?: string[];
  task?: string;
  modelId?: string;
  capabilities?: ReadonlyArray<string>;
  skills?: ReadonlyArray<string>;
  verificationPolicy?: string;
  personalization?: string | null;
  workspaceRevision?: string;
}): string {
  const parts: string[] = [];
  if (args.parts) parts.push(...args.parts);
  if (args.task) parts.push(`task:${args.task.trim()}`);
  if (args.modelId) parts.push(`model:${args.modelId}`);
  if (args.capabilities) parts.push(`caps:${[...args.capabilities].sort().join(',')}`);
  if (args.skills) parts.push(`skills:${[...args.skills].sort().join(',')}`);
  if (args.verificationPolicy) parts.push(`policy:${args.verificationPolicy}`);
  if (args.personalization) parts.push(`persona:${hashString(args.personalization)}`);
  if (args.workspaceRevision) parts.push(`ws:${args.workspaceRevision}`);
  const text = canonicalJson(parts);
  return `fp-${hashString(text)}-${hashString(`salt:${text}`)}`;
}

/** Fingerprint of the graph shape: ids, edges and each node's contract text. */
export function graphFingerprint(graph: SerializedGraph): string {
  const nodes = [...graph.nodes]
    .map((n) => ({
      id: String(n.id),
      role: n.agentRole ?? n.contract?.role ?? '',
      instruction: n.instruction ?? n.contract?.objective ?? '',
      dependsOn: [...(n.dependsOn ?? [])].map(String).sort(),
      fingerprint: n.fingerprint ?? '',
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const edges = [...graph.edges]
    .map((e) => `${String(e.from)}->${String(e.to)}:${e.kind}`)
    .sort();
  return `g-${hashString(canonicalJson({ nodes, edges }))}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTokenUsage(value: unknown): value is TokenUsage {
  if (!isRecord(value)) return false;
  return ['inputTokens', 'outputTokens', 'thinkingTokens', 'cachedTokens', 'totalTokens']
    .every((k) => typeof value[k] === 'number' && Number.isFinite(value[k] as number));
}

function isArtifact(value: unknown): value is SwarmArtifact {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.runId === 'string'
    && typeof value.taskId === 'string'
    && typeof value.type === 'string'
    && typeof value.timestamp === 'number'
    && 'payload' in value
    && typeof value.validationState === 'string';
}

function isVerdict(value: unknown): value is VerificationResult {
  if (!isRecord(value)) return false;
  const statuses = ['accepted', 'rejected', 'insufficient_evidence', 'contradictory', 'needs_followup', 'needs_replan'];
  return typeof value.status === 'string'
    && statuses.includes(value.status)
    && typeof value.decision === 'string'
    && typeof value.overallScore === 'number'
    && Array.isArray(value.gaps);
}

function isEntry(value: unknown): value is SwarmCheckpointEntry {
  if (!isRecord(value)) return false;
  if (typeof value.taskId !== 'string' || typeof value.instruction !== 'string') return false;
  if (typeof value.output !== 'string' || typeof value.outputHash !== 'string') return false;
  if (!isTokenUsage(value.tokenUsage)) return false;
  if (value.artifact != null && !isArtifact(value.artifact)) return false;
  if (value.verdict != null && !isVerdict(value.verdict)) return false;
  if (!Array.isArray(value.attempts)) return false;
  return true;
}

export function parseSwarmCheckpoint(raw: string): SwarmCheckpoint | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== SWARM_CHECKPOINT_VERSION) return null;
  if (typeof parsed.runId !== 'string' || !parsed.runId) return null;
  if (typeof parsed.ownerUserId !== 'string') return null;
  if (typeof parsed.rootTaskFingerprint !== 'string') return null;
  if (typeof parsed.graphFingerprint !== 'string') return null;
  if (typeof parsed.executionFingerprint !== 'string') return null;
  if (typeof parsed.sequence !== 'number' || !Number.isFinite(parsed.sequence)) return null;
  if (!Array.isArray(parsed.entries) || parsed.entries.length > MAX_ENTRIES) return null;
  if (!parsed.entries.every(isEntry)) return null;
  if (!isRecord(parsed.graph) || !Array.isArray(parsed.graph.nodes) || !Array.isArray(parsed.graph.edges)) return null;
  if (!Array.isArray(parsed.blackboard) || !Array.isArray(parsed.artifacts)) return null;
  if (!parsed.artifacts.every(isArtifact)) return null;
  const size = new TextEncoder().encode(raw).length;
  if (size > MAX_PAYLOAD_BYTES) return null;
  const checkpoint = parsed as unknown as SwarmCheckpoint;
  // Every entry's output must match its declared hash.
  for (const entry of checkpoint.entries) {
    if (hashString(entry.output) !== entry.outputHash) return null;
  }
  return checkpoint;
}

export function validateCheckpointForContext(
  checkpoint: SwarmCheckpoint,
  context: CheckpointContext,
): boolean {
  if (checkpoint.version !== SWARM_CHECKPOINT_VERSION) return false;
  if (checkpoint.runId !== context.runId) return false;
  if (checkpoint.ownerUserId !== context.ownerUserId) return false;
  if (checkpoint.isolationScope !== context.ownerUserId) return false;
  if (checkpoint.rootTaskFingerprint !== context.rootTaskFingerprint) return false;
  if (checkpoint.executionFingerprint !== context.executionFingerprint) return false;
  if (checkpoint.graphFingerprint !== context.graphFingerprint) return false;
  return true;
}

/** An entry is restorable as trusted only when its verdict is a strict accept. */
export function entryIsAccepted(entry: SwarmCheckpointEntry): boolean {
  if (entry.unverified === true) return false;
  return isVerifiedAccept(entry.verdict);
}

export function emptyCheckpoint(params: {
  runId: string;
  ownerUserId: string;
  rootTaskFingerprint: string;
  graphFingerprint: string;
  executionFingerprint: string;
  verificationPolicyFingerprint?: string;
  graph?: SerializedGraph;
}): SwarmCheckpoint {
  return {
    version: SWARM_CHECKPOINT_VERSION,
    runId: params.runId,
    ownerUserId: params.ownerUserId,
    isolationScope: params.ownerUserId,
    rootTaskFingerprint: params.rootTaskFingerprint,
    graphFingerprint: params.graphFingerprint,
    executionFingerprint: params.executionFingerprint,
    verificationPolicyFingerprint: params.verificationPolicyFingerprint ?? '',
    sequence: 0,
    updatedAt: Date.now(),
    entries: [],
    graph: params.graph ?? ({ id: '' as never, runId: params.runId as RunId, nodes: [], edges: [] } as SerializedGraph),
    blackboard: [],
    artifacts: [],
  };
}

export function withEntry(checkpoint: SwarmCheckpoint, entry: SwarmCheckpointEntry): SwarmCheckpoint {
  const stamped: SwarmCheckpointEntry = {
    ...entry,
    outputHash: entry.outputHash || hashString(entry.output),
  };
  return {
    ...checkpoint,
    sequence: checkpoint.sequence + 1,
    updatedAt: Date.now(),
    entries: [...checkpoint.entries.filter((e) => String(e.taskId) !== String(entry.taskId)), stamped].slice(-MAX_ENTRIES),
  };
}

export function findCheckpointEntry(
  checkpoint: SwarmCheckpoint | null | undefined,
  taskIdOrRole: string | null,
  instruction?: string,
): SwarmCheckpointEntry | null {
  if (!checkpoint || checkpoint.version !== SWARM_CHECKPOINT_VERSION) return null;
  if (!taskIdOrRole) return null;
  if (instruction === undefined) {
    return checkpoint.entries.find((e) => String(e.taskId) === taskIdOrRole) ?? null;
  }
  return checkpoint.entries.find(
    (e) => e.role === taskIdOrRole && e.instruction === instruction,
  ) ?? null;
}

/** Legacy key helpers, retained for callers that still name a store slot. */
export function checkpointKey(task: string, modelId: string): string {
  return `swarm:checkpoint:${hashString(`${modelId}\n${task.trim().toLowerCase()}`)}`;
}

export class MemoryCheckpointStore implements SwarmCheckpointStore {
  private readonly checkpoints = new Map<string, SwarmCheckpoint>();
  private writeChain: Promise<void> = Promise.resolve();
  durable = true;

  async load(id: string): Promise<SwarmCheckpoint | null> {
    const found = this.checkpoints.get(id);
    return found ? structuredClone(found) : null;
  }

  async save(checkpoint: SwarmCheckpoint): Promise<void> {
    const run = this.writeChain.then(async () => {
      const existing = this.checkpoints.get(checkpoint.runId);
      if (existing && existing.sequence > checkpoint.sequence) return;
      this.checkpoints.set(checkpoint.runId, structuredClone(checkpoint));
    });
    this.writeChain = run.catch(() => undefined);
    await run;
  }

  async clear(id: string): Promise<void> {
    this.checkpoints.delete(id);
  }
}

/**
 * Browser store over localStorage. A storage failure is reported through
 * `onDegraded` and the store keeps serving from memory for this session —
 * it never claims a reload will restore work it could not persist.
 */
export function browserCheckpointStore(
  storage: Storage | null = safeStorage(),
  onDegraded?: (message: string) => void,
): SwarmCheckpointStore & { readonly degraded: boolean } {
  const memory = new MemoryCheckpointStore();
  let degraded = !storage;
  if (!storage) onDegraded?.('Browser storage is unavailable; resume works only until this tab closes.');

  return {
    get degraded() { return degraded; },
    async load(id) {
      try {
        const raw = storage?.getItem(id);
        if (!raw) return memory.load(id);
        const parsed = parseSwarmCheckpoint(raw);
        if (parsed) return parsed;
        onDegraded?.('Saved Swarm checkpoint could not be read and was ignored.');
        return null;
      } catch {
        degraded = true;
        onDegraded?.('Browser storage could not be read; resume is degraded.');
        return memory.load(id);
      }
    },
    async save(checkpoint) {
      await memory.save(checkpoint);
      if (!storage) return;
      try {
        storage.setItem(checkpoint.runId, JSON.stringify(checkpoint));
      } catch (err) {
        degraded = true;
        const message = err instanceof Error ? err.message : String(err);
        onDegraded?.(`Browser storage could not save the Swarm checkpoint (${message}); resume is degraded.`);
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    async clear(id) {
      await memory.clear(id);
      try { storage?.removeItem(id); } catch { /* nothing to clean up */ }
    },
  };
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export { isVerifiedAccept };
