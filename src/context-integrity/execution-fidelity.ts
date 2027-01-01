/**
 * Truthful command-execution contract.
 *
 * Execution is a chain of observable states. A command that was only drafted,
 * submitted or described never reaches "output_verified". This module scores a
 * run's execution evidence against what the user actually requested, so
 * finalizers and regression tests can reject unexecuted claims.
 */

export type CommandExecutionStage =
  | 'created'
  | 'attempted'
  | 'started'
  | 'completed'
  | 'failed'
  | 'output_read'
  | 'output_verified';

export interface CommandExecutionEvidence {
  /** The command string that was actually executed. */
  readonly command?: string;
  readonly executed?: boolean;
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly workingDirectory?: string;
  readonly runtimeIdentity?: string;
  readonly workspaceId?: string;
  readonly startedAt?: string | number;
  readonly finishedAt?: string | number;
  readonly durationMs?: number;
  /** True when the complete stdout/stderr was inspected, including saved files. */
  readonly outputReadComplete?: boolean;
  /** True when truncated output was persisted and can be read completely. */
  readonly truncated?: boolean;
  readonly outputSpillId?: string;
  readonly outputFile?: string;
  /** Files generated or modified by the command. */
  readonly createdFiles?: readonly string[];
  /** Supporting files named by the command/skill that were actually read. */
  readonly supportingFilesRead?: readonly string[];
  readonly supportingFilesExpected?: readonly string[];
  readonly failureClassification?: string;
}

export interface CommandExecutionRequest {
  readonly command?: string;
  readonly explicitSkills?: readonly string[];
  readonly expectedExitCode?: number;
  /** True when the workflow requires reading files the command generated. */
  readonly requiresSupportingFiles?: boolean;
}

export interface ExecutionFidelityResult {
  readonly ok: boolean;
  readonly stages: readonly CommandExecutionStage[];
  readonly failures: readonly string[];
  readonly outputComplete: boolean;
  readonly supportingFilesResolved: boolean;
  readonly claimedSuccess?: boolean;
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/** Derive the furthest execution stage supported by evidence. */
export function commandExecutionStages(evidence: CommandExecutionEvidence): CommandExecutionStage[] {
  const stages: CommandExecutionStage[] = [];
  if (!evidence.command && !evidence.executed) return stages;
  stages.push('created');
  if (evidence.executed) {
    stages.push('attempted', 'started');
    if (typeof evidence.exitCode === 'number') {
      stages.push(evidence.exitCode === 0 ? 'completed' : 'failed');
    }
    const hasOutput = evidence.stdout !== undefined || evidence.stderr !== undefined;
    if (hasOutput) stages.push('output_read');
    if (hasOutput && evidence.outputReadComplete) stages.push('output_verified');
  }
  return stages;
}

export function evaluateExecutionFidelity(
  request: CommandExecutionRequest,
  evidence: CommandExecutionEvidence,
): ExecutionFidelityResult {
  const failures: string[] = [];
  const stages = commandExecutionStages(evidence);

  if (request.command) {
    if (!evidence.executed) failures.push('requested command was not executed');
    if (!evidence.command) {
      failures.push('executed command was not recorded');
    } else if (normalizeCommand(evidence.command) !== normalizeCommand(request.command)) {
      failures.push('executed command differs from the requested command');
    }
  } else if (!evidence.executed) {
    failures.push('no execution evidence');
  }

  if (typeof evidence.exitCode !== 'number') failures.push('exit code was not preserved');
  if (request.expectedExitCode !== undefined && evidence.exitCode !== request.expectedExitCode) {
    failures.push(`expected exit code ${request.expectedExitCode}, got ${String(evidence.exitCode)}`);
  }

  const hasOutput = evidence.stdout !== undefined || evidence.stderr !== undefined;
  if (!hasOutput) failures.push('stdout/stderr were not captured');
  const outputComplete = !evidence.truncated || Boolean(evidence.outputSpillId || evidence.outputFile || evidence.outputReadComplete);
  if (evidence.truncated && !outputComplete) {
    failures.push('output was truncated without a saved file or spill reference');
  }
  if (hasOutput && !evidence.outputReadComplete) {
    failures.push('complete output was not read');
  }

  const expected = evidence.supportingFilesExpected ?? [];
  const read = new Set((evidence.supportingFilesRead ?? []).map((file) => file.replace(/\\/g, '/').replace(/^\.\//, '')));
  const missing = expected.filter((file) => !read.has(file.replace(/\\/g, '/').replace(/^\.\//, '')));
  if (missing.length > 0) failures.push(`supporting files not read: ${missing.join(', ')}`);
  if (request.requiresSupportingFiles && (evidence.supportingFilesRead ?? []).length === 0) {
    failures.push('required supporting files were not read');
  }
  const supportingFilesResolved = missing.length === 0
    && (!request.requiresSupportingFiles || (evidence.supportingFilesRead ?? []).length > 0);

  return {
    ok: failures.length === 0,
    stages,
    failures,
    outputComplete,
    supportingFilesResolved,
  };
}

/**
 * Detect a final answer that claims a command succeeded without the evidence
 * to back it. Used by response evaluation; conservative on non-command text.
 */
export function findUnverifiedExecutionClaim(
  output: string,
  evidence: CommandExecutionEvidence | undefined,
): string[] {
  if (evidence?.executed) return [];
  const claims: string[] = [];
  const pattern = /\b(?:I\s+(?:ran|executed|installed|completed|finished)|command\s+(?:ran|executed|succeeded|completed)|successfully\s+(?:ran|executed|installed)|exit\s+code\s+(?:0|zero))\b[^.\n]{0,120}/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(output)) !== null) claims.push(match[0].trim());
  return claims;
}

export function buildCommandExecutionContract(command: string): string {
  return [
    '<command_execution_contract>',
    `Requested command: ${command}`,
    '1. Preserve this exact command; do not substitute a document or installation guide for execution.',
    '2. Resolve the workspace working directory and execute through the real workspace runtime.',
    '3. Capture stdout, stderr, the exact exit code, timestamps, duration and generated files.',
    '4. For large output, write it to a workspace temporary file and read the complete file in bounded pages.',
    '5. Resolve relative paths the output names before reading supporting files.',
    '6. Report only what the captured evidence shows. Mark an unexecuted, failed or partial command honestly.',
    '</command_execution_contract>',
  ].join('\n');
}
