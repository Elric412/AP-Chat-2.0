/**
 * Session events — the harness rule "model-visible ⟺ logged".
 *
 * Anything the model can see is an event here: the user message, assistant
 * text (as deltas), tool calls, and tool results. Everything else — UI state,
 * citations, cost — is a projection of these or lives in the message tree.
 */

export type SessionTurnStatus = 'complete' | 'error' | 'aborted';

export interface SessionEventBase {
  id: string;
  sessionId: string;
  /** Monotonic per session. Appends are serialised, so this never regresses. */
  seq: number;
  at: number;
  runId?: string;
  turnId?: string;
}

export type SessionEvent = SessionEventBase &
  (
    | { type: 'turn/start'; turnIndex: number }
    | { type: 'user/message'; text: string }
    | { type: 'assistant/delta'; text: string }
    | { type: 'tool/call'; callId: string; toolName: string; args: Record<string, unknown> }
    | { type: 'tool/result'; callId: string; toolName: string; output: string; isError: boolean }
    | { type: 'turn/end'; turnIndex: number; status: SessionTurnStatus }
    // P1 metadata events. They carry run facts, never raw prompts or provider payloads.
    | { type: 'branch/fork'; fromEntryId: string; newEntryId: string; branchId: string }
    | { type: 'branch/switch'; fromLeafId: string; toLeafId: string; branchId: string }
    | { type: 'profile/selected'; profileId: string; profileVersion: number; fingerprint: string; effective: string }
    | { type: 'profile/adaptive_decision'; decision: import('../profiles/adaptive/types').AdaptiveDecision }
    | { type: 'model/route'; requested: string; physical: string; providerId: string; modelId: string; reason: string }
    | {
        type: 'context/compaction';
        candidateId: string;
        status: 'prepared' | 'applied' | 'rejected' | 'skipped' | 'failed';
        summaryTokens: number;
        reasons: readonly string[];
        report?: import('../context/policy').CompactionReport;
      }
    | { type: 'steering/status'; itemId: string; kind: 'steer' | 'follow-up' | 'aside'; status: 'queued' | 'delivered' | 'deferred' | 'cancelled' }
    | {
        type: 'context/snapshot';
        branchId: string;
        leafId: string;
        epoch: number;
        modelKey: string;
        usableWindow: number;
        totalTokens: number;
        method: 'exact' | 'estimated' | 'unknown';
        pressure: number;
        byKind: Record<string, number>;
        warnings: readonly string[];
      }
    | {
        type: 'interaction/decision';
        decision: import('../interaction/trace').InteractionTrace;
      }
    | {
        type: 'usage/request';
        requestId: string;
        modelKey: string;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        durationMs: number;
        retries: number;
      }
    | {
        type: 'verification/status';
        status: 'started' | 'passed' | 'failed' | 'skipped';
        issues?: readonly string[];
        summary?: string;
      }
    | {
        type: 'run/status';
        status: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
        error?: string;
        stopReason?: string;
      }
    | {
        type: 'execution/diagnostics';
        diagnostics: import('../execution/diagnostics').ExecutionDiagnosticsReport;
      }
  );

/** An event before the log assigns its id/seq/at. */
export type SessionEventInput = SessionEvent extends infer Event
  ? Event extends SessionEvent
    ? Omit<Event, keyof SessionEventBase> & { runId?: string; turnId?: string }
    : never
  : never;
