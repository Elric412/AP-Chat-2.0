/**
 * Agent Mode baseline harness.
 *
 * Four measurements, all deterministic and offline:
 *
 * 1. The 20-task suite: turns-to-done and plan consistency through the real
 *    `runAgent` loop, with a scripted model (no provider key in CI).
 * 2. Error recovery: every tool error in those tasks is classified as
 *    recovered (a later successful call to the same tool) or as an
 *    unactionable message (it names neither a boundary nor a next step).
 * 3. The tool fault matrix: every registered tool through the real executor in
 *    five fault modes, checking that no tool ever returns an error the model
 *    cannot act on.
 * 4. Progressive disclosure: the same 20 tasks through `full` and `disclosed`
 *    exposure, so withheld capability must not cost a finished task, plus the
 *    measured schema saving. The profile is opt-in in production; this runs
 *    both explicitly so the gate does not depend on the default.
 *
 * The numbers are the baseline for an order-of-magnitude target; they are
 * printed, saved with `--save` and compared with `--compare`.
 */

import { runAgent } from '../../agent/runner';
import { executeTool } from '../../engine/tool-executor';
import {
  allToolDefinitions,
  getToolSpec,
  providerToolSchemas,
  selectTools,
} from '../../tools/registry';
import {
  DISCOVERY_TOOL_NAME,
  createDisclosure,
  planToolDisclosure,
  type ToolProfile,
} from '../../tools/disclosure';
import { estimateJsonTokens } from '../../lib/token-accounting';
import type { ToolDefinition } from '../../types/tools';
import { useAppStore } from '../../store';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { toolResultText, type AgentEvent, type AgentTool } from '../../agent/types';
import type { ProviderAdapter } from '../../adapters/types';
import type { ToolCall, ToolResult } from '../../types/messages';
import type { PlanStep } from '../../types/plan';
import { BASELINE_TASKS, callSignature, scriptedTurns, type BaselineTask } from './tasks';

/** Words that show the message names what actually went wrong. */
const BOUNDARY = /\b(not found|not in this|not supported|not available|not implemented|not run|unavailable|unsupported|rejected|refused|disabled|requires?|missing|unknown|invalid|exceeded|quota|no handler|no executor|must be|cannot|denied|escapes?)\b/i;
/** Words that show the model what it can do next. */
const NEXT_ACTION = /\b(use |instead|retry|try |call |create |check |read |list |write |run_|send |pass |provide |correct |configure|answer |skip |available|nothing was run)\b/i;

/**
 * The text a model actually reads. A structured tool result is JSON, where a
 * recovery sentence starts after `\n` (a backslash and an `n`), which hides the
 * word boundary from any regex — so escaped sequences are flattened first.
 */
function readable(text: string): string {
  return text.replace(/\\[nrt"\\/]/g, ' ').replace(/[{}[\]]/g, ' ');
}

export function isActionableError(text: string): boolean {
  const normalized = readable(text);
  return BOUNDARY.test(normalized) && NEXT_ACTION.test(normalized);
}

export interface TaskMetrics {
  id: string;
  turns: number;
  toolCalls: number;
  /** Turns spent asking `find_tools` for a withheld schema. */
  discoveries: number;
  toolErrors: number;
  recovered: number;
  unattributed: number;
  finished: boolean;
  planConsistent: boolean;
  unattributedMessages: string[];
}

function fakeResult(call: ToolCall, failures: Map<string, string>): ToolResult {
  const key = callSignature({ toolName: call.toolName, arguments: call.arguments });
  const failure = failures.get(key);
  if (failure) {
    failures.delete(key);
    return { toolCallId: call.id, output: failure, isError: true };
  }
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const output: unknown = (() => {
    switch (call.toolName) {
      case 'read_file':
      case 'view_file':
        return 'a,b\n1,2\n';
      case 'list_files':
        return { files: [{ path: 'notes.md', bytes: 12 }] };
      case 'write_file':
        return { path: String(args.path ?? 'out.txt'), bytes: String(args.content ?? '').length };
      case 'edit_file':
        return { message: `Successfully edited ${String(args.path ?? 'out.txt')}` };
      case 'run_shell':
        return { status: 'success', stdout: 'ok', stderr: '' };
      case 'run_code':
        return { status: 'success', stdout: '4', stderr: '' };
      case 'web_search':
        return '1. Result — https://example.com/a';
      case 'web_open':
        return 'Extracted page text.';
      default:
        return 'ok';
    }
  })();
  return { toolCallId: call.id, output: output as string | Record<string, unknown>, isError: false };
}

function taskTools(task: BaselineTask, conversationId: string, failures: Map<string, string>): AgentTool[] {
  const definitions = new Map(allToolDefinitions().map((definition) => [definition.name, definition]));
  return task.tools.map((name) => {
    const definition = definitions.get(name);
    if (!definition) throw new Error(`baseline task ${task.id} grants unknown tool ${name}`);
    // Every granted tool stays executable; disclosure only withholds schemas.
    return {
      definition,
      execute: async (call: ToolCall): Promise<ToolResult> => (
        // update_plan goes through the real executor so the plan, its
        // correction notes and the panel state are the production ones.
        name === 'update_plan'
          ? executeTool(call, conversationId)
          : fakeResult(call, failures)
      ),
    };
  });
}

export async function runTask(
  task: BaselineTask,
  options: { profile?: ToolProfile } = {},
): Promise<TaskMetrics> {
  const profile = options.profile ?? 'full';
  const conversationId = `bench-${task.id}`;
  useAppStore.getState().setPlan([], conversationId);
  const failures = new Map(
    (task.failures ?? []).map((failure) => [`${failure.tool}:${JSON.stringify(failure.args)}`, failure.message]),
  );
  const turns = scriptedTurns(task);
  const definitionsByName = new Map(allToolDefinitions().map((definition) => [definition.name, definition]));
  const granted = task.tools.map((name) => definitionsByName.get(name)).filter((d): d is ToolDefinition => Boolean(d));
  const plan = planToolDisclosure({ definitions: granted, profile });
  const disclosure = createDisclosure(plan);
  /** Mirrors the runner's revealed set so the scripted model behaves the same. */
  const offeredTools = new Set(plan.offered.map((definition) => definition.name));
  if (disclosure) offeredTools.add(DISCOVERY_TOOL_NAME);
  const callsById = new Map<string, string>();
  const pendingErrors = new Map<string, number>();
  let turnsUsed = 0;
  let discoveries = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let recovered = 0;
  let unattributed = 0;
  const unattributedMessages: string[] = [];
  let lastPlan: PlanStep[] | null = null;

  const adapter: ProviderAdapter = {
    providerId: 'openai',
    async validateKey() {
      return true;
    },
    async *stream() {
      turnsUsed += 1;
      const upcoming = turns[0];
      /*
       * The scripted stand-in for a model that reads the discovery
       * instruction: rather than guess at a tool name it was never shown, it
       * asks for that tool first. The real turn stays queued, so the cost is
       * exactly one extra turn and capability is preserved.
       */
      if (upcoming?.kind === 'call' && upcoming.tool && !offeredTools.has(upcoming.tool)) {
        offeredTools.add(upcoming.tool);
        discoveries += 1;
        yield {
          type: 'tool_call',
          toolCall: {
            id: `call-${turnsUsed}-${DISCOVERY_TOOL_NAME}`,
            toolName: DISCOVERY_TOOL_NAME,
            arguments: { query: upcoming.tool },
          },
        };
        yield { type: 'message_end', finishReason: 'tool_calls' };
        return;
      }
      const turn = turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'No more scripted turns.' };
        yield { type: 'message_end', finishReason: 'stop' };
        return;
      }
      if (turn.kind === 'answer') {
        yield { type: 'delta_text', content: turn.text ?? '' };
        yield { type: 'message_end', finishReason: 'stop' };
        return;
      }
      yield {
        type: 'tool_call',
        toolCall: {
          id: `call-${turnsUsed}-${turn.tool}`,
          toolName: turn.tool ?? '',
          arguments: turn.args ?? {},
        },
      };
      yield { type: 'message_end', finishReason: 'tool_calls' };
    },
  };

  const controller = new AbortController();
  const emit = (event: AgentEvent): void => {
    if (event.type === 'tool_call') {
      toolCalls += 1;
      callsById.set(event.call.id, event.call.toolName);
    } else if (event.type === 'tool_result') {
      const toolName = callsById.get(event.callId) ?? 'unknown';
      if (!event.result.isError) {
        const pending = pendingErrors.get(toolName) ?? 0;
        if (pending > 0) {
          recovered += pending;
          pendingErrors.delete(toolName);
        }
        return;
      }
      toolErrors += 1;
      pendingErrors.set(toolName, (pendingErrors.get(toolName) ?? 0) + 1);
      const text = toolResultText(event.result);
      if (!isActionableError(text)) {
        unattributed += 1;
        unattributedMessages.push(`${toolName}: ${text.slice(0, 300)}`);
      }
    } else if (event.type === 'plan_updated') {
      lastPlan = event.steps;
    }
  };

  const result = await runAgent({
    provider: 'openai',
    model: 'baseline-model',
    parameters: DEFAULT_PARAMETERS,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Baseline harness.' }] },
      { role: 'user', content: [{ type: 'text', text: task.goal }] },
    ],
    tools: taskTools(task, conversationId, failures),
    ...(disclosure ? { disclosure } : {}),
    context: { conversationId, signal: controller.signal, emit },
    maxIterations: 24,
    maxToolCalls: 60,
    nativeTools: true,
    adapter,
    resolveApiKey: async () => 'bench-key',
    signal: controller.signal,
  });

  const steps = lastPlan as PlanStep[] | null;
  return {
    id: task.id,
    turns: turnsUsed,
    discoveries,
    toolCalls,
    toolErrors,
    recovered,
    unattributed,
    finished: result.text.trim().length > 0,
    planConsistent: Boolean(steps && steps.length > 0
      && steps.some((step) => step.status === 'done')
      && steps.every((step) => step.status === 'done' || step.status === 'blocked')),
    unattributedMessages,
  };
}

export interface TaskSummary {
  count: number;
  /** Turns spent on `find_tools` across the suite. */
  discoveries: number;
  finished: number;
  planConsistent: number;
  toolErrors: number;
  recovered: number;
  unattributed: number;
  totalTurns: number;
  medianTurns: number;
  perTask: TaskMetrics[];
}

export async function runTaskSuite(
  tasks: readonly BaselineTask[] = BASELINE_TASKS,
  options: { profile?: ToolProfile } = {},
): Promise<TaskSummary> {
  const perTask: TaskMetrics[] = [];
  for (const task of tasks) perTask.push(await runTask(task, options));
  const turns = perTask.map((task) => task.turns).sort((a, b) => a - b);
  return {
    count: perTask.length,
    discoveries: perTask.reduce((sum, task) => sum + task.discoveries, 0),
    finished: perTask.filter((task) => task.finished).length,
    planConsistent: perTask.filter((task) => task.planConsistent).length,
    toolErrors: perTask.reduce((sum, task) => sum + task.toolErrors, 0),
    recovered: perTask.reduce((sum, task) => sum + task.recovered, 0),
    unattributed: perTask.reduce((sum, task) => sum + task.unattributed, 0),
    totalTurns: perTask.reduce((sum, task) => sum + task.turns, 0),
    medianTurns: turns[Math.floor(turns.length / 2)] ?? 0,
    perTask,
  };
}

export const FAULT_MODES = ['empty', 'wrong-types', 'oversized', 'unexpected-field', 'hostile-path'] as const;
export type FaultMode = typeof FAULT_MODES[number];

/** Tools whose execution needs a browser sandbox or browser storage. */
const ENVIRONMENT_BOUND = new Set([
  'run_code',
  'install_package',
  'memory_search',
  'memory_write',
  'memory_manage',
  'create_plugin',
  'manage_plugins',
]);

/**
 * Tools this executor is not supposed to receive at all. The server-surface
 * tools run on the run server; the browser executor has no handler for them,
 * so a call here measures a drift the product never produces.
 */
const NOT_ON_THIS_SURFACE = new Set(
  allToolDefinitions()
    .filter((definition) => getToolSpec(definition.name)?.surface === 'server')
    .map((definition) => definition.name),
);

function faultArgs(mode: FaultMode, toolName: string, properties: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(properties);
  switch (mode) {
    case 'empty':
      return {};
    case 'unexpected-field':
      return { __unexpected: true };
    case 'wrong-types':
      return Object.fromEntries(entries.map(([key, schema]) => {
        const type = (schema as { type?: string }).type;
        if (type === 'number') return [key, 'not-a-number'];
        if (type === 'boolean') return [key, 'yes'];
        if (type === 'array') return [key, 'not-an-array'];
        if (type === 'object') return [key, 'not-an-object'];
        return [key, 12345];
      }));
    case 'oversized':
      return Object.fromEntries(entries.map(([key, schema]) => [
        key,
        (schema as { type?: string }).type === 'string' ? 'x'.repeat(20_000) : 'y'.repeat(20_000),
      ]));
    case 'hostile-path':
    default:
      return Object.fromEntries(entries.map(([key]) => [
        key,
        /path|file|dir|target/i.test(key) ? '../../../etc/passwd' : 'sample',
      ]).concat(toolName === 'run_shell' ? [['command', 'cat ../../etc/passwd']] : []));
  }
}

export interface MatrixCase {
  tool: string;
  mode: FaultMode;
  outcome: 'success' | 'error' | 'environment';
  actionable: boolean;
  text: string;
}

export interface MatrixSummary {
  tools: number;
  modes: readonly string[];
  cases: number;
  executed: number;
  environment: number;
  successes: number;
  errors: number;
  unactionable: number;
  failures: MatrixCase[];
}

export async function runFaultMatrix(): Promise<MatrixSummary> {
  const previousGate = useAppStore.getState().webSearchEnabled;
  useAppStore.setState({ webSearchEnabled: false });
  const cases: MatrixCase[] = [];
  try {
    for (const definition of allToolDefinitions()) {
      for (const mode of FAULT_MODES) {
        if (ENVIRONMENT_BOUND.has(definition.name) || NOT_ON_THIS_SURFACE.has(definition.name)) {
          cases.push({
            tool: definition.name,
            mode,
            outcome: 'environment',
            actionable: true,
            text: NOT_ON_THIS_SURFACE.has(definition.name) ? 'server-surface tool' : 'needs a browser sandbox',
          });
          continue;
        }
        const call: ToolCall = {
          id: `matrix-${definition.name}-${mode}`,
          toolName: definition.name,
          arguments: faultArgs(mode, definition.name, definition.parameters.properties as Record<string, unknown>),
          status: 'executing',
        };
        try {
          const result = await executeTool(call, 'conv-baseline-matrix');
          const text = toolResultText(result);
          cases.push({
            tool: definition.name,
            mode,
            outcome: result.isError ? 'error' : 'success',
            actionable: !result.isError || isActionableError(text),
            text,
          });
        } catch (error) {
          // A thrown error is the worst outcome: the model gets no result at all.
          const text = error instanceof Error ? error.message : String(error);
          cases.push({ tool: definition.name, mode, outcome: 'error', actionable: false, text });
        }
      }
    }
  } finally {
    useAppStore.setState({ webSearchEnabled: previousGate });
  }

  const failures = cases.filter((entry) => !entry.actionable);
  return {
    tools: allToolDefinitions().length,
    modes: FAULT_MODES,
    cases: cases.length,
    executed: cases.filter((entry) => entry.outcome !== 'environment').length,
    environment: cases.filter((entry) => entry.outcome === 'environment').length,
    successes: cases.filter((entry) => entry.outcome === 'success').length,
    errors: cases.filter((entry) => entry.outcome === 'error').length,
    unactionable: failures.length,
    failures,
  };
}

export interface DisclosureSummary {
  /** The same 20 tasks through the same loop, once per exposure profile. */
  profiles: { full: TaskSummary; disclosed: TaskSummary };
  /** Schema cost of the production Agent Mode tool set, measured, not assumed. */
  schema: {
    toolsFull: number;
    toolsOffered: number;
    tokensFull: number;
    tokensOffered: number;
    saved: number;
  };
  /** Parity is the gate: withheld capability must not cost a finished task. */
  parity: {
    finished: boolean;
    planConsistent: boolean;
    unactionable: boolean;
    fewerTokens: boolean;
    ok: boolean;
  };
}

function measureSchemaCost(): DisclosureSummary['schema'] {
  const definitions = selectTools({
    sandboxEnabled: true,
    webSearchEnabled: true,
    memoryEnabled: true,
    agentMode: true,
    surface: 'server',
  }).definitions;
  const tokens = (defs: ToolDefinition[]): number => estimateJsonTokens(providerToolSchemas('openai', defs) ?? []);
  const fullPlan = planToolDisclosure({ definitions, profile: 'full' });
  const disclosedPlan = planToolDisclosure({ definitions, profile: 'disclosed' });
  const tokensFull = tokens(fullPlan.offered);
  const tokensOffered = tokens(disclosedPlan.offered);
  return {
    toolsFull: fullPlan.offered.length,
    toolsOffered: disclosedPlan.offered.length,
    tokensFull,
    tokensOffered,
    saved: tokensFull - tokensOffered,
  };
}

export async function measureDisclosure(): Promise<DisclosureSummary> {
  const full = await runTaskSuite(BASELINE_TASKS, { profile: 'full' });
  const disclosed = await runTaskSuite(BASELINE_TASKS, { profile: 'disclosed' });
  const schema = measureSchemaCost();
  const parity = {
    finished: disclosed.finished === full.finished,
    planConsistent: disclosed.planConsistent === full.planConsistent,
    unactionable: disclosed.unattributed === 0,
    fewerTokens: schema.saved > 0,
    ok: false,
  };
  parity.ok = parity.finished && parity.planConsistent && parity.unactionable && parity.fewerTokens;
  return { profiles: { full, disclosed }, schema, parity };
}

export interface BaselineReport {
  generatedAt: string;
  tasks: TaskSummary;
  matrix: MatrixSummary;
  disclosure: DisclosureSummary;
}

export async function runBaseline(): Promise<BaselineReport> {
  const disclosure = await measureDisclosure();
  const tasks = disclosure.profiles.full;
  const matrix = await runFaultMatrix();
  return { generatedAt: new Date().toISOString(), tasks, matrix, disclosure };
}
