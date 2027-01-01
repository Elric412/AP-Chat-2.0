/**
 * S12 — Hybrid skill router. Heuristic first; escalate to LLM only when the
 * top-2 candidate scores differ by less than 0.15. Falls back to a generalist
 * agent (chosenSkillId: null) on `no_route`.
 */
import { z } from 'zod';
import type { ProviderId } from '../../types/models';
import type {
  ISkillRouter, RouteRequest, RouteDecision, RouteCandidate,
} from '../../types/swarm/routing';
import type { Result } from '../../types/swarm/ids';
import { Ok, Err, assertNever } from '../../types/swarm/ids';
import type { SwarmError } from '../../types/swarm/errors';
import { composeSkills } from '../../engine/skill-composer';
import { runAgentLLM, buildSimpleMessages, PLANNING_STALL_MS, PLANNING_TIMEOUT_MS } from '../agent-llm';
import { safeParseJson } from '../../agent/json-repair';

const LLMRouteSchema = z.object({
  // `chosenSkillIds` is the multi-skill form; `chosenSkillId` is kept so an
  // older model output still parses.
  chosenSkillIds: z.array(z.string()).max(3).optional(),
  chosenSkillId: z.string().nullable().optional(),
  reasoning: z.string().min(1),
});

export interface SkillRouterConfig {
  provider: ProviderId;
  model: string;
  strategy: 'heuristic' | 'llm' | 'hybrid';
  /** The caller's provider key (required on the server, where there is no vault). */
  apiKey?: string;
}

export class SkillRouter implements ISkillRouter {
  constructor(private readonly cfg: SkillRouterConfig) {}

  routeHeuristic(req: RouteRequest): RouteDecision {
    // One node may genuinely need complementary expertise, so the heuristic
    // composes up to two skills instead of forcing a single choice.
    const composition = composeSkills(req.availableSkills.filter((s) => s.enabled), req.instruction, {
      mode: 'swarm',
      maxSkills: 2,
      explicitIds: req.suggestedSkillId ? [req.suggestedSkillId] : [],
    });
    const chosen = composition.selections;
    const unusable = /^(?:disabled|excluded-by-user|missing-required-resource|capability-unavailable|planning-only-skill|explicit-invocation-only)/;
    const normalizeScore = (raw: number): number =>
      Math.round((1 - Math.exp(-Math.max(0, raw) / 10)) * 1000) / 1000;
    const candidates: RouteCandidate[] = [
      ...chosen.map((entry) => ({
        skillId: entry.skill.id,
        role: entry.skill.name,
        score: normalizeScore(entry.score),
        reasons: entry.reasons,
      })),
      ...composition.omitted
        .filter((entry) => entry.score > 0 && !unusable.test(entry.reason))
        .map((entry) => ({
          skillId: entry.id,
          role: entry.name,
          score: normalizeScore(entry.score),
          reasons: [entry.reason],
        })),
    ].slice(0, 5);
    const top = chosen[0];
    return {
      taskId: req.taskId,
      chosenSkillId: top?.skill.id ?? null,
      chosenSkillIds: chosen.map((entry) => entry.skill.id),
      chosenRole: top?.skill.name ?? 'Generalist',
      candidates,
      strategy: 'heuristic',
      composition,
      reasoning: chosen.length > 0
        ? `Composed ${chosen.map((entry) => entry.skill.name).join(' -> ')} (${composition.reasoning})`
        : 'No skill matched; using generalist.',
    };
  }

  async routeLLM(req: RouteRequest, signal: AbortSignal): Promise<Result<RouteDecision, SwarmError>> {
    const enabledSkills = req.availableSkills.filter((s) => s.enabled);
    if (enabledSkills.length === 0) {
      return Ok({
        taskId: req.taskId,
        chosenSkillId: null,
        chosenRole: 'Generalist',
        candidates: [],
        strategy: 'llm',
        reasoning: 'No enabled skills available; using generalist.',
      });
    }
    const catalog = enabledSkills
      .map((s) => {
        const desc = (s.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);
        const owner = s.ownerPluginId ?? s.packageId;
        const scriptCount = s.resourceSummary?.executableCount
          ?? s.files?.filter((f) => f.isExecutable).length
          ?? 0;
        const extras = [
          owner ? `plugin="${owner}"` : '',
          scriptCount > 0 ? `scripts=${scriptCount}` : '',
          desc ? `description="${desc}"` : '',
        ].filter(Boolean).join(' ');
        return `- id="${s.id}" name="${s.name}" category="${s.category}" tags=[${(s.tags ?? []).join(',')}]${extras ? ` ${extras}` : ''}`;
      })
      .join('\n');

    const system = `You select the specialist skills for a sub-task. Choose ZERO, ONE, or SEVERAL skills that are genuinely needed, and combine them when they are complementary (for example a diagnosis skill plus the domain skill). Output STRICT JSON: {"chosenSkillIds":["<id>", ...],"reasoning":"<one sentence>"}. Use an empty array when no skill is a meaningful fit. Do not pick a skill on a keyword alone. No commentary.`;
    const user = `Sub-task instruction:\n${req.instruction}\n\nAvailable skills:\n${catalog}\n\nReturn JSON.`;

    const llm = await runAgentLLM({
      provider: this.cfg.provider,
      apiKey: this.cfg.apiKey,
      model: this.cfg.model,
      parameters: { responseFormat: 'json', thinkingEnabled: false },
      messages: buildSimpleMessages(system, user),
      signal,
      timeoutMs: PLANNING_TIMEOUT_MS,
      stallMs: PLANNING_STALL_MS,
    });
    if (!llm.ok) return Err(llm.error);

    const parsedResult = safeParseJson<unknown>(llm.value.text);
    if (!parsedResult.success) {
      return Err({
        kind: 'invalid_llm_output',
        message: `Router JSON.parse failed: ${parsedResult.error || 'Unknown parse error'}`,
        zodIssues: null,
      });
    }
    const parsed = parsedResult.parsed;
    const safe = LLMRouteSchema.safeParse(parsed);
    if (!safe.success) {
      return Err({ kind: 'invalid_llm_output', message: 'Router schema fail', zodIssues: safe.error.issues });
    }
    const requestedIds = safe.data.chosenSkillIds?.length
      ? safe.data.chosenSkillIds
      : safe.data.chosenSkillId
        ? [safe.data.chosenSkillId]
        : [];
    // The model's choice is treated as an explicit request, then ordered and
    // checked by the same composer the heuristic uses.
    const composition = composeSkills(enabledSkills, req.instruction, {
      mode: 'swarm',
      maxSkills: 3,
      explicitIds: requestedIds,
    });
    const chosen = composition.selections;
    return Ok({
      taskId: req.taskId,
      chosenSkillId: chosen[0]?.skill.id ?? null,
      chosenSkillIds: chosen.map((entry) => entry.skill.id),
      chosenRole: chosen[0]?.skill.name ?? 'Generalist',
      candidates: [],
      strategy: 'llm',
      composition,
      reasoning: safe.data.reasoning,
    });
  }

  async route(req: RouteRequest, signal: AbortSignal): Promise<Result<RouteDecision, SwarmError>> {
    switch (this.cfg.strategy) {
      case 'heuristic':
        return Ok(this.routeHeuristic(req));
      case 'llm':
        return this.routeLLM(req, signal);
      case 'hybrid': {
        const h = this.routeHeuristic(req);
        const [top, second] = h.candidates;
        const closeTie = Boolean(top && second && Math.abs(top.score - second.score) < 0.15);
        const borderlineMiss = !h.chosenSkillId && Boolean(top && top.score >= 0.2);
        const lowConfidence = Boolean(h.composition?.selections[0] && h.composition.selections[0].confidence < 0.55);
        if (!closeTie && !borderlineMiss && !lowConfidence) return Ok({ ...h, strategy: 'hybrid' });
        const llm = await this.routeLLM(req, signal);
        if (!llm.ok) return Ok({ ...h, strategy: 'hybrid', reasoning: `${h.reasoning} (LLM escalation failed)` });
        return Ok({ ...llm.value, strategy: 'hybrid', candidates: h.candidates });
      }
      default:
        return assertNever(this.cfg.strategy);
    }
  }
}
