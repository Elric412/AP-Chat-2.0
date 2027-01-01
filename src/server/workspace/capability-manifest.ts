import type {
  WorkspaceCapability,
  WorkspaceCapabilityGroup,
  WorkspaceCapabilityManifest,
  WorkspaceLifecycleState,
  WorkspaceProjectProfile,
  WorkspaceReadiness,
  WorkspaceRecord,
  WorkspaceRuntime,
} from '../../workspace/types';

export interface CapabilityManifestInput {
  readonly record: WorkspaceRecord;
  readonly runtime: WorkspaceRuntime;
  readonly project: WorkspaceProjectProfile;
  readonly backend: string;
  readonly readiness?: WorkspaceReadiness | null;
  readonly scriptToolCount?: number;
}

interface CapabilitySpec {
  readonly id: string;
  readonly group: WorkspaceCapabilityGroup;
  readonly title: string;
  readonly supported?: boolean;
  readonly authorized: boolean;
  readonly healthy: boolean;
  readonly requiresApproval?: boolean;
  readonly backend: string;
  readonly reason?: string | null;
}

function capability(spec: CapabilitySpec): WorkspaceCapability {
  const supported = spec.supported !== false;
  const available = supported && spec.authorized && spec.healthy;
  const reason = !supported
    ? (spec.reason ?? 'Not supported by this runtime backend.')
    : !spec.authorized
      ? (spec.reason ?? 'Not authorized by the workspace policy.')
      : !spec.healthy
        ? (spec.reason ?? 'Runtime check failed.')
        : null;
  return {
    id: spec.id,
    group: spec.group,
    title: spec.title,
    available,
    authorized: spec.authorized,
    healthy: spec.healthy,
    supported,
    requiresApproval: spec.requiresApproval === true,
    backend: spec.backend,
    reason,
  };
}

export function filesystemAvailable(manifest: WorkspaceCapabilityManifest | null | undefined): boolean {
  return Boolean(manifest?.capabilities.some((entry) => entry.group === 'filesystem' && entry.id === 'fs.write' && entry.available));
}

export function executionAvailable(manifest: WorkspaceCapabilityManifest | null | undefined): boolean {
  return Boolean(manifest?.capabilities.some((entry) => entry.id === 'terminal.shell' && entry.available));
}

export function installAvailable(manifest: WorkspaceCapabilityManifest | null | undefined): boolean {
  return Boolean(manifest?.capabilities.some((entry) => entry.id === 'dev.install' && entry.available));
}

export function scriptToolsAvailable(manifest: WorkspaceCapabilityManifest | null | undefined): boolean {
  return Boolean(manifest?.capabilities.some((entry) => entry.id === 'tooling.create_script' && entry.available));
}

export function buildWorkspaceCapabilityManifest(input: CapabilityManifestInput): WorkspaceCapabilityManifest {
  const { record, runtime, project, backend } = input;
  const isolation = runtime.isolation();
  const policy = record.policy;
  const readiness = input.readiness ?? null;
  const health = runtime.health();
  const fsHealthy = readiness ? readiness.filesystemReady : health.rootExists;
  const fsReason = readiness && !readiness.filesystemReady ? readiness.reason : null;
  const canExecute = isolation.canExecute && (readiness ? readiness.executionReady : true);
  const execReason = isolation.canExecute
    ? null
    : (isolation.refusalReason ?? 'Process execution is unavailable on this host.');
  const ptyHealthy = canExecute && isolation.ptyAvailable;
  const ptyReason = !canExecute
    ? execReason
    : !isolation.ptyAvailable
      ? (isolation.ptyDetail || 'Interactive PTY is unavailable on this host.')
      : null;
  const processHealthy = canExecute && (readiness ? readiness.processManagerReady : true);
  const packageManagers = project.packageManagers;
  const hasLanguageServer = project.languageServers.length > 0;
  const scriptToolsHealthy = fsHealthy && canExecute;
  const scriptToolsAuthorized = policy.allowScriptTools;
  const fsBackend = backend === 'remote' ? 'remote-sandbox-fs' : 'local-fs';
  const execBackend = canExecute
    ? (isolation.enforced ? `os-sandbox:${isolation.adapter}` : 'trusted-local')
    : 'none';
  const devBackend = execBackend;
  const toolBackend = backend === 'remote' ? 'remote-sandbox' : 'local-workspace';
  const scriptsDetected = project.scripts.length > 0;

  const entries: WorkspaceCapability[] = [
    // Filesystem
    capability({ id: 'fs.read', group: 'filesystem', title: 'Read files', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.write', group: 'filesystem', title: 'Write files', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.edit', group: 'filesystem', title: 'Edit files', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.create_file', group: 'filesystem', title: 'Create files', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.create_directory', group: 'filesystem', title: 'Create directories', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.list', group: 'filesystem', title: 'List directories', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.search', group: 'filesystem', title: 'Search files', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.rename', group: 'filesystem', title: 'Rename', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.move', group: 'filesystem', title: 'Move', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.copy', group: 'filesystem', title: 'Copy', supported: fsHealthy, authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.delete', group: 'filesystem', title: 'Delete', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'fs.stat', group: 'filesystem', title: 'Inspect file metadata', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),

    // Terminal
    capability({ id: 'terminal.shell', group: 'terminal', title: 'Shell execution', authorized: true, healthy: canExecute, backend: execBackend, reason: execReason }),
    capability({ id: 'terminal.pty', group: 'terminal', title: 'Interactive PTY', authorized: true, healthy: ptyHealthy, backend: ptyHealthy ? 'pty' : 'none', reason: ptyReason }),
    capability({ id: 'terminal.stream', group: 'terminal', title: 'Output streaming', authorized: true, healthy: canExecute, backend: execBackend, reason: execReason }),
    capability({ id: 'terminal.resize', group: 'terminal', title: 'Terminal resize', authorized: true, healthy: ptyHealthy, backend: ptyHealthy ? 'pty' : 'none', reason: ptyReason }),
    capability({ id: 'terminal.signals', group: 'terminal', title: 'Signals', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'terminal.sessions', group: 'terminal', title: 'Multiple terminal sessions', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'terminal.reconnect', group: 'terminal', title: 'Session reconnection', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),

    // Process management
    capability({ id: 'process.start', group: 'process', title: 'Start process', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'process.inspect', group: 'process', title: 'Inspect process', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'process.wait', group: 'process', title: 'Wait for process', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'process.interrupt', group: 'process', title: 'Interrupt process', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'process.terminate', group: 'process', title: 'Terminate process', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'process.list', group: 'process', title: 'List processes', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),
    capability({ id: 'process.background', group: 'process', title: 'Background jobs', authorized: true, healthy: processHealthy, backend: execBackend, reason: execReason }),

    // Development
    capability({ id: 'dev.discover', group: 'dev', title: 'Runtime discovery', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'dev.install', group: 'dev', title: 'Package installation', authorized: policy.allowDependencyInstall, healthy: canExecute, backend: devBackend, reason: !policy.allowDependencyInstall ? 'Dependency installation is disabled by workspace policy.' : execReason }),
    capability({ id: 'dev.package_manager', group: 'dev', title: 'Package manager detected', supported: packageManagers.length > 0, authorized: true, healthy: fsHealthy && packageManagers.length > 0, backend: fsBackend, reason: packageManagers.length > 0 ? null : 'No supported package manager or manifest was detected yet.' }),
    capability({ id: 'dev.script', group: 'dev', title: 'Script execution', authorized: true, healthy: canExecute, backend: devBackend, reason: execReason }),
    capability({ id: 'dev.build', group: 'dev', title: 'Build', authorized: true, healthy: canExecute && Boolean(project.suggested.build), backend: devBackend, reason: !canExecute ? execReason : !project.suggested.build ? 'No build script was detected for this project.' : null }),
    capability({ id: 'dev.test', group: 'dev', title: 'Test', authorized: true, healthy: canExecute && Boolean(project.suggested.test), backend: devBackend, reason: !canExecute ? execReason : !project.suggested.test ? 'No test script was detected for this project.' : null }),
    capability({ id: 'dev.lint', group: 'dev', title: 'Lint', authorized: true, healthy: canExecute && Boolean(project.suggested.lint), backend: devBackend, reason: !canExecute ? execReason : !project.suggested.lint ? 'No lint script was detected for this project.' : null }),
    capability({ id: 'dev.typecheck', group: 'dev', title: 'Typecheck', supported: false, authorized: true, healthy: false, backend: devBackend, reason: 'No dedicated typecheck script was detected; run the project typecheck script through dev.script when present.' }),
    capability({ id: 'dev.git', group: 'dev', title: 'Git', authorized: true, healthy: canExecute, requiresApproval: false, backend: devBackend, reason: execReason }),
    capability({ id: 'dev.lsp', group: 'dev', title: 'Language servers', authorized: true, healthy: hasLanguageServer, backend: hasLanguageServer ? 'lsp' : 'none', reason: hasLanguageServer ? null : 'No language server is available for this project.' }),
    capability({ id: 'dev.diagnostics', group: 'dev', title: 'Diagnostics', authorized: true, healthy: hasLanguageServer, backend: hasLanguageServer ? 'lsp' : 'none', reason: hasLanguageServer ? null : 'No language server is available for this project.' }),
    capability({ id: 'dev.preview', group: 'dev', title: 'Project previews', authorized: true, healthy: canExecute, backend: devBackend, reason: execReason }),

    // Tooling
    capability({ id: 'tooling.discover_builtin', group: 'tooling', title: 'Discover built-in tools', authorized: true, healthy: true, backend: 'tool-registry' }),
    capability({ id: 'tooling.discover_workspace', group: 'tooling', title: 'Discover workspace tools', authorized: true, healthy: fsHealthy, backend: toolBackend, reason: fsReason }),
    capability({ id: 'tooling.discover_skills', group: 'tooling', title: 'Discover skill scripts', authorized: true, healthy: fsHealthy, backend: 'skill-loader', reason: fsReason }),
    capability({ id: 'tooling.create_composite', group: 'tooling', title: 'Create composite tools', authorized: true, healthy: true, backend: 'toolsmith' }),
    capability({ id: 'tooling.create_script', group: 'tooling', title: 'Create script tools', authorized: scriptToolsAuthorized, healthy: scriptToolsHealthy, backend: toolBackend, reason: !scriptToolsAuthorized ? 'Script tools are disabled by workspace policy.' : fsReason ?? execReason }),
    capability({ id: 'tooling.test', group: 'tooling', title: 'Test tools', authorized: scriptToolsAuthorized, healthy: scriptToolsHealthy, backend: toolBackend, reason: !scriptToolsAuthorized ? 'Script tools are disabled by workspace policy.' : fsReason ?? execReason }),
    capability({ id: 'tooling.repair', group: 'tooling', title: 'Repair generated tools', authorized: scriptToolsAuthorized, healthy: scriptToolsHealthy, backend: toolBackend, reason: !scriptToolsAuthorized ? 'Script tools are disabled by workspace policy.' : fsReason ?? execReason }),
    capability({ id: 'tooling.version_reuse', group: 'tooling', title: 'Version and reuse tools', authorized: scriptToolsAuthorized, healthy: fsHealthy, backend: toolBackend, reason: !scriptToolsAuthorized ? 'Script tools are disabled by workspace policy.' : fsReason }),

    // Artifacts
    capability({ id: 'artifacts.read', group: 'artifacts', title: 'Read generated artifacts', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'artifacts.create', group: 'artifacts', title: 'Create artifacts', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'artifacts.copy_out', group: 'artifacts', title: 'Copy artifacts out of the workspace', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
    capability({ id: 'artifacts.preview', group: 'artifacts', title: 'Preview outputs', authorized: true, healthy: canExecute, backend: devBackend, reason: execReason }),
    capability({ id: 'artifacts.preserve', group: 'artifacts', title: 'Preserve artifacts across runs', authorized: true, healthy: fsHealthy, backend: fsBackend, reason: fsReason }),
  ];

  const lifecycle: WorkspaceLifecycleState = record.status === 'suspended'
    ? 'suspended'
    : readiness
      ? readiness.state
      : health.rootExists
        ? 'validating'
        : 'failed';
  const available = entries.filter((entry) => entry.available).length;
  const blocked = entries.filter((entry) => !entry.available).length;
  return {
    schemaVersion: 1,
    workspaceId: record.workspaceId,
    generatedAt: Date.now(),
    lifecycle,
    backend,
    executionProfile: policy.executionProfile,
    networkMode: policy.networkMode,
    isolation: {
      enforced: isolation.enforced,
      adapter: isolation.adapter,
      canExecute: isolation.canExecute,
      ptyAvailable: isolation.ptyAvailable,
    },
    capabilities: entries,
    summary: { total: entries.length, available, blocked },
  };
}

/** Compact manifest lines for the model-facing execution-environment brief. */
export function renderCapabilityManifestLines(manifest: WorkspaceCapabilityManifest): string[] {
  const byGroup = new Map<WorkspaceCapabilityGroup, WorkspaceCapability[]>();
  for (const entry of manifest.capabilities) {
    const list = byGroup.get(entry.group) ?? [];
    list.push(entry);
    byGroup.set(entry.group, list);
  }
  const lines: string[] = [
    `Capabilities: ${manifest.summary.available}/${manifest.summary.total} available (backend ${manifest.backend}; profile ${manifest.executionProfile}).`,
  ];
  for (const [group, entries] of byGroup) {
    const ok = entries.filter((entry) => entry.available).map((entry) => entry.id);
    const blocked = entries.filter((entry) => !entry.available);
    const blockedText = blocked.length > 0
      ? ` · unavailable: ${blocked.slice(0, 6).map((entry) => `${entry.id} (${entry.reason ?? 'unavailable'})`).join('; ')}`
      : '';
    lines.push(`- ${group}: ${ok.length > 0 ? ok.join(', ') : 'none'}${blockedText}`);
  }
  return lines;
}
