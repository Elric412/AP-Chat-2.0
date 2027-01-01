import type { OQRAction } from '../../types/swarm/oqr';

const EPSILON_COST = 1e-6;

export class VOIScheduler {
  choose(actions: OQRAction[]): OQRAction | null {
    const admissible = actions.filter((action) => action.admissible);
    if (admissible.length === 0) return null;

    const mandatory = admissible.filter((action) => action.mandatory);
    const pool = mandatory.length > 0 ? mandatory : admissible;

    return [...pool].sort((a, b) => this.score(b) - this.score(a))[0] ?? null;
  }

  score(action: OQRAction): number {
    return action.expectedRiskReduction / Math.max(action.expectedCost, EPSILON_COST);
  }

  shouldStop(
    residualRisk: number,
    residualRiskThreshold: number,
    bestAction: OQRAction | null,
    marginalVOIThreshold: number,
    mandatoryFailure: boolean,
  ): boolean {
    if (mandatoryFailure) return false;
    if (residualRisk <= residualRiskThreshold) return true;
    if (!bestAction) return true;
    if (bestAction.mandatory) return false;
    return this.score(bestAction) < marginalVOIThreshold;
  }
}
