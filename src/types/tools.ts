export type ToolRetryPolicy = {
  maxAttempts: number;
  retryable: boolean;
  idempotent: boolean;
};

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  requiresApproval: boolean;
  /** Side-effect and scheduling metadata used by the runtime coordinator. */
  sideEffect?: 'none' | 'external' | 'filesystem' | 'process';
  parallelSafe?: boolean;
  /**
   * A read that is legitimately repeated to observe change (job status, a
   * directory after a write). The identical-call loop guard skips these;
   * treating them as a loop refused honest polling on the third call.
   */
  idempotentPoll?: boolean;
  timeoutMs?: number;
  retryPolicy?: ToolRetryPolicy;
}
