/**
 * Sandbox UI Slice
 *
 * Surfaces sandbox executions in the UI, including live in-flight
 * executions (with streaming stdout/stderr chunks) and the ability
 * to cancel them.
 */

import type { StateCreator } from 'zustand';
import type { SandboxExecutionResult, SandboxOutputChunk } from '../sandbox/types';
import { uuidv7 } from '../lib/uuid';

export type SandboxExecutionStatus = SandboxExecutionResult['status'];

export const VALID_SANDBOX_EXECUTION_TRANSITIONS: Record<
  SandboxExecutionStatus,
  readonly SandboxExecutionStatus[]
> = {
  running: ['success', 'error', 'timeout', 'aborted', 'cancelled'],
  success: [],
  error: [],
  timeout: [],
  aborted: [],
  cancelled: [],
};

export function canTransitionSandboxExecution(
  from: SandboxExecutionStatus,
  to: SandboxExecutionStatus,
): boolean {
  if (from === to) return true;
  return VALID_SANDBOX_EXECUTION_TRANSITIONS[from]?.includes(to) ?? false;
}

const SANDBOX_ENABLED_KEY = 'byok-sandbox-enabled';
const AGENT_MODE_KEY = 'byok-agent-mode';
const SMART_SKILL_KEY = 'byok-smart-skill-routing';

function readBool(key: string, def: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? def : v === 'true';
  } catch { return def; }
}

export interface SandboxSlice {
  sandboxEnabled: boolean;
  agentModeEnabled: boolean;
  smartSkillRouting: boolean;
  /** Executions grouped by conversationId, newest last. Includes live runs. */
  executions: Map<string, SandboxExecutionResult[]>;
  /** conversationId -> executionId currently running (if any). */
  runningByConversation: Map<string, string>;

  setSandboxEnabled: (enabled: boolean) => void;
  setAgentModeEnabled: (enabled: boolean) => void;
  setSmartSkillRouting: (enabled: boolean) => void;
  /** Insert a 'running' placeholder for a starting execution. */
  beginExecution: (partial: {
    executionId: string;
    sessionId: string;
    language: SandboxExecutionResult['language'];
    code: string;
  }) => void;
  /** Append a live streamed chunk to the currently running execution. */
  appendExecutionChunk: (
    sessionId: string,
    executionId: string,
    chunk: Omit<SandboxOutputChunk, 'id' | 'timestamp'>,
  ) => void;
  /** Replace the running placeholder with the final result. */
  finalizeExecution: (result: SandboxExecutionResult) => void;
  /** Cancel any currently active execution for a conversation. */
  cancelExecution: (sessionId: string, executionId?: string, reason?: string) => void;
  /** Legacy: for non-streaming callers. */
  recordExecution: (result: SandboxExecutionResult) => void;
  clearExecutions: (conversationId: string) => void;
  getExecutions: (conversationId: string) => SandboxExecutionResult[];
}

export const createSandboxSlice: StateCreator<
  SandboxSlice,
  [['zustand/immer', never]],
  [],
  SandboxSlice
> = (set, get) => ({
  sandboxEnabled: readBool(SANDBOX_ENABLED_KEY, true),
  agentModeEnabled: readBool(AGENT_MODE_KEY, true),
  smartSkillRouting: readBool(SMART_SKILL_KEY, true),
  executions: new Map(),
  runningByConversation: new Map(),

  setSandboxEnabled: (enabled) => {
    try { localStorage.setItem(SANDBOX_ENABLED_KEY, String(enabled)); } catch { /* noop */ }
    set((s) => { s.sandboxEnabled = enabled; });
  },
  setAgentModeEnabled: (enabled) => {
    try { localStorage.setItem(AGENT_MODE_KEY, String(enabled)); } catch { /* noop */ }
    set((s) => { s.agentModeEnabled = enabled; });
  },
  setSmartSkillRouting: (enabled) => {
    try { localStorage.setItem(SMART_SKILL_KEY, String(enabled)); } catch { /* noop */ }
    set((s) => { s.smartSkillRouting = enabled; });
  },

  beginExecution: (partial) => set((s) => {
    const now = Date.now();
    const placeholder: SandboxExecutionResult = {
      executionId: partial.executionId,
      sessionId: partial.sessionId,
      language: partial.language,
      code: partial.code,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      status: 'running',
      outputs: [],
      stdout: '',
      stderr: '',
      changedFiles: [],
    };
    const arr = s.executions.get(partial.sessionId) ?? [];
    arr.push(placeholder);
    if (arr.length > 50) arr.splice(0, arr.length - 50);
    s.executions.set(partial.sessionId, arr);
    s.runningByConversation.set(partial.sessionId, partial.executionId);
  }),

  appendExecutionChunk: (sessionId, executionId, chunk) => set((s) => {
    const arr = s.executions.get(sessionId);
    if (!arr) return;
    const target = arr.find((e) => e.executionId === executionId);
    if (!target) return;
    // Reflect stdout/stderr into the aggregated strings too.
    if (chunk.kind === 'stdout' && chunk.text) target.stdout += chunk.text;
    if (chunk.kind === 'stderr' && chunk.text) target.stderr += chunk.text;
    target.outputs.push({ id: uuidv7(), timestamp: Date.now(), ...chunk });
  }),

  finalizeExecution: (result) => set((s) => {
    const arr = s.executions.get(result.sessionId) ?? [];
    const idx = arr.findIndex((e) => e.executionId === result.executionId);
    if (idx >= 0) {
      // Merge: keep streamed outputs but override with final if longer.
      const streamed = arr[idx];
      if (!canTransitionSandboxExecution(streamed.status, result.status)) {
        return;
      }
      const merged: SandboxExecutionResult = {
        ...result,
        // Prefer whichever has more content — the final message may have missed live chunks.
        outputs: result.outputs.length >= streamed.outputs.length ? result.outputs : streamed.outputs,
        stdout: result.stdout.length >= streamed.stdout.length ? result.stdout : streamed.stdout,
        stderr: result.stderr.length >= streamed.stderr.length ? result.stderr : streamed.stderr,
      };
      arr[idx] = merged;
    } else {
      arr.push(result);
      if (arr.length > 50) arr.splice(0, arr.length - 50);
    }
    s.executions.set(result.sessionId, arr);
    if (s.runningByConversation.get(result.sessionId) === result.executionId) {
      s.runningByConversation.delete(result.sessionId);
    }
  }),

  cancelExecution: (sessionId, executionId, reason) => set((s) => {
    const activeId = executionId ?? s.runningByConversation.get(sessionId);
    if (activeId) {
      const arr = s.executions.get(sessionId) ?? [];
      const target = arr.find((e) => e.executionId === activeId);
      if (target && canTransitionSandboxExecution(target.status, 'cancelled') && target.status === 'running') {
        target.status = 'cancelled';
        target.endedAt = Date.now();
        target.durationMs = Math.max(0, target.endedAt - target.startedAt);
        const cancelMsg = reason || 'Execution cancelled.';
        target.stderr += target.stderr ? `\n${cancelMsg}` : cancelMsg;
      }
      s.executions.set(sessionId, arr);
    }
    s.runningByConversation.delete(sessionId);
  }),

  recordExecution: (result) => set((s) => {
    const arr = s.executions.get(result.sessionId) ?? [];
    arr.push(result);
    if (arr.length > 50) arr.splice(0, arr.length - 50);
    s.executions.set(result.sessionId, arr);
  }),

  clearExecutions: (conversationId) => set((s) => {
    s.executions.delete(conversationId);
    s.runningByConversation.delete(conversationId);
  }),

  getExecutions: (conversationId) => get().executions.get(conversationId) ?? [],
});
