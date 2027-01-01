/**
 * Mission draft compiler.
 *
 * Turns an understood objective into a validated `MissionDraft`. The model may
 * propose a plan, but this module parses it strictly and hands it to
 * `compileMission`, which owns graph validation (cycles, missing dependencies,
 * duplicates, acceptance coverage). A plan that cannot be validated is refused
 * with a reason instead of being repaired by guesswork.
 */

import { z } from 'zod';
import type { EffectKind } from '../execution/types';
import type { EvidenceStrength } from './types';
import { compileMission, validateObjectiveGraph, type MissionResult } from './mission';
import type { BudgetLimits, Mission, MissionDraft, ObjectiveDraft, SuccessCondition } from './types';
import type { Ports } from './util';
import type { MissionIntentDecision } from './intent';

const evidenceStrengthSchema = z.enum(['observed', 'deterministic', 'independent', 'human']);
const effectSchema = z.enum(['read_only', 'idempotent_write', 'deduplicated_write', 'non_idempotent_write', 'compensatable']);

export const missionPlanSchema = z.object({
  title: z.string().min(1).max(200),
  desiredOutcome: z.string().min(1).max(4_000),
  initialState: z.string().max(2_000).optional(),
  successConditions: z
    .array(
      z.object({
        description: z.string().min(1).max(800),
        kind: z.enum(['artifact', 'check', 'observation', 'human_confirm']),
        minimumEvidence: evidenceStrengthSchema,
        mandatory: z.boolean().default(true),
      }),
    )
    .min(1)
    .max(24),
  objectives: z
    .array(
      z.object({
        key: z.string().min(1).max(80),
        title: z.string().min(1).max(400),
        description: z.string().max(2_000).optional(),
        dependsOn: z.array(z.string().max(80)).max(32).default([]),
        acceptance: z.array(z.string().max(500)).max(16).default([]),
        acceptanceConditionIds: z.array(z.string().max(120)).max(16).default([]),
        maxAttempts: z.number().int().min(1).max(6).optional(),
        minimumEvidence: evidenceStrengthSchema.optional(),
      }),
    )
    .min(1)
    .max(32),
  constraints: z.array(z.string().max(500)).max(32).optional(),
  risks: z.array(z.string().max(500)).max(16).optional(),
  requiredApprovals: z.array(z.string().max(200)).max(12).optional(),
  maxEffect: effectSchema.optional(),
  minimumEvidence: evidenceStrengthSchema.optional(),
  limits: z
    .object({
      tokens: z.number().nonnegative().optional(),
      provider_requests: z.number().nonnegative().optional(),
      tool_calls: z.number().nonnegative().optional(),
      agent_slots: z.number().nonnegative().optional(),
      wall_ms: z.number().nonnegative().optional(),
      cost_micros: z.number().nonnegative().optional(),
    })
    .optional(),
});

export type MissionPlan = z.infer<typeof missionPlanSchema>;

/** Parse model output. Accepts JSON or a single fenced JSON block. */
export function parseMissionPlan(raw: string): { readonly ok: true; readonly plan: MissionPlan } | { readonly ok: false; readonly detail: string } {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced?.[1] ?? raw).trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, detail: 'the plan is not valid JSON' };
  }
  const parsed = missionPlanSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, detail: `invalid plan: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'unknown schema error'}` };
  }
  return { ok: true, plan: parsed.data };
}

/** A plan may not invent a weaker authorization than the router computed. */
export function planWithinDecision(plan: MissionPlan, decision: MissionIntentDecision): { readonly ok: boolean; readonly detail: string } {
  const rank: Record<EffectKind, number> = {
    read_only: 0,
    idempotent_write: 1,
    deduplicated_write: 2,
    non_idempotent_write: 3,
    compensatable: 4,
  };
  const declared = plan.maxEffect ?? 'read_only';
  if (rank[declared] > rank[decision.authorization.maxEffect]) {
    return { ok: false, detail: `plan requests ${declared} beyond the authorized ${decision.authorization.maxEffect}` };
  }
  const missing = decision.authorization.requiredApprovals.filter(
    (approval) => !(plan.requiredApprovals ?? []).includes(approval),
  );
  if (missing.length > 0) {
    return { ok: false, detail: `plan omits required approvals: ${missing.join(', ')}` };
  }
  return { ok: true, detail: 'within authorization' };
}

export function planToDraft(plan: MissionPlan, parentMissionId: string | null = null): MissionDraft {
  const conditions: Array<Omit<SuccessCondition, 'id'>> = plan.successConditions.map((condition) => ({
    description: condition.description,
    kind: condition.kind,
    minimumEvidence: condition.minimumEvidence,
    mandatory: condition.mandatory,
  }));
  const objectives: ObjectiveDraft[] = plan.objectives.map((objective) => ({
    key: objective.key,
    title: objective.title,
    description: objective.description,
    dependsOn: objective.dependsOn,
    acceptance: objective.acceptance,
    acceptanceConditionIds: objective.acceptanceConditionIds,
    maxAttempts: objective.maxAttempts,
    minimumEvidence: objective.minimumEvidence,
  }));
  const limits: Partial<BudgetLimits> | undefined = plan.limits;
  return {
    title: plan.title,
    desiredOutcome: plan.desiredOutcome,
    initialState: plan.initialState,
    successConditions: conditions,
    objectives,
    constraints: plan.constraints,
    risks: plan.risks,
    requiredApprovals: plan.requiredApprovals,
    maxEffect: plan.maxEffect,
    minimumEvidence: plan.minimumEvidence,
    limits,
    parentMissionId,
  };
}

/**
 * Compile a validated mission from a model plan. The plan is checked against
 * the intent decision first, then compiled by the authoritative engine.
 */
export function compilePlanMission(
  plan: MissionPlan,
  decision: MissionIntentDecision,
  ports: Ports,
  identity: { ownerId: string; tenantId: string },
  parentMissionId: string | null = null,
): MissionResult<Mission> {
  const authorized = planWithinDecision(plan, decision);
  if (!authorized.ok) {
    return { ok: false, code: 'unauthorized_plan', detail: authorized.detail };
  }
  return compileMission(planToDraft(plan, parentMissionId), ports, identity);
}

// ── Deterministic draft from an objective ─────────────────────────────────

const SENTENCE_SPLIT = /(?<=[.!?;])\s+|\n+/;
const STEP_SPLIT = /\b(?:then|after that|afterwards|followed by|next|finally|once)\b[,\s]*/i;

function clean(text: string): string {
  return text
    .replace(/^\s*(?:please|can you|could you|i want you to|i need you to)\s+/i, '')
    .replace(/^\s*(?:[-*]|\d+[.)])\s*/, '')
    .trim();
}

function titleCase(text: string): string {
  const first = text.trim();
  if (!first) return 'Objective';
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function keyFor(title: string, index: number): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug ? `${slug}-${index + 1}` : `objective-${index + 1}`;
}

/**
 * Split an objective into independently meaningful steps. Sequential by
 * default: parallel objectives are only produced when the text names distinct
 * investigation targets joined by "and", which the caller marks explicitly.
 */
export function deriveObjectiveSteps(text: string): string[] {
  const sentences = text
    .split(SENTENCE_SPLIT)
    .map(clean)
    .filter((part) => part.length > 2);
  const steps: string[] = [];
  for (const sentence of sentences) {
    const parts = sentence.split(STEP_SPLIT).map(clean).filter((part) => part.length > 2);
    steps.push(...parts);
  }
  const unique = [...new Set(steps)];
  return unique.length > 0 ? unique.slice(0, 12) : [clean(text)].filter(Boolean);
}

export interface AutomaticMissionDraftInput {
  readonly objective: string;
  readonly decision: MissionIntentDecision;
  readonly conversationId: string | null;
  readonly projects?: readonly string[];
}

/**
 * Build a conservative draft from the user objective alone. This exists so a
 * mission can start without a second model call. It does not invent artifact
 * content or verification methods: acceptance comes from the objective text and
 * evidence must come from the kernel's own verdict.
 */
export function draftFromObjective(input: AutomaticMissionDraftInput): {
  readonly ok: true;
  readonly draft: MissionDraft;
} | {
  readonly ok: false;
  readonly detail: string;
} {
  const objective = input.objective.trim();
  if (objective.length < 12) return { ok: false, detail: 'the objective is too short to plan' };
  const steps = deriveObjectiveSteps(objective);
  if (steps.length === 0) return { ok: false, detail: 'no objective could be derived' };
  const title = titleCase(steps[0] ?? objective).slice(0, 120);
  const condition = {
    description: `The stated outcome is delivered: ${objective.slice(0, 400)}`,
    kind: 'check' as const,
    minimumEvidence: 'deterministic' as EvidenceStrength,
    mandatory: true,
  };
  const objectives: ObjectiveDraft[] = steps.map((step, index) => ({
    key: keyFor(step, index),
    title: titleCase(step).slice(0, 180),
    description: step,
    dependsOn: index === 0 ? [] : [keyFor(steps[index - 1] ?? step, index - 1)],
    acceptance: ['The objective is completed and verified by the execution kernel'],
    maxAttempts: 2,
    minimumEvidence: 'deterministic',
  }));
  const draft: MissionDraft = {
    title,
    desiredOutcome: objective,
    initialState: input.conversationId ? `conversation:${input.conversationId}` : 'unknown',
    successConditions: [condition],
    objectives,
    constraints: input.projects && input.projects.length > 0 ? [`project:${input.projects[0]}`] : undefined,
    risks: [],
    requiredApprovals: input.decision.authorization.requiredApprovals,
    maxEffect: input.decision.authorization.maxEffect,
    minimumEvidence: 'deterministic',
    limits: {
      tokens: 400_000,
      provider_requests: 200,
      tool_calls: 200,
      agent_slots: 3,
      wall_ms: 7_200_000,
      cost_micros: 10_000_000,
    },
  };
  return { ok: true, draft };
}

/**
 * Bind compiled success conditions to the final objective. `compileMission`
 * assigns ids (`cond_<n>_<slug>`), so binding happens after compilation and
 * the graph is revalidated. An automatic draft declares one mandatory
 * condition; the last objective owns it, because it runs last.
 */
export function bindConditionsToFinalObjective(mission: Mission): Mission {
  const conditionIds = mission.outcome.successConditions.filter((condition) => condition.mandatory).map((condition) => condition.id);
  if (conditionIds.length === 0) return mission;
  const lastIndex = mission.objectives.length - 1;
  const objectives = mission.objectives.map((objective, index) =>
    index === lastIndex ? { ...objective, acceptanceConditionIds: conditionIds } : objective,
  );
  const validation = validateObjectiveGraph(objectives, mission.outcome);
  return validation.ok ? { ...mission, objectives } : mission;
}

/** Validate a draft before it is compiled, for early API errors. */
export function quickValidateDraft(draft: MissionDraft): { readonly ok: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!draft.title.trim()) errors.push('title is required');
  if (!draft.desiredOutcome.trim()) errors.push('desiredOutcome is required');
  if (draft.successConditions.length === 0) errors.push('at least one success condition is required');
  if (draft.objectives.length === 0) errors.push('at least one objective is required');
  const keys = new Set(draft.objectives.map((objective) => objective.key));
  for (const objective of draft.objectives) {
    for (const dependency of objective.dependsOn ?? []) {
      if (!keys.has(dependency)) errors.push(`objective ${objective.key} depends on missing ${dependency}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export { validateObjectiveGraph };
