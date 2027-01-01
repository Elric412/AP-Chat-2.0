/**
 * Evidence-based multi-model review.
 *
 * Agreement between models is not evidence. A claim becomes `supported` only
 * when a check supports it; a majority without evidence is `unresolved`, and
 * dissent is preserved rather than averaged away. Pairwise judging is scored
 * with the candidate order swapped, because a judge that always prefers the
 * first answer is measuring position, not quality.
 *
 * Model calls live behind `ConsensusModel`, so this module never chooses a
 * provider and stays usable with a single model or a local one.
 */

export type ClaimKind = 'fact' | 'recommendation';

export interface ProposalClaim {
  /** Stable within one proposal; used to attach evidence checks. */
  id: string;
  text: string;
  kind: ClaimKind;
}

export interface ModelProposal {
  modelId: string;
  provider: string;
  claims: ProposalClaim[];
  /** The model declined to answer, or answered only part of the question. */
  abstained?: boolean;
  confidence?: number;
  latencyMs?: number;
}

export type EvidenceResult = 'supports' | 'refutes' | 'inconclusive';

export interface EvidenceCheck {
  claim: string;
  method: string;
  result: EvidenceResult;
  reference: string;
}

export type ClaimStatus = 'supported' | 'refuted' | 'contested' | 'unresolved' | 'abstained';

export interface ClaimAssessment {
  claim: string;
  kind: ClaimKind;
  status: ClaimStatus;
  supporters: string[];
  dissenters: string[];
  evidence: EvidenceCheck[];
  /** `high` only when a deterministic check supports the claim. */
  confidence: 'high' | 'medium' | 'low';
}

export interface ConsensusResult {
  decision: 'conclude' | 'gather_evidence' | 'abstain';
  claims: ClaimAssessment[];
  disagreements: string[];
  /** Proposals that said nothing useful, so their silence is not agreement. */
  abstained: string[];
  assumptions: string[];
  evidenceStrength: 'strong' | 'mixed' | 'weak';
}

export interface ConsensusSignals {
  risk: 'low' | 'moderate' | 'high' | 'critical';
  ambiguity: number;
  verifierUncertainty: number;
  conflictingClaims: number;
}

/**
 * Consensus costs latency and money, so it is reserved for decisions that
 * cannot be settled by one deterministic check.
 */
export function needsConsensus(signals: ConsensusSignals): boolean {
  if (signals.risk === 'high' || signals.risk === 'critical') return true;
  if (signals.conflictingClaims > 0) return true;
  if (signals.ambiguity >= 0.6) return true;
  return signals.verifierUncertainty >= 0.5 && signals.risk === 'moderate';
}

export function normalizeClaim(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Group identical claims across proposals. Exact normalized text is the only
 * merge rule: two paraphrases stay separate, because treating them as one claim
 * would invent agreement the models did not express.
 */
export function assessConsensus(
  proposals: readonly ModelProposal[],
  checks: readonly EvidenceCheck[],
): ConsensusResult {
  const abstained = proposals.filter((proposal) => proposal.abstained === true).map((proposal) => proposal.modelId);
  const active = proposals.filter((proposal) => proposal.abstained !== true);
  const byClaim = new Map<string, { text: string; kind: ClaimKind; supporters: string[] }>();

  for (const proposal of active) {
    for (const claim of proposal.claims) {
      const key = normalizeClaim(claim.text);
      if (!key) continue;
      const bucket = byClaim.get(key) ?? { text: claim.text.trim(), kind: claim.kind, supporters: [] };
      if (!bucket.supporters.includes(proposal.modelId)) bucket.supporters.push(proposal.modelId);
      byClaim.set(key, bucket);
    }
  }

  const checksByClaim = new Map<string, EvidenceCheck[]>();
  for (const check of checks) {
    const key = normalizeClaim(check.claim);
    const bucket = checksByClaim.get(key) ?? [];
    bucket.push(check);
    checksByClaim.set(key, bucket);
  }

  const assessed: ClaimAssessment[] = [];
  for (const [key, bucket] of byClaim) {
    const evidence = checksByClaim.get(key) ?? [];
    const supporters = bucket.supporters;
    const dissenters = active
      .filter((proposal) => !supporters.includes(proposal.modelId))
      .map((proposal) => proposal.modelId);
    const supported = evidence.some((check) => check.result === 'supports');
    const refuted = evidence.some((check) => check.result === 'refutes');
    let status: ClaimStatus;
    let confidence: ClaimAssessment['confidence'];
    if (refuted) {
      status = 'refuted';
      confidence = 'high';
    } else if (supported && dissenters.length === 0) {
      status = 'supported';
      confidence = 'high';
    } else if (supported) {
      status = 'contested';
      confidence = 'medium';
    } else if (dissenters.length > 0) {
      status = 'contested';
      confidence = 'low';
    } else {
      status = 'unresolved';
      confidence = 'low';
    }
    assessed.push({ claim: bucket.text, kind: bucket.kind, status, supporters, dissenters, evidence, confidence });
  }

  // A claim only some models raised, with no counter-claim, is still a claim
  // without evidence. It stays unresolved rather than becoming a conclusion.
  for (const [key, evidence] of checksByClaim) {
    if (byClaim.has(key)) continue;
    if (!evidence.some((check) => check.result === 'supports')) continue;
    assessed.push({
      claim: evidence[0].claim,
      kind: 'fact',
      status: 'supported',
      supporters: [],
      dissenters: [],
      evidence,
      confidence: 'high',
    });
  }

  const unresolved = assessed.filter((item) => item.status === 'unresolved' || item.status === 'contested');
  const strong = assessed.filter((item) => item.status === 'supported' && item.confidence === 'high').length;
  const evidenceStrength: ConsensusResult['evidenceStrength'] =
    assessed.length === 0 ? 'weak' : strong === assessed.length ? 'strong' : strong > 0 ? 'mixed' : 'weak';
  const decision: ConsensusResult['decision'] =
    active.length === 0 ? 'abstain' : unresolved.length === 0 ? 'conclude' : 'gather_evidence';

  return {
    decision,
    claims: assessed,
    disagreements: unresolved.map((item) => item.claim),
    abstained,
    assumptions: [
      'claims are grouped by normalized text, so paraphrases are not merged',
      'model identity is hidden from other models during independent proposal collection',
    ],
    evidenceStrength,
  };
}

// ─── Pairwise judging ─────────────────────────────────────────────────

export interface PairwiseJudgement {
  caseId: string;
  judgeId: string;
  /** Which presentation was chosen, as it appeared on screen. */
  choice: 'first' | 'second' | 'tie';
  /** The order the two candidates were shown in. */
  order: 'ab' | 'ba';
}

export interface JudgeReport {
  judgeId: string;
  cases: number;
  /** Choice after mapping back to candidates, so swapping cancels order. */
  consistent: number;
  positionBiased: number;
  reliable: boolean;
}

/**
 * A judge that keeps picking whichever candidate was shown first is measuring
 * position. Report it instead of averaging the two presentations together.
 */
export function evaluateJudges(judgements: readonly PairwiseJudgement[]): JudgeReport[] {
  const byJudge = new Map<string, PairwiseJudgement[]>();
  for (const judgement of judgements) {
    const list = byJudge.get(judgement.judgeId) ?? [];
    list.push(judgement);
    byJudge.set(judgement.judgeId, list);
  }
  const reports: JudgeReport[] = [];
  for (const [judgeId, rows] of byJudge) {
    const byCase = new Map<string, PairwiseJudgement[]>();
    for (const row of rows) {
      const list = byCase.get(row.caseId) ?? [];
      list.push(row);
      byCase.set(row.caseId, list);
    }
    let consistent = 0;
    let positionBiased = 0;
    for (const caseRows of byCase.values()) {
      const ab = caseRows.find((row) => row.order === 'ab');
      const ba = caseRows.find((row) => row.order === 'ba');
      const pickedA = (row: PairwiseJudgement | undefined): boolean | null =>
        row === undefined || row.choice === 'tie' ? null : row.choice === 'first' === (row.order === 'ab');
      if (!ab || !ba) continue;
      const firstChoice = pickedA(ab);
      const secondChoice = pickedA(ba);
      if (firstChoice === null || secondChoice === null) continue;
      if (firstChoice === secondChoice) consistent += 1;
      else positionBiased += 1;
    }
    const cases = byCase.size;
    reports.push({
      judgeId,
      cases,
      consistent,
      positionBiased,
      // Two comparisons are the minimum that can show order dependence.
      reliable: cases > 0 && positionBiased === 0 && consistent === cases,
    });
  }
  return reports;
}
