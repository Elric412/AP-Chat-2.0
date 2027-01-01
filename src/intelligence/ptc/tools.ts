/**
 * Model-facing PTC tools.
 *
 * `ptc_run` is the whole interface: the model writes one JavaScript program
 * that calls the tools it was already offered, and only a summary comes back.
 * `ptc_status` exposes the run's budgets so the model can stop before it is
 * refused.
 *
 * The tools are created per run because they are bound to that run's toolset
 * and cancellation signal — there is no process-wide kernel to leak state
 * between conversations.
 */

import type { ToolDefinition, ToolRetryPolicy } from '../../types/tools';
import type { ToolResult } from '../../types/messages';
import type { AgentTool } from '../../agent/types';
import { normalizeAndValidateToolCall } from '../../agent/validate';
import { PtcKernel } from './kernel';
import {
  DEFAULT_PTC_LIMITS,
  type PtcLimits,
  type PtcRuntime,
  type PtcToolBridge,
  type PtcToolResult,
} from './types';

/** PTC programs call the same tools the run was offered. */
export type PtcDispatchableTool = AgentTool;

export type PtcTool = AgentTool;

const PTC_RETRY: ToolRetryPolicy = { maxAttempts: 1, retryable: false, idempotent: false };

export const PTC_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'ptc_run',
    description:
      'Run a JavaScript program that calls your tools directly, so bulk data never enters the conversation. '
      + 'Inside the program: `await tools.call(name, args)` returns a tool result (same names as your normal tools); '
      + '`await tools.batch([[name, args], ...])` runs independent calls concurrently; '
      + '`state` is a persistent object shared by later ptc_run calls in this run; `console.log(...)` captures output; '
      + 'the final expression is returned as the result. No network, no filesystem, no DOM. '
      + 'Use it to filter, aggregate or join many tool results and print only the answer. Print small summaries rather than whole payloads.',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'JavaScript source. Top-level await is allowed. Example: `const hits = await tools.call("web_search", { query: "x" }); return hits;`',
        },
      },
      required: ['code'],
    },
    requiresApproval: false,
    sideEffect: 'process',
    parallelSafe: false,
    timeoutMs: 120_000,
    retryPolicy: PTC_RETRY,
  },
  {
    name: 'ptc_status',
    description:
      'Report the programmatic-tool-calling budget: cells used, tool calls used, elapsed time and the tools this program may call. Check it before a long program.',
    parameters: { type: 'object', properties: {}, required: [] },
    requiresApproval: false,
    sideEffect: 'none',
    parallelSafe: true,
    timeoutMs: 5_000,
    retryPolicy: { maxAttempts: 1, retryable: true, idempotent: true },
  },
];

/** Does this host have the primitives the isolated worker needs? */
export function ptcSupported(): boolean {
  const scope = globalThis as unknown as {
    Worker?: unknown;
    Blob?: unknown;
    URL?: { createObjectURL?: unknown };
  };
  return Boolean(scope.Worker && scope.Blob && scope.URL?.createObjectURL);
}

export function ptcAvailable(tools: readonly PtcDispatchableTool[]): boolean {
  return tools.some((tool) => !tool.definition.requiresApproval && !tool.definition.name.startsWith('ptc_'));
}

/**
 * Build the PTC tool surface for one run.
 *
 * Only tools that were actually offered to this run are callable, and tools
 * that need human approval are excluded: a program cannot answer an approval
 * prompt, so offering it would be a lie.
 */
export function createPtcTools(input: {
  tools: readonly PtcDispatchableTool[];
  signal: AbortSignal;
  /**
   * The chat the program runs inside. Without it a nested sandbox tool
   * (`read_file`, `run_code`, files) was dispatched with a null session and
   * refused with "Sandbox tools require an active conversation" — so a program
   * could never touch the files the run was working on.
   */
  conversationId?: string | null;
  limits?: Partial<PtcLimits>;
  /**
   * Runtime factory. The browser defaults to a Web Worker; the Node server
   * injects a worker_threads implementation because it has no Worker global.
   */
  createRuntime?: (bridge: PtcToolBridge) => PtcRuntime;
}): PtcTool[] {
  const available = input.tools.filter(
    (tool) => !tool.definition.requiresApproval && !tool.definition.name.startsWith('ptc_'),
  );
  if (available.length === 0) return [];
  const byName = new Map(available.map((tool) => [tool.definition.name, tool]));
  const limits: PtcLimits = { ...DEFAULT_PTC_LIMITS, ...input.limits };
  const cellChangedFiles = new Set<string>();

  const kernel = new PtcKernel({
    allowlist: [...byName.keys()],
    limits,
    ...(input.createRuntime ? { createRuntime: input.createRuntime } : {}),
  });
  kernel.dispatch = async (name, args): Promise<PtcToolResult> => {
    const tool = byName.get(name);
    if (!tool) return { output: `unknown tool: ${name}`, isError: true };
    const validated = normalizeAndValidateToolCall(
      { toolName: name, arguments: args },
      [tool.definition],
    );
    if (!validated.ok) {
      return {
        output: `${validated.errors.join('; ')}\nExpected schema for "${tool.definition.name}":\n${validated.schemaHint}`,
        isError: true,
      };
    }
    const result = await tool.execute(
      {
        id: `ptc-call-${name}-${Date.now().toString(36)}`,
        toolName: validated.canonicalCall.toolName,
        arguments: validated.canonicalCall.arguments,
        status: 'executing',
      },
      { conversationId: input.conversationId ?? null, signal: input.signal, emit: () => {} },
    );
    if (result.output && typeof result.output === 'object') {
      const changed = (result.output as { changedFiles?: unknown }).changedFiles;
      if (Array.isArray(changed)) {
        for (const file of changed) {
          if (typeof file === 'string' && file) cellChangedFiles.add(file);
        }
      }
    }
    if (
      !result.isError
      && (validated.canonicalCall.toolName === 'write_file' || validated.canonicalCall.toolName === 'edit_file')
      && typeof validated.canonicalCall.arguments.path === 'string'
      && validated.canonicalCall.arguments.path.trim()
    ) {
      cellChangedFiles.add(validated.canonicalCall.arguments.path.trim());
    }
    return { output: result.output, isError: result.isError === true };
  };
  input.signal.addEventListener('abort', () => kernel.dispose(), { once: true });

  const run: PtcTool = {
    definition: PTC_TOOL_DEFINITIONS[0]!,
    execute: async (call, ctx): Promise<ToolResult> => {
      const code = typeof call.arguments.code === 'string' ? call.arguments.code : '';
      if (!code.trim()) {
        return { toolCallId: call.id, output: 'ptc_run needs non-empty `code`.', isError: true };
      }
      cellChangedFiles.clear();
      const outcome = await kernel.run(code, ctx.signal);
      const status = kernel.status();
      return {
        toolCallId: call.id,
        output: formatOutcome(outcome, status.cells, status.maxCells, [...cellChangedFiles]),
        isError: !outcome.ok,
      };
    },
  };

  const status: PtcTool = {
    definition: PTC_TOOL_DEFINITIONS[1]!,
    execute: async (call): Promise<ToolResult> => ({
      toolCallId: call.id,
      output: { ...kernel.status() },
      isError: false,
    }),
  };

  return [run, status];
}

function formatOutcome(
  outcome: Awaited<ReturnType<PtcKernel['run']>>,
  cells: number,
  maxCells: number,
  changedFiles: readonly string[] = [],
): string {
  if (outcome.refused) {
    return `[refused] ${outcome.error ?? 'budget exhausted'} — nothing ran.`;
  }
  const parts: string[] = [];
  if (outcome.stdout.trim()) parts.push(`<stdout>\n${outcome.stdout.trim()}\n</stdout>`);
  if (outcome.stderr.trim()) parts.push(`<stderr>\n${outcome.stderr.trim()}\n</stderr>`);
  if (changedFiles.length > 0) parts.push(`<changed_files>\n${changedFiles.join('\n')}\n</changed_files>`);
  if (!outcome.ok) {
    parts.push(`<error>\n${outcome.error ?? 'program failed'}\n</error>`);
  } else if (outcome.value.trim()) {
    parts.push(`<result>\n${outcome.value.trim()}\n</result>`);
  } else {
    parts.push('<result>(no value returned)</result>');
  }
  parts.push(`[ptc cell ${cells}/${maxCells} · ${outcome.toolCalls} tool call${outcome.toolCalls === 1 ? '' : 's'}]`);
  return parts.join('\n');
}
