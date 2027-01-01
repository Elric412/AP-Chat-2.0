import { z } from 'zod';
import { safeParseJson } from '../../agent/json-repair';
import type { ExplorationResult, OracleSet } from '../../types/swarm/oqr';
import { buildSimpleMessages, PLANNING_STALL_MS, PLANNING_TIMEOUT_MS, runAgentLLM } from '../agent-llm';
import type { OQRPlanningCallArgs } from './oracle-compiler';

const ExplorationSchema = z.object({
  summary: z.string().min(3),
  regions: z.array(z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    objective: z.string().min(3),
    workScore: z.number().min(1).max(10),
  })).min(1).max(8),
  boundaries: z.array(z.object({
    fromRegionId: z.string().min(1),
    toRegionId: z.string().min(1),
    description: z.string().min(3),
    contractable: z.boolean(),
  })).max(12),
  unresolvedQuestions: z.array(z.string()).max(8).default([]),
});

const SYSTEM = `You are the single OQR explorer. Do not implement the task and do not spawn workers.
Study the requested outcome and acceptance oracles, then identify coherent implementation/reasoning regions and only the real boundaries between them.
Return STRICT JSON only:
{
  "summary": "what must be understood/built",
  "regions": [{"id":"r1","title":"...","objective":"...","workScore":1}],
  "boundaries": [{"fromRegionId":"r1","toRegionId":"r2","description":"machine-checkable interface between them","contractable":true}],
  "unresolvedQuestions": []
}
workScore is 1-10. Mark contractable=true only when both sides can be checked against an explicit interface or invariant. Prefer one region when the work is tangled or small.`;

export class OQRExplorer {
  async explore(args: OQRPlanningCallArgs, oracleSet: OracleSet): Promise<ExplorationResult> {
    const oracleText = oracleSet.oracles.map((oracle) => `- ${oracle.description}`).join('\n');
    const user = [
      `Task: ${args.task}`,
      `Spec digest: ${oracleSet.specDigest}`,
      'Acceptance oracles:',
      oracleText || '- none',
    ].join('\n\n');

    const result = await runAgentLLM({
      provider: args.provider,
      model: args.model,
      parameters: { responseFormat: 'json', thinkingEnabled: false },
      messages: buildSimpleMessages(SYSTEM, user),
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
        stage: 'exploration',
        runId: args.runId ?? null,
      },
    });

    if (!result.ok) {
      args.onError?.(result.error);
      return fallback(args.task);
    }
    const parsed = safeParseJson<unknown>(result.value.text);
    if (!parsed.success) return fallback(args.task);
    const validated = ExplorationSchema.safeParse(parsed.parsed);
    if (!validated.success) return fallback(args.task);
    return validated.data as ExplorationResult;
  }
}

function fallback(task: string): ExplorationResult {
  return {
    // Keep the fallback description free of orchestration jargon: this summary
    // is control-plane metadata and must never read like a domain constraint.
    summary: 'One cohesive work region.',
    regions: [{ id: 'r1', title: 'Implementation', objective: task, workScore: 10 }],
    boundaries: [],
    unresolvedQuestions: [],
  };
}
