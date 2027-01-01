/**
 * Autonomous workspace orchestrator.
 *
 * One coordinator decides whether a run needs a workspace, provisions or
 * reuses it through `WorkspaceService` / `WorkspaceRuntime`, validates real
 * readiness (filesystem, process execution, process manager, sandbox binding),
 * builds the authoritative capability manifest and renders the model-facing
 * environment brief. Nothing is marked ready from a database record alone.
 */

import fs from 'node:fs';
import path from 'node:path';
import { workspaceService, type WorkspaceService } from './workspace-service';
import { LocalWorkspaceRuntime } from './local-runtime';
import {
  buildWorkspaceCapabilityManifest,
  executionAvailable,
  filesystemAvailable,
  installAvailable,
  scriptToolsAvailable,
} from './capability-manifest';
import { assembleEnvironmentBrief } from './environment-brief';
import { EnvironmentProvisioningManager } from './provisioning/manager';
import { classifyWorkspaceIntent, type WorkspaceIntentDecision } from './autonomous-policy';
import type {
  WorkspaceCapabilityManifest,
  WorkspaceEventType,
  WorkspaceLifecycleState,
  WorkspaceReadiness,
  WorkspaceReadinessCheck,
  WorkspaceRecord,
  WorkspaceRuntime,
} from '../../workspace/types';

export interface OrchestrateWorkspaceInput {
  readonly userId: string;
  readonly conversationId: string;
  readonly runId?: string;
  readonly projectId?: string | null;
  readonly objective: string;
  readonly mode: 'agent' | 'chat';
  /** Whether this run was granted the workspace capability. */
  readonly workspaceGranted: boolean;
  /** Extra workspace name hint when a new workspace is created. */
  readonly projectName?: string | null;
}

export interface OrchestratedWorkspace {
  readonly state: WorkspaceLifecycleState;
  readonly ready: boolean;
  readonly intent: WorkspaceIntentDecision;
  readonly workspaceId: string | null;
  readonly rootDir: string | null;
  readonly cwd: string | null;
  readonly runtimeSessionId: string | null;
  readonly revision: string | null;
  readonly backend: 'local' | 'remote' | null;
  readonly manifest: WorkspaceCapabilityManifest | null;
  readonly readiness: WorkspaceReadiness | null;
  readonly briefText: string;
  readonly provisioned: boolean;
  readonly reused: boolean;
  /** True when no workspace exists yet but the first workspace tool call may create one. */
  readonly lazy: boolean;
  readonly reason: string | null;
}

export interface WorkspaceToolGate {
  readonly filesAvailable: boolean;
  readonly executionAvailable: boolean;
  readonly installAvailable: boolean;
  readonly scriptToolsAvailable: boolean;
  readonly reason: string;
}

export function workspaceToolGateFromOrchestration(result: OrchestratedWorkspace): WorkspaceToolGate | undefined {
  if (!result.manifest) return undefined;
  return {
    filesAvailable: filesystemAvailable(result.manifest),
    executionAvailable: executionAvailable(result.manifest),
    installAvailable: installAvailable(result.manifest),
    scriptToolsAvailable: scriptToolsAvailable(result.manifest),
    reason: result.readiness?.reason ?? result.reason ?? 'workspace is not ready',
  };
}

function eventContext(input: OrchestrateWorkspaceInput) {
  return {
    conversationId: input.conversationId,
    ...(input.runId ? { executionId: input.runId } : {}),
  };
}

async function probeFilesystem(
  record: WorkspaceRecord,
  runtime: WorkspaceRuntime,
  backend: 'local' | 'remote',
  service: WorkspaceService,
): Promise<{ ok: boolean; detail: string }> {
  const probeRel = `.apchat/readiness-${Date.now().toString(36)}.txt`;
  const content = `readiness:${record.workspaceId}`;
  if (backend === 'local' && runtime instanceof LocalWorkspaceRuntime) {
    const root = service.workspaceRoot(record.workspaceId);
    const target = path.join(root, probeRel);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf-8');
      const readBack = fs.readFileSync(target, 'utf-8');
      fs.rmSync(target, { force: true });
      return readBack === content
        ? { ok: true, detail: 'write, read and remove succeeded inside the workspace root.' }
        : { ok: false, detail: 'filesystem read-back did not match the written probe.' };
    } catch (error) {
      try { fs.rmSync(target, { force: true }); } catch { /* already gone */ }
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    await runtime.writeText(probeRel, content);
    const read = await runtime.readText(probeRel);
    await runtime.remove(probeRel);
    if (read.binary) return { ok: false, detail: 'filesystem read-back returned binary data.' };
    return { ok: true, detail: 'write, read and remove succeeded inside the workspace root.' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function assessWorkspaceReadiness(
  record: WorkspaceRecord,
  runtime: WorkspaceRuntime,
  conversationId: string,
  service: WorkspaceService = workspaceService,
): Promise<WorkspaceReadiness> {
  const checks: WorkspaceReadinessCheck[] = [];
  const health = runtime.health();
  const isolation = runtime.isolation();
  const backend = service.runtimeBackendFor(record.workspaceId);

  checks.push({
    id: 'runtime_initialized',
    ok: true,
    detail: `Runtime initialized for workspace ${record.workspaceId} (${backend}).`,
  });
  checks.push({
    id: 'workspace_root',
    ok: health.rootExists,
    detail: health.rootExists
      ? `Workspace root exists at ${service.workspaceRoot(record.workspaceId)}.`
      : 'Workspace root is missing or is not a directory.',
  });

  let fsProbe = { ok: false, detail: 'workspace root is unavailable.' };
  if (health.rootExists) {
    fsProbe = await probeFilesystem(record, runtime, backend, service);
  }
  checks.push({ id: 'filesystem_ops', ok: fsProbe.ok, detail: fsProbe.detail });

  checks.push({
    id: 'process_execution',
    ok: isolation.canExecute,
    detail: isolation.canExecute
      ? isolation.enforced
        ? `OS sandbox enforced via ${isolation.adapter}.`
        : 'Trusted-local execution authorized by policy; OS isolation is not enforced.'
      : (isolation.refusalReason ?? 'Process execution is unavailable on this host.'),
  });

  let processManagerOk = false;
  try {
    processManagerOk = Array.isArray(runtime.listProcesses());
  } catch {
    processManagerOk = false;
  }
  checks.push({
    id: 'process_manager',
    ok: processManagerOk,
    detail: processManagerOk
      ? `Process manager reports ${health.processCount} process(es), ${health.runningProcesses} running.`
      : 'Workspace process manager did not respond.',
  });

  const binding = service.bindingForConversation(record.ownerId, conversationId);
  const expectedRoot = path.resolve(service.workspaceRoot(record.workspaceId));
  const boundRoot = binding ? path.resolve(binding.rootDir) : null;
  const bindingOk = Boolean(binding && binding.workspaceId === record.workspaceId && boundRoot === expectedRoot);
  checks.push({
    id: 'tool_binding',
    ok: bindingOk,
    detail: bindingOk
      ? `Conversation ${conversationId} is bound to workspace ${record.workspaceId}.`
      : 'Conversation sandbox binding does not match the workspace root.',
  });

  checks.push({
    id: 'permissions',
    ok: record.policy.executionProfile === 'isolated' || record.policy.executionProfile === 'trusted-local',
    detail: `Policy executionProfile=${record.policy.executionProfile}, networkMode=${record.policy.networkMode}, allowDependencyInstall=${record.policy.allowDependencyInstall}.`,
  });

  const filesystemReady = checks.find((check) => check.id === 'workspace_root')?.ok === true && fsProbe.ok;
  const executionReady = isolation.canExecute && processManagerOk;
  const ptyReady = executionReady && isolation.ptyAvailable;
  const failedCheck = checks.find((check) => !check.ok);
  const suspended = record.status === 'suspended';
  const state: WorkspaceLifecycleState = suspended
    ? 'suspended'
    : !filesystemReady
      ? 'failed'
      : !bindingOk || !executionReady
        ? 'blocked'
        : 'ready';
  const reason = suspended
    ? 'Workspace is suspended.'
    : state === 'ready'
      ? null
      : failedCheck?.detail ?? null;

  return {
    workspaceId: record.workspaceId,
    state,
    ready: state === 'ready',
    filesystemReady,
    executionReady,
    ptyReady,
    processManagerReady: processManagerOk,
    checks,
    reason,
    checkedAt: Date.now(),
  };
}

const PRUNE_INTERVAL_MS = 30 * 60 * 1_000;
let lastPruneAt = 0;

/** Best-effort sweep of expired temporary forks; active forks are never touched. */
function pruneExpiredTemporaryWorkspaces(service: WorkspaceService): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    const envTtl = Number(process.env.AP_CHAT_WORKSPACE_FORK_TTL_MS);
    const maxAgeMs = Number.isFinite(envTtl) && envTtl > 0 ? envTtl : undefined;
    service.pruneTemporaryWorkspaces(maxAgeMs ? { maxAgeMs, now } : { now });
  } catch {
    // Pruning is housekeeping and must never block a run.
  }
}

function emptyResult(
  input: OrchestrateWorkspaceInput,
  intent: WorkspaceIntentDecision,
  reason: string,
  lazy: boolean,
): OrchestratedWorkspace {
  return {
    state: 'absent',
    ready: false,
    intent,
    workspaceId: null,
    rootDir: null,
    cwd: null,
    runtimeSessionId: null,
    revision: null,
    backend: null,
    manifest: null,
    readiness: null,
    briefText: '',
    provisioned: false,
    reused: false,
    lazy,
    reason,
  };
}

/**
 * Resolve the workspace for one run before the first model call.
 *
 * Required tasks provision or reuse immediately. Ambiguous tasks stay lazy for
 * the first workspace tool call; explanation tasks create nothing.
 */
export async function orchestrateWorkspaceForRun(
  input: OrchestrateWorkspaceInput,
  service: WorkspaceService = workspaceService,
): Promise<OrchestratedWorkspace> {
  const intent = classifyWorkspaceIntent(input.objective);
  if (!input.workspaceGranted) {
    return emptyResult(input, intent, 'Workspace capability is not granted for this run.', false);
  }
  if (input.mode !== 'agent' && intent.intent !== 'required') {
    return emptyResult(input, intent, 'This task does not require a workspace.', intent.intent === 'ambiguous');
  }
  if (intent.intent === 'not_required') {
    return emptyResult(input, intent, 'Task does not require a workspace.', true);
  }
  if (intent.intent === 'ambiguous') {
    return emptyResult(input, intent, 'Workspace will be provisioned on the first workspace tool call.', true);
  }

  const owner = input.userId || 'default-user';
  pruneExpiredTemporaryWorkspaces(service);
  const emit = (workspaceId: string, type: WorkspaceEventType, data: Record<string, unknown>) => {
    service.emit(workspaceId, { type, ...eventContext(input), data });
  };

  let workspaceId: string | null = null;
  try {
    const bound = service.bindingForConversation(owner, input.conversationId);
    const projectId = input.projectId?.trim() || null;
    let record: WorkspaceRecord;
    let reused = false;
    if (projectId) {
      const before = service.list(owner).find((entry) => entry.projectId === projectId) ?? null;
      record = service.ensureWorkspaceForProject(owner, projectId, input.conversationId);
      reused = before !== null && before.workspaceId === record.workspaceId;
    } else if (bound) {
      record = service.ensureWorkspaceForConversation(owner, input.conversationId);
      reused = true;
    } else {
      record = service.ensureWorkspaceForConversation(owner, input.conversationId);
      reused = false;
    }
    workspaceId = record.workspaceId;
    emit(workspaceId, 'workspace.requested', {
      mode: input.mode,
      intent: intent.intent,
      signals: intent.signals,
      projectId: record.projectId ?? undefined,
      objective: input.objective.slice(0, 240),
    });
    if (reused) {
      emit(workspaceId, 'workspace.reused', { conversationId: input.conversationId });
    }
    service.recordLifecycle(workspaceId, { state: 'initializing', reason: null, checkedAt: Date.now() });
    emit(workspaceId, 'workspace.initializing', { reused });

    const { record: liveRecord, runtime } = service.runtimeForUser(owner, workspaceId);
    service.recordLifecycle(workspaceId, { state: 'validating', reason: null, checkedAt: Date.now() });
    emit(workspaceId, 'workspace.validating', { checks: ['runtime_initialized', 'workspace_root', 'filesystem_ops', 'process_execution', 'process_manager', 'tool_binding', 'permissions'] });

    const readiness = await assessWorkspaceReadiness(liveRecord, runtime, input.conversationId, service);
    const provisioning = await new EnvironmentProvisioningManager({ service }).provisionForWorkspace(liveRecord, runtime, input.objective, { taskId: input.runId ?? null });
    const project = await runtime.detectProject();
    const backend = service.runtimeBackendFor(workspaceId);
    const revision = await service.workspaceRevision(workspaceId, runtime);
    const manifest = buildWorkspaceCapabilityManifest({
      record: liveRecord,
      runtime,
      project,
      backend,
      readiness,
    });
    const lifecycleRecord = {
      state: readiness.state,
      reason: readiness.reason,
      checkedAt: readiness.checkedAt,
      revision,
    };
    service.recordLifecycle(workspaceId, lifecycleRecord);
    emit(
      workspaceId,
      readiness.state === 'ready'
        ? 'workspace.ready'
        : readiness.state === 'blocked'
          ? 'workspace.blocked'
          : readiness.state === 'suspended'
            ? 'workspace.suspended'
            : 'workspace.failed',
      {
        lifecycle: readiness.state,
        ready: readiness.ready,
        revision,
        reason: readiness.reason ?? undefined,
        capabilities: `${manifest.summary.available}/${manifest.summary.total}`,
        backend,
      },
    );
    const runtimeSessionId = service.runtimeSessionFor(workspaceId);
    const brief = await assembleEnvironmentBrief(
      liveRecord,
      runtime,
      { readiness, capabilities: manifest, revision, runtimeSessionId, lifecycle: readiness.state, backend },
      service,
    );
    return {
      state: readiness.state,
      ready: readiness.ready,
      intent,
      workspaceId,
      rootDir: service.workspaceRoot(workspaceId),
      cwd: liveRecord.cwd || '.',
      runtimeSessionId,
      revision,
      backend,
      manifest,
      readiness,
      briefText: brief.text,
      provisioned: true,
      reused,
      lazy: false,
      reason: readiness.reason,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (workspaceId) {
      try {
        service.recordLifecycle(workspaceId, { state: 'failed', reason: message, checkedAt: Date.now() });
        emit(workspaceId, 'workspace.failed', { lifecycle: 'failed', reason: message });
      } catch {
        // The failure is already reported through the returned result.
      }
    }
    return {
      state: 'failed',
      ready: false,
      intent,
      workspaceId,
      rootDir: workspaceId ? service.workspaceRoot(workspaceId) : null,
      cwd: null,
      runtimeSessionId: null,
      revision: null,
      backend: null,
      manifest: null,
      readiness: null,
      briefText: '',
      provisioned: workspaceId !== null,
      reused: false,
      lazy: false,
      reason: message,
    };
  }
}
