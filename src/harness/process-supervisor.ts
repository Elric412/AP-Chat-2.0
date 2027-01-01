/**
 * Intelligent process supervisor.
 *
 * One lifecycle contract over the existing server shell task store:
 * non-interactive commands by default, real interactive terminals when the
 * caller asks for a PTY and node-pty loads. Waits are event-driven; output
 * reads use byte cursors with truncation metadata.
 */

import { probePtySupport, type ServerShellTaskStore, type ShellTaskRecord, type ShellOutputStream } from '../server/shell/server-shell-tasks';
import { parseShellCommand } from '../server/sandbox/server-sandbox-manager';
import { PermissionEngine, prepareSandboxLaunch, probeSandbox, type SandboxProfileName } from './permissions';
import { HarnessError } from './types';
import type { WorkspaceExecutionEnvironment } from '../workspace/types';

export type ProcessState =
  | 'CREATED' | 'STARTING' | 'RUNNING' | 'WAITING_FOR_INPUT'
  | 'EXITED' | 'SIGNALED' | 'TIMED_OUT' | 'CANCELLING' | 'CANCELLED'
  | 'FAILED_TO_START' | 'LOST' | 'OUTCOME_UNKNOWN' | 'RECONCILING';

export interface ProcessHandle {
  readonly processId: string;
  readonly conversationId: string;
  readonly state: ProcessState;
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly startedAt: number;
  readonly sandboxAdapter: string;
  readonly sandboxEnforced: boolean;
  readonly outputRetained: boolean;
}

export interface OutputWindow {
  readonly text: string;
  readonly nextOffset: number;
  readonly omittedTailBytes: number;
  readonly stream: ShellOutputStream;
  readonly state: ProcessState;
  readonly outputSeq: number;
}

function mapState(record: ShellTaskRecord): ProcessState {
  switch (record.status) {
    case 'running': return 'RUNNING';
    case 'exited': return 'EXITED';
    case 'signaled': return 'SIGNALED';
    case 'timed_out': return 'TIMED_OUT';
    case 'cancelled': return 'CANCELLED';
    case 'failed_to_start': return 'FAILED_TO_START';
    case 'interrupted': return 'LOST';
    default: return 'OUTCOME_UNKNOWN';
  }
}

function toHandle(record: ShellTaskRecord, adapter: string, enforced: boolean): ProcessHandle {
  return {
    processId: record.taskId,
    conversationId: record.conversationId,
    state: mapState(record),
    pid: record.pid,
    exitCode: record.exitCode,
    signal: record.signal,
    startedAt: record.startedAt,
    sandboxAdapter: adapter,
    sandboxEnforced: enforced,
    outputRetained: record.outputRetained,
  };
}

export interface PtyProbe {
  readonly available: boolean;
  readonly detail: string;
}

export function probePty(): PtyProbe {
  return probePtySupport();
}

export interface StartProcessInput {
  readonly conversationId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly timeoutMs?: number;
  readonly profile?: SandboxProfileName;
  readonly networkAllowed?: boolean;
  readonly requireOsIsolation?: boolean;
  /** Provisioned environment applied at the process boundary. */
  readonly executionEnvironment?: WorkspaceExecutionEnvironment | null;
  readonly permission?: PermissionEngine;
  readonly principal?: string;
  readonly tenantId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
}


interface ResolvedArgv { executable: string; args: string[]; }
function resolveStartArgs(input: StartProcessInput): ResolvedArgv {
  const raw = input.command.trim();
  if (input.args !== undefined) {
    const cmdToken = raw.split(/\s+/).filter(Boolean)[0] ?? '';
    return { executable: cmdToken, args: [...input.args] };
  }
  // String form is parsed by the store's quote-aware parser; the policy is
  // still applied later in the store before any process starts.
  const cmdToken = raw.split(/\s+/).filter(Boolean)[0] ?? '';
  return { executable: cmdToken, args: [] };
}

export class ProcessSupervisor {
  constructor(private readonly store: ServerShellTaskStore) {}

  start(input: StartProcessInput): ProcessHandle {
    if (input.permission && input.principal && input.tenantId && input.workspaceId && input.sessionId && input.agentId) {
      const verdict = input.permission.decide({
        principal: input.principal, tenantId: input.tenantId, workspaceId: input.workspaceId,
        sessionId: input.sessionId, agentId: input.agentId,
        action: 'process.start', resource: input.command, surface: 'server',
      });
      if (verdict.decision !== 'allow') {
        throw new HarnessError('permission_denied', `Process start ${verdict.decision}: ${verdict.reason}`, 'Request approval for this exact command.');
      }
    }
    const profile = input.profile ?? 'workspace-write';
    let executable: string;
    let args: string[];
    if (input.args !== undefined) {
      const resolved = resolveStartArgs(input);
      executable = resolved.executable;
      args = resolved.args;
    } else {
      const parsed = parseShellCommand(input.command.trim());
      if (!parsed) throw new HarnessError('process_policy', 'Command blocked: shell operators, redirects, chaining and newlines are not allowed', 'Use a simple command.');
      executable = parsed.command;
      args = parsed.args;
    }
    const prepared = prepareSandboxLaunch({
      profile,
      command: executable,
      args,
      cwd: input.cwd,
      workspaceRoot: input.workspaceRoot,
      networkAllowed: input.networkAllowed,
      timeoutMs: input.timeoutMs ?? 120_000,
      requireOsIsolation: input.requireOsIsolation,
      ...(input.executionEnvironment ? { managedEnv: input.executionEnvironment.env, ...(input.executionEnvironment.mountPaths ? { managedReadOnlyPaths: input.executionEnvironment.mountPaths } : {}) } : {}),
    });
    const record = this.store.startPrepared(input.conversationId, prepared, input.timeoutMs ?? 120_000, { cwd: input.cwd });
    const enforced = prepared.isolation === 'os';
    return toHandle(record, prepared.adapter, enforced);
  }

  /** One-shot stdin/stdout run for command hooks. Workspace trust is the caller's check. */
  async runOnceWithStdin(conversationId: string, command: string, args: readonly string[], stdin: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<{ stdout: string; exitCode: number }> {
    if (signal?.aborted) throw new HarnessError('invalid_input', 'Command hook was cancelled before it started.', 'Retry the operation.');
    return this.store.startArgvWithStdin(conversationId, command, args, stdin, timeoutMs, signal);
  }

  startPty(input: StartProcessInput & { readonly cols?: number; readonly rows?: number }): ProcessHandle {
    const probe = probePty();
    if (!probe.available) {
      throw new HarnessError('pty_unavailable', probe.detail, 'Use a non-interactive command, or install node-pty on this host.');
    }
    const profile = input.profile ?? 'workspace-write';
    let executable: string;
    let args: string[];
    if (input.args !== undefined) {
      const resolved = resolveStartArgs(input);
      executable = resolved.executable;
      args = resolved.args;
    } else {
      const parsed = parseShellCommand(input.command.trim());
      if (!parsed) throw new HarnessError('process_policy', 'Command blocked: shell operators, redirects, chaining and newlines are not allowed', 'Use a simple command.');
      executable = parsed.command;
      args = parsed.args;
    }
    const prepared = prepareSandboxLaunch({
      profile,
      command: executable,
      args,
      cwd: input.cwd,
      workspaceRoot: input.workspaceRoot,
      networkAllowed: input.networkAllowed,
      timeoutMs: input.timeoutMs ?? 120_000,
      requireOsIsolation: input.requireOsIsolation,
      ...(input.executionEnvironment ? { managedEnv: input.executionEnvironment.env, ...(input.executionEnvironment.mountPaths ? { managedReadOnlyPaths: input.executionEnvironment.mountPaths } : {}) } : {}),
    });
    const record = this.store.startPtyPrepared(input.conversationId, prepared, input.timeoutMs ?? 120_000, { cols: input.cols, rows: input.rows });
    const enforced = prepared.isolation === 'os';
    return toHandle(record, prepared.adapter, enforced);
  }

  status(processId: string, conversationId: string): ProcessHandle {
    const record = this.store.get(processId, conversationId);
    const capability = probeSandbox();
    return toHandle(record, capability.adapter, capability.enforced);
  }

  readOutput(processId: string, conversationId: string, offset = 0, limit = 8000, stream: ShellOutputStream = 'combined'): OutputWindow {
    const result = this.store.readOutput(processId, conversationId, offset, limit, stream);
    return {
      text: result.text,
      nextOffset: result.nextOffset,
      omittedTailBytes: result.omittedTailChars,
      stream: result.stream,
      state: mapState(this.store.get(processId, conversationId)),
      outputSeq: result.outputSeq,
    };
  }

  async waitForOutput(processId: string, conversationId: string, fromOffset: number, timeoutMs = 30_000): Promise<OutputWindow> {
    const before = this.store.readOutput(processId, conversationId, fromOffset, 0, 'combined');
    const record = await this.store.waitForOutput(processId, conversationId, timeoutMs, { afterSeq: before.outputSeq });
    void record;
    return this.readOutput(processId, conversationId, fromOffset, 8000, 'combined');
  }

  async waitForExit(processId: string, conversationId: string, timeoutMs = 30_000): Promise<ProcessHandle> {
    const record = await this.store.waitForExit(processId, conversationId, timeoutMs);
    const capability = probeSandbox();
    return toHandle(record, capability.adapter, capability.enforced);
  }

  cancel(processId: string, conversationId: string): ProcessHandle {
    const record = this.store.cancel(processId, conversationId);
    const capability = probeSandbox();
    return toHandle(record, capability.adapter, capability.enforced);
  }

  writeInput(processId: string, conversationId: string, data: string): ProcessHandle {
    if (!probePty().available) {
      // No terminal backend exists on this host, so there is no task to
      // write to regardless of ownership — say that plainly.
      throw new HarnessError('pty_unavailable', 'No interactive terminal (node-pty) is available on this host.', 'Use piped process execution instead.');
    }
    const record = this.store.writeInput(processId, conversationId, data);
    const capability = probeSandbox();
    return toHandle(record, capability.adapter, capability.enforced);
  }

  resize(processId: string, conversationId: string, cols: number, rows: number): ProcessHandle {
    const record = this.store.resize(processId, conversationId, cols, rows);
    const capability = probeSandbox();
    return toHandle(record, capability.adapter, capability.enforced);
  }
}
