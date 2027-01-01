/**
 * Structured execution-environment description for one agent run.
 *
 * The model receives this once per run so it can choose a strategy that fits
 * the real workspace instead of guessing: which runtimes exist, which project
 * commands were detected, what isolation is enforced and what is blocked.
 * Everything here is derived from runtime probes and the persisted workspace
 * record — never from assumptions about the host.
 */

import { workspaceService, type WorkspaceService } from './workspace-service';
import { WorkspaceScriptToolStore } from './script-tools';
import {
  buildWorkspaceCapabilityManifest,
  renderCapabilityManifestLines,
} from './capability-manifest';
import type {
  WorkspaceCapabilityManifest,
  WorkspaceIsolationReport,
  WorkspaceLifecycleState,
  WorkspaceLimits,
  WorkspacePolicy,
  WorkspacePreview,
  WorkspaceProcess,
  WorkspaceProjectProfile,
  WorkspaceReadiness,
  WorkspaceRecord,
  WorkspaceRuntime,
} from '../../workspace/types';

export interface ExecutionEnvironmentInput {
  readonly userId: string;
  readonly conversationId: string;
}

export interface ExecutionEnvironmentBrief {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly status: WorkspaceRecord['status'];
  readonly cwd: string;
  readonly platform: string;
  readonly arch: string;
  readonly isolation: WorkspaceIsolationReport;
  readonly policy: WorkspacePolicy;
  readonly limits: WorkspaceLimits;
  readonly runtimes: readonly { id: string; version: string | null }[];
  readonly missingRuntimes: readonly string[];
  readonly packageManagers: readonly string[];
  readonly project: {
    readonly ecosystems: readonly string[];
    readonly frameworks: readonly string[];
    readonly manifests: readonly string[];
    readonly lockfiles: readonly string[];
    readonly scripts: readonly string[];
  };
  readonly commands: WorkspaceProjectProfile['suggested'];
  readonly languageServers: readonly string[];
  readonly processes: readonly Pick<WorkspaceProcess, 'processId' | 'command' | 'status' | 'interactive' | 'detectedPorts'>[];
  readonly previews: readonly Pick<WorkspacePreview, 'port' | 'url' | 'exposed'>[];
  readonly scriptTools: readonly { id: string; name: string; version: number; enabled: boolean }[];
  readonly lifecycle: WorkspaceLifecycleState;
  readonly revision: string | null;
  readonly runtimeSessionId: string | null;
  readonly readiness: WorkspaceReadiness | null;
  readonly capabilities: WorkspaceCapabilityManifest | null;
  /** The rendered `<execution_environment>` block handed to the model. */
  readonly text: string;
}

const MAX_PROCESSES = 8;
const MAX_COMMAND_CHARS = 120;

function clip(value: string, max: number): string {
  const single = value.replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function describeIsolation(isolation: WorkspaceIsolationReport): string[] {
  const lines: string[] = [];
  const enforced = isolation.enforced && isolation.executionProfile === 'isolated';
  if (enforced) {
    lines.push(`Execution: OS sandbox enforced (${isolation.adapter}) — profile ${isolation.executionProfile}.`);
  } else if (isolation.executionProfile === 'isolated') {
    lines.push(`Execution: isolated profile requested, but no OS sandbox is available (${isolation.adapter}); commands are refused (${isolation.refusalReason ?? 'sandbox unavailable'}).`);
  } else {
    lines.push(`Execution: trusted-local profile — policy guards apply, but OS isolation is not enforced (${isolation.detail}).`);
  }
  if (isolation.canExecute) {
    lines.push([
      `Filesystem isolation: ${isolation.filesystemIsolation ? 'yes' : 'no'}`,
      `network: ${isolation.networkIsolation ? 'blocked' : isolation.networkMode === 'open' ? 'open' : 'allowed by host'}`,
      `process containment: ${isolation.processContainment ? 'yes' : 'no'}`,
      `interactive PTY: ${isolation.ptyAvailable ? 'available' : 'unavailable'}`,
    ].join(' · ') + '.');
  }
  return lines;
}

function describePolicy(policy: WorkspacePolicy, limits: WorkspaceLimits, isolation: WorkspaceIsolationReport): string[] {
  const allowlist = policy.allowedHosts.length > 0
    ? isolation.networkAllowlistEnforced
      ? ` (allowlist enforced: ${policy.allowedHosts.slice(0, 5).join(', ')})`
      : ` (host allowlist recorded but not enforced: ${policy.allowedHosts.slice(0, 5).join(', ')})`
    : '';
  return [
    `Policy: network ${policy.networkMode}${allowlist} · dependency install ${policy.allowDependencyInstall ? 'allowed' : 'not allowed'} · git commit ${policy.allowGitCommit ? 'allowed' : 'not allowed'} · script tools ${policy.allowScriptTools ? 'allowed' : 'disabled'} · previews ${policy.previewExposed ? 'exposed' : 'internal'}.`,
    `Limits: command timeout ${Math.round(limits.timeoutMs / 1000)}s · output ${Math.round(limits.maxOutputBytes / (1024 * 1024))} MB · processes ${limits.maxProcesses} · memory ${Math.round(limits.memoryBytes / (1024 * 1024))} MB · disk ${Math.round(limits.maxDiskBytes / (1024 * 1024))} MB.`,
  ];
}

/** Render the brief as the tagged block the model reads. */
export function renderExecutionEnvironment(brief: Omit<ExecutionEnvironmentBrief, 'text'>): string {
  const lines: string[] = [
    'Live workspace for this run. Use it to choose the right tool and command instead of guessing; it comes from runtime probes.',
    `Workspace ${brief.workspaceId} (${brief.status}). All tool paths are relative to its root; current directory: ${brief.cwd || '.'}.`,
    `Workspace state: ${brief.lifecycle}${brief.revision ? ` · revision ${brief.revision}` : ''}${brief.runtimeSessionId ? ` · runtime session ${brief.runtimeSessionId}` : ''}.`,
    `Host: ${brief.platform} ${brief.arch}.`,
    ...describeIsolation(brief.isolation),
    ...describePolicy(brief.policy, brief.limits, brief.isolation),
    brief.runtimes.length > 0
      ? `Runtimes: ${brief.runtimes.map((info) => (info.version ? `${info.id} ${info.version}` : info.id)).join(', ')}${brief.missingRuntimes.length > 0 ? ` · not installed: ${brief.missingRuntimes.join(', ')}` : ''}.`
      : 'Runtimes: none detected on this host.',
    brief.project.ecosystems.length > 0 || brief.project.manifests.length > 0
      ? `Project: ${[
          brief.project.ecosystems.join(', ') || 'no ecosystem detected',
          brief.project.frameworks.length > 0 ? `frameworks ${brief.project.frameworks.join(', ')}` : '',
          brief.packageManagers.length > 0 ? `package managers ${brief.packageManagers.join(', ')}` : '',
          brief.project.manifests.length > 0 ? `manifests ${brief.project.manifests.join(', ')}` : '',
        ].filter(Boolean).join(' · ')}.`
      : 'Project: no manifest detected yet (empty workspace).',
    `Project commands: ${[
      ['install', brief.commands.install],
      ['build', brief.commands.build],
      ['test', brief.commands.test],
      ['lint', brief.commands.lint],
      ['format', brief.commands.format],
      ['dev', brief.commands.dev],
    ].map(([label, command]) => `${label} ${command ? `\`${clip(command, MAX_COMMAND_CHARS)}\`` : '(none detected)'}`).join(' · ')}.`,
  ];
  if (brief.project.scripts.length > 0) lines.push(`Scripts: ${brief.project.scripts.slice(0, 16).join(', ')}.`);
  if (brief.languageServers.length > 0) lines.push(`Language servers: ${brief.languageServers.join(', ')}.`);
  if (brief.processes.length > 0) {
    lines.push(`Running processes (${brief.processes.length}): ${brief.processes.map((proc) => [
      `"${clip(proc.command, 60)}"`,
      proc.status,
      proc.interactive ? 'interactive' : '',
      proc.detectedPorts && proc.detectedPorts.length > 0 ? `port ${proc.detectedPorts.join('/')}` : '',
    ].filter(Boolean).join(' ')).join('; ')}.`);
  } else {
    lines.push('Running processes: none.');
  }
  if (brief.previews.length > 0) {
    lines.push(`Previews: ${brief.previews.map((preview) => `${preview.port} ${preview.exposed ? `exposed at ${preview.url}` : 'internal (not exposed)'}`).join('; ')}.`);
  }
  if (brief.scriptTools.length > 0) {
    lines.push(`Workspace-local tools: ${brief.scriptTools.map((tool) => `${tool.id} v${tool.version}${tool.enabled ? '' : ' (disabled)'}`).join(', ')}.`);
  }
  if (brief.capabilities) {
    lines.push(...renderCapabilityManifestLines(brief.capabilities));
  }
  if (brief.readiness && brief.readiness.reason) {
    lines.push(`Readiness: ${brief.readiness.state} — ${brief.readiness.reason}`);
  }
  if (!brief.isolation.canExecute) {
    lines.push(`Blocked: ${brief.isolation.refusalReason ?? 'process execution is unavailable in this workspace right now.'}`);
  }
  return `<execution_environment>\n${lines.join('\n')}\n</execution_environment>`;
}

export function summarizeEnvironment(
  record: WorkspaceRecord,
  runtime: WorkspaceRuntime,
  project: WorkspaceProjectProfile,
  processes: readonly WorkspaceProcess[],
  previews: readonly WorkspacePreview[],
  scriptTools: readonly { id: string; name: string; version: number; enabled: boolean }[],
  extras: {
    readiness?: WorkspaceReadiness | null;
    capabilities?: WorkspaceCapabilityManifest | null;
    revision?: string | null;
    runtimeSessionId?: string | null;
    lifecycle?: WorkspaceLifecycleState;
  } = {},
): ExecutionEnvironmentBrief {
  const isolation = runtime.isolation();
  const available = project.runtimes.filter((info) => info.available);
  const capabilities = extras.capabilities ?? null;
  const base: Omit<ExecutionEnvironmentBrief, 'text'> = {
    workspaceId: record.workspaceId,
    workspaceName: record.name,
    status: record.status,
    cwd: record.cwd,
    platform: isolation.platform || process.platform,
    arch: process.arch,
    isolation,
    policy: record.policy,
    limits: record.limits,
    runtimes: available.map((info) => ({ id: info.id, version: info.version })),
    missingRuntimes: project.runtimes.filter((info) => !info.available).map((info) => info.id),
    packageManagers: project.packageManagers,
    project: {
      ecosystems: project.ecosystems,
      frameworks: project.frameworks,
      manifests: project.manifests,
      lockfiles: project.lockfiles,
      scripts: project.scripts.map((script) => script.name),
    },
    commands: project.suggested,
    languageServers: project.languageServers,
    processes: processes.slice(0, MAX_PROCESSES).map((proc) => ({
      processId: proc.processId,
      command: proc.command,
      status: proc.status,
      interactive: proc.interactive,
      ...(proc.detectedPorts ? { detectedPorts: proc.detectedPorts } : {}),
    })),
    previews: previews.map((preview) => ({ port: preview.port, url: preview.url, exposed: preview.exposed })),
    scriptTools: scriptTools.slice(0, 12),
    lifecycle: extras.lifecycle ?? (capabilities?.lifecycle as WorkspaceLifecycleState | undefined) ?? (record.status === 'suspended' ? 'suspended' : extras.readiness?.state ?? (extras.readiness ? 'validating' : 'ready')),
    revision: extras.revision ?? null,
    runtimeSessionId: extras.runtimeSessionId ?? null,
    readiness: extras.readiness ?? null,
    capabilities,
  };
  return { ...base, text: renderExecutionEnvironment(base) };
}

/** Gather live project/process facts and assemble the brief for one workspace. */
export async function assembleEnvironmentBrief(
  record: WorkspaceRecord,
  runtime: WorkspaceRuntime,
  extras: {
    readiness?: WorkspaceReadiness | null;
    capabilities?: WorkspaceCapabilityManifest | null;
    revision?: string | null;
    runtimeSessionId?: string | null;
    lifecycle?: WorkspaceLifecycleState;
    backend?: string;
  } = {},
  service: WorkspaceService = workspaceService,
): Promise<ExecutionEnvironmentBrief> {
  const project = await runtime.detectProject();
  const processes = runtime.listProcesses();
  const previews = await runtime.previews();
  const scriptTools = new WorkspaceScriptToolStore(
    runtime,
    service.workspaceControlDir(record.workspaceId),
    record.policy,
    () => undefined,
  ).list().map((tool) => ({ id: tool.id, name: tool.name, version: tool.version, enabled: tool.enabled }));
  const capabilities = extras.capabilities ?? buildWorkspaceCapabilityManifest({
    record,
    runtime,
    project,
    backend: extras.backend ?? 'local',
    readiness: extras.readiness ?? null,
    scriptToolCount: scriptTools.length,
  });
  return summarizeEnvironment(record, runtime, project, processes, previews, scriptTools, {
    ...extras,
    capabilities,
  });
}

/**
 * Build the environment brief for a conversation's workspace. Returns null when
 * the workspace cannot be resolved (storage unwritable, unknown owner), so the
 * caller can continue the run without a brief instead of failing it.
 */
export async function buildExecutionEnvironmentBrief(
  input: ExecutionEnvironmentInput,
  service: WorkspaceService = workspaceService,
): Promise<ExecutionEnvironmentBrief | null> {
  const owner = input.userId || 'default-user';
  if (!input.conversationId) return null;
  try {
    const record = service.ensureWorkspaceForConversation(owner, input.conversationId);
    const { record: liveRecord, runtime } = service.runtimeForUser(owner, record.workspaceId);
    const revision = await service.workspaceRevision(liveRecord.workspaceId, runtime);
    const backend = service.runtimeBackendFor(liveRecord.workspaceId);
    return await assembleEnvironmentBrief(
      liveRecord,
      runtime,
      {
        revision,
        runtimeSessionId: service.runtimeSessionFor(liveRecord.workspaceId),
        backend,
        lifecycle: liveRecord.lifecycle?.state,
      },
      service,
    );
  } catch (error) {
    console.warn('[Workspace] execution environment brief unavailable:', error instanceof Error ? error.message : String(error));
    return null;
  }
}
