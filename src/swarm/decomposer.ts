/**
 * S07 — Kimi-style roster planner.
 *
 * Replaces the old plain-DAG decomposer with a planner that produces a
 * **roster of specialist agents** (role + system prompt) plus their tasks
 * and dependencies. This is the practical, no-RL version of Moonshot's
 * `create_subagent` / `assign_task` model: the orchestrator gets to spawn
 * named specialists dynamically instead of a flat list of "step N" nodes.
 *
 * Output is validated with Zod. Malformed JSON returns `invalid_llm_output`.
 */
import { z } from 'zod';
import type { ProviderId } from '../types/models';
import type { Result } from '../types/swarm/ids';
import { Ok, Err, newTaskId, asTaskId, newGraphId } from '../types/swarm/ids';
import type { SwarmError } from '../types/swarm/errors';
import type { TaskNode } from '../types/swarm/task-graph';
import type { TokenUsage } from '../types/adapters';
import { EMPTY_TOKEN_USAGE } from '../types/swarm/agent';
import { DecomposedPlanSchema, type DecomposedPlan } from '../types/swarm/task-graph';
import type { RunId, TaskId } from '../types/swarm/ids';
import type { SwarmCapability } from '../types/swarm/tools';
import type { SpanHandle, Tracer } from '../diagnostics/trace';
import { TaskGraph } from './task-graph';
import { runAgentLLM, buildSimpleMessages, PLANNING_STALL_MS, PLANNING_TIMEOUT_MS, type AgentLLMModelTarget } from './agent-llm';
import { safeParseJson } from '../agent/json-repair';
import { AgentNameAllocator } from './agent-identity';

const ROSTER_SYSTEM = `You are the ORCHESTRATOR of an autonomous agent swarm. Your job is to assemble a roster of specialist sub-agents and assign each one a focused sub-task. You do NOT solve the task yourself.

Think like a lead engineer staffing a team: identify the distinct kinds of specialist this work needs (Researcher, Code Writer, Critic, Data Analyst, Security Reviewer, Synthesizer, ...), give each a tight role, a behavioural system prompt, and an explicit output contract, then wire their dependencies into a DAG.

Output STRICTLY valid JSON matching this schema (no markdown, no commentary):
{
  "nodes": [
    {
      "tempId": "t1",
      "title": "Short human label for this sub-task",
      "displayName": "Quill",
      "agentRole": "Researcher",
      "agentSystemPrompt": "Persona + responsibilities + the exact output format this specialist must return. 2-4 sentences addressed to that specialist.",
      "instruction": "Self-contained instruction this agent must execute. Reference dependency outputs by tempId if needed.",
      "dependsOn": [],
      "suggestedSkillId": null,
      "expectedArtifactType": "research.findings | code.patch | review.verdict | general.output",
      "capabilities": ["web_search"]
    }
  ]
}

Hard rules:
- Produce 3 to 6 nodes for a normal task; never fewer than 2, never more than 8.
- At least TWO nodes must be runnable in parallel (empty "dependsOn", or different parents). A plan that is one long chain wastes the swarm and is rejected.
- Every node MUST have a distinct, concrete "agentRole" and a specialist "agentSystemPrompt" stating responsibilities and the required output format. Never repeat a role, never leave either field blank.
- Every node MUST have a memorable "displayName" (one or two words, like a person's name or call sign) that fits that specialist's responsibility and is unique in this plan. Do not use role labels such as "Researcher" or "Implementer", do not use the task title, and do not use generic labels such as "Agent 1" or "OQR Implementer". The display name is separate from the role and task title.
- "instruction" is what the specialist actually executes — runnable independently given its dependencies' outputs.
- "dependsOn" only references tempIds defined in this plan; never a cycle.
- "capabilities" lists only the tools that specific specialist needs ("web_search", "code", "files"); use null when it only reasons.
- "expectedArtifactType" names the kind of deliverable the node produces.
- Exactly ONE final node is a Synthesizer/Editor that depends on the other work and produces the final user-facing answer.
- Output ONLY the JSON object. No prose, no fences.`;

export interface DecomposeArgs {
  task: string;
  runId: RunId;
  provider: ProviderId;
  model: string;
  /** The caller's provider key (required on the server, where there is no vault). */
  apiKey?: string;
  targetAgentCount?: number;
  signal: AbortSignal;
  tracer?: Tracer;
  parentSpan?: SpanHandle;
  /** Compatible fallback models for planning, selected from configured providers. */
  fallbackModels?: AgentLLMModelTarget[];
}

export interface DecomposeResult {
  plan: DecomposedPlan;
  graph: TaskGraph;
  tokenUsage: TokenUsage;
}

type PlannerCall = Result<{ text: string; tokenUsage: TokenUsage }, SwarmError>;

async function callPlanner(
  args: DecomposeArgs,
  system: string,
  user: string,
  options: { responseFormat?: 'json' | 'text'; label?: string } = {},
): Promise<PlannerCall> {
  const span = args.tracer?.startSpan('swarm.planner.model_call', 'model', {
    ...(args.parentSpan ? { parent: args.parentSpan } : {}),
    attributes: {
      planner: 'roster',
      plannerCall: options.label ?? 'primary',
      responseFormat: options.responseFormat ?? 'json',
      provider: args.provider,
      model: args.model,
    },
  });
  const result = await runAgentLLM({
    apiKey: args.apiKey,
    provider: args.provider,
    model: args.model,
    parameters: {
      responseFormat: options.responseFormat ?? 'json',
      thinkingEnabled: false,
    },
    messages: buildSimpleMessages(system, user),
    signal: args.signal,
    timeoutMs: PLANNING_TIMEOUT_MS,
    stallMs: PLANNING_STALL_MS,
    priority: 'planning',
    ...(args.fallbackModels && args.fallbackModels.length > 0 ? { fallbackModels: args.fallbackModels } : {}),
    maxAttempts: 2,
    diagnostics: {
      component: 'swarm-planner',
      operation: 'swarm.planner.model_call',
      stage: options.label ?? 'primary',
      runId: String(args.runId),
      taskId: String(args.runId),
    },
  });
  args.tracer?.endSpan(span, result.ok ? 'ok' : 'error', {
    plannerCall: options.label ?? 'primary',
    ...(result.ok ? { responseChars: result.value.text.length } : {}),
  }, result.ok ? undefined : result.error);
  if (!result.ok) return Err(result.error);
  return Ok({ text: result.value.text, tokenUsage: result.value.tokenUsage });
}

/** Parse + schema-validate a planner response into a DecomposedPlan. */
function tryParsePlan(call: PlannerCall): Result<DecomposedPlan, SwarmError> {
  if (!call.ok) return Err(call.error);
  const raw = call.value.text;
  const parseResult = safeParseJson<unknown>(raw);
  if (!parseResult.success) {
    return Err({
      kind: 'invalid_llm_output',
      message: `Planner JSON parsing failed: ${parseResult.error || 'Unknown parse error'}`,
      zodIssues: { raw: raw.slice(0, 500) },
    });
  }
  const safe = DecomposedPlanSchema.safeParse(parseResult.parsed);
  if (!safe.success) {
    return Err({
      kind: 'invalid_llm_output',
      message: 'Planner output failed schema validation',
      zodIssues: safe.error.issues,
    });
  }
  return Ok(safe.data);
}

export async function decompose(args: DecomposeArgs): Promise<Result<DecomposeResult, SwarmError>> {
  const systemPrompt = typeof args.targetAgentCount === 'number' && Number.isFinite(args.targetAgentCount)
    ? `${ROSTER_SYSTEM}\n\nRequested roster size: produce ${Math.min(8, Math.max(2, Math.round(args.targetAgentCount)))} nodes in total (including the final Synthesizer node), preserving parallel execution.`
    : ROSTER_SYSTEM;

  let tokenUsage: TokenUsage = { ...EMPTY_TOKEN_USAGE };
  const addCallUsage = (call: PlannerCall): void => {
    if (!call.ok) return;
    const u = call.value.tokenUsage;
    tokenUsage = {
      inputTokens: tokenUsage.inputTokens + u.inputTokens,
      outputTokens: tokenUsage.outputTokens + u.outputTokens,
      thinkingTokens: tokenUsage.thinkingTokens + u.thinkingTokens,
      cachedTokens: tokenUsage.cachedTokens + u.cachedTokens,
      totalTokens: tokenUsage.totalTokens + u.totalTokens,
    };
  };

  const isTimeoutOrStall = (err: SwarmError): boolean =>
    err.kind === 'provider_error' && /stalled|exceeded .* timeout/i.test(err.classified.message);

  const shouldRetryPlannerError = (err: SwarmError): boolean => {
    if (args.signal.aborted || err.kind === 'aborted') return false;
    if (isTimeoutOrStall(err)) return false;
    if (err.normalized?.recovery && !err.normalized.recovery.retryable) return false;
    if (/Cannot assign to read only property|not extensible|read[- ]?only property/i.test(formatErrorMessage(err))) return false;
    if (err.kind === 'provider_error') return err.classified.retryable !== false;
    return true;
  };

  const parseCall = (call: PlannerCall, label: string): Result<DecomposedPlan, SwarmError> => {
    const span = args.tracer?.startSpan('swarm.plan.parse', 'parse', {
      ...(args.parentSpan ? { parent: args.parentSpan } : {}),
      attributes: { plannerCall: label },
    });
    const parsed = tryParsePlan(call);
    args.tracer?.endSpan(span, parsed.ok ? 'ok' : 'error', {
      plannerCall: label,
      valid: parsed.ok,
      ...(parsed.ok ? { nodes: parsed.value.nodes.length } : {}),
    }, parsed.ok ? undefined : parsed.error);
    return parsed;
  };

  const first = await callPlanner(args, systemPrompt, args.task, { label: 'primary' });
  addCallUsage(first);
  let planResult = parseCall(first, 'primary');

  if (!planResult.ok && first.ok && !args.signal.aborted) {
    const emptyResponse = first.value.text.trim().length === 0;
    const repairUser = emptyResponse
      ? `${args.task}\n\nRespond with the JSON plan object only (no markdown, no prose).`
      : [
          'Your previous response was not valid JSON matching the required schema.',
          'Previous response (truncated):',
          first.value.text.slice(0, 800),
          '',
          'Return ONLY the JSON object now — no markdown, no prose, no code fences.',
          'Original task:',
          args.task,
        ].join('\n');
    // Retry in plain text mode if structured JSON mode produced empty or invalid output.
    const second = await callPlanner(args, systemPrompt, repairUser, { responseFormat: 'text', label: 'repair' });
    addCallUsage(second);
    if (second.ok) {
      const retryResult = parseCall(second, 'repair');
      if (retryResult.ok) planResult = retryResult;
    } else if (!shouldRetryPlannerError(second.error)) {
      return Err(second.error);
    }
  } else if (!planResult.ok && !first.ok && shouldRetryPlannerError(planResult.error)) {
    const retry = await callPlanner(args, systemPrompt, args.task, { responseFormat: 'text', label: 'retry' });
    addCallUsage(retry);
    if (retry.ok) {
      const retryResult = parseCall(retry, 'retry');
      if (retryResult.ok) planResult = retryResult;
    } else if (!shouldRetryPlannerError(retry.error)) {
      return Err(retry.error);
    }
  }

  if (!planResult.ok) return Err(planResult.error);
  const plan: DecomposedPlan = planResult.value;

  // Repair roster quality deterministically instead of trusting the planner:
  // a null role or a blank system prompt produces an anonymous agent that
  // behaves like every other one, which is what made agent creation feel bad.
  const usedTempIds = new Set<string>();
  const roles = plan.nodes.map((n, index) => normalizeRole(n.agentRole, n.title, index));
  const nameAllocator = new AgentNameAllocator();
  const roster = plan.nodes.map((n, index) => {
    const tempId = uniqueTempId(n.tempId, usedTempIds, index);
    const role = roles[index];
    const { assignment } = nameAllocator.allocate({
      role,
      taskTitle: n.title,
      taskDescription: n.instruction,
      taskId: tempId,
      proposedName: n.displayName ?? null,
      source: 'planner',
    });
    return {
      ...n,
      tempId,
      agentRole: role,
      agentName: assignment,
      agentSystemPrompt: normalizeSystemPrompt(n.agentSystemPrompt, role, n.title, n.instruction),
      capabilities: normalizeCapabilities(n.capabilities),
    };
  });

  const idMap = new Map<string, TaskId>();
  for (const n of roster) idMap.set(n.tempId, newTaskId());

  const graph = new TaskGraph(newGraphId(), args.runId);
  for (const n of roster) {
    const node: TaskNode = {
      id: idMap.get(n.tempId)!,
      runId: args.runId,
      title: n.title,
      instruction: n.instruction,
      status: 'pending',
      depth: 0,
      dependsOn: [],
      assignedAgentId: null,
      suggestedSkillId: n.suggestedSkillId,
      agentRole: n.agentRole,
      agentName: n.agentName,
      agentSystemPrompt: n.agentSystemPrompt,
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
      contract: {
        objective: n.instruction,
        role: n.agentRole,
        capabilities: n.capabilities ?? undefined,
        expectedOutputSchema: n.expectedArtifactType ?? undefined,
        provenance: { createdBy: 'planner', depth: 0 },
      },
    };
    graph.addNode(node);
  }
  for (const n of roster) {
    const to = idMap.get(n.tempId)!;
    for (const dep of n.dependsOn) {
      const from = idMap.get(dep);
      if (!from) {
        // Sanitize rather than fail: planners occasionally hallucinate a
        // dependency tempId. Dropping the unknown edge keeps an otherwise
        // valid plan usable instead of collapsing to the fallback roster.
        continue;
      }
      const edge = graph.addEdge({ from, to, kind: 'depends_on' });
      if (!edge.ok) {
        // Cycle or duplicate-edge errors are likewise non-fatal: skip the
        // offending edge so the rest of the plan survives.
        continue;
      }
    }
  }

  const topo = graph.topologicalOrder();
  if (!topo.ok) return Err(topo.error);

  // Record the real DAG depth so scheduling, spawn budgets and the UI layering
  // see the actual graph shape instead of a flat depth-0 plane.
  for (const [taskId, depth] of graph.topologicalLayers()) {
    graph.updateNode(taskId, { depth });
  }

  return Ok({ plan, graph, tokenUsage });
}

function formatErrorMessage(error: SwarmError): string {
  if ('message' in error && typeof error.message === 'string') return error.message;
  if (error.kind === 'provider_error') return error.classified.message;
  return error.kind;
}

function uniqueTempId(tempId: string, used: Set<string>, index: number): string {
  const base = tempId.trim() || `t${index + 1}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${base}-${suffix++}`;
  used.add(candidate);
  return candidate;
}

function normalizeRole(raw: string | null, title: string, index: number): string {
  const role = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (role.length >= 2) return role;
  const fromTitle = title.replace(/\s+/g, ' ').trim().slice(0, 40);
  return fromTitle.length >= 2 ? `${fromTitle} Specialist` : `Specialist ${index + 1}`;
}

function normalizeSystemPrompt(
  raw: string | null,
  role: string,
  title: string,
  instruction: string,
): string {
  const prompt = (raw ?? '').trim();
  if (prompt.length >= 20) return prompt;
  const focus = title.trim() || instruction.trim().slice(0, 120);
  return [
    `You are the ${role} on this task. Your responsibility: ${focus}.`,
    'Work only inside that responsibility, state your assumptions, and return a complete self-contained deliverable.',
    'No placeholders such as "TODO" or "rest of the code here" — your output is the input another agent depends on.',
  ].join(' ');
}

function normalizeCapabilities(raw: string[] | null): SwarmCapability[] | null {
  if (!raw || raw.length === 0) return null;
  const allowed: SwarmCapability[] = ['web_search', 'code', 'files'];
  const caps = raw
    .map((cap) => cap.trim().toLowerCase())
    .filter((cap): cap is SwarmCapability => (allowed as string[]).includes(cap));
  return caps.length > 0 ? Array.from(new Set(caps)) : null;
}

/** Exposed for chaos / schema tests. */
export const __decomposerSchema = DecomposedPlanSchema;
void z;
void asTaskId;
