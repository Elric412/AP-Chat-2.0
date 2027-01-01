/**
 * Weekly scoreboard. Numbers are computed from the ledger, never self-reported.
 */

import { Ledger } from './ledger';
import { checkInvariants } from './invariants';
import { AttentionPolicy } from './attention';
import { TERMINAL_STATES, type Commitment } from './types';

export interface Scoreboard {
  commitmentsCreated: number;
  commitmentsClosed: number;
  closureRate: number;
  p50TimeToCloseMs: number;
  p95TimeToCloseMs: number;
  humanMinutes: number;
  interruptPrecision: number;
  planRejectionRate: number;
  incidents: number;
  guardRecall: number | null;
  cacheHitRate: number;
  costPerClosedUsd: number;
  orphanViolations: number;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function computeScoreboard(
  ledger: Ledger,
  options: { guardRecall?: number | null; attention?: AttentionPolicy; userId?: string; since?: number } = {},
): Scoreboard {
  const commitments = ledger.listCommitments();
  const delivered = commitments.filter(
    (commitment) => commitment.state === 'delivered' || commitment.state === 'closed',
  );
  const times = delivered
    .map((commitment) => {
      const closedAt = commitment.closedAt ?? commitment.createdAt;
      return Math.max(0, closedAt - commitment.createdAt);
    })
    .filter((value) => Number.isFinite(value));
  const usage = ledger.totalUsage();
  const costByCommitment = new Map<string, number>();
  for (const commitment of commitments) costByCommitment.set(commitment.id, ledger.usageFor(commitment.id).costUsd);
  const totalCost = [...costByCommitment.values()].reduce((sum, value) => sum + value, 0);
  const decisions = ledger.listDecisions({});
  const planDecisions = decisions.filter((decision) => decision.kind === 'plan' && decision.status !== 'open');
  const rejectedPlans = planDecisions.filter(
    (decision) => decision.status === 'rejected' || decision.optionId === 'edit',
  ).length;
  const incidents = ledger
    .listCommitments()
    .reduce((sum, commitment) => sum + ledger.getTrust(commitment.ownerUser, commitment.envelope.maxEffectClass).incidents, 0);
  const attention = options.attention ?? new AttentionPolicy({ ledger });
  const precision = attention.interruptPrecision(options.userId ?? 'default-user', options.since ?? 0);
  const violations = checkInvariants(ledger);
  const humanMs = decisions.length * 30_000;

  return {
    commitmentsCreated: commitments.length,
    commitmentsClosed: delivered.length,
    closureRate: commitments.length === 0 ? 0 : delivered.length / commitments.length,
    p50TimeToCloseMs: percentile(times, 50),
    p95TimeToCloseMs: percentile(times, 95),
    humanMinutes: humanMs / 60_000,
    interruptPrecision: precision.precision,
    planRejectionRate: planDecisions.length === 0 ? 0 : rejectedPlans / planDecisions.length,
    incidents,
    guardRecall: options.guardRecall ?? null,
    cacheHitRate: usage.inputTokens === 0 ? 0 : usage.cachedInputTokens / usage.inputTokens,
    costPerClosedUsd: delivered.length === 0 ? totalCost : totalCost / delivered.length,
    orphanViolations: violations.filter((violation) => violation.id === 'I1').length,
  };
}

export function formatScoreboard(scoreboard: Scoreboard): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  return [
    `closure rate      ${pct(scoreboard.closureRate)} (${scoreboard.commitmentsClosed}/${scoreboard.commitmentsCreated})`,
    `time to close     p50 ${(scoreboard.p50TimeToCloseMs / 1000).toFixed(1)}s  p95 ${(scoreboard.p95TimeToCloseMs / 1000).toFixed(1)}s`,
    `human minutes     ${scoreboard.humanMinutes.toFixed(1)}`,
    `interrupt prec.   ${pct(scoreboard.interruptPrecision)}`,
    `plan rejection    ${pct(scoreboard.planRejectionRate)}`,
    `incidents         ${scoreboard.incidents}`,
    `guard recall      ${scoreboard.guardRecall === null ? 'n/a' : pct(scoreboard.guardRecall)}`,
    `cache hit rate    ${pct(scoreboard.cacheHitRate)}`,
    `cost per closed   $${scoreboard.costPerClosedUsd.toFixed(4)}`,
    `orphan violations ${scoreboard.orphanViolations}`,
  ].join('\n');
}

export function isTerminal(commitment: Commitment): boolean {
  return TERMINAL_STATES.includes(commitment.state);
}
