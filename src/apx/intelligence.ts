/**
 * Capability intelligence — deterministic provider ranking.
 *
 * This is a *recommendation* layer inside the resolver, not a router. It cannot
 * authorize, cannot widen permissions and cannot switch the provider of an
 * active invocation. It only orders candidates the resolver has already proven
 * eligible, using recorded health and history. No model call is involved, so
 * ordinary resolution stays cheap and reproducible.
 *
 * A learned preference may reorder candidates; policy, permission and scope
 * filtering happen before this module ever sees them.
 */

import type { CapabilityContract, ProviderHealth } from './types';

export interface RankingCandidate {
  providerId: string;
  providerVersion: string;
  kernelToolId: string;
  contract: CapabilityContract;
  health: ProviderHealth;
  priority: number;
  instanceId: string;
}

export interface RankedCandidate extends RankingCandidate {
  score: number;
  reasons: string[];
}

export interface RankingOptions {
  /** Free text from the task, used only for lexical relevance. */
  intentText?: string;
}

const WEIGHTS = {
  relevance: 0.3,
  reliability: 0.3,
  health: 0.2,
  latency: 0.1,
  priority: 0.1,
} as const;

export function reliabilityOf(health: ProviderHealth): number {
  const total = health.invocations;
  if (total === 0) return 0.5;
  const failures = Math.min(health.failures, total);
  return (total - failures) / total;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);
}

/**
 * Lexical relevance: overlap between the task words and the capability's own
 * identity/description. Deliberately conservative — ties fall back to provider
 * id so equal inputs produce equal output on every host.
 */
export function relevanceOf(contract: CapabilityContract, intentText: string | undefined): number {
  if (!intentText) return 0.5;
  const haystack = new Set(tokens(`${contract.id} ${contract.description} ${contract.sideEffect}`));
  const needles = tokens(intentText);
  if (needles.length === 0) return 0.5;
  const hits = needles.filter((token) => haystack.has(token)).length;
  return Math.min(1, hits / Math.max(1, needles.length));
}

function healthScore(health: ProviderHealth): number {
  switch (health.status) {
    case 'healthy':
      return 1;
    case 'degraded':
      return 0.5;
    case 'unavailable':
      return 0;
  }
}

export function scoreCandidate(
  candidate: RankingCandidate,
  options: RankingOptions = {},
): RankedCandidate {
  const relevance = relevanceOf(candidate.contract, options.intentText);
  const reliability = reliabilityOf(candidate.health);
  const health = healthScore(candidate.health);
  const latency = 1 / (1 + Math.max(0, candidate.health.latencyMs) / 1_000);
  const priority = Math.max(0, Math.min(1, candidate.priority));
  const score =
    relevance * WEIGHTS.relevance +
    reliability * WEIGHTS.reliability +
    health * WEIGHTS.health +
    latency * WEIGHTS.latency +
    priority * WEIGHTS.priority;
  const reasons = [
    `relevance ${relevance.toFixed(2)}`,
    `reliability ${reliability.toFixed(2)} (${candidate.health.failures}/${candidate.health.invocations} failed)`,
    `health ${candidate.health.status}`,
    `latency ${Math.round(candidate.health.latencyMs)}ms`,
    `priority ${candidate.priority.toFixed(2)}`,
  ];
  return { ...candidate, score: Number(score.toFixed(6)), reasons };
}

/** Highest score first; provider id breaks ties deterministically. */
export function rankProviders(
  candidates: readonly RankingCandidate[],
  options: RankingOptions = {},
): RankedCandidate[] {
  return candidates
    .map((candidate) => scoreCandidate(candidate, options))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.providerId !== b.providerId) return a.providerId < b.providerId ? -1 : 1;
      return a.providerVersion < b.providerVersion ? -1 : 1;
    });
}

/** Exposed for diagnostics/UI: the exact weights used for a decision. */
export function rankingWeights(): Readonly<typeof WEIGHTS> {
  return WEIGHTS;
}
