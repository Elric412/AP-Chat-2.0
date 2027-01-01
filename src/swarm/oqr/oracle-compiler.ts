import { z } from 'zod';
import { safeParseJson } from '../../agent/json-repair';
import type { ProviderId } from '../../types/models';
import type { SwarmError } from '../../types/swarm/errors';
import type { Oracle, OracleSet } from '../../types/swarm/oqr';
import type { RequestPriority } from '../../types/swarm/reliability';
import { buildSimpleMessages, PLANNING_STALL_MS, PLANNING_TIMEOUT_MS, runAgentLLM, type AgentLLMModelTarget } from '../agent-llm';

const OracleCandidateSchema = z.object({
  kind: z.enum(['criterion', 'invariant', 'static_check', 'evidence_rubric', 'tool_check']),
  description: z.string().min(3),
  weight: z.number().positive().default(1),
  required: z.boolean().default(true),
  deterministic: z.boolean().default(false),
  runnable: z.boolean().default(false),
  expectedBaseline: z.enum(['pass', 'fail', 'unknown']).default('unknown'),
});

const OracleResponseSchema = z.object({
  specDigest: z.string().min(3),
  oracles: z.array(OracleCandidateSchema).min(1).max(16),
});

const SYSTEM = `You compile a user's task into acceptance oracles before implementation begins.
Return STRICT JSON only:
{
  "specDigest": "concise statement of requested outcome and constraints",
  "oracles": [{
    "kind": "criterion|invariant|static_check|evidence_rubric|tool_check",
    "description": "one independently checkable acceptance condition",
    "weight": 1,
    "required": true,
    "deterministic": false,
    "runnable": false,
    "expectedBaseline": "pass|fail|unknown"
  }]
}
Prefer a small set of high-signal oracles. Do not output code to eval. The runtime, not the model, decides whether an oracle is truly deterministic/runnable.`;

export interface OQRPlanningCallArgs {
  task: string;
  provider: ProviderId;
  model: string;
  signal: AbortSignal;
  apiKey?: string;
  onError?: (error: SwarmError) => void;
  fallbackModels?: AgentLLMModelTarget[];
  priority?: RequestPriority;
  runId?: string;
}

export class OracleCompiler {
  async compile(args: OQRPlanningCallArgs, maxOracles = 8): Promise<OracleSet> {
    const result = await runAgentLLM({
      provider: args.provider,
      model: args.model,
      parameters: { responseFormat: 'json', thinkingEnabled: false },
      messages: buildSimpleMessages(SYSTEM, args.task),
      signal: args.signal,
      apiKey: args.apiKey,
      timeoutMs: PLANNING_TIMEOUT_MS,
      stallMs: PLANNING_STALL_MS,
      priority: args.priority ?? 'planning',
      ...(args.fallbackModels && args.fallbackModels.length > 0 ? { fallbackModels: args.fallbackModels } : {}),
      maxAttempts: 2,
      diagnostics: {
        component: 'swarm-oqr',
        operation: 'swarm.planner.model_call',
        stage: 'oracle_compile',
        runId: args.runId ?? null,
      },
    });

    if (!result.ok) {
      args.onError?.(result.error);
      return fallbackOracleSet(args.task);
    }
    const parsed = safeParseJson<unknown>(result.value.text);
    if (!parsed.success) return fallbackOracleSet(args.task);
    const validated = OracleResponseSchema.safeParse(parsed.parsed);
    if (!validated.success) return fallbackOracleSet(args.task);

    const candidates = validated.data.oracles.slice(0, Math.max(1, maxOracles));
    const totalWeight = candidates.reduce((sum, oracle) => sum + oracle.weight, 0) || 1;
    const oracles: Oracle[] = candidates.map((candidate, index) => ({
      id: `oracle-${index + 1}`,
      kind: candidate.kind,
      description: candidate.description,
      weight: candidate.weight / totalWeight,
      required: candidate.required,
      // Model claims are proposals only. OracleRunner will promote these flags after
      // a real executable check is materialized and successfully invoked.
      deterministic: false,
      runnable: false,
      expectedBaseline: 'unknown',
      status: 'unrun',
      evidence: [],
      linkedTaskIds: [],
    }));

    return { specDigest: validated.data.specDigest, oracles, createdAt: Date.now() };
  }
}

function fallbackOracleSet(task: string): OracleSet {
  return {
    specDigest: task.trim(),
    oracles: [{
      id: 'oracle-1',
      kind: 'criterion',
      description: `The final result satisfies the user's requested outcome: ${task.trim()}`,
      weight: 1,
      required: true,
      deterministic: false,
      runnable: false,
      expectedBaseline: 'unknown',
      status: 'unrun',
      evidence: [],
      linkedTaskIds: [],
    }],
    createdAt: Date.now(),
  };
}
