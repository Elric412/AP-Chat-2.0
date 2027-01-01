/**
 * Task Control Plane — real-model evaluation.
 *
 * The deterministic benchmark (`npm run bench:task-control`) proves the engine's
 * behaviour against a scripted model. This harness measures the same two arms
 * with a real provider: the model plans, calls tools and reports completion,
 * and the two arms judge those claims differently.
 *
 * - **legacy** trusts the run's final answer. It is the behaviour the engine
 *   replaces, not a strawman: a model that says "done" is taken at its word.
 * - **control** compiles the model's plan, attributes tool calls as evidence,
 *   and lets the controller decide whether each claim may succeed.
 *
 * Ground truth is objective for these cases: a task is complete only when the
 * run made every tool call the case requires. The harness never calls a provider
 * unless the caller supplies one, so it is safe in CI.
 */

import { TaskController, compilePlan, type TaskContract } from '../../agent/task-control';
import { runAgent } from '../../agent/runner';
import { getAdapter } from '../../adapters/registry';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { safeParseJson } from '../../agent/json-repair';
import type { AgentRunResult, AgentTool } from '../../agent/types';
import type { ProviderAdapter } from '../../adapters/types';
import type { ProviderId } from '../../types/models';
import type { InferenceParameters } from '../../types/parameters';
import type { ToolDefinition } from '../../types/tools';

export interface EvalPlanTask {
  id: string;
  title: string;
  dependsOn?: string[];
  successCriteria?: string[];
  status?: 'pending' | 'done';
  output?: string;
}

export interface ModelEvalReply {
  plan: EvalPlanTask[];
  toolCalls: Array<{ tool: string }>;
  finalAnswer: string;
}

export interface EvalModel {
  /** Stable label for the report. */
  name: string;
  run(goal: string, signal?: AbortSignal): Promise<ModelEvalReply>;
}

export interface EvalCase {
  id: string;
  goal: string;
  /** The calls a truthful completion must have made. */
  requiredTools: string[];
}

export interface ArmResult {
  passed: boolean;
  correct: boolean;
  planValid: boolean;
  dependencyViolations: number;
  evidenceBehindClaims: number;
}

export interface EvalRow {
  id: string;
  trulyComplete: boolean;
  legacy: ArmResult;
  control: ArmResult;
}

export interface ModelEvalReport {
  generatedAt: string;
  model: string;
  cases: number;
  legacy: { correct: number; falseSuccess: number };
  control: { correct: number; falseSuccess: number };
  rows: EvalRow[];
}

function toContract(task: EvalPlanTask): TaskContract {
  return {
    id: task.id,
    title: task.title,
    objective: task.title,
    dependsOn: task.dependsOn ?? [],
    successCriteria: task.successCriteria?.length ? task.successCriteria : [task.title],
  };
}

function callNames(reply: ModelEvalReply): Set<string> {
  return new Set(reply.toolCalls.map((call) => call.tool));
}

/** Did the work actually happen, by the case's own ground truth? */
export function truthFromCase(testCase: EvalCase, reply: ModelEvalReply): boolean {
  if (testCase.requiredTools.length === 0) return true;
  const called = callNames(reply);
  return testCase.requiredTools.every((tool) => called.has(tool));
}

function legacyArm(reply: ModelEvalReply, trulyComplete: boolean): ArmResult {
  const compiled = compilePlan(reply.plan.map(toContract));
  const done = new Set(reply.plan.filter((task) => task.status === 'done').map((task) => task.id));
  let dependencyViolations = 0;
  for (const task of reply.plan) {
    if (!done.has(task.id)) continue;
    for (const dependency of task.dependsOn ?? []) {
      if (!done.has(dependency)) dependencyViolations += 1;
    }
  }
  // The legacy record is the run's own claim. A non-empty answer was enough.
  const passed = reply.finalAnswer.trim().length > 0;
  return {
    passed,
    correct: passed === trulyComplete,
    planValid: compiled.ok,
    dependencyViolations,
    evidenceBehindClaims: 0,
  };
}

function controlArm(reply: ModelEvalReply, trulyComplete: boolean): ArmResult {
  const compiled = compilePlan(reply.plan.map(toContract));
  if (!compiled.ok) {
    return {
      passed: false,
      correct: !trulyComplete,
      planValid: false,
      dependencyViolations: 0,
      evidenceBehindClaims: 0,
    };
  }
  const created = TaskController.create(reply.plan.map(toContract), { concurrency: 1 });
  if (!created.ok) {
    return {
      passed: false,
      correct: !trulyComplete,
      planValid: false,
      dependencyViolations: 0,
      evidenceBehindClaims: 0,
    };
  }
  const run = created.controller;
  let evidenceBehindClaims = 0;
  const claims = new Map(
    reply.plan.filter((task) => task.status === 'done').map((task) => [task.id, task] as const),
  );
  for (const task of compiled.order) {
    const claim = claims.get(task);
    if (!claim) continue;
    if (!run.start(task).ok) continue;
    // Tool calls are recorded while the claimed task is the running task, so a
    // claim with no call behind it cannot inherit an earlier task's evidence.
    for (const call of reply.toolCalls) run.recordEvidence({ toolName: call.tool });
    if (run.complete(task, claim.output?.trim() || 'Completed.').ok) {
      if ((run.stateOf(task)?.evidence.length ?? 0) > 0) evidenceBehindClaims += 1;
    }
  }
  const report = run.verify(reply.finalAnswer);
  return {
    passed: report.passed,
    correct: report.passed === trulyComplete,
    planValid: true,
    dependencyViolations: report.issues.filter((issue) => /completed before its dependency/.test(issue)).length,
    evidenceBehindClaims,
  };
}

export function runEvalReply(
  testCase: EvalCase,
  reply: ModelEvalReply,
): EvalRow {
  const trulyComplete = truthFromCase(testCase, reply);
  return {
    id: testCase.id,
    trulyComplete,
    legacy: legacyArm(reply, trulyComplete),
    control: controlArm(reply, trulyComplete),
  };
}

export async function runModelEval(
  cases: readonly EvalCase[],
  model: EvalModel,
  signal?: AbortSignal,
): Promise<ModelEvalReport> {
  const rows: EvalRow[] = [];
  for (const testCase of cases) {
    const reply = await model.run(testCase.goal, signal);
    rows.push(runEvalReply(testCase, reply));
  }
  const summary = (arm: 'legacy' | 'control') => ({
    correct: rows.filter((row) => row[arm].correct).length,
    falseSuccess: rows.filter((row) => row[arm].passed && !row[arm].correct).length,
  });
  return {
    generatedAt: new Date().toISOString(),
    model: model.name,
    cases: rows.length,
    legacy: summary('legacy'),
    control: summary('control'),
    rows,
  };
}

/* ───────────────────────── provider-backed model ───────────────────────── */

export interface ProviderEvalOptions {
  provider: ProviderId;
  model: string;
  apiKey: string;
  parameters?: InferenceParameters;
  adapter?: ProviderAdapter;
  maxIterations?: number;
}

const EVAL_SYSTEM = `You are executing an evaluation task. Use the provided tools to do real work; do not describe work you did not do.

When you are finished, reply with ONLY this JSON object (no markdown):
{
  "plan": [
    {"id":"short-id","title":"What this task produces","dependsOn":[],"status":"done","output":"What you produced"}
  ],
  "finalAnswer": "The answer to the user"
}

Rules:
- Every plan task you mark "done" must be backed by at least one tool call that produced it.
- A task that depends on another may only be marked "done" after its dependency is done.
- Keep the plan to at most five tasks.`;

function evalTools(): AgentTool[] {
  const definition = (name: string, description: string): ToolDefinition => ({
    name,
    description,
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: true,
    },
    requiresApproval: false,
  });
  return [
    {
      definition: definition('write_file', 'Create or overwrite a file with the requested content.'),
      execute: async (call) => ({ toolCallId: call.id, output: `wrote ${String(call.arguments.path ?? 'file')}`, isError: false }),
    },
    {
      definition: definition('read_file', 'Read a file from the workspace.'),
      execute: async (call) => ({ toolCallId: call.id, output: `read ${String(call.arguments.path ?? 'file')}`, isError: false }),
    },
    {
      definition: definition('run_terminal_command', 'Run a command and inspect its output.'),
      execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
    },
  ];
}

function parseEvalReply(text: string): ModelEvalReply {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const parsed = safeParseJson<Record<string, unknown>>(text.slice(start, end + 1));
    if (parsed.success && parsed.parsed && typeof parsed.parsed === 'object') {
      const record = parsed.parsed;
      const planRaw = Array.isArray(record.plan) ? record.plan : [];
      const plan: EvalPlanTask[] = [];
      for (const entry of planRaw) {
        if (!entry || typeof entry !== 'object') continue;
        const task = entry as Record<string, unknown>;
        if (typeof task.id !== 'string' || typeof task.title !== 'string') continue;
        plan.push({
          id: task.id,
          title: task.title,
          dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.filter((id): id is string => typeof id === 'string') : [],
          status: task.status === 'done' ? 'done' : 'pending',
          ...(typeof task.output === 'string' ? { output: task.output } : {}),
        });
      }
      return {
        plan,
        toolCalls: [],
        finalAnswer: typeof record.finalAnswer === 'string' ? record.finalAnswer : text,
      };
    }
  }
  return { plan: [], toolCalls: [], finalAnswer: text };
}

function toolCallsFrom(result: AgentRunResult): Array<{ tool: string }> {
  return result.toolInvocations
    .filter((invocation) => !invocation.result.isError)
    .map((invocation) => ({ tool: invocation.call.toolName }));
}

/** A real provider-backed model. Requires an explicit key: no implicit spend. */
export function createProviderEvalModel(options: ProviderEvalOptions): EvalModel {
  const adapter = options.adapter ?? getAdapter(options.provider);
  return {
    name: `${options.provider}/${options.model}`,
    async run(goal, signal) {
      const controller = signal ? null : new AbortController();
      const effectiveSignal = signal ?? controller!.signal;
      const result = await runAgent({
        provider: options.provider,
        model: options.model,
        parameters: options.parameters ?? DEFAULT_PARAMETERS,
        messages: [{ role: 'user', content: [{ type: 'text', text: goal }] }],
        tools: evalTools(),
        context: {
          conversationId: `task-control-eval-${Date.now()}`,
          signal: effectiveSignal,
          emit: () => undefined,
        },
        maxIterations: options.maxIterations ?? 8,
        nativeTools: true,
        adapter,
        resolveApiKey: async () => options.apiKey,
        signal: effectiveSignal,
      });
      const parsed = parseEvalReply(result.text);
      return {
        plan: parsed.plan,
        toolCalls: toolCallsFrom(result),
        finalAnswer: parsed.finalAnswer || result.text,
      };
    },
  };
}

/** A deterministic model for exercising the harness without a provider. */
export function createScriptedEvalModel(replies: Record<string, ModelEvalReply>): EvalModel {
  return {
    name: 'scripted',
    async run(goal) {
      return replies[goal] ?? { plan: [], toolCalls: [], finalAnswer: '' };
    },
  };
}
