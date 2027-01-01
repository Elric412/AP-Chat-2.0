/**
 * Swarm tool runner — the "reference monitor" between an agent's proposed tool
 * call and the real executor.
 *
 * Responsibilities (tool-system blueprint):
 *  - authorize: gate the call by the agent's granted capabilities;
 *  - execute: reuse the app's `executeTool` layer (web_search + sandbox);
 *  - report: return an outcome-rich, size-limited observation (never a silent
 *    truncation — we flag `truncated` and cap bytes).
 *
 * `executeTool` and web-search are imported lazily so the pure swarm core (and
 * its unit tests) never eagerly pull the Zustand store / sandbox worker.
 */
import type {
  SwarmToolCall,
  SwarmToolContext,
  SwarmToolObservation,
} from '../../types/swarm/tools';
import type { ToolResult } from '../../types/messages';
import { getSwarmTool, SWARM_TOOLS } from './tool-registry';
import { normalizeAndValidateToolCall } from '../../agent/validate';
import type { ToolDefinition } from '../../types/tools';
import { getToolSpec } from '../../tools/registry';

const MAX_OBS_CHARS = 4000;

type ToolFailure = Error & { retryable?: boolean };

function failure(message: string, retryable = false): ToolFailure {
  const error = new Error(message) as ToolFailure;
  error.retryable = retryable;
  return error;
}

function sanitizeSummary(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value);
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim() || '(empty tool result)';
}

/**
 * The swarm's own tool set, as canonical schemas.
 *
 * A swarm agent is offered only these tools, so resolution runs against only
 * these definitions: a repaired name can never reach a tool the sub-agent was
 * not offered. A missing registry entry is left out rather than given an empty
 * schema, so the model is told the tool is unavailable instead of accepting
 * arguments nothing validated.
 */
const swarmDefinitionsCache = new Map<string, ToolDefinition[]>();
function swarmDefinitions(): ToolDefinition[] {
  const key = 'v1';
  const cached = swarmDefinitionsCache.get(key);
  if (cached) return cached;
  const defs = SWARM_TOOLS
    .map((tool) => getToolSpec(tool.name)?.definition)
    .filter((definition): definition is ToolDefinition => Boolean(definition));
  swarmDefinitionsCache.set(key, defs);
  return defs;
}

/** Sandbox tool names that require a conversationId + the sandbox layer. */
const SANDBOX_TOOLS = new Set([
  'run_code', 'run_shell', 'install_package',
  'view_file', 'read_file', 'write_file', 'edit_file', 'list_files', 'reset_sandbox',
]);

export interface ToolRunnerDeps {
  /** Injectable for tests; defaults to the real executeTool. */
  execute?: (call: { id: string; toolName: string; arguments: Record<string, unknown>; status: 'executing' }, conversationId?: string) => Promise<ToolResult>;
  /** Injectable web-search fn for tests; defaults to the shared web engine. */
  webSearch?: (query: string, ctx: SwarmToolContext) => Promise<{ ok: boolean; summary: string; data?: unknown }>;
}

export async function runSwarmTool(
  call: SwarmToolCall,
  ctx: SwarmToolContext,
  deps: ToolRunnerDeps = {},
): Promise<SwarmToolObservation> {
  const start = Date.now();

  // One canonical ingress. The swarm used to trim every string, run its own
  // alias table and skip schema validation; `code`, `command` and `content`
  // lost leading/trailing whitespace and a required argument could be missing
  // without ever being reported. Validation happens first, here, so a repaired
  // call is the same repaired call the chat surface would run.
  const validated = normalizeAndValidateToolCall({ toolName: call.tool, arguments: call.args }, swarmDefinitions());
  if (!validated.ok) {
    const detail = validated.errors.join('; ');
    return obs(call, false, `validation failed (${validated.errorCategory ?? 'validation'}): ${detail}`, start, 'validation');
  }

  const resolvedToolName = validated.canonicalCall.toolName;
  const info = getSwarmTool(resolvedToolName);
  if (!info) {
    return obs(call, false, `Unknown tool "${call.tool}". Choose from the listed tools only.`, start);
  }

  // Authorization runs after resolution and never depends on a repair having
  // succeeded: a repaired call gets no more authority than the raw one.
  if (!ctx.capabilities.includes(info.capability)) {
    return obs(call, false, `Tool "${call.tool}" is not permitted for this task (missing "${info.capability}" capability).`, start);
  }

  if (ctx.signal.aborted) {
    return obs(call, false, 'Aborted before tool execution.', start);
  }

  const normalizedArgs = { ...validated.canonicalCall.arguments };
  // The fan-out contract publishes `queries` as the canonical field and `query`
  // as the single-query form; running the first query is its documented
  // semantic, not a shape guess.
  if (resolvedToolName === 'web_search') {
    const hasQuery = typeof normalizedArgs.query === 'string' && normalizedArgs.query.trim().length > 0;
    if (!hasQuery && Array.isArray(normalizedArgs.queries)) {
      const first = normalizedArgs.queries.find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
      if (first) normalizedArgs.query = first;
    }
    if (typeof normalizedArgs.query !== 'string' || normalizedArgs.query.trim().length === 0) {
      return obs(call, false, 'validation failed: web_search needs "query" (a non-empty string) or "queries" (an array of non-empty strings).', start, 'validation');
    }
  }

  // The registry is the only source for timeout and retry: a flat 30 s cut off
  // run_code (120 s) and install_package (180 s), and a hard-coded retryable set
  // knew about web_search only. A swarm tool with no registry entry (or no
  // timeout) is a wiring bug, so it fails loudly instead of guessing a default.
  const spec = getToolSpec(resolvedToolName);
  if (!spec) {
    return obs(call, false, `Tool "${resolvedToolName}" is missing from the tool registry.`, start);
  }
  if (!spec.definition.timeoutMs) {
    return obs(call, false, `Tool "${resolvedToolName}" has no timeout in the tool registry.`, start);
  }
  const toolTimeoutMs = spec.definition.timeoutMs;
  const retryPolicy = spec.definition.retryPolicy;
  const maxAttempts = retryPolicy?.retryable ? Math.max(1, retryPolicy.maxAttempts) : 1;

  const executeOnce = async (): Promise<{ ok: boolean; summary: string; data?: unknown }> => {
    if (ctx.signal.aborted) throw failure('Cancelled before tool execution.');
    if (info.capability === 'web_search') {
      const query = String(normalizedArgs.query ?? normalizedArgs.q ?? normalizedArgs.search ?? normalizedArgs.prompt ?? '').trim();
      if (resolvedToolName === 'web_search' && deps.webSearch) {
        const r = await withTimeout(deps.webSearch(query, ctx), toolTimeoutMs, ctx.signal);
        return { ok: r.ok, summary: sanitizeSummary(r.summary), ...(r.data !== undefined ? { data: r.data } : {}) };
      }
      // Search and source reads go through the same executor the chat surface
      // uses: real provider results with URLs and handles, not a model's prose
      // about the web. The server executor and the browser runner both inject
      // this, and it is also the only runner for `source_*` tools.
      if (deps.execute) {
        const result = await withTimeout(deps.execute(
          { id: call.id, toolName: resolvedToolName, arguments: normalizedArgs, status: 'executing' },
          ctx.conversationId ?? undefined,
        ), toolTimeoutMs, ctx.signal);
        return {
          ok: !result.isError,
          summary: sanitizeSummary(result.output),
          ...(result.searchResults ? { data: { searchResults: result.searchResults } } : {}),
        };
      }
      if (resolvedToolName !== 'web_search') {
        const execute = await loadExecuteTool();
        const result = await withTimeout(execute(
          { id: call.id, toolName: resolvedToolName, arguments: normalizedArgs, status: 'executing' },
          ctx.conversationId ?? undefined,
        ), toolTimeoutMs, ctx.signal);
        return { ok: !result.isError, summary: sanitizeSummary(result.output) };
      }
      const r = await withTimeout(defaultWebSearch(query, ctx), toolTimeoutMs, ctx.signal);
      return { ok: r.ok, summary: sanitizeSummary(r.summary), ...(r.data !== undefined ? { data: r.data } : {}) };
    }
    if (SANDBOX_TOOLS.has(resolvedToolName)) {
      if (!ctx.conversationId) throw failure('Sandbox tools require an active conversation; none is attached to this run.');
      const execute = deps.execute ?? (await loadExecuteTool());
      const result = await withTimeout(execute(
        { id: call.id, toolName: resolvedToolName, arguments: normalizedArgs, status: 'executing' },
        ctx.conversationId,
      ), toolTimeoutMs, ctx.signal);
      return { ok: !result.isError, summary: sanitizeSummary(result.output) };
    }
    throw failure(`Tool "${resolvedToolName}" has no runner.`);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await executeOnce();
      return obs(call, result.ok, result.summary, start, result.ok ? undefined : 'execution', attempt, result.data);
    } catch (e) {
      const err = e as ToolFailure;
      if (ctx.signal.aborted) return obs(call, false, 'Cancelled during tool execution.', start, 'cancelled', attempt);
      if (err.retryable && attempt < maxAttempts) continue;
      return obs(call, false, sanitizeSummary(err.message ?? e), start, err.message?.includes('timed out') ? 'timeout' : 'execution', attempt);
    }
  }
  return obs(call, false, 'Tool execution failed after retries.', start, 'execution');
}

function obs(
  call: SwarmToolCall,
  ok: boolean,
  summaryRaw: string,
  start: number,
  category?: string,
  attempts = 1,
  data?: unknown,
): SwarmToolObservation {
  const safe = sanitizeSummary(summaryRaw);
  const truncated = safe.length > MAX_OBS_CHARS;
  const summary = truncated
    ? `${safe.slice(0, MAX_OBS_CHARS)}\n…[truncated ${safe.length - MAX_OBS_CHARS} chars]`
    : safe;
  return {
    callId: call.id,
    tool: call.tool,
    ok,
    // Keep the human-readable tool result stable; retry/diagnostic metadata
    // belongs in the structured fields so callers can render or inspect it
    // without changing the agent-visible observation text.
    summary,
    truncated,
    durationMs: Date.now() - start,
    data: data !== undefined ? { category, attempts, result: data } : { category, attempts },
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw failure('Cancelled before tool execution.');
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(failure(`Tool timed out after ${timeoutMs}ms.`, true)), timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(failure('Tool execution cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(value); }, (error) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(error); });
  });
}

async function loadExecuteTool() {
  const mod = await import('../../engine/tool-executor');
  return (call: { id: string; toolName: string; arguments: Record<string, unknown>; status: 'executing' }, conversationId?: string) =>
    mod.executeTool(
      { id: call.id, toolName: call.toolName, arguments: call.arguments, status: 'executing' },
      conversationId,
    );
}

/**
 * Default web search: the shared WebEngine, so a swarm agent sees the same
 * provider results, safety filtering and source handles as a chat turn.
 *
 * This used to ask a grounded model to "answer the query using current web
 * information" and feed that prose back as evidence. That is not retrieval:
 * there were no URLs to inspect, no way to tell a snippet from an opened page,
 * and a model answering from memory looked like a successful search.
 */
async function defaultWebSearch(
  query: string,
  ctx: SwarmToolContext,
): Promise<{ ok: boolean; summary: string; data?: unknown }> {
  const { executeWebTool } = await import('../../web/tools');
  const outcome = await executeWebTool('web_search', { query }, {
    conversationId: ctx.conversationId,
    signal: ctx.signal,
  });
  return {
    ok: !outcome.isError,
    summary: outcome.output,
    ...(outcome.searchResults ? { data: { searchResults: outcome.searchResults } } : {}),
  };
}
