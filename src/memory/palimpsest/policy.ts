/**
 * Versioned policy.
 *
 * Everything the control loop is allowed to tune lives here as data: retrieval
 * weights, budgets, thresholds, decay half-lives. Invariants (trust functions,
 * validators, resolver, action gate) are code and are deliberately outside the
 * mutation surface.
 */

import { sha256Hex, stableStringify } from './hash';
import type { Volatility } from './types';

export interface PolicyConfig {
  readonly version: string;
  readonly tiers: { readonly t0MaxTokens: number; readonly t0MaxSessions: number; readonly maxTier: 'T0' | 'T1' | 'T2' | 'T3' };
  readonly retrieval: {
    readonly rrfK: number;
    readonly mmrLambda: number;
    readonly weights: { readonly rrf: number; readonly confidence: number; readonly trust: number; readonly utility: number; readonly attention: number; readonly importance: number };
    readonly attentionHalfLifeDays: Readonly<Record<Volatility, number | null>>;
  };
  readonly sufficiency: { readonly tau1: number };
  readonly pack: {
    readonly interactiveTokens: number;
    readonly standardTokens: number;
    readonly deepTokens: number;
    readonly sections: Readonly<Record<PackSection, number>>;
  };
  readonly extraction: { readonly everyUserTurns: number; readonly idleMinutes: number };
  readonly consolidation: { readonly promoteSupport: number; readonly promoteSessions: number; readonly promoteDays: number; readonly minorityShare: number };
  readonly utility: { readonly gamma: number; readonly negativeWeight: number; readonly clip: number; readonly explorationSlots: number };
  readonly budgets: { readonly writeTokensPerDay: number };
}

export type PackSection =
  | 'standing_constraints'
  | 'core'
  | 'beliefs_procedures'
  | 'state'
  | 'episodes'
  | 'commitments'
  | 'unverified';

export const SECTION_ORDER: readonly PackSection[] = [
  'standing_constraints',
  'core',
  'beliefs_procedures',
  'state',
  'episodes',
  'commitments',
  'unverified',
];

export const DEFAULT_POLICY: PolicyConfig = {
  version: 'palimpsest-policy-1',
  tiers: { t0MaxTokens: 24_000, t0MaxSessions: 150, maxTier: 'T2' },
  retrieval: {
    rrfK: 60,
    mmrLambda: 0.7,
    weights: { rrf: 1, confidence: 0.15, trust: 0.2, utility: 0.15, attention: 0.15, importance: 0.2 },
    attentionHalfLifeDays: { ephemeral: 2, transient: 14, slow: 180, durable: 720, permanent: null },
  },
  sufficiency: { tau1: 0.55 },
  pack: {
    interactiveTokens: 2_000,
    standardTokens: 6_000,
    deepTokens: 9_000,
    sections: {
      standing_constraints: 120,
      core: 300,
      beliefs_procedures: 350,
      state: 550,
      episodes: 450,
      commitments: 100,
      unverified: 120,
    },
  },
  extraction: { everyUserTurns: 6, idleMinutes: 10 },
  consolidation: { promoteSupport: 3, promoteSessions: 2, promoteDays: 7, minorityShare: 0.2 },
  utility: { gamma: 0.5, negativeWeight: 2, clip: 0.15, explorationSlots: 1 },
  budgets: { writeTokensPerDay: 200_000 },
};

export interface PolicyRegistry {
  active: PolicyConfig;
}

/** Policy identity travels with every derived row, so a build is reproducible. */
export function policyVersionId(policy: PolicyConfig): string {
  return `pol_${sha256Hex(stableStringify({ ...policy, version: undefined })).slice(0, 12)}`;
}

/**
 * Validate the tunable surface. Called before a policy can be activated so a
 * malformed config fails at the boundary rather than deep inside recall.
 */
export function validatePolicy(policy: PolicyConfig): void {
  const weights = policy.retrieval.weights;
  for (const [name, value] of Object.entries(weights)) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`policy.retrieval.weights.${name} must be within [0, 1]`);
    }
  }
  if (policy.retrieval.mmrLambda < 0 || policy.retrieval.mmrLambda > 1) {
    throw new Error('policy.retrieval.mmrLambda must be within [0, 1]');
  }
  if (policy.sufficiency.tau1 < 0 || policy.sufficiency.tau1 > 1) {
    throw new Error('policy.sufficiency.tau1 must be within [0, 1]');
  }
  for (const [section, budget] of Object.entries(policy.pack.sections)) {
    if (!Number.isInteger(budget) || budget <= 0) {
      throw new Error(`policy.pack.sections.${section} must be a positive integer`);
    }
  }
  if (policy.extraction.everyUserTurns < 1) {
    throw new Error('policy.extraction.everyUserTurns must be at least 1');
  }
}
