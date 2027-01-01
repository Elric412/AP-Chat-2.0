/**
 * Agent-facing workspace tools.
 *
 * These handlers sit behind the authoritative tool registry and execute
 * through the same `WorkspaceService` / `LocalWorkspaceRuntime` the UI uses.
 * They never evaluate model code in the host process and never widen policy.
 */

import { workspaceService } from './workspace-service';
import { EnvironmentProvisioningManager } from './provisioning/manager';
import { WorkspaceScriptToolStore, type ScriptToolCreateInput } from './script-tools';
import { assessWorkspaceReadiness } from './workspace-orchestrator';
import { buildWorkspaceCapabilityManifest, renderCapabilityManifestLines } from './capability-manifest';
import {
  WorkspaceError,
  type WorkspaceDevTask,
  type WorkspaceLspRequest,
  type WorkspacePackageManager,
  type WorkspaceRecord,
  type WorkspaceRuntime,
} from '../../workspace/types';

export interface WorkspaceToolContext {
  readonly userId: string;
  readonly conversationId: string;
  readonly runId?: string;
  readonly toolCallId?: string;
  readonly signal?: AbortSignal;
}

export interface WorkspaceToolOutcome {
  readonly output: unknown;
  readonly isError: boolean;
}

function asRecord(args: Record<string, unknown>): Record<string, unknown> {
  return args && typeof args === 'object' ? args : {};
}

function errorOutcome(error: unknown): WorkspaceToolOutcome {
  if (error instanceof WorkspaceError) {
    return { output: { error: error.message, errorKind: error.kind }, isError: true };
  }
  return { output: { error: error instanceof Error ? error.message : String(error) }, isError: true };
}

function resolveContext(ctx: WorkspaceToolContext): { record: WorkspaceRecord; runtime: WorkspaceRuntime; owner: string } {
  const owner = ctx.userId || 'default-user';
  const record = workspaceService.ensureWorkspaceForConversation(owner, ctx.conversationId);
  const { runtime } = workspaceService.runtimeForUser(owner, record.workspaceId);
  return { record, runtime, owner };
}

function toolsFor(owner: string, record: WorkspaceRecord, runtime: WorkspaceRuntime, ctx: WorkspaceToolContext): WorkspaceScriptToolStore {
  return new WorkspaceScriptToolStore(
    runtime,
    workspaceService.workspaceControlDir(record.workspaceId),
    record.policy,
    (type, data) => {
      workspaceService.emit(record.workspaceId, {
        type,
        conversationId: ctx.conversationId,
        ...(ctx.runId ? { executionId: ctx.runId } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        data,
      });
    },
  );
}

function workspaceSummary(record: WorkspaceRecord, runtime: WorkspaceRuntime) {
  return {
    workspaceId: record.workspaceId,
    name: record.name,
    status: record.status,
    lifecycle: record.lifecycle?.state ?? record.status,
    lifecycleReason: record.lifecycle?.reason ?? null,
    revision: record.lifecycle?.revision ?? null,
    runtimeSessionId: workspaceService.runtimeSessionFor(record.workspaceId),
    backend: workspaceService.runtimeBackendFor(record.workspaceId),
    cwd: record.cwd || '.',
    projectId: record.projectId,
    policy: record.policy,
    limits: record.limits,
    conversationIds: record.conversationIds,
    rootExists: runtime.health().rootExists,
    isolation: runtime.isolation(),
  };
}

function eventContext(ctx: WorkspaceToolContext) {
  return {
    conversationId: ctx.conversationId,
    ...(ctx.runId ? { executionId: ctx.runId } : {}),
    ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
  };
}

async function handleWorkspaceInfo(args: Record<string, unknown>, ctx: WorkspaceToolContext): Promise<WorkspaceToolOutcome> {
  const { record, runtime, owner } = resolveContext(ctx);
  const section = String(args.section || 'overview');
  switch (section) {
    case 'overview': {
      const project = await runtime.detectProject();
      const processes = runtime.listProcesses();
      const tools = toolsFor(owner, record, runtime, ctx).list();
      const readiness = await assessWorkspaceReadiness(record, runtime, ctx.conversationId);
      const manifest = buildWorkspaceCapabilityManifest({
        record,
        runtime,
        project,
        backend: workspaceService.runtimeBackendFor(record.workspaceId),
        readiness,
        scriptToolCount: tools.length,
      });
      return {
        output: {
          ...workspaceSummary(record, runtime),
          health: runtime.health(),
          readiness,
          capabilities: manifest.summary,
          capabilityLines: renderCapabilityManifestLines(manifest),
          project: {
            ecosystems: project.ecosystems,
            frameworks: project.frameworks,
            packageManagers: project.packageManagers,
            suggested: project.suggested,
            languageServers: project.languageServers,
          },
          runtimes: project.runtimes.filter((info) => info.available).map((info) => ({ id: info.id, version: info.version })),
          processes: processes.slice(0, 12).map((process) => ({
            processId: process.processId,
            command: process.command,
            status: process.status,
            pid: process.pid,
            exitCode: process.exitCode,
            interactive: process.interactive,
            detectedPorts: process.detectedPorts,
          })),
          previews: await runtime.previews(),
          scriptTools: tools.map((tool) => ({ id: tool.id, name: tool.name, version: tool.version, enabled: tool.enabled })),
          snapshots: (await runtime.listSnapshots()).slice(0, 10).map((snap) => ({ snapshotId: snap.snapshotId, label: snap.label, createdAt: snap.createdAt })),
        },
        isError: false,
      };
    }
    case 'project':
      return { output: { ...workspaceSummary(record, runtime), project: await runtime.detectProject() }, isError: false };
    case 'processes':
      return { output: { processes: runtime.listProcesses(), previews: await runtime.previews() }, isError: false };
    case 'usage':
      return { output: { ...workspaceSummary(record, runtime), usage: await runtime.usage() }, isError: false };
    case 'isolation':
      return { output: runtime.isolation(), isError: false };
    case 'tools':
      return { output: { tools: toolsFor(owner, record, runtime, ctx).list() }, isError: false };
    case 'events':
      return { output: { events: workspaceService.listEvents(owner, record.workspaceId, { limit: Math.max(1, Math.min(200, Number(args.limit) || 50)) }) }, isError: false };
    case 'snapshots':
      return { output: { snapshots: await runtime.listSnapshots() }, isError: false };
    case 'previews':
      return { output: { previews: await runtime.previews() }, isError: false };
    case 'lsp':
      return { output: await runtime.lsp({ method: 'status' }), isError: false };
    case 'capabilities': {
      const project = await runtime.detectProject();
      const readiness = await assessWorkspaceReadiness(record, runtime, ctx.conversationId);
      const manifest = buildWorkspaceCapabilityManifest({
        record,
        runtime,
        project,
        backend: workspaceService.runtimeBackendFor(record.workspaceId),
        readiness,
        scriptToolCount: toolsFor(owner, record, runtime, ctx).list().length,
      });
      return { output: { manifest, lines: renderCapabilityManifestLines(manifest) }, isError: false };
    }
    case 'readiness':
      return { output: await assessWorkspaceReadiness(record, runtime, ctx.conversationId), isError: false };
    default:
      return { output: { error: `Unknown section "${section}". Use overview, project, processes, usage, isolation, capabilities, readiness, tools, events, snapshots, previews or lsp.` }, isError: true };
  }
}

async function handleWorkspacePrepare(args: Record<string, unknown>, ctx: WorkspaceToolContext): Promise<WorkspaceToolOutcome> {
  const { record, runtime } = resolveContext(ctx);
  const objective = typeof args.objective === 'string' ? args.objective : '';
  const manager = new EnvironmentProvisioningManager({ service: workspaceService });
  const report = await manager.provisionForWorkspace(record, runtime, objective, {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.runId ? { taskId: ctx.runId } : {}),
    request: {
      approvedSystemDependencies: Array.isArray(args.approved_system_dependencies)
        ? args.approved_system_dependencies.map((value) => String(value))
        : [],
    },
  });
  return {
    output: {
      workspaceId: record.workspaceId,
      state: report.state,
      plan: report.plan,
      verification: report.verification,
      environment: report.environment,
      warnings: report.warnings,
      missingCapabilities: report.missingCapabilities,
      installationResults: report.installationResults,
    },
    isError: report.state === 'failed',
  };
}

const DEV_TASKS: ReadonlySet<string> = new Set(['install', 'build', 'test', 'lint', 'format']);
const GIT_ACTIONS = ['status', 'diff', 'branch', 'log', 'commit'] as const;

async function handleWorkspaceDev(args: Record<string, unknown>, ctx: WorkspaceToolContext): Promise<WorkspaceToolOutcome> {
  const { record, runtime, owner } = resolveContext(ctx);
  const action = String(args.action || '');
  const timeout = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? args.timeout_ms : undefined;
  switch (action) {
    case 'install': {
      const manager = typeof args.manager === 'string' ? args.manager as WorkspacePackageManager : undefined;
      const packages = Array.isArray(args.packages) ? args.packages.map((value) => String(value)) : undefined;
      const result = await runtime.installDependencies({
        ...(manager ? { manager } : {}),
        ...(packages ? { packages } : {}),
        ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
        ...eventContext(ctx),
      });
      return { output: result, isError: result.status !== 'success' };
    }
    case 'shell': {
      const command = String(args.command ?? '');
      if (!command.trim()) return { output: { error: 'For shell, command is required.' }, isError: true };
      const result = await runtime.execute({
        command,
        ...(typeof args.cwd === 'string' && args.cwd.trim() ? { cwd: args.cwd } : {}),
        ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...eventContext(ctx),
      });
      return { output: result, isError: result.status !== 'success' };
    }
    case 'project_profile':
      return { output: await runtime.detectProject(), isError: false };
    case 'build':
    case 'test':
    case 'lint':
    case 'format': {
      const result = await runtime.runTask({
        task: action as WorkspaceDevTask,
        ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
        ...eventContext(ctx),
      });
      return { output: result, isError: result.status !== 'success' };
    }
    case 'dev_start': {
      const profile = await runtime.detectProject();
      const command = profile.suggested.dev;
      if (!command) {
        return {
          output: { error: 'No dev or start script was detected. Add a package.json script or pass a command to start a process.', suggested: profile.suggested },
          isError: true,
        };
      }
      const process = await runtime.startProcess({
        command,
        timeoutMs: timeout ?? 30 * 60_000,
        ...eventContext(ctx),
      });
      return {
        output: {
          ...process,
          previews: await runtime.previews(),
          note: 'Development server started. Follow output with workspace_info section "processes" or the process log endpoint; stop it with the process id from the Processes panel or terminal controls.',
        },
        isError: false,
      };
    }
    case 'previews':
      return { output: { previews: await runtime.previews() }, isError: false };
    case 'expose_preview': {
      const port = Number(args.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return { output: { error: 'port must be an integer between 1024 and 65535.' }, isError: true };
      }
      const exposed = args.exposed === undefined ? true : args.exposed === true;
      const preview = await runtime.exposePreview(port, exposed);
      return { output: preview, isError: false };
    }
    case 'snapshot': {
      const label = typeof args.label === 'string' ? args.label : undefined;
      const snapshot = await runtime.snapshot(label);
      return { output: snapshot, isError: false };
    }
    case 'list_snapshots':
      return { output: { snapshots: await runtime.listSnapshots(), workspaceId: record.workspaceId }, isError: false };
    case 'restore_snapshot': {
      const snapshotId = String(args.snapshot_id || '');
      if (!snapshotId) return { output: { error: 'snapshot_id is required.' }, isError: true };
      await runtime.restore(snapshotId);
      return { output: { restored: snapshotId, workspaceId: record.workspaceId }, isError: false };
    }
    case 'fork': {
      const forked = await workspaceService.fork(owner, record.workspaceId, typeof args.name === 'string' ? args.name : undefined);
      return { output: { workspaceId: forked.workspaceId, name: forked.name, policy: forked.policy }, isError: false };
    }
    case 'lsp': {
      const method = String(args.method || 'status');
      const allowed = ['status', 'diagnostics', 'definition', 'references', 'hover', 'document_symbols', 'workspace_symbols'];
      if (!allowed.includes(method)) {
        return { output: { error: `Unknown LSP method "${method}".` }, isError: true };
      }
      const request: WorkspaceLspRequest = {
        method: method as WorkspaceLspRequest['method'],
        ...(typeof args.path === 'string' ? { path: args.path } : {}),
        ...(typeof args.line === 'number' ? { line: args.line } : {}),
        ...(typeof args.character === 'number' ? { character: args.character } : {}),
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
      };
      return { output: await runtime.lsp(request), isError: false };
    }
    case 'git': {
      const gitAction = String(args.git_action || 'status');
      if (!(GIT_ACTIONS as readonly string[]).includes(gitAction)) {
        return { output: { error: `Unknown git action "${gitAction}". Use status, diff, branch, log or commit.` }, isError: true };
      }
      const result = await runtime.git(gitAction as (typeof GIT_ACTIONS)[number], {
        ...(typeof args.path === 'string' ? { path: args.path } : {}),
        ...(typeof args.message === 'string' ? { commitMessage: args.message } : {}),
      });
      return { output: result, isError: !result.ok };
    }
    default:
      return {
        output: { error: `Unknown action "${action}". Use project_profile, install, build, test, lint, format, dev_start, previews, expose_preview, snapshot, list_snapshots, restore_snapshot, fork, lsp or git.` },
        isError: true,
      };
  }
}

async function handleWorkspaceTool(args: Record<string, unknown>, ctx: WorkspaceToolContext): Promise<WorkspaceToolOutcome> {
  const { record, runtime, owner } = resolveContext(ctx);
  const store = toolsFor(owner, record, runtime, ctx);
  const action = String(args.action || 'list');
  const id = String(args.id ?? args.name ?? args.tool ?? '').trim();
  switch (action) {
    case 'list': {
      return {
        output: {
          workspaceId: record.workspaceId,
          tools: store.list().map((tool) => ({
            id: tool.id,
            name: tool.name,
            description: tool.description,
            runtime: tool.runtime,
            version: tool.version,
            enabled: tool.enabled,
            capabilities: tool.capabilities,
            implementationPath: tool.implementationPath,
            tests: tool.tests.length,
            inputSchema: tool.inputSchema,
            executionPolicy: tool.executionPolicy,
            output: tool.output,
          })),
        },
        isError: false,
      };
    }
    case 'get': {
      const tool = store.get(id);
      if (!tool) return { output: { error: `Script tool "${id}" was not found.` }, isError: true };
      return { output: tool, isError: false };
    }
    case 'create': {
      const rawSchema = args.inputSchema ?? args.input_schema;
      let inputSchema: unknown = rawSchema;
      if (typeof rawSchema === 'string') {
        try { inputSchema = JSON.parse(rawSchema); } catch {
          return { output: { error: 'inputSchema was sent as a string but is not valid JSON.' }, isError: true };
        }
      }
      let tests: unknown = args.tests;
      if (typeof tests === 'string') {
        try { tests = JSON.parse(tests); } catch {
          return { output: { error: 'tests was sent as a string but is not valid JSON.' }, isError: true };
        }
      }
      const createInput: ScriptToolCreateInput = {
        ...(typeof args.id === 'string' ? { id: args.id } : {}),
        ...(typeof args.tool_name === 'string' ? { name: args.tool_name } : typeof args.name === 'string' ? { name: args.name } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
        ...(args.implementationPath !== undefined
          ? { implementationPath: args.implementationPath }
          : args.implementation_path !== undefined
            ? { implementationPath: args.implementation_path }
            : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(args.output !== undefined ? { output: args.output } : {}),
        ...(args.capabilities !== undefined ? { capabilities: args.capabilities } : {}),
        ...(args.executionPolicy !== undefined
          ? { executionPolicy: args.executionPolicy }
          : args.execution_policy !== undefined
            ? { executionPolicy: args.execution_policy }
            : {}),
        ...(tests !== undefined ? { tests } : {}),
        ...(args.version !== undefined ? { version: args.version } : {}),
      };
      const tool = store.create(createInput, {
        by: ctx.userId ? 'agent' : 'user',
        conversationId: ctx.conversationId,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      });
      return { output: { created: true, tool }, isError: false };
    }
    case 'test': {
      if (args.tests !== undefined) {
        // Updating tests without changing the implementation still goes through
        // versioned creation so the declaration stays auditable.
        const existing = store.get(id);
        if (!existing) return { output: { error: `Script tool "${id}" was not found.` }, isError: true };
        store.create(
          { id: existing.id, tests: args.tests },
          { by: ctx.userId ? 'agent' : 'user', conversationId: ctx.conversationId, ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}) },
        );
      }
      return { output: await store.test(id), isError: false };
    }
    case 'run': {
      const input = args.input ?? {};
      const result = await store.run(id, input);
      return { output: result, isError: result.status !== 'success' };
    }
    case 'enable':
    case 'disable': {
      const tool = store.setEnabled(id, action === 'enable');
      return { output: { id: tool.id, name: tool.name, enabled: tool.enabled }, isError: false };
    }
    case 'remove': {
      const removed = store.remove(id);
      return { output: { removed, id }, isError: !removed };
    }
    default:
      return { output: { error: `Unknown action "${action}". Use list, get, create, test, run, enable, disable or remove.` }, isError: true };
  }
}

export async function executeWorkspaceTool(
  toolName: 'workspace_info' | 'workspace_dev' | 'workspace_tool' | 'workspace_prepare',
  args: Record<string, unknown>,
  ctx: WorkspaceToolContext,
): Promise<WorkspaceToolOutcome> {
  try {
    const safeArgs = asRecord(args);
    if (toolName === 'workspace_info') return await handleWorkspaceInfo(safeArgs, ctx);
    if (toolName === 'workspace_prepare') return await handleWorkspacePrepare(safeArgs, ctx);
    if (toolName === 'workspace_dev') return await handleWorkspaceDev(safeArgs, ctx);
    return await handleWorkspaceTool(safeArgs, ctx);
  } catch (error) {
    return errorOutcome(error);
  }
}

/** Existing server `install_package` tool routed through workspace dependency policy. */
export async function executeInstallPackage(args: Record<string, unknown>, ctx: WorkspaceToolContext): Promise<WorkspaceToolOutcome> {
  try {
    const { runtime } = resolveContext(ctx);
    const managerRaw = typeof args.manager === 'string' ? args.manager : undefined;
    const allowed: readonly WorkspacePackageManager[] = ['npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv'];
    if (managerRaw !== undefined && !allowed.includes(managerRaw as WorkspacePackageManager)) {
      return { output: { error: `manager must be one of ${allowed.join(', ')}` }, isError: true };
    }
    let packages: string[] = [];
    const raw = args.packages;
    if (Array.isArray(raw)) packages = raw.map((value) => String(value));
    else if (typeof raw === 'string' && raw.trim()) packages = raw.split(',').map((value) => value.trim()).filter(Boolean);
    const timeout = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? args.timeout_ms : undefined;
    const result = await runtime.installDependencies({
      ...(managerRaw ? { manager: managerRaw as WorkspacePackageManager } : {}),
      ...(packages.length > 0 ? { packages } : {}),
      ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
      ...eventContext(ctx),
    });
    return { output: result, isError: result.status !== 'success' };
  } catch (error) {
    return errorOutcome(error);
  }
}

/** Existing server `reset_sandbox` tool: stops processes and wipes workspace files, keeps snapshots and logs. */
export async function executeResetWorkspace(ctx: WorkspaceToolContext): Promise<WorkspaceToolOutcome> {
  try {
    const { record, runtime, owner } = resolveContext(ctx);
    for (const process of runtime.listProcesses()) {
      if (process.status === 'running') {
        try { await runtime.stopProcess(process.processId); } catch { /* already gone */ }
      }
    }
    const entries = await runtime.list('');
    for (const entry of entries) {
      try { await runtime.remove(entry.path, { recursive: true }); } catch { /* already gone */ }
    }
    // Process records and snapshot history stay in the control directory.
    const newRecord = workspaceService.get(owner, record.workspaceId);
    return {
      output: {
        reset: true,
        workspaceId: newRecord.workspaceId,
        files: 0,
        note: 'Workspace files were removed and running processes were stopped. Snapshots and execution logs remain in the control directory.',
      },
      isError: false,
    };
  } catch (error) {
    return errorOutcome(error);
  }
}
