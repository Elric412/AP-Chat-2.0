/**
 * Wiring helpers that connect the harness modules to live execution paths.
 * Keep this file free of tool dispatch: executors call these one-function
 * helpers at their existing boundaries.
 */

import { z } from 'zod';
import { HookEngine, redactDetail, type HookDispatchOutcome, type HookEvent, type HookEventName, type HookHandler, type HookResult } from './hooks';
import { InstructionResolver, type InstructionSnapshot } from './instructions';
import { compilePrompt, makeComponent, validateCompiled, type CompiledPrompt, type PromptCategory, type StabilityClass, type TrustClass } from './prompt-compiler';
import { MemoryPatchStore, PatchEngine, type PatchJournalRecord } from './patch-engine';
import { validateEndpointUrl, type UrlPolicy } from '../mcp/security';

/** Process-wide hook engine. Registration is explicit; disposal is the caller's job. */
let engine: HookEngine | null = null;
export function harnessHooks(): HookEngine {
  if (!engine) engine = new HookEngine();
  return engine;
}
export function resetHarnessHooksForTests(): void {
  engine?.dispose();
  engine = null;
}

let sequence = 0;
export function harnessEvent(name: HookEventName, sessionId: string, tenantId: string, workspaceId: string, payload: Readonly<Record<string, string>> = {}, runId?: string, extra?: { taskId?: string; agentId?: string; toolName?: string; correlationId?: string; detail?: Record<string, string | number | boolean> }): HookEvent {
  sequence += 1;
  return {
    name,
    eventId: `hook-${sequence}`,
    sessionId,
    tenantId,
    workspaceId,
    runId,
    taskId: extra?.taskId,
    agentId: extra?.agentId,
    toolName: extra?.toolName ?? payload.tool,
    correlationId: extra?.correlationId ?? runId,
    source: 'harness',
    detail: extra?.detail ? redactDetail(extra.detail) : undefined,
    at: Date.now(),
    payload,
  };
}

/**
 * Handler factories. Each returns a plain HookHandler; trust and URL policy
 * are enforced by the caller that registers the hook (no secret interpolation).
 */
const hookDecisionSchema = z.object({
  decision: z.string().optional(),
  reason: z.string().optional(),
}).passthrough();

interface HookDecisionReply {
  readonly decision: 'continue' | 'deny' | 'request_approval';
  readonly reason?: string;
}

type HookDecisionFallback = 'continue' | 'deny';

function parseHookDecision(text: string, fallback: HookDecisionFallback = 'continue'): HookDecisionReply {
  let parsed: ReturnType<typeof hookDecisionSchema.safeParse>;
  try {
    // SAFETY: JSON.parse output is immediately validated by hookDecisionSchema before any use.
    parsed = hookDecisionSchema.safeParse(JSON.parse(text));
  } catch { return { decision: fallback }; }
  if (!parsed.success) return { decision: fallback };
  const decision = parsed.data.decision === 'deny' ? 'deny' : parsed.data.decision === 'request_approval' ? 'request_approval' : fallback;
  return { decision, reason: parsed.data.reason };
}

export function httpHookHandler(url: string, opts: { fetchImpl?: typeof fetch; headers?: Record<string, string>; timeoutMs?: number; urlPolicy?: UrlPolicy } = {}): HookHandler {
  const validated = validateEndpointUrl(url, opts.urlPolicy ?? {});
  if (!validated.ok) throw new Error(`http hook URL refused: ${validated.reason}`);
  return async (event, signal): Promise<HookResult> => {
    const doFetch = opts.fetchImpl ?? fetch;
    const res = await doFetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', ...(opts.headers) },
      body: JSON.stringify({ event: event.name, payload: event.payload, detail: event.detail }),
    });
    if (!res.ok) throw new Error(`http hook ${res.status}`);
    const text = (await res.text()).slice(0, 8_192);
    if (!text.trim()) return { decision: 'continue' };
    const parsed = parseHookDecision(text);
    return { decision: parsed.decision, reason: parsed.reason };
  };
}

export function commandHookHandler(
  command: string,
  args: string[],
  run: (input: { command: string; args: string[]; stdin: string; signal: AbortSignal }) => Promise<{ stdout: string; exitCode: number }>,
): HookHandler {
  return async (event, signal): Promise<HookResult> => {
    const { stdout, exitCode } = await run({ command, args, stdin: JSON.stringify({ event: event.name, payload: event.payload }), signal });
    const text = stdout.slice(0, 8_192);
    if (!text.trim()) return { decision: exitCode === 0 ? 'continue' : 'deny', reason: exitCode === 0 ? undefined : 'command hook failed' };
    const parsed = parseHookDecision(text, exitCode === 0 ? 'continue' : 'deny');
    return { decision: parsed.decision, reason: parsed.reason };
  };
}

export function supervisedCommandHookRunner(supervisor: { runOnceWithStdin: (conversationId: string, command: string, args: readonly string[], stdin: string, timeoutMs?: number, signal?: AbortSignal) => Promise<{ stdout: string; exitCode: number }> }, conversationId: string, timeoutMs = 10_000): (input: { command: string; args: string[]; stdin: string; signal: AbortSignal }) => Promise<{ stdout: string; exitCode: number }> {
  return ({ command, args, stdin, signal }) => supervisor.runOnceWithStdin(conversationId, command, args, stdin, timeoutMs, signal);
}

export function mcpHookHandler(invoke: (event: HookEvent, signal: AbortSignal) => Promise<{ decision: 'continue' | 'deny' | 'request_approval'; reason?: string }>): HookHandler {
  return async (event, signal) => invoke(event, signal);
}

/** Fire-and-forget dispatch for observer events; gate events must be awaited by the caller. */
export async function dispatchHook(event: HookEvent): Promise<void> {
  await harnessHooks().dispatch(event).catch(() => undefined);
}

export function buildInstructionSnapshot(
  resolver: InstructionResolver,
  targetPaths: readonly string[],
): InstructionSnapshot {
  return resolver.resolve(targetPaths);
}

export interface PromptSection {
  readonly id: string;
  readonly category: PromptCategory;
  readonly content: string;
  readonly trust: TrustClass;
  readonly stability: StabilityClass;
  readonly priority: number;
  readonly provenance?: string;
  /** Explicitly requested resources are mandatory and may not be dropped silently. */
  readonly mandatory?: boolean;
}

/**
 * Compile the complete system prefix in one place.
 *
 * Tool schemas are charged to the same budget as every prompt section, and the
 * result is validated before it can reach a provider. Callers must not append
 * further sections after this returns.
 */
export function promptComponentsFor(input: {
  readonly stablePolicy: string;
  readonly instructions?: string;
  /** Active profile directive; trusted because it comes from the profile resolver, not the model. */
  readonly profileDirective?: string;
  readonly runtimeFacts: string;
  readonly modelId: string;
  /** Serialized provider tool schemas; their real cost is charged to the budget. */
  readonly toolSchemaTokens?: number;
  readonly toolNames?: readonly string[];
  /** Additional sections that share the same budget and ordering. */
  readonly sections?: readonly PromptSection[];
  readonly reservedOutputTokens?: number;
}): CompiledPrompt {
  const components = [
    makeComponent('platform-policy', 'platform_policy', input.stablePolicy, 'trusted', 'stable', 100, 'system-prompt', 4, true),
    ...(input.profileDirective
      ? [makeComponent('agent-profile', 'mode_profile', input.profileDirective, 'trusted', 'stable', 90, 'agent-profile')]
      : []),
    ...(input.instructions
      ? [makeComponent('project-instructions', 'instruction', input.instructions, 'untrusted_project', 'stable', 60, 'instruction-resolver')]
      : []),
    ...(input.sections ?? []).map((section) => makeComponent(
      section.id,
      section.category,
      section.content,
      section.trust,
      section.stability,
      section.priority,
      section.provenance ?? section.id,
      4,
      section.mandatory,
    )),
    makeComponent('runtime-facts', 'runtime_fact', input.runtimeFacts, 'trusted', 'volatile', 10, 'turn-context'),
  ];
  const compiled = compilePrompt({
    components,
    modelId: input.modelId,
    toolSchemaTokens: input.toolSchemaTokens ?? 0,
    reservedOutputTokens: input.reservedOutputTokens,
  });
  validateCompiled({
    compiled,
    toolNames: input.toolNames ?? [],
    mandatoryIds: components.filter((component) => component.mandatory === true).map((component) => component.id),
  });
  return compiled;
}

export function serverPatchStore(manager: {
  readFile(conversationId: string, path: string): string | null;
  writeFile(conversationId: string, path: string, content: string, runId?: string): { path: string };
  removeFile(conversationId: string, path: string): boolean;
  moveFile(conversationId: string, fromPath: string, toPath: string): boolean;
}): (conversationId: string) => PatchEngine {
  const journals = new Map<string, PatchJournalRecord[]>();
  return (conversationId) => new PatchEngine({
    read: (path) => manager.readFile(conversationId, path),
    write: (path, content) => { manager.writeFile(conversationId, path, content); },
    remove: (path) => { manager.removeFile(conversationId, path); },
    rename: (from, to) => {
      if (!manager.moveFile(conversationId, from, to)) throw new Error(`${from} does not exist.`);
    },
    journal: (record) => {
      const list = journals.get(conversationId) ?? [];
      list.push(record);
      journals.set(conversationId, list);
    },
    loadJournal: (id) => [...(journals.get(conversationId) ?? [])].reverse().find((record) => record.changeSetId === id) ?? null,
  });
}

export interface EditToolProposal {
  readonly path: string;
  readonly edits: readonly { readonly target: string; readonly replacement: string }[];
}

/** Re-run the edit batch through the shared parser. Returns undefined edits when a proposal is malformed. */
export function proposalEdits(input: Readonly<Record<string, string>>): readonly { readonly target: string; readonly replacement: string }[] | null {
  const raw: { target?: string; replacement?: string }[] = [];
  for (const [key, value] of Object.entries(input)) {
    const match = /^edits\.(\d+)\.(target|replacement)$/.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    const field = match[2]!;
    const entry = raw[index] ?? (raw[index] = {});
    if (field === 'target') entry.target = value;
    else entry.replacement = value;
  }
  if (raw.length === 0) return null;
  const edits: { target: string; replacement: string }[] = [];
  for (const entry of raw) {
    if (!entry.target || entry.replacement === undefined) return null;
    edits.push({ target: entry.target, replacement: entry.replacement });
  }
  return edits;
}

export interface EditHookGateResult {
  readonly path: string;
  readonly edits: readonly { readonly target: string; readonly replacement: string }[];
  readonly refused: readonly string[];
  readonly applied: readonly string[];
}

/**
 * Validate a proposed edit batch with the same rules as a model call.
 * Proposals may carry `path`, `edits.N.target`, or `edits.N.replacement`.
 * A malformed or path-changing proposal is all-or-nothing refused.
 */
export function applyEditHookProposals(input: {
  readonly path: string;
  readonly edits: readonly { readonly target: string; readonly replacement: string }[];
  readonly outcome: HookDispatchOutcome;
  readonly parseEdits: (raw: readonly { readonly target: string; readonly replacement: string }[]) => { ok: true; edits: readonly { readonly target: string; readonly replacement: string }[] } | { ok: false; error: string };
}): EditHookGateResult {
  const refused: string[] = [];
  const applied: string[] = [];
  let path = input.path;
  let edits = input.edits;
  for (const proposal of input.outcome.proposals) {
    const nextPath = proposal.toolInput.path ?? path;
    const proposedEdits = proposalEdits(proposal.toolInput);
    const candidate = proposedEdits ?? edits;
    const parsed = input.parseEdits(candidate);
    if (!parsed.ok) {
      refused.push(`${proposal.hookId}: ${parsed.error}`);
      continue;
    }
    if (nextPath !== path) {
      // A hook may not redirect a write to another file after validation.
      refused.push(`${proposal.hookId}: path change refused`);
      continue;
    }
    path = parsed.edits === candidate ? nextPath : path;
    edits = parsed.edits;
    applied.push(proposal.hookId);
  }
  const result: EditHookGateResult = { path, edits, refused, applied };
  return result;
}

export function browserPatchStore(manager: {
  readFile(conversationId: string, path: string): string | null;
  writeFile(conversationId: string, path: string, text: string, mimeType?: string): { path: string };
  removeFile(conversationId: string, path: string): boolean;
  moveFile(conversationId: string, fromPath: string, toPath: string): boolean;
}): (conversationId: string) => PatchEngine {
  const journals = new Map<string, PatchJournalRecord[]>();
  return (conversationId) => new PatchEngine({
    read: (path) => manager.readFile(conversationId, path),
    write: (path, content) => { manager.writeFile(conversationId, path, content); },
    remove: (path) => { manager.removeFile(conversationId, path); },
    rename: (from, to) => {
      if (!manager.moveFile(conversationId, from, to)) throw new Error(`${from} does not exist.`);
    },
    journal: (record) => {
      const list = journals.get(conversationId) ?? [];
      list.push(record);
      journals.set(conversationId, list);
    },
    loadJournal: (id) => [...(journals.get(conversationId) ?? [])].reverse().find((record) => record.changeSetId === id) ?? null,
  });
}

export { MemoryPatchStore };
