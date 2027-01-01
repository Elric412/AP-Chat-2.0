/**
 * Adaptive context budget allocation.
 *
 * The allocator solves a bounded selection problem: maximize expected value per
 * token, under a hard input budget, with mandatory components, per-category
 * caps and a diversity penalty. Relevance alone is not enough — a security
 * constraint has a high omission risk even when its topical relevance is low.
 *
 * Mandatory context is admitted before anything optional. If it cannot fit, the
 * allocator fails with a conflict that names the components. It never silently
 * drops a required instruction to make room for retrieval.
 */

import type {
  BudgetAllocation,
  ContextCandidate,
  ContextSourceType,
  Freshness,
  OmittedCandidate,
} from './types';

export interface BudgetRequest {
  readonly candidates: readonly ContextCandidate[];
  /** Tokens available for optional+mandatory input after reserves. */
  readonly budgetTokens: number;
  /** Hard caps per source type, in tokens. */
  readonly categoryCaps?: Partial<Record<ContextSourceType, number>>;
  /** A stable-prefix component is cheaper to reuse on the next turn. */
  readonly preferCacheStable?: boolean;
  /** Mandatory types that must be present even if not flagged. */
  readonly mandatorySourceTypes?: readonly ContextSourceType[];
}

export interface UtilitySignals {
  readonly relevance: number;
  readonly value: number;
  readonly evidenceQuality: number;
  readonly omissionRisk: number;
  readonly redundancy: number;
  readonly freshness: Freshness;
  readonly cacheBonus: number;
  readonly tokens: number;
}

const FRESHNESS_WEIGHT: Record<ContextCandidate['freshness'], number> = {
  fresh: 1,
  aging: 0.7,
  stale: 0.3,
  unknown: 0.45,
};

/**
 * Utility per token. The exponent controls diminishing returns: doubling a
 * component's size must more than double its value to be worth it.
 */
export function utilityPerToken(signals: UtilitySignals): number {
  const quality =
    signals.value * 0.35 +
    signals.relevance * 0.25 +
    signals.evidenceQuality * 0.2 +
    signals.omissionRisk * 0.2;
  const adjusted = quality * FRESHNESS_WEIGHT[signals.freshness];
  const withDiversity = Math.max(0, adjusted * (1 - signals.redundancy * 0.5));
  const withCache = withDiversity * (1 + signals.cacheBonus);
  const characters = Math.max(1, signals.tokens);
  return (withCache * 100) / Math.pow(characters, 0.55);
}

function isMandatory(candidate: ContextCandidate, types: readonly ContextSourceType[]): boolean {
  return candidate.mandatory || types.includes(candidate.sourceType);
}

function redundancyAgainst(
  candidate: ContextCandidate,
  admitted: readonly ContextCandidate[],
): number {
  let worst = candidate.redundancy;
  for (const other of admitted) {
    if (other.id === candidate.id) continue;
    if (other.contentHash === candidate.contentHash) worst = Math.max(worst, 1);
    else if (other.sourceType === candidate.sourceType) worst = Math.max(worst, 0.35);
  }
  return Math.min(1, worst);
}

export function allocateContextBudget(request: BudgetRequest): BudgetAllocation {
  const budget = Math.max(0, Math.floor(request.budgetTokens));
  const mandatoryTypes = request.mandatorySourceTypes ?? [];
  const bySource: Record<string, number> = {};
  const included: ContextCandidate[] = [];
  const omitted: OmittedCandidate[] = [];

  const mandatory: ContextCandidate[] = [];
  const optional: ContextCandidate[] = [];
  for (const candidate of request.candidates) {
    if (isMandatory(candidate, mandatoryTypes)) mandatory.push(candidate);
    else optional.push(candidate);
  }

  let used = 0;
  let mandatoryTokens = 0;
  const overCap = new Set<string>();

  for (const candidate of mandatory) {
    const key = candidate.sourceType;
    const cap = request.categoryCaps?.[key];
    const current = bySource[key] ?? 0;
    if (cap !== undefined && current + candidate.tokens > cap && !candidate.mandatory) {
      overCap.add(candidate.id);
      omitted.push({ id: candidate.id, reason: `mandatory ${key} exceeds its category cap of ${cap} tokens`, tokens: candidate.tokens });
      continue;
    }
    used += candidate.tokens;
    mandatoryTokens += candidate.tokens;
    bySource[key] = current + candidate.tokens;
    included.push(candidate);
  }

  if (used > budget) {
    return {
      ok: false,
      budgetTokens: budget,
      usedTokens: used,
      mandatoryTokens,
      included,
      omitted,
      conflict: `Mandatory context needs ${used} tokens but only ${budget} are available. Required sources: ${mandatory.map((c) => c.id).join(', ')}. Reduce optional disclosure or choose a model with a larger window.`,
      bySource,
    };
  }

  const ranked = optional
    .filter((candidate) => !overCap.has(candidate.id))
    .map((candidate) => {
      const redundancy = redundancyAgainst(candidate, included);
      return {
        candidate,
        redundancy,
        score: utilityPerToken({
          relevance: candidate.relevance,
          value: candidate.value,
          evidenceQuality: candidate.evidenceQuality,
          omissionRisk: candidate.omissionRisk,
          redundancy,
          freshness: candidate.freshness,
          cacheBonus: request.preferCacheStable === true && candidate.cacheStability === 'stable' ? 0.08 : 0,
          tokens: candidate.tokens,
        }),
      };
    })
    .sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id));

  for (const entry of ranked) {
    const { candidate } = entry;
    if (candidate.tokens === 0) continue;
    if (used + candidate.tokens > budget) {
      omitted.push({ id: candidate.id, reason: 'over budget after higher-utility sources were admitted', tokens: candidate.tokens });
      continue;
    }
    const cap = request.categoryCaps?.[candidate.sourceType];
    const current = bySource[candidate.sourceType] ?? 0;
    if (cap !== undefined && current + candidate.tokens > cap) {
      omitted.push({ id: candidate.id, reason: `category cap reached for ${candidate.sourceType}`, tokens: candidate.tokens });
      continue;
    }
    // Redundancy is recomputed against what has actually been admitted, so a
    // duplicate is caught even when both copies were ranked before selection.
    const redundancy = redundancyAgainst(candidate, included);
    if (redundancy >= 0.9) {
      omitted.push({ id: candidate.id, reason: 'duplicates content already admitted', tokens: candidate.tokens });
      continue;
    }
    used += candidate.tokens;
    bySource[candidate.sourceType] = current + candidate.tokens;
    included.push(candidate);
  }

  return {
    ok: true,
    budgetTokens: budget,
    usedTokens: used,
    mandatoryTokens,
    included,
    omitted,
    bySource,
  };
}

/**
 * Default per-category caps for a normal turn. They stop one category from
 * consuming the whole optional share while leaving the total budget in charge.
 */
export function defaultCategoryCaps(budgetTokens: number): Partial<Record<ContextSourceType, number>> {
  return {
    'conversation-history': Math.floor(budgetTokens * 0.45),
    memory: Math.floor(budgetTokens * 0.15),
    'research-evidence': Math.floor(budgetTokens * 0.3),
    'tool-result': Math.floor(budgetTokens * 0.2),
    skill: Math.floor(budgetTokens * 0.15),
    'design-system': Math.floor(budgetTokens * 0.1),
    file: Math.floor(budgetTokens * 0.35),
  };
}
