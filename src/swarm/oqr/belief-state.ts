import type { Oracle, OracleBelief, OracleStatus } from '../../types/swarm/oqr';

const PRIOR = 0.5;

export class BeliefState {
  private readonly beliefs = new Map<string, OracleBelief>();
  private contradictionCount = 0;
  private unverifiedJudgedCriteria = 0;

  constructor(oracles: Oracle[]) {
    for (const oracle of oracles) {
      this.beliefs.set(oracle.id, {
        oracleId: oracle.id,
        weight: Math.max(0, oracle.weight),
        probabilityPass: PRIOR,
        required: oracle.required,
        source: 'prior',
        deterministicFailure: false,
      });
    }
  }

  get(oracleId: string): OracleBelief | undefined {
    const belief = this.beliefs.get(oracleId);
    return belief ? { ...belief } : undefined;
  }

  all(): OracleBelief[] {
    return Array.from(this.beliefs.values()).map((belief) => ({ ...belief }));
  }

  recordOracleResult(oracleId: string, status: OracleStatus, deterministic: boolean): void {
    const belief = this.beliefs.get(oracleId);
    if (!belief) return;

    if (status === 'passed') belief.probabilityPass = deterministic ? 0.98 : 0.9;
    else if (status === 'failed') belief.probabilityPass = deterministic ? 0.02 : 0.15;
    else if (status === 'error') belief.probabilityPass = 0.35;
    else belief.probabilityPass = PRIOR;

    belief.source = 'oracle_run';
    belief.deterministicFailure = deterministic && status === 'failed' && belief.required;
  }

  recordVerification(oracleId: string, passed: boolean): void {
    const belief = this.beliefs.get(oracleId);
    if (!belief) return;
    belief.probabilityPass = passed ? 0.9 : 0.15;
    belief.source = 'verification';
  }

  setContradictions(count: number): void {
    this.contradictionCount = Math.max(0, count);
  }

  setUnverifiedJudgedCriteria(count: number): void {
    this.unverifiedJudgedCriteria = Math.max(0, count);
  }

  residualRisk(contradictionPenalty = 0.1, judgedPenalty = 0.05): number {
    let risk = 0;
    for (const belief of this.beliefs.values()) {
      risk += belief.weight * (1 - belief.probabilityPass);
    }
    risk += contradictionPenalty * this.contradictionCount;
    risk += judgedPenalty * this.unverifiedJudgedCriteria;
    return Number(risk.toFixed(6));
  }

  hasMandatoryFailure(): boolean {
    return Array.from(this.beliefs.values()).some((belief) => belief.deterministicFailure);
  }

  highestRisk(limit = 3): OracleBelief[] {
    return this.all()
      .sort((a, b) => b.weight * (1 - b.probabilityPass) - a.weight * (1 - a.probabilityPass))
      .slice(0, Math.max(0, limit));
  }
}
