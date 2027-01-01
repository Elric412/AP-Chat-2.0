/** Shared identity and error contracts for the harness layers. */

export type ExecutionSurface = 'browser' | 'server' | 'local' | 'remote';

export interface HarnessContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly surface: ExecutionSurface;
  readonly mode: 'chat' | 'agent' | 'research' | 'swarm';
  readonly policyVersion: string;
  readonly workspaceRevision: string;
  readonly correlationId: string;
}

export type HarnessErrorCode =
  | 'path_escape'
  | 'symlink_escape'
  | 'stale_revision'
  | 'ambiguous_edit'
  | 'not_found'
  | 'binary_file'
  | 'budget_exceeded'
  | 'permission_denied' | 'process_policy'
  | 'approval_required'
  | 'approval_invalid'
  | 'sandbox_unavailable'
  | 'pty_unavailable'
  | 'process_failed'
  | 'process_policy'
  | 'process_unknown'
  | 'hook_failed'
  | 'invalid_input'
  | 'conflict';

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  readonly remediation: string;
  constructor(code: HarnessErrorCode, message: string, remediation: string) {
    super(message);
    this.name = 'HarnessError';
    this.code = code;
    this.remediation = remediation;
  }
}

/** Bounded token estimate. Callers must label estimates as estimates. */
export function estimateTokens(text: string, charsPerToken = 4): number {
  return Math.ceil(text.length / Math.max(1, charsPerToken));
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
