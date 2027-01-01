/**
 * Unified agent lifecycle hook engine.
 *
 * Hooks observe or veto runtime events. They never grant permission, mark
 * work verified, or bypass the execution policy. Critical (gate) events
 * fail closed; observer events fail open.
 */

import { z } from 'zod';
import { HarnessError } from './types';

export type HookEventName =
  | 'session.start' | 'session.resume' | 'session.end'
  | 'user.prompt.submit' | 'agent.before_start' | 'agent.after_settle'
  | 'model.before_request' | 'model.after_response' | 'model.request_failed'
  | 'tool.before_execute' | 'tool.after_execute' | 'tool.execution_failed' | 'tool.execution_cancelled'
  | 'capability.before_invoke' | 'capability.after_invoke'
  | 'file.before_read' | 'file.after_read' | 'file.before_change' | 'file.after_change'
  | 'workspace.revision_changed' | 'workspace.instruction_changed'
  | 'context.before_compact' | 'context.after_compact' | 'context.before_rehydrate' | 'context.after_rehydrate'
  | 'process.started' | 'process.output' | 'process.exited'
  | 'job.before_resume' | 'job.after_resume'
  | 'subagent.before_spawn' | 'subagent.after_spawn' | 'subagent.before_settle' | 'subagent.after_settle'
  | 'process.starting' | 'process.failure'
  | 'mcp.before_connect' | 'mcp.connected' | 'mcp.disconnected' | 'mcp.capabilities_changed' | 'mcp.before_tool' | 'mcp.after_tool' | 'mcp.tool_failed' | 'mcp.auth_changed'
  | 'agent.progress' | 'subagent.started' | 'subagent.completed' | 'subagent.failed' | 'subagent.cancelled' | 'subagent.progress' | 'task.created' | 'task.state_changed' | 'task.completed' | 'handoff.to_parent';

export const HOOK_EVENT_NAMES: readonly HookEventName[] = [
  'session.start', 'session.resume', 'session.end',
  'user.prompt.submit', 'agent.before_start', 'agent.after_settle',
  'model.before_request', 'model.after_response', 'model.request_failed',
  'tool.before_execute', 'tool.after_execute', 'tool.execution_failed', 'tool.execution_cancelled',
  'capability.before_invoke', 'capability.after_invoke',
  'file.before_read', 'file.after_read', 'file.before_change', 'file.after_change',
  'workspace.revision_changed', 'workspace.instruction_changed',
  'context.before_compact', 'context.after_compact', 'context.before_rehydrate', 'context.after_rehydrate',
  'process.started', 'process.output', 'process.exited',
  'job.before_resume', 'job.after_resume',
  'subagent.before_spawn', 'subagent.after_spawn', 'subagent.before_settle', 'subagent.after_settle',
  'process.starting', 'process.failure',
  'mcp.before_connect', 'mcp.connected', 'mcp.disconnected', 'mcp.capabilities_changed', 'mcp.before_tool', 'mcp.after_tool', 'mcp.tool_failed', 'mcp.auth_changed',
  'agent.progress', 'subagent.started', 'subagent.completed', 'subagent.failed', 'subagent.cancelled', 'subagent.progress', 'task.created', 'task.state_changed', 'task.completed', 'handoff.to_parent',
];

export type HookTrust = 'core' | 'trusted_apx' | 'external_command' | 'model_advisory';
export type HookDecision = 'continue' | 'deny' | 'request_approval' | 'observe';
export type HookFailurePolicy = 'fail_closed' | 'fail_open';

export interface HookEvent {
  readonly name: HookEventName;
  readonly eventId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly toolName?: string;
  readonly correlationId?: string;
  readonly source?: string;
  /** Redacted structured detail; never credentials. Payload above stays string-compat. */
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
  readonly at: number;
  readonly payload: Readonly<Record<string, string>>;
}

const SENSITIVE_KEY = /token|secret|password|api[-_]?key|credential|authorization|cookie/i;
type HookDetail = { readonly [key: string]: string | number | boolean };
export function redactDetail(detail: HookDetail): HookDetail {
  const entries = Object.entries(detail).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? '[redacted]' : v] as const);
  return Object.fromEntries(entries);
}

export interface HookMatcher {
  toolName?: string;
  toolPattern?: string;
  mcpServerId?: string;
  pathPattern?: string;
  agentRole?: string;
  pathContains?: string;
}

export function matchesHook(matcher: HookMatcher, event: HookEvent): boolean {
  if (matcher.toolName && event.toolName !== matcher.toolName && event.payload.tool !== matcher.toolName) return false;
  if (matcher.agentRole && event.payload.role !== matcher.agentRole && event.payload.agentRole !== matcher.agentRole) return false;
  if (matcher.mcpServerId && event.payload.mcpServerId !== matcher.mcpServerId) return false;
  if (matcher.pathContains && !(event.payload.path ?? '').includes(matcher.pathContains)) return false;
  if (matcher.toolPattern) {
    const hay = event.toolName ?? event.payload.tool ?? '';
    if (!globMatch(matcher.toolPattern, hay)) return false;
  }
  if (matcher.pathPattern) {
    const path = event.payload.path ?? '';
    if (!globMatch(matcher.pathPattern, path)) return false;
  }
  return true;
}

export function globMatch(pattern: string, value: string): boolean {
  if (pattern.length > 200) return false;
  let source = '^';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  source += '$';
  try { return new RegExp(source).test(value); } catch { return false; }
}

export interface HookDiagnostic {
  readonly hookId: string;
  readonly event: HookEventName;
  readonly at: number;
  readonly durationMs: number;
  readonly decision: HookDecision;
  readonly failure?: string;
  readonly matched: boolean;
}

export interface HookResult {
  readonly decision: HookDecision;
  readonly reason?: string;
  readonly proposedTransform?: { readonly toolInput: Readonly<Record<string, string>> };
}

export type HookHandler = (event: HookEvent, signal: AbortSignal) => Promise<HookResult>;

export interface HookDefinition {
  readonly id: string;
  readonly version: string;
  readonly events: readonly HookEventName[];
  readonly trust: HookTrust;
  readonly priority: number;
  readonly timeoutMs: number;
  readonly failurePolicy: HookFailurePolicy;
  readonly match?: (event: HookEvent) => boolean;
  readonly matcher?: HookMatcher;
  readonly once?: boolean;
  readonly enabled?: boolean;
  readonly source?: string;
  readonly handler: HookHandler;
}

export interface HookDispatchOutcome {
  readonly diagnostics?: readonly HookDiagnostic[];
  readonly decision: HookDecision;
  readonly results: readonly { readonly hookId: string; readonly decision: HookDecision; readonly reason?: string }[];
  readonly failures: readonly { readonly hookId: string; readonly message: string }[];
  readonly proposals: readonly { readonly hookId: string; readonly toolInput: Readonly<Record<string, string>> }[];
}

export interface HookTransformGate {
  /** Validate proposed tool input against the tool's schema. Falls back to allow when not supplied. */
  readonly validateToolInput?: (toolName: string, toolInput: Readonly<Record<string, string>>) => { readonly ok: boolean; readonly message?: string };
  /** Re-run authorization for the proposed input. Falls back to allow when not supplied. */
  readonly authorize?: (toolName: string, toolInput: Readonly<Record<string, string>>) => { readonly decision: 'allow' | 'ask' | 'deny'; readonly reason?: string };
}

export interface HookProposalResult {
  readonly toolInput: Readonly<Record<string, string>>;
  readonly refused: readonly string[];
  readonly applied: readonly string[];
}

/**
 * Apply only proposals that pass both gates. A proposal that fails either
 * gate is refused and the original input stands. This is the single place
 * hook transforms become real, so no caller can skip the re-check.
 */
export function applyHookProposals(input: {
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, string>>;
  readonly outcome: HookDispatchOutcome;
  readonly gate?: HookTransformGate;
}): HookProposalResult {
  const refused: string[] = [];
  const applied: string[] = [];
  const current = { ...input.toolInput };
  for (const proposal of input.outcome.proposals) {
    if (input.gate?.validateToolInput) {
      const validated = input.gate.validateToolInput(input.toolName, proposal.toolInput);
      if (!validated.ok) {
        refused.push(`${proposal.hookId}: ${validated.message ?? 'proposal failed schema validation'}`);
        continue;
      }
    }
    if (input.gate?.authorize) {
      const authorized = input.gate.authorize(input.toolName, proposal.toolInput);
      if (authorized.decision !== 'allow') {
        refused.push(`${proposal.hookId}: ${authorized.reason ?? `proposal requires ${authorized.decision}`}`);
        continue;
      }
    }
    if (!input.gate?.validateToolInput || !input.gate?.authorize) {
      refused.push(`${proposal.hookId}: no validation/authorization gate supplied; proposal refused`);
      continue;
    }
    Object.assign(current, proposal.toolInput);
    applied.push(proposal.hookId);
  }
  const result: HookProposalResult = { toolInput: current, refused, applied };
  return result;
}

const GATE_EVENTS: ReadonlySet<HookEventName> = new Set([
  'tool.before_execute', 'file.before_change', 'subagent.before_spawn',
  'capability.before_invoke', 'model.before_request', 'process.started',
  'mcp.before_tool', 'mcp.before_connect',
]);

export function failurePolicyFor(event: HookEventName): HookFailurePolicy {
  return GATE_EVENTS.has(event) ? 'fail_closed' : 'fail_open';
}

function withTimeout(promise: Promise<HookResult>, ms: number, signal: AbortSignal): Promise<HookResult> {
  return new Promise<HookResult>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`hook timed out after ${ms}ms`)), ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('hook aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(value); },
      (err: Error) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

export class HookEngine {
  private readonly hooks = new Map<string, { definition: HookDefinition; seq: number }>();
  private seq = 0;
  private workspaceTrusted = false;
  private readonly active = new Set<string>();

  setWorkspaceTrusted(trusted: boolean): void {
    this.workspaceTrusted = trusted;
  }

  register(definition: HookDefinition): () => void {
    if (definition.trust === 'external_command' && !this.workspaceTrusted) {
      throw new HarnessError('permission_denied', `External hook ${definition.id} requires workspace trust.`, 'Enable workspace trust explicitly before registering command hooks.');
    }
    if (this.hooks.has(definition.id)) {
      throw new HarnessError('conflict', `Hook ${definition.id} is already registered.`, 'Unregister the hook first.');
    }
    this.seq += 1;
    this.hooks.set(definition.id, { definition, seq: this.seq });
    return () => this.unregister(definition.id);
  }

  unregister(id: string): void {
    this.hooks.delete(id);
  }

  dispose(): void {
    this.hooks.clear();
  }

  registered(): readonly HookDefinition[] {
    return [...this.hooks.values()]
      .sort((a, b) => a.definition.priority - b.definition.priority || a.seq - b.seq)
      .map((entry) => entry.definition);
  }

  private lastDiagnostics: HookDiagnostic[] = [];

  diagnostics(): readonly HookDiagnostic[] { return this.lastDiagnostics; }

  async dispatch(event: HookEvent, signal?: AbortSignal): Promise<HookDispatchOutcome> {
    const gate = GATE_EVENTS.has(event.name);
    const all = this.registered().filter((hook) => hook.events.includes(event.name));
    const diagnostics: HookDiagnostic[] = [];
    const matching: HookDefinition[] = [];
    for (const hook of all) {
      const matched = hook.enabled !== false
        && (hook.match === undefined || hook.match(event))
        && (hook.matcher === undefined || matchesHook(hook.matcher, event));
      diagnostics.push({ hookId: hook.id, event: event.name, at: Date.now(), durationMs: 0, decision: 'continue', matched });
      if (matched) matching.push(hook);
    }
    const results: HookDispatchOutcome['results'][number][] = [];
    const failures: { hookId: string; message: string }[] = [];
    const proposals: { hookId: string; toolInput: Readonly<Record<string, string>> }[] = [];
    const abort = signal ?? new AbortController().signal;
    let decision: HookDecision = 'continue';

    for (const hook of matching) {
      const guard = `${event.eventId}:${hook.id}`;
      if (this.active.has(guard)) {
        failures.push({ hookId: hook.id, message: 'reentrant dispatch blocked' });
        continue;
      }
      this.active.add(guard);
      const started = Date.now();
      try {
        const result = await withTimeout(Promise.resolve(hook.handler(event, abort)), hook.timeoutMs, abort);
        const diag = diagnostics.find((d) => d.hookId === hook.id && d.matched);
        if (diag) { diagnostics[diagnostics.indexOf(diag)] = { ...diag, durationMs: Date.now() - started, decision: result.decision }; }
        results.push({ hookId: hook.id, decision: result.decision, reason: result.reason });
        if (result.proposedTransform) proposals.push({ hookId: hook.id, toolInput: result.proposedTransform.toolInput });
        if (result.decision === 'deny') decision = 'deny';
        else if (result.decision === 'request_approval' && decision !== 'deny') decision = 'request_approval';
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push({ hookId: hook.id, message });
        // Per-hook policy honoured, but a gate event never fails open.
        const effective = gate ? 'fail_closed' : hook.failurePolicy;
        if (effective === 'fail_closed') decision = 'deny';
        const diag = diagnostics.find((d) => d.hookId === hook.id && d.matched);
        if (diag) { diagnostics[diagnostics.indexOf(diag)] = { ...diag, durationMs: Date.now() - started, decision, failure: message }; }
      } finally {
        this.active.delete(guard);
        if (hook.once) this.unregister(hook.id);
      }
    }
    this.lastDiagnostics = diagnostics.slice(-200);
    return { decision, results, failures, proposals, diagnostics };
  }
}

const hookEventNameSchema = z.enum([
  'session.start', 'session.resume', 'session.end',
  'user.prompt.submit', 'agent.before_start', 'agent.after_settle',
  'model.before_request', 'model.after_response', 'model.request_failed',
  'tool.before_execute', 'tool.after_execute', 'tool.execution_failed', 'tool.execution_cancelled',
  'capability.before_invoke', 'capability.after_invoke',
  'file.before_read', 'file.after_read', 'file.before_change', 'file.after_change',
  'workspace.revision_changed', 'workspace.instruction_changed',
  'context.before_compact', 'context.after_compact', 'context.before_rehydrate', 'context.after_rehydrate',
  'process.started', 'process.output', 'process.exited',
  'job.before_resume', 'job.after_resume',
  'subagent.before_spawn', 'subagent.after_spawn', 'subagent.before_settle', 'subagent.after_settle',
  'process.starting', 'process.failure',
  'mcp.before_connect', 'mcp.connected', 'mcp.disconnected', 'mcp.capabilities_changed', 'mcp.before_tool', 'mcp.after_tool', 'mcp.tool_failed', 'mcp.auth_changed',
  'agent.progress', 'subagent.started', 'subagent.completed', 'subagent.failed', 'subagent.cancelled', 'subagent.progress', 'task.created', 'task.state_changed', 'task.completed', 'handoff.to_parent',
]);

const hookEventSchema = z.object({
  name: hookEventNameSchema,
  eventId: z.string().min(1),
  sessionId: z.string().min(1),
  tenantId: z.string().min(1),
  workspaceId: z.string().min(1),
  at: z.number(),
  payload: z.record(z.string()),
}).passthrough();

export function parseHookEvent(raw: HookEvent): HookEvent {
  const parsed = hookEventSchema.parse(raw);
  return { ...raw, name: parsed.name };
}
