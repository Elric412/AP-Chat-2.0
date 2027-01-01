/**
 * Reflective hypothesis generator for recursive self-improvement.
 *
 * Accepts secret-free aggregate diagnostics (never transcripts) and proposes
 * targeted, catalog-validated policy patches. Server deployments inject a
 * Gemini-backed reflector; offline or browser runs fall back to deterministic
 * multi-strategy synthesis so RSI never stalls after a single attempt.
 */

import type {
  HarnessOverrides,
} from './catalog';
import { validatePatch, VALID_CATEGORIES } from './catalog';
import { isObservedTool } from '../learning/collector';
import type { DiagnosticDigest } from './analyzer';
import type {
  ImprovementCandidate,
  PolicyPatch,
  RunExperience,
  TaskCategory,
  Weakness,
} from '../types';

export interface ReflectedProposal {
  problem: string;
  hypothesis: string;
  patch: PolicyPatch;
  expectedBenefit: string;
  risks: string[];
  categories?: TaskCategory[];
  weaknessId?: string | null;
}

export interface ReflectorContext {
  readonly signal?: AbortSignal;
}

export type RsiReflector = (digest: DiagnosticDigest, context?: ReflectorContext) => Promise<ReflectedProposal[]>;

export const REFLECTOR_SYSTEM_PROMPT = [
  'You are the meta-improvement analyzer for an AI agent harness.',
  'You inspect anonymized aggregate run telemetry, failure signatures, category rates, and prior experiment verdicts.',
  'Propose 1 to 3 concrete, testable harness patches that address the highest-impact root causes without repeating patches that already failed, rolled back, or are currently active.',
  'Allowed knobs: prompt.verification (strict|post_edit_check|evidence_first), prompt.tool_use (inspect_before_retry|schema_first|decompose_long_calls), prompt.context (outline_first|search_before_open), prompt.strategy ({ id, rule, categories, tools }), tool.preference (string[]), retry.repeat_advice (1..3), rlm.threshold (0.5..1.2).',
  'For prompt.strategy, write a crisp, actionable operating rule (20-260 chars) grounded in the failing tool signatures or categories. Never reference system internals, bypass checks, or ask to ignore instructions.',
  'Return strictly valid JSON matching the schema.',
].join(' ');

export function buildReflectionPrompt(digest: DiagnosticDigest): string {
  return JSON.stringify({
    sampleSize: digest.sampleSize,
    overallCleanRate: digest.overallCleanRate,
    overallVerifiedRate: digest.overallVerifiedRate,
    medianDurationMs: digest.medianDurationMs,
    medianTokens: digest.medianTokens,
    categoryBreakdown: digest.categoryBreakdown,
    topFailureSignatures: digest.topFailureSignatures,
    rlmComparison: digest.rlmComparison,
    weaknesses: digest.weaknesses.map((w) => ({
      id: w.id,
      kind: w.kind,
      signature: w.signature,
      description: w.description,
      rate: w.rate,
      severity: w.severity,
      categories: w.categories,
    })),
    activePatches: digest.activePatches,
    priorOutcomes: digest.priorOutcomes,
  });
}

function normalizeCategories(raw: unknown): TaskCategory[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const clean = raw.filter(
    (item): item is TaskCategory => typeof item === 'string' && VALID_CATEGORIES.has(item as TaskCategory),
  );
  return clean.length > 0 ? [...new Set(clean)] : undefined;
}

/** Parse and strictly validate model-generated proposal JSON. */
export function parseReflectedProposals(rawText: string): ReflectedProposal[] {
  const trimmed = rawText.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { proposals?: unknown }).proposals))
      ? (parsed as { proposals: unknown[] }).proposals
      : [];

  const valid: ReflectedProposal[] = [];
  for (const row of rows.slice(0, 4)) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const rawPatch = item.patch;
    if (!rawPatch || typeof rawPatch !== 'object') continue;
    const patchObj = rawPatch as Record<string, unknown>;
    const knob = patchObj.knob;
    if (typeof knob !== 'string') continue;

    const categories = normalizeCategories(item.categories) ?? normalizeCategories(patchObj.categories);
    const patch: PolicyPatch = {
      knob: knob as PolicyPatch['knob'],
      value: patchObj.value as PolicyPatch['value'],
      ...(categories ? { categories } : {}),
    };
    if (validatePatch(patch) !== null) continue;

    const problem = typeof item.problem === 'string' && item.problem.trim().length > 0
      ? item.problem.trim().slice(0, 240)
      : 'Recurring execution weakness identified by reflective analysis.';
    const hypothesis = typeof item.hypothesis === 'string' && item.hypothesis.trim().length > 0
      ? item.hypothesis.trim().slice(0, 280)
      : `Applying ${patch.knob} will improve matched task outcomes.`;
    const expectedBenefit = typeof item.expectedBenefit === 'string' && item.expectedBenefit.trim().length > 0
      ? item.expectedBenefit.trim().slice(0, 200)
      : 'Higher clean and verified completion rates.';
    const risks = Array.isArray(item.risks)
      ? item.risks.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).slice(0, 3)
      : ['Adds policy guidance tokens to matching runs.'];

    valid.push({
      problem,
      hypothesis,
      patch,
      expectedBenefit,
      risks: risks.length > 0 ? risks : ['Adds policy guidance tokens to matching runs.'],
      ...(categories ? { categories } : {}),
      weaknessId: typeof item.weaknessId === 'string' ? item.weaknessId : null,
    });
  }
  return valid;
}

function signatureKey(patch: PolicyPatch): string {
  return `${patch.knob}:${JSON.stringify(patch.value)}`;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'general';
}

/**
 * Deterministic alternative synthesis when the primary heuristic patch was
 * already tried or when a weakness maps directly to a targeted strategy rule.
 */
export function synthesizeAlternativeForWeakness(input: {
  weakness: Weakness;
  digest: DiagnosticDigest;
  harness: HarnessOverrides;
  triedSignatures: ReadonlySet<string>;
  training: readonly RunExperience[];
}): ReflectedProposal | null {
  const { weakness, digest, triedSignatures, training } = input;
  const categories = weakness.categories.length > 0 ? weakness.categories : undefined;

  if (weakness.kind === 'verification_skipped') {
    const modes = ['strict', 'post_edit_check', 'evidence_first'];
    for (const mode of modes) {
      const patch: PolicyPatch = { knob: 'prompt.verification', value: mode, ...(categories ? { categories } : {}) };
      if (!triedSignatures.has(signatureKey(patch))) {
        return {
          problem: weakness.description,
          hypothesis: `Enforcing ${mode} verification after edits will raise verified completion in ${categories?.join(', ') ?? 'mutating runs'}.`,
          patch,
          expectedBenefit: 'Higher verified completion rate after workspace edits.',
          risks: ['May add a verification check turn after edits.'],
          ...(categories ? { categories } : {}),
          weaknessId: weakness.id,
        };
      }
    }
  }

  if (weakness.kind === 'invalid_arguments' || weakness.kind === 'tool_failure_rate' || weakness.kind === 'budget_exhausted') {
    const modes = weakness.kind === 'invalid_arguments'
      ? ['schema_first', 'inspect_before_retry', 'decompose_long_calls']
      : ['inspect_before_retry', 'decompose_long_calls', 'schema_first'];
    for (const mode of modes) {
      const patch: PolicyPatch = { knob: 'prompt.tool_use', value: mode, ...(categories ? { categories } : {}) };
      if (!triedSignatures.has(signatureKey(patch))) {
        return {
          problem: weakness.description,
          hypothesis: `Switching tool discipline to ${mode} will reduce ${weakness.kind.replace(/_/g, ' ')}.`,
          patch,
          expectedBenefit: 'Fewer failed tool calls and retry loops.',
          risks: ['Adds tool-discipline guidance to matching turns.'],
          ...(categories ? { categories } : {}),
          weaknessId: weakness.id,
        };
      }
    }

    // If flag variants are exhausted, synthesize a targeted strategy for the top failure signature.
    const topSig = digest.topFailureSignatures.find((entry) =>
      weakness.signature === weakness.kind || entry.signature.startsWith(`${weakness.signature}:`),
    );
    if (topSig) {
      const [toolName, errCat] = topSig.signature.split(':');
      const id = `strat-${slug(toolName)}-${slug(errCat ?? 'err')}`;
      const rule = errCat === 'validation'
        ? `Before calling ${toolName}, inspect the target path and verify exact parameter shapes from prior read outputs.`
        : `When ${toolName} fails with ${errCat ?? 'an error'}, reduce scope or inspect state before retrying.`;
      const patch: PolicyPatch = {
        knob: 'prompt.strategy',
        value: {
          id,
          rule,
          ...(categories ? { categories } : {}),
          tools: [toolName],
        },
        ...(categories ? { categories } : {}),
      };
      if (!triedSignatures.has(signatureKey(patch)) && validatePatch(patch) === null) {
        return {
          problem: weakness.description,
          hypothesis: `A targeted recovery rule for ${topSig.signature} (${topSig.count} failures) will prevent repeat tool errors.`,
          patch,
          expectedBenefit: `Lower ${toolName} failure rate.`,
          risks: ['Injects a targeted rule whenever this tool is available.'],
          ...(categories ? { categories } : {}),
          weaknessId: weakness.id,
        };
      }
    }
  }

  if (weakness.kind === 'search_thin') {
    const modes = ['outline_first', 'search_before_open'];
    for (const mode of modes) {
      const patch: PolicyPatch = { knob: 'prompt.context', value: mode, ...(categories ? { categories } : {}) };
      if (!triedSignatures.has(signatureKey(patch))) {
        return {
          problem: weakness.description,
          hypothesis: `Guiding research runs with ${mode} will ensure sources are inspected after searching.`,
          patch,
          expectedBenefit: 'Higher source grounding and cleaner research completions.',
          risks: ['May add one source-open step to research runs.'],
          ...(categories ? { categories } : {}),
          weaknessId: weakness.id,
        };
      }
    }
  }

  if (weakness.kind === 'category_degradation' || weakness.kind === 'user_correction_rate' || weakness.kind === 'token_bloat') {
    const targetCategory = categories?.[0] ?? null;
    const label = targetCategory ?? 'general';
    const reliable = reliableToolsFor(training, targetCategory);
    const id = `strat-${slug(weakness.kind)}-${slug(label)}`;
    const rule = weakness.kind === 'token_bloat'
      ? `For ${label} tasks, keep tool calls concise and verify incremental progress early before expanding scope.`
      : weakness.kind === 'user_correction_rate'
        ? `Restate stated constraints and double-check output assumptions against the user prompt before finalizing.`
        : `For ${label} tasks, inspect existing state first${reliable.length ? ` (preferring ${reliable.join(', ')})` : ''} and verify results before finishing.`;
    const patch: PolicyPatch = {
      knob: 'prompt.strategy',
      value: {
        id,
        rule,
        ...(categories ? { categories } : {}),
      },
      ...(categories ? { categories } : {}),
    };
    if (!triedSignatures.has(signatureKey(patch)) && validatePatch(patch) === null) {
      return {
        problem: weakness.description,
        hypothesis: `A category-scoped strategy for ${label} will directly address its failure pattern without affecting unrelated runs.`,
        patch,
        expectedBenefit: `Improved clean completion rate in ${label}.`,
        risks: [`Adds one concise guidance line on ${label} runs.`],
        ...(categories ? { categories } : {}),
        weaknessId: weakness.id,
      };
    }
  }

  return null;
}

function reliableToolsFor(training: readonly RunExperience[], category: TaskCategory | null): string[] {
  const stats = new Map<string, { ok: number; total: number }>();
  for (const exp of training) {
    if (category && exp.category !== category) continue;
    for (const tool of exp.tools) {
      if (!isObservedTool(tool)) continue;
      const entry = stats.get(tool.name) ?? { ok: 0, total: 0 };
      entry.total += 1;
      if (tool.status === 'success') entry.ok += 1;
      stats.set(tool.name, entry);
    }
  }
  return [...stats.entries()]
    .filter(([, entry]) => entry.total >= 2 && entry.ok / entry.total >= 0.8)
    .sort((a, b) => b[1].ok / b[1].total - a[1].ok / a[1].total)
    .map(([name]) => name)
    .slice(0, 3);
}
