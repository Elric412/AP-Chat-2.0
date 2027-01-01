/**
 * Durable workspace service.
 *
 * Owns workspace identity, ownership, conversation attachment, policy,
 * snapshots/fork lifecycle and the structured event stream. Runtimes are
 * provided by `LocalWorkspaceRuntime`; this layer never runs processes itself.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { durableStore } from '../storage/durable-store';
import { autonomousWorkspacePolicy } from './autonomous-policy';
import { resolveDataDir } from '../storage/paths';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import type { ServerShellTaskStore } from '../shell/server-shell-tasks';
import { uuidv7 } from '../../lib/uuid';
import { LocalWorkspaceRuntime } from './local-runtime';
import { resolveWorkspaceRuntimeKind, type RemoteSandboxConfig } from './remote-sandbox';
import { VercelSandboxRuntime, type VercelSandboxRuntimeOptions } from './vercel-sandbox-runtime';
import {
  clampWorkspaceLimits,
  DEFAULT_WORKSPACE_LIMITS,
  DEFAULT_WORKSPACE_POLICY,
  sanitizeWorkspaceEventData,
  WorkspaceError,
  type WorkspaceEvent,
  type WorkspaceEventInput,
  type WorkspaceExecutionEnvironment,
  type WorkspaceLifecycleRecord,
  type WorkspaceLifecycleState,
  type WorkspaceLimits,
  type WorkspaceMergeChange,
  type WorkspaceMergeConflict,
  type WorkspaceMergeResult,
  type WorkspacePolicy,
  type WorkspacePruneResult,
  type WorkspaceRecord,
  type WorkspaceRuntime,
  type WorkspaceSnapshot,
} from '../../workspace/types';

export interface WorkspaceRegistryPort {
  load(): WorkspaceRecord[];
  put(record: WorkspaceRecord): void;
  remove(workspaceId: string): void;
}

export interface WorkspaceSandboxBindingPort {
  bindWorkspace(conversationId: string, rootDir: string, workspaceId: string): string;
  unbindWorkspace(conversationId: string): void;
  workspaceForConversation(conversationId: string): { workspaceId: string; rootDir: string } | null;
  setWorkspaceExecutionEnvironment?(workspaceId: string, environment: WorkspaceExecutionEnvironment | null): void;
}

export interface WorkspaceServiceOptions {
  readonly baseDir?: string;
  readonly registry?: WorkspaceRegistryPort;
  readonly sandbox?: WorkspaceSandboxBindingPort;
  /** Test seam: force the runtime kind and/or remote sandbox configuration. */
  readonly runtimeKind?: (policy: WorkspacePolicy) => 'local' | 'remote';
  readonly remoteSandboxConfig?: RemoteSandboxConfig;
  readonly acquireSandbox?: VercelSandboxRuntimeOptions['acquireSandbox'];
}

const WORKSPACE_ID_PATTERN = /^ws_[a-z0-9]{6,32}$/;
const CONVERSATION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_CONVERSATIONS_PER_WORKSPACE = 32;
const MAX_MEMORY_EVENTS = 1_500;
const MAX_LOG_EVENTS = 2_000;
const EVENTS_FILE = 'events.ndjson';

const defaultRegistry: WorkspaceRegistryPort = {
  load: () => durableStore.listIntelligenceRecords<WorkspaceRecord>('workspaces'),
  put: (record) => durableStore.putIntelligenceRecord('workspaces', record.workspaceId, record),
  remove: (workspaceId) => durableStore.removeIntelligenceRecord('workspaces', workspaceId),
};

export interface WorkspaceCreateInput {
  readonly name?: unknown;
  readonly projectId?: unknown;
  readonly repoPath?: unknown;
  readonly conversationId?: unknown;
  readonly policy?: unknown;
  readonly limits?: unknown;
}

export interface WorkspaceUpdateInput {
  readonly name?: unknown;
  readonly projectId?: unknown;
  readonly policy?: unknown;
  readonly limits?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePolicyPatch(raw: unknown): Partial<WorkspacePolicy> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new WorkspaceError('invalid_input', 'policy must be an object.');
  const out: Record<string, unknown> = {};
  if (raw.executionProfile !== undefined) {
    if (raw.executionProfile !== 'isolated' && raw.executionProfile !== 'trusted-local') {
      throw new WorkspaceError('invalid_input', 'policy.executionProfile must be "isolated" or "trusted-local".');
    }
    out.executionProfile = raw.executionProfile;
  }
  if (raw.networkMode !== undefined) {
    if (raw.networkMode !== 'restricted' && raw.networkMode !== 'open') {
      throw new WorkspaceError('invalid_input', 'policy.networkMode must be "restricted" or "open".');
    }
    out.networkMode = raw.networkMode;
  }
  if (raw.allowedHosts !== undefined) {
    if (!Array.isArray(raw.allowedHosts) || raw.allowedHosts.length > 50 || raw.allowedHosts.some((host) => typeof host !== 'string' || !/^[A-Za-z0-9.*_-]{1,253}$/.test(host))) {
      throw new WorkspaceError('invalid_input', 'policy.allowedHosts must be up to 50 hostnames.');
    }
    out.allowedHosts = raw.allowedHosts as string[];
  }
  for (const key of ['allowDependencyInstall', 'allowGitCommit', 'previewExposed', 'allowScriptTools'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new WorkspaceError('invalid_input', `policy.${key} must be a boolean.`);
    out[key] = value;
  }
  return out as Partial<WorkspacePolicy>;
}

function validateLimitsPatch(raw: unknown): WorkspaceLimits | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new WorkspaceError('invalid_input', 'limits must be an object.');
  const merged = { ...DEFAULT_WORKSPACE_LIMITS };
  for (const key of Object.keys(merged) as Array<keyof WorkspaceLimits>) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new WorkspaceError('invalid_input', `limits.${key} must be a number.`);
    merged[key] = value;
  }
  return clampWorkspaceLimits(merged);
}

function normalizeRecord(raw: unknown): WorkspaceRecord | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.workspaceId !== 'string' || !WORKSPACE_ID_PATTERN.test(raw.workspaceId)) return null;
  if (typeof raw.ownerId !== 'string' || !raw.ownerId) return null;
  const policyRaw = isPlainObject(raw.policy) ? raw.policy : {};
  const policy: WorkspacePolicy = {
    ...DEFAULT_WORKSPACE_POLICY,
    ...(policyRaw.executionProfile === 'trusted-local' || policyRaw.executionProfile === 'isolated' ? { executionProfile: policyRaw.executionProfile } : {}),
    ...(policyRaw.networkMode === 'open' || policyRaw.networkMode === 'restricted' ? { networkMode: policyRaw.networkMode } : {}),
    ...(Array.isArray(policyRaw.allowedHosts) ? { allowedHosts: policyRaw.allowedHosts.filter((host): host is string => typeof host === 'string') } : {}),
    ...(typeof policyRaw.allowDependencyInstall === 'boolean' ? { allowDependencyInstall: policyRaw.allowDependencyInstall } : {}),
    ...(typeof policyRaw.allowGitCommit === 'boolean' ? { allowGitCommit: policyRaw.allowGitCommit } : {}),
    ...(typeof policyRaw.previewExposed === 'boolean' ? { previewExposed: policyRaw.previewExposed } : {}),
    ...(typeof policyRaw.allowScriptTools === 'boolean' ? { allowScriptTools: policyRaw.allowScriptTools } : {}),
  };
  const limitsRaw = isPlainObject(raw.limits) ? raw.limits : {};
  const limits = clampWorkspaceLimits({
    timeoutMs: typeof limitsRaw.timeoutMs === 'number' ? limitsRaw.timeoutMs : DEFAULT_WORKSPACE_LIMITS.timeoutMs,
    maxOutputBytes: typeof limitsRaw.maxOutputBytes === 'number' ? limitsRaw.maxOutputBytes : DEFAULT_WORKSPACE_LIMITS.maxOutputBytes,
    maxFileBytes: typeof limitsRaw.maxFileBytes === 'number' ? limitsRaw.maxFileBytes : DEFAULT_WORKSPACE_LIMITS.maxFileBytes,
    maxDiskBytes: typeof limitsRaw.maxDiskBytes === 'number' ? limitsRaw.maxDiskBytes : DEFAULT_WORKSPACE_LIMITS.maxDiskBytes,
    maxProcesses: typeof limitsRaw.maxProcesses === 'number' ? limitsRaw.maxProcesses : DEFAULT_WORKSPACE_LIMITS.maxProcesses,
    memoryBytes: typeof limitsRaw.memoryBytes === 'number' ? limitsRaw.memoryBytes : DEFAULT_WORKSPACE_LIMITS.memoryBytes,
    cpuSeconds: typeof limitsRaw.cpuSeconds === 'number' ? limitsRaw.cpuSeconds : DEFAULT_WORKSPACE_LIMITS.cpuSeconds,
  });
  return {
    schemaVersion: 1,
    workspaceId: raw.workspaceId,
    ownerId: raw.ownerId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : 'Workspace',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    status: raw.status === 'suspended' ? 'suspended' : 'active',
    conversationIds: Array.isArray(raw.conversationIds)
      ? raw.conversationIds.filter((id): id is string => typeof id === 'string' && CONVERSATION_ID_PATTERN.test(id))
      : [],
    projectId: typeof raw.projectId === 'string' && raw.projectId.trim() ? raw.projectId.trim().slice(0, 128) : null,
    repoPath: typeof raw.repoPath === 'string' && raw.repoPath.trim() ? raw.repoPath.trim().slice(0, 512) : null,
    policy,
    limits,
    cwd: typeof raw.cwd === 'string' && raw.cwd.length <= 512 ? raw.cwd : '',
    lastIsolation: isPlainObject(raw.lastIsolation) ? raw.lastIsolation as unknown as WorkspaceRecord['lastIsolation'] : null,
    ...(raw.kind === 'fork' ? { kind: 'fork' as const } : { kind: 'persistent' as const }),
    parentWorkspaceId: typeof raw.parentWorkspaceId === 'string' && raw.parentWorkspaceId ? raw.parentWorkspaceId : null,
    ...(typeof raw.temporary === 'boolean' ? { temporary: raw.temporary } : {}),
    forkRunId: typeof raw.forkRunId === 'string' && raw.forkRunId ? raw.forkRunId : null,
    forkAgentId: typeof raw.forkAgentId === 'string' && raw.forkAgentId ? raw.forkAgentId : null,
    ...(typeof raw.lastUsedAt === 'number' && Number.isFinite(raw.lastUsedAt) ? { lastUsedAt: raw.lastUsedAt } : {}),
    ...(isPlainObject(raw.lifecycle) && typeof raw.lifecycle.state === 'string'
      ? {
          lifecycle: {
            state: raw.lifecycle.state as WorkspaceLifecycleState,
            reason: typeof raw.lifecycle.reason === 'string' ? raw.lifecycle.reason : null,
            checkedAt: typeof raw.lifecycle.checkedAt === 'number' ? raw.lifecycle.checkedAt : Date.now(),
            ...(typeof raw.lifecycle.revision === 'string' ? { revision: raw.lifecycle.revision } : {}),
          },
        }
      : {}),
  };
}

interface RuntimeEntry {
  readonly runtime: WorkspaceRuntime;
  readonly policyKey: string;
  readonly kind: 'local' | 'remote';
  /** Identity of this initialized runtime session, distinct from the workspace id. */
  readonly sessionId: string;
}

const REVISION_EXCLUDES: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.cache', '__pycache__', '.venv', 'venv', '.turbo',
]);
const MAX_REVISION_ENTRIES = 5_000;
const DEFAULT_TEMPORARY_WORKSPACE_TTL_MS = 6 * 60 * 60 * 1_000;
const MAX_MERGE_FILE_BYTES = 10 * 1024 * 1024;
const FORK_BASELINE_FILE = 'fork-baseline.json';

export interface ForkWorkspaceOptions {
  readonly temporary?: boolean;
  readonly runId?: string;
  readonly agentId?: string;
  readonly conversationId?: string;
}

export interface MergeForkOptions {
  /** Drop the fork without applying changes. */
  readonly discard?: boolean;
  /** Keep the fork after a clean merge. */
  readonly keepFork?: boolean;
}

export interface PruneWorkspacesOptions {
  readonly now?: number;
  readonly maxAgeMs?: number;
  readonly dryRun?: boolean;
  readonly ownerId?: string;
}

/** Stable sandbox conversation alias for one child agent's writable fork. */
export function forkConversationId(runId: string, agentId: string): string {
  const digest = createHash('sha256').update(`${runId}:${agentId}`).digest('hex').slice(0, 24);
  return `swarmfork_${digest}`;
}

export class WorkspaceService {
  private readonly baseDir: string;
  private readonly registry: WorkspaceRegistryPort;
  private readonly sandbox: WorkspaceSandboxBindingPort;
  private readonly runtimeKind: (policy: WorkspacePolicy) => 'local' | 'remote';
  private readonly remoteSandboxConfig?: RemoteSandboxConfig;
  private readonly acquireSandbox?: VercelSandboxRuntimeOptions['acquireSandbox'];
  private readonly runtimes = new Map<string, RuntimeEntry>();
  private readonly eventsByWorkspace = new Map<string, WorkspaceEvent[]>();
  private readonly subscribers = new Map<string, Set<(event: WorkspaceEvent) => void>>();
  private readonly eventLogCounts = new Map<string, number>();
  /** Forks that belong to a live child agent and must not be pruned. */
  private readonly activeForks = new Set<string>();
  /** Provisioned execution environments, keyed by workspace id. */
  private readonly executionEnvironments = new Map<string, WorkspaceExecutionEnvironment>();
  private initialized = false;

  constructor(options: WorkspaceServiceOptions = {}) {
    this.baseDir = path.resolve(options.baseDir ?? path.join(resolveDataDir(), 'workspaces'));
    this.registry = options.registry ?? defaultRegistry;
    this.sandbox = options.sandbox ?? serverSandbox;
    this.runtimeKind = options.runtimeKind ?? ((policy) => resolveWorkspaceRuntimeKind(policy));
    this.remoteSandboxConfig = options.remoteSandboxConfig;
    this.acquireSandbox = options.acquireSandbox;
    const problem = this.ensureBaseDir();
    if (problem) console.warn('[Workspace] storage directory is unavailable:', problem);
  }

  /** Create the workspace store directory; returns a problem instead of throwing. */
  private ensureBaseDir(): string | null {
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private requireBaseDir(): void {
    const problem = this.ensureBaseDir();
    if (problem) {
      throw new WorkspaceError('sandbox_unavailable', `Workspace storage is not writable on this host: ${problem}`);
    }
  }

  /** Reattach persisted conversations to their workspace roots. Idempotent. */
  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;
    if (this.ensureBaseDir()) return;
    for (const record of this.registry.load()) {
      const normalized = normalizeRecord(record);
      if (!normalized) continue;
      const dir = this.workspaceDir(normalized.workspaceId);
      const root = path.join(dir, 'root');
      try {
        fs.mkdirSync(root, { recursive: true });
      } catch {
        continue;
      }
      for (const conversationId of normalized.conversationIds) {
        try {
          this.sandbox.bindWorkspace(conversationId, root, normalized.workspaceId);
        } catch {
          // A malformed conversation id in an old record is skipped, not fatal.
        }
      }
    }
  }

  private workspaceDir(workspaceId: string): string {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      throw new WorkspaceError('invalid_input', 'Invalid workspace id.');
    }
    const dir = path.resolve(this.baseDir, workspaceId);
    const base = path.resolve(this.baseDir);
    if (!dir.startsWith(`${base}${path.sep}`)) {
      throw new WorkspaceError('invalid_path', 'Workspace directory escapes the workspace store.');
    }
    return dir;
  }

  workspaceRoot(workspaceId: string): string {
    return path.join(this.workspaceDir(workspaceId), 'root');
  }

  workspaceControlDir(workspaceId: string): string {
    return this.workspaceDir(workspaceId);
  }

  /** Shared immutable runtime store (reusable across workspaces in this service). */
  environmentStoreRoot(): string {
    return path.join(this.baseDir, '_environments', 'runtimes');
  }

  /** Shared download/package cache; never stores mutable project dependency trees. */
  environmentCacheRoot(): string {
    return path.join(this.baseDir, '_environments', 'cache');
  }

  environmentControlRoot(): string {
    return path.join(this.baseDir, '_environments', 'control');
  }

  /** Apply a provisioned environment at the runtime and legacy-sandbox boundaries. */
  setWorkspaceExecutionEnvironment(workspaceId: string, environment: WorkspaceExecutionEnvironment | null): void {
    if (environment) this.executionEnvironments.set(workspaceId, environment);
    else this.executionEnvironments.delete(workspaceId);
    const cached = this.runtimes.get(workspaceId);
    try { cached?.runtime.setExecutionEnvironment?.(environment); } catch { /* runtime may be remote */ }
    try { this.sandbox.setWorkspaceExecutionEnvironment?.(workspaceId, environment); } catch { /* binding is best effort */ }
  }

  executionEnvironmentForWorkspace(workspaceId: string): WorkspaceExecutionEnvironment | null {
    return this.executionEnvironments.get(workspaceId) ?? null;
  }

  executionEnvironmentForConversation(conversationId: string): WorkspaceExecutionEnvironment | null {
    const binding = this.sandbox.workspaceForConversation(conversationId);
    return binding ? this.executionEnvironments.get(binding.workspaceId) ?? null : null;
  }

  private loadRecord(workspaceId: string): WorkspaceRecord | null {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) return null;
    const raw = this.registry.load();
    const found = raw.find((record) => record.workspaceId === workspaceId);
    return found ? normalizeRecord(found) : null;
  }

  private ownedRecord(userId: string, workspaceId: string): WorkspaceRecord {
    const record = this.loadRecord(workspaceId);
    if (!record || record.ownerId !== userId) {
      throw new WorkspaceError('not_found', 'Workspace not found.');
    }
    return record;
  }

  private saveRecord(record: WorkspaceRecord): void {
    this.registry.put(record);
  }

  private eventFile(workspaceId: string): string {
    return path.join(this.workspaceDir(workspaceId), EVENTS_FILE);
  }

  private subscribeWorkspace(workspaceId: string, listener: (event: WorkspaceEvent) => void): () => void {
    let set = this.subscribers.get(workspaceId);
    if (!set) {
      set = new Set();
      this.subscribers.set(workspaceId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.subscribers.delete(workspaceId);
    };
  }

  emit(workspaceId: string, input: WorkspaceEventInput): WorkspaceEvent {
    const event: WorkspaceEvent = {
      ...input,
      id: uuidv7(),
      workspaceId,
      at: Date.now(),
      ...(input.data ? { data: sanitizeWorkspaceEventData(input.data) } : {}),
    };
    let list = this.eventsByWorkspace.get(workspaceId);
    if (!list) {
      list = [];
      this.eventsByWorkspace.set(workspaceId, list);
    }
    list.push(event);
    if (list.length > MAX_MEMORY_EVENTS) list.splice(0, list.length - MAX_MEMORY_EVENTS);
    this.appendEventFile(workspaceId, event);
    const subscribers = this.subscribers.get(workspaceId);
    if (subscribers) {
      for (const listener of subscribers) {
        try { listener(event); } catch { /* a dead subscriber cannot break execution */ }
      }
    }
    return event;
  }

  private appendEventFile(workspaceId: string, event: WorkspaceEvent): void {
    try {
      const dir = this.workspaceDir(workspaceId);
      fs.mkdirSync(dir, { recursive: true });
      const file = this.eventFile(workspaceId);
      fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf-8');
      const count = (this.eventLogCounts.get(workspaceId) ?? 0) + 1;
      if (count > MAX_LOG_EVENTS) {
        const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean);
        const kept = lines.slice(-Math.floor(MAX_LOG_EVENTS / 2));
        fs.writeFileSync(file, `${kept.join('\n')}\n`, 'utf-8');
        this.eventLogCounts.set(workspaceId, kept.length);
      } else {
        this.eventLogCounts.set(workspaceId, count);
      }
    } catch {
      // Event durability degrades without affecting execution.
    }
  }

  listEvents(userId: string, workspaceId: string, options: { limit?: number; since?: number } = {}): WorkspaceEvent[] {
    this.ownedRecord(userId, workspaceId);
    const limit = Math.max(1, Math.min(1_000, Math.trunc(options.limit ?? 200)));
    const inMemory = this.eventsByWorkspace.get(workspaceId);
    if (!inMemory) {
      // Hydrate history from disk once after a restart.
      const loaded: WorkspaceEvent[] = [];
      try {
        const raw = fs.readFileSync(this.eventFile(workspaceId), 'utf-8');
        for (const line of raw.split('\n').slice(-MAX_MEMORY_EVENTS)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as WorkspaceEvent;
            if (parsed && typeof parsed.id === 'string' && typeof parsed.at === 'number') loaded.push(parsed);
          } catch { /* torn tail line */ }
        }
      } catch {
        // no event history yet
      }
      this.eventsByWorkspace.set(workspaceId, loaded);
    }
    const events = this.eventsByWorkspace.get(workspaceId) ?? [];
    return events
      .filter((event) => (options.since === undefined ? true : event.at > options.since || (event.at === options.since && false)))
      .slice(-limit);
  }

  subscribe(userId: string, workspaceId: string, listener: (event: WorkspaceEvent) => void): () => void {
    this.ownedRecord(userId, workspaceId);
    return this.subscribeWorkspace(workspaceId, listener);
  }

  private policyKey(policy: WorkspacePolicy, limits: WorkspaceLimits): string {
    return JSON.stringify({ policy, limits });
  }

  private runtimeFor(record: WorkspaceRecord): WorkspaceRuntime {
    const key = this.policyKey(record.policy, record.limits);
    const kind = this.runtimeKind(record.policy);
    const cached = this.runtimes.get(record.workspaceId);
    if (cached && cached.policyKey === key && cached.kind === kind) return cached.runtime;
    if (cached) {
      // A policy or limit change stops running processes so the new limits and
      // isolation profile apply uniformly to everything the workspace does next.
      cached.runtime.cleanup();
      this.runtimes.delete(record.workspaceId);
    }
    const common = {
      workspaceId: record.workspaceId,
      workspaceDir: this.workspaceDir(record.workspaceId),
      policy: record.policy,
      limits: record.limits,
      cwd: record.cwd,
      eventSink: (event: WorkspaceEventInput) => {
        this.emit(record.workspaceId, event);
      },
    };
    const runtime: WorkspaceRuntime = kind === 'remote'
      ? new VercelSandboxRuntime({
          ...common,
          ...(this.remoteSandboxConfig ? { config: this.remoteSandboxConfig } : {}),
          ...(this.acquireSandbox ? { acquireSandbox: this.acquireSandbox } : {}),
        })
      : new LocalWorkspaceRuntime(common);
    if (record.status === 'suspended') runtime.suspend();
    this.runtimes.set(record.workspaceId, { runtime, policyKey: key, kind, sessionId: `rt_${uuidv7().replace(/-/g, '').slice(0, 16)}` });
    const boundEnvironment = this.executionEnvironments.get(record.workspaceId) ?? null;
    if (boundEnvironment) runtime.setExecutionEnvironment?.(boundEnvironment);
    return runtime;
  }

  /** Runtime session identity for an initialized workspace runtime. */
  runtimeSessionFor(workspaceId: string): string | null {
    const record = this.loadRecord(workspaceId);
    if (!record) return null;
    this.runtimeFor(record);
    return this.runtimes.get(workspaceId)?.sessionId ?? null;
  }

  runtimeBackendFor(workspaceId: string): 'local' | 'remote' {
    const record = this.loadRecord(workspaceId);
    if (!record) return 'local';
    this.runtimeFor(record);
    return this.runtimes.get(workspaceId)?.kind ?? 'local';
  }

  /** The sandbox binding a conversation currently holds, when owned by the caller. */
  bindingForConversation(userId: string, conversationId: string): { workspaceId: string; rootDir: string } | null {
    const bound = this.sandbox.workspaceForConversation(conversationId);
    if (!bound) return null;
    const record = this.loadRecord(bound.workspaceId);
    if (!record || record.ownerId !== userId) return null;
    return { workspaceId: bound.workspaceId, rootDir: bound.rootDir };
  }

  /** Persist the last observed lifecycle state without granting authority. */
  recordLifecycle(workspaceId: string, lifecycle: WorkspaceLifecycleRecord): WorkspaceRecord | null {
    const record = this.loadRecord(workspaceId);
    if (!record) return null;
    const updated: WorkspaceRecord = {
      ...record,
      lifecycle,
      updatedAt: Date.now(),
    };
    this.saveRecord(updated);
    return updated;
  }

  /**
   * Revision of the workspace's actual filesystem state, not a static token.
   * Large generated directories are excluded so the hash stays cheap; files,
   * directories and their sizes/mtimes define meaningful changes.
   */
  async workspaceRevision(workspaceId: string, runtimeOverride?: WorkspaceRuntime): Promise<string> {
    const record = this.loadRecord(workspaceId);
    if (!record) throw new WorkspaceError('not_found', 'Workspace not found.');
    const runtime = runtimeOverride ?? this.runtimeFor(record);
    const entries: string[] = [];
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (entries.length >= MAX_REVISION_ENTRIES || depth > 12) return;
      let list; 
      try {
        list = await runtime.list(rel);
      } catch {
        return;
      }
      for (const entry of list) {
        if (entries.length >= MAX_REVISION_ENTRIES) return;
        if (REVISION_EXCLUDES.has(entry.name)) continue;
        if (entry.kind === 'directory') {
          entries.push(`d:${entry.path}`);
          await walk(entry.path, depth + 1);
        } else if (entry.kind === 'file') {
          entries.push(`f:${entry.path}:${entry.size}:${Math.trunc(entry.mtimeMs)}`);
        } else {
          entries.push(`${entry.kind}:${entry.path}:${Math.trunc(entry.mtimeMs)}`);
        }
      }
    };
    await walk('', 0);
    entries.sort();
    const hash = createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16);
    return `rev_${hash}`;
  }

  /** Revision for a conversation's bound workspace; null when no workspace is attached. */
  async workspaceRevisionForConversation(userId: string, conversationId: string): Promise<string | null> {
    const bound = this.sandbox.workspaceForConversation(conversationId);
    if (!bound) return null;
    const record = this.loadRecord(bound.workspaceId);
    if (!record || record.ownerId !== userId) return null;
    return this.workspaceRevision(record.workspaceId, this.runtimeFor(record));
  }

  private touchIsolation(record: WorkspaceRecord): WorkspaceRecord {
    const runtime = this.runtimeFor(record);
    const isolation = runtime.isolation();
    if (JSON.stringify(record.lastIsolation) === JSON.stringify(isolation)) return record;
    const updated: WorkspaceRecord = { ...record, lastIsolation: isolation, updatedAt: Date.now() };
    this.saveRecord(updated);
    return updated;
  }

  list(userId: string): WorkspaceRecord[] {
    this.initialize();
    return this.registry.load()
      .map((record) => normalizeRecord(record))
      .filter((record): record is WorkspaceRecord => record !== null && record.ownerId === userId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(userId: string, workspaceId: string): WorkspaceRecord {
    this.initialize();
    return this.ownedRecord(userId, workspaceId);
  }

  runtimeForUser(userId: string, workspaceId: string): { record: WorkspaceRecord; runtime: WorkspaceRuntime } {
    this.initialize();
    const record = this.touchIsolation(this.ownedRecord(userId, workspaceId));
    return { record, runtime: this.runtimeFor(record) };
  }

  /**
   * The workspace process registry a conversation should share, when its
   * workspace runs locally. Legacy background shell/PTY tools use this so their
   * processes are the same processes the workspace UI and terminal stream show.
   */
  processBackendForConversation(
    userId: string,
    conversationId: string,
  ): { store: ServerShellTaskStore; scopeId: string; rootDir: string; maxProcesses: number } | null {
    this.initialize();
    const bound = this.sandbox.workspaceForConversation(conversationId);
    if (!bound) return null;
    const record = this.loadRecord(bound.workspaceId);
    if (!record || record.ownerId !== userId) return null;
    const runtime = this.runtimeFor(record);
    return runtime instanceof LocalWorkspaceRuntime ? runtime.shellBackend() : null;
  }

  create(userId: string, input: WorkspaceCreateInput = {}): WorkspaceRecord {
    this.initialize();
    this.requireBaseDir();
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : 'Workspace';
    const policy = { ...DEFAULT_WORKSPACE_POLICY, ...validatePolicyPatch(input.policy) };
    const limits = validateLimitsPatch(input.limits) ?? DEFAULT_WORKSPACE_LIMITS;
    const workspaceId = `ws_${uuidv7().replace(/-/g, '').slice(0, 20)}`;
    const now = Date.now();
    const conversationId = typeof input.conversationId === 'string' && CONVERSATION_ID_PATTERN.test(input.conversationId)
      ? input.conversationId
      : null;
    const record: WorkspaceRecord = {
      schemaVersion: 1,
      workspaceId,
      ownerId: userId,
      name,
      createdAt: now,
      updatedAt: now,
      status: 'active',
      conversationIds: conversationId ? [conversationId] : [],
      projectId: typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim().slice(0, 128) : null,
      repoPath: typeof input.repoPath === 'string' && input.repoPath.trim() ? input.repoPath.trim().slice(0, 512) : null,
      policy,
      limits,
      cwd: '',
      lastIsolation: null,
      kind: 'persistent',
      parentWorkspaceId: null,
      temporary: false,
      forkRunId: null,
      forkAgentId: null,
      lastUsedAt: now,
    };
    const dir = this.workspaceDir(workspaceId);
    try {
      fs.mkdirSync(path.join(dir, 'root'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'processes'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
    } catch (error) {
      throw new WorkspaceError(
        'sandbox_unavailable',
        `Workspace storage is not writable on this host: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (conversationId) {
      this.detachFromOtherWorkspaces(userId, conversationId, workspaceId);
      try { this.sandbox.bindWorkspace(conversationId, path.join(dir, 'root'), workspaceId); } catch { /* invalid conversation id */ }
    }
    let stored = this.touchIsolation(record);
    this.saveRecord(stored);
    this.emit(workspaceId, { type: 'workspace.created', data: { name, conversationId: conversationId ?? undefined } });
    stored = this.touchIsolation(stored);
    return stored;
  }

  private detachFromOtherWorkspaces(userId: string, conversationId: string, keepWorkspaceId: string): void {
    for (const raw of this.registry.load()) {
      const record = normalizeRecord(raw);
      if (!record || record.ownerId !== userId || record.workspaceId === keepWorkspaceId) continue;
      if (!record.conversationIds.includes(conversationId)) continue;
      this.saveRecord({
        ...record,
        conversationIds: record.conversationIds.filter((id) => id !== conversationId),
        updatedAt: Date.now(),
      });
    }
  }

  attachConversation(userId: string, workspaceId: string, conversationId: string): WorkspaceRecord {
    this.initialize();
    if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
      throw new WorkspaceError('invalid_input', 'Invalid conversation id.');
    }
    const record = this.ownedRecord(userId, workspaceId);
    this.detachFromOtherWorkspaces(userId, conversationId, workspaceId);
    const conversationIds = record.conversationIds.includes(conversationId)
      ? record.conversationIds
      : [...record.conversationIds, conversationId].slice(-MAX_CONVERSATIONS_PER_WORKSPACE);
    const dir = this.workspaceDir(workspaceId);
    const root = path.join(dir, 'root');
    fs.mkdirSync(root, { recursive: true });
    this.sandbox.bindWorkspace(conversationId, root, workspaceId);
    const updated: WorkspaceRecord = { ...record, conversationIds, updatedAt: Date.now() };
    this.saveRecord(updated);
    this.emit(workspaceId, { type: 'workspace.opened', conversationId });
    return updated;
  }

  detachConversation(userId: string, conversationId: string): void {
    this.initialize();
    for (const raw of this.registry.load()) {
      const record = normalizeRecord(raw);
      if (!record || record.ownerId !== userId) continue;
      if (!record.conversationIds.includes(conversationId)) continue;
      this.saveRecord({
        ...record,
        conversationIds: record.conversationIds.filter((id) => id !== conversationId),
        updatedAt: Date.now(),
      });
      this.sandbox.unbindWorkspace(conversationId);
      this.emit(record.workspaceId, { type: 'workspace.opened', conversationId, data: { detached: true } });
    }
  }

  /**
   * The workspace a conversation operates in. Creates one lazily so existing
   * sandbox tools gain a persistent environment without changing how runs start.
   */
  ensureWorkspaceForConversation(userId: string, conversationId: string): WorkspaceRecord {
    this.initialize();
    const bound = this.sandbox.workspaceForConversation(conversationId);
    if (bound) {
      const record = this.loadRecord(bound.workspaceId);
      // A conversation already attached to another account's workspace must
      // never fall through to lazy creation: that would rebind the conversation
      // to a new workspace and take it away from its owner.
      if (!record || record.ownerId !== userId) {
        throw new WorkspaceError('not_found', 'Workspace not found for this account.');
      }
      if (!record.conversationIds.includes(conversationId)) {
        const now = Date.now();
        const updated = { ...record, conversationIds: [...record.conversationIds, conversationId].slice(-MAX_CONVERSATIONS_PER_WORKSPACE), updatedAt: now, lastUsedAt: now };
        this.saveRecord(updated);
        return updated;
      }
      if (record.temporary && Date.now() - (record.lastUsedAt ?? 0) > 30_000) {
        const touched = { ...record, lastUsedAt: Date.now() };
        this.saveRecord(touched);
        return touched;
      }
      return record;
    }
    for (const raw of this.registry.load()) {
      const record = normalizeRecord(raw);
      if (!record || record.ownerId !== userId) continue;
      if (!record.conversationIds.includes(conversationId)) continue;
      const root = this.workspaceRoot(record.workspaceId);
      fs.mkdirSync(root, { recursive: true });
      this.sandbox.bindWorkspace(conversationId, root, record.workspaceId);
      return record;
    }
    const suffix = conversationId.slice(-6);
    return this.create(userId, {
      name: `Workspace ${suffix}`,
      conversationId,
      policy: autonomousWorkspacePolicy(),
    });
  }

  /**
   * Attach a conversation to the workspace owned by this user for a project, or
   * create one. Project-level persistence keeps separate conversations working
   * in the same project without mixing other users' workspaces.
   */
  ensureWorkspaceForProject(userId: string, projectId: string, conversationId?: string): WorkspaceRecord {
    this.initialize();
    const normalizedProjectId = projectId.trim().slice(0, 128);
    if (!normalizedProjectId) throw new WorkspaceError('invalid_input', 'Project id cannot be empty.');
    const existing = this.registry.load()
      .map((record) => normalizeRecord(record))
      .find((record): record is WorkspaceRecord =>
        record !== null && record.ownerId === userId && record.projectId === normalizedProjectId);
    if (existing) {
      if (conversationId && CONVERSATION_ID_PATTERN.test(conversationId) && !existing.conversationIds.includes(conversationId)) {
        return this.attachConversation(userId, existing.workspaceId, conversationId);
      }
      return existing;
    }
    return this.create(userId, {
      name: `Project ${normalizedProjectId.slice(0, 32)}`,
      projectId: normalizedProjectId,
      ...(conversationId ? { conversationId } : {}),
      policy: autonomousWorkspacePolicy(),
    });
  }

  update(userId: string, workspaceId: string, input: WorkspaceUpdateInput): WorkspaceRecord {
    const record = this.ownedRecord(userId, workspaceId);
    const nextPolicy: WorkspacePolicy = { ...record.policy, ...validatePolicyPatch(input.policy) };
    const nextLimits = validateLimitsPatch(input.limits) ?? record.limits;
    const name = input.name !== undefined
      ? (typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : null)
      : record.name;
    if (name === null) throw new WorkspaceError('invalid_input', 'Workspace name cannot be empty.');
    const updated: WorkspaceRecord = {
      ...record,
      name,
      projectId: input.projectId === undefined
        ? record.projectId
        : typeof input.projectId === 'string' && input.projectId.trim()
          ? input.projectId.trim().slice(0, 128)
          : null,
      policy: nextPolicy,
      limits: nextLimits,
      updatedAt: Date.now(),
    };
    this.saveRecord(updated);
    return this.runtimeFor(updated) ? this.touchIsolation(updated) : updated;
  }

  suspend(userId: string, workspaceId: string): WorkspaceRecord {
    const record = this.ownedRecord(userId, workspaceId);
    const runtime = this.runtimeFor(record);
    runtime.suspend();
    const updated: WorkspaceRecord = { ...record, status: 'suspended', updatedAt: Date.now() };
    this.saveRecord(updated);
    return updated;
  }

  resume(userId: string, workspaceId: string): WorkspaceRecord {
    const record = this.ownedRecord(userId, workspaceId);
    const runtime = this.runtimeFor(record);
    runtime.resume();
    const updated: WorkspaceRecord = { ...record, status: 'active', updatedAt: Date.now() };
    this.saveRecord(updated);
    return updated;
  }

  async snapshot(userId: string, workspaceId: string, label?: string): Promise<WorkspaceSnapshot> {
    const { runtime } = this.runtimeForUser(userId, workspaceId);
    return runtime.snapshot(label);
  }

  async listSnapshots(userId: string, workspaceId: string): Promise<readonly WorkspaceSnapshot[]> {
    const { runtime } = this.runtimeForUser(userId, workspaceId);
    return runtime.listSnapshots();
  }

  async restore(userId: string, workspaceId: string, snapshotId: string): Promise<void> {
    const { runtime } = this.runtimeForUser(userId, workspaceId);
    await runtime.restore(snapshotId);
  }

  async fork(userId: string, workspaceId: string, name?: string, options: ForkWorkspaceOptions = {}): Promise<WorkspaceRecord> {
    const source = this.ownedRecord(userId, workspaceId);
    const sourceRuntime = this.runtimeFor(source);
    const baseline = await this.treeSnapshot(sourceRuntime);
    const newId = `ws_${uuidv7().replace(/-/g, '').slice(0, 20)}`;
    const newDir = this.workspaceDir(newId);
    fs.mkdirSync(newDir, { recursive: true });
    await sourceRuntime.fork(newId, newDir);
    const now = Date.now();
    const temporary = options.temporary === true;
    const alias = options.conversationId && CONVERSATION_ID_PATTERN.test(options.conversationId)
      ? options.conversationId
      : null;
    const record: WorkspaceRecord = {
      ...source,
      workspaceId: newId,
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : `${source.name} fork`,
      createdAt: now,
      updatedAt: now,
      conversationIds: alias ? [alias] : [],
      status: 'active',
      cwd: source.cwd,
      lastIsolation: null,
      kind: 'fork',
      parentWorkspaceId: workspaceId,
      temporary,
      forkRunId: options.runId ?? null,
      forkAgentId: options.agentId ?? null,
      lastUsedAt: now,
      lifecycle: { state: 'initializing', reason: null, checkedAt: now },
    };
    try {
      fs.writeFileSync(
        path.join(newDir, FORK_BASELINE_FILE),
        JSON.stringify({ createdAt: now, parentWorkspaceId: workspaceId, entries: Object.fromEntries(baseline) }),
        'utf-8',
      );
      if (alias) this.sandbox.bindWorkspace(alias, path.join(newDir, 'root'), newId);
    } catch (error) {
      try { fs.rmSync(newDir, { recursive: true, force: true }); } catch { /* best effort */ }
      throw new WorkspaceError('sandbox_unavailable', `Could not record fork baseline: ${error instanceof Error ? error.message : String(error)}`);
    }
    const stored = this.touchIsolation(record);
    this.saveRecord(stored);
    this.emit(newId, { type: 'workspace.created', data: { name: stored.name, forkOf: workspaceId, temporary } });
    this.emit(workspaceId, {
      type: 'workspace.forked',
      ...(options.runId ? { executionId: options.runId } : {}),
      ...(options.agentId ? { agentId: options.agentId } : {}),
      ...(alias ? { conversationId: alias } : {}),
      data: { forkId: newId, temporary },
    });
    return this.touchIsolation(stored);
  }

  /** Create a temporary writable fork for one child agent and bind its conversation alias. */
  async forkForAgent(
    userId: string,
    parentWorkspaceId: string,
    options: { runId: string; agentId: string; name?: string },
  ): Promise<{ record: WorkspaceRecord; conversationId: string }> {
    this.initialize();
    const conversationId = forkConversationId(options.runId, options.agentId);
    const bound = this.sandbox.workspaceForConversation(conversationId);
    if (bound) {
      const existing = this.loadRecord(bound.workspaceId);
      if (existing && existing.ownerId === userId && existing.parentWorkspaceId === parentWorkspaceId) {
        this.activeForks.add(existing.workspaceId);
        return { record: existing, conversationId };
      }
    }
    const record = await this.fork(
      userId,
      parentWorkspaceId,
      options.name ?? `Agent ${options.agentId.slice(0, 8)} fork`,
      { temporary: true, runId: options.runId, agentId: options.agentId, conversationId },
    );
    this.activeForks.add(record.workspaceId);
    return { record, conversationId };
  }

  private forkBaselineFile(workspaceId: string): string {
    return path.join(this.workspaceDir(workspaceId), FORK_BASELINE_FILE);
  }

  private async treeSnapshot(runtime: WorkspaceRuntime): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (files.size >= MAX_REVISION_ENTRIES || depth > 12) return;
      let list;
      try {
        list = await runtime.list(rel);
      } catch {
        return;
      }
      for (const entry of list) {
        if (files.size >= MAX_REVISION_ENTRIES) return;
        if (REVISION_EXCLUDES.has(entry.name)) continue;
        if (entry.kind === 'directory') {
          await walk(entry.path, depth + 1);
        } else if (entry.kind === 'file') {
          if (entry.size > MAX_MERGE_FILE_BYTES) {
            files.set(entry.path, `large:${entry.size}`);
            continue;
          }
          try {
            const read = await runtime.readText(entry.path);
            if (!read.binary) {
              files.set(entry.path, `t:${createHash('sha256').update(read.content).digest('hex')}`);
            } else {
              const bytes = await runtime.readBinary(entry.path);
              files.set(entry.path, `b:${createHash('sha256').update(bytes).digest('hex')}`);
            }
          } catch {
            files.set(entry.path, `unreadable:${entry.size}:${Math.trunc(entry.mtimeMs)}`);
          }
        }
      }
    };
    await walk('', 0);
    return files;
  }

  private readForkBaseline(workspaceId: string): Map<string, string> {
    const file = this.forkBaselineFile(workspaceId);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { entries?: Record<string, string> };
      if (!parsed || typeof parsed.entries !== 'object' || parsed.entries === null) return new Map();
      return new Map(Object.entries(parsed.entries).filter(([, value]) => typeof value === 'string'));
    } catch {
      return new Map();
    }
  }

  /**
   * Merge a fork back into its parent without overwriting concurrent parent
   * edits. Non-conflicting changes are applied; conflicting paths stay as they
   * are in the parent and are reported, and the fork is kept for inspection.
   */
  async mergeFork(userId: string, forkWorkspaceId: string, options: MergeForkOptions = {}): Promise<WorkspaceMergeResult> {
    this.initialize();
    const forkRecord = this.ownedRecord(userId, forkWorkspaceId);
    if (forkRecord.kind !== 'fork' || !forkRecord.parentWorkspaceId) {
      throw new WorkspaceError('invalid_input', 'Workspace is not a fork.');
    }
    const parentWorkspaceId = forkRecord.parentWorkspaceId;
    const parentRecord = this.ownedRecord(userId, parentWorkspaceId);
    this.activeForks.delete(forkWorkspaceId);
    const emit = (type: 'workspace.merged' | 'workspace.conflict' | 'workspace.cleaned', data: Record<string, unknown>) => {
      this.emit(parentWorkspaceId, {
        type,
        ...(forkRecord.forkRunId ? { executionId: forkRecord.forkRunId } : {}),
        ...(forkRecord.forkAgentId ? { agentId: forkRecord.forkAgentId } : {}),
        data: { forkId: forkWorkspaceId, ...data },
      });
    };
    if (options.discard) {
      this.delete(userId, forkWorkspaceId);
      emit('workspace.cleaned', { discarded: true });
      return { workspaceId: forkWorkspaceId, parentWorkspaceId, applied: [], conflicts: [], discarded: true, forkDeleted: true };
    }
    const forkRuntime = this.runtimeFor(forkRecord);
    const parentRuntime = this.runtimeFor(parentRecord);
    const baseline = this.readForkBaseline(forkWorkspaceId);
    const forkTree = await this.treeSnapshot(forkRuntime);
    const parentTree = await this.treeSnapshot(parentRuntime);
    const applied: WorkspaceMergeChange[] = [];
    const conflicts: WorkspaceMergeConflict[] = [];
    const paths = new Set<string>([...forkTree.keys(), ...parentTree.keys(), ...baseline.keys()]);
    for (const rel of [...paths].sort()) {
      const before = baseline.get(rel);
      const forkValue = forkTree.get(rel);
      const parentValue = parentTree.get(rel);
      if (forkValue === before) continue;
      const parentChanged = parentValue !== before;
      if (parentChanged) {
        if (parentValue === forkValue) continue;
        conflicts.push({ path: rel, reason: 'Parent and fork changed this path differently.' });
        continue;
      }
      if (forkValue === undefined) {
        await parentRuntime.remove(rel).catch(() => undefined);
        applied.push({ path: rel, change: 'deleted' });
        continue;
      }
      try {
        const dir = path.posix.dirname(rel);
        if (dir !== '.' && dir !== '') await parentRuntime.mkdir(dir, { recursive: true }).catch(() => undefined);
        const read = await forkRuntime.readText(rel);
        if (!read.binary) {
          await parentRuntime.writeText(rel, read.content);
        } else {
          await parentRuntime.writeBinary(rel, await forkRuntime.readBinary(rel));
        }
        applied.push({ path: rel, change: before === undefined ? 'added' : 'modified' });
      } catch (error) {
        conflicts.push({ path: rel, reason: `Could not read fork content: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    if (conflicts.length > 0) {
      emit('workspace.conflict', {
        conflicts: conflicts.slice(0, 20).map((conflict) => conflict.path),
        count: conflicts.length,
        applied: applied.length,
      });
    }
    let forkDeleted = false;
    if (conflicts.length === 0 && !options.keepFork) {
      this.delete(userId, forkWorkspaceId);
      forkDeleted = true;
    }
    emit('workspace.merged', {
      applied: applied.length,
      conflicts: conflicts.length,
      deleted: forkDeleted,
    });
    return { workspaceId: forkWorkspaceId, parentWorkspaceId, applied, conflicts, discarded: false, forkDeleted };
  }

  /**
   * Remove expired temporary workspaces (for example child-agent forks left
   * behind by an interrupted run). Active forks and forks with running
   * processes are skipped.
   */
  pruneTemporaryWorkspaces(options: PruneWorkspacesOptions = {}): WorkspacePruneResult {
    this.initialize();
    const now = options.now ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_TEMPORARY_WORKSPACE_TTL_MS;
    const dryRun = options.dryRun === true;
    const pruned: string[] = [];
    const skipped: { workspaceId: string; reason: string }[] = [];
    for (const raw of this.registry.load()) {
      const record = normalizeRecord(raw);
      if (!record || record.temporary !== true) continue;
      if (options.ownerId && record.ownerId !== options.ownerId) continue;
      if (this.activeForks.has(record.workspaceId)) {
        skipped.push({ workspaceId: record.workspaceId, reason: 'child agent is still active' });
        continue;
      }
      const lastUsed = record.lastUsedAt ?? record.updatedAt;
      if (now - lastUsed < maxAgeMs) {
        skipped.push({ workspaceId: record.workspaceId, reason: 'not expired' });
        continue;
      }
      const cached = this.runtimes.get(record.workspaceId);
      if (cached) {
        try {
          if (cached.runtime.listProcesses().some((process) => process.status === 'running')) {
            skipped.push({ workspaceId: record.workspaceId, reason: 'running process' });
            continue;
          }
        } catch {
          // A runtime that cannot answer is treated as idle; deletion still checks ownership.
        }
      }
      if (!dryRun) {
        try {
          this.delete(record.ownerId, record.workspaceId);
        } catch {
          skipped.push({ workspaceId: record.workspaceId, reason: 'delete failed' });
          continue;
        }
      }
      pruned.push(record.workspaceId);
    }
    return { pruned, skipped, dryRun };
  }

  delete(userId: string, workspaceId: string): void {
    const record = this.ownedRecord(userId, workspaceId);
    const cached = this.runtimes.get(workspaceId);
    if (cached) {
      try {
        void Promise.resolve(cached.runtime.destroy?.()).catch(() => undefined);
      } catch {
        // Deleting backing resources is best-effort; the record is still removed.
      }
    }
    this.runtimes.delete(workspaceId);
    this.executionEnvironments.delete(workspaceId);
    try { this.sandbox.setWorkspaceExecutionEnvironment?.(workspaceId, null); } catch { /* best effort */ }
    for (const conversationId of record.conversationIds) {
      this.sandbox.unbindWorkspace(conversationId);
    }
    this.registry.remove(workspaceId);
    const dir = this.workspaceDir(workspaceId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A locked file leaves the record removed; the directory can be cleaned later.
    }
    this.eventsByWorkspace.delete(workspaceId);
    this.subscribers.delete(workspaceId);
  }

  dispose(): void {
    for (const entry of this.runtimes.values()) {
      try { entry.runtime.cleanup(); } catch { /* ignore */ }
    }
    this.runtimes.clear();
  }
}

export const workspaceService = new WorkspaceService();
