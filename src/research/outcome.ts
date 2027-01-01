/**
 * Deterministic research outcome evaluation.
 *
 * One authoritative classification of what a research run actually
 * established. Downstream adapters (skills telemetry, APNI, RLM,
 * effectiveness, continual learning) read this result instead of deriving a
 * stronger outcome from a single "there is a supported claim" boolean.
 *
 * The evaluator reuses the existing evidence semantics (claim statuses,
 * independent origins, contradiction records) and never invents a second
 * verification algorithm.
 */

import type {
  ClaimStatus,
  ContradictionRecord,
  ResearchClaim,
  ResearchFinalizationState,
  ResearchRunState,
  ResearchSource,
  VerificationRequirement,
} from './types';
import { isTimeSensitiveContract, passageSupportsClaim } from './evidence';

export type ResearchExecutionLifecycle = 'completed' | 'failed' | 'aborted' | 'incomplete';

export type ResearchEvidenceOutcome =
  | 'no_usable_evidence'
  | 'provisionally_supported'
  | 'verification_satisfied'
  | 'contested'
  | 'incomplete_inconclusive';

export type ResearchCitationIntegrity = 'verified' | 'partial' | 'failed' | 'not_assessed';

export interface ResearchClaimEvidenceSummary {
  total: number;
  proposed: number;
  supported: number;
  independentlyVerified: number;
  contested: number;
  refuted: number;
  unresolved: number;
  stale: number;
  superseded: number;
  criticalTotal: number;
  criticalIndependentlyVerified: number;
}

export interface ResearchRequirementResult {
  kind: VerificationRequirement['kind'];
  appliesTo: VerificationRequirement['appliesTo'];
  minimumEvidence: number;
  applicableClaims: number;
  satisfiedClaims: number;
  satisfied: boolean;
  reason: string;
}

export interface ResearchOutcomeAssessment {
  lifecycle: ResearchExecutionLifecycle;
  /** The execution produced a result; independent of whether findings are verified. */
  executionCompleted: boolean;
  /** True only when the contract's verification requirements and completion criteria hold. */
  verificationSatisfied: boolean;
  evidenceOutcome: ResearchEvidenceOutcome;
  claims: ResearchClaimEvidenceSummary;
  requirements: ResearchRequirementResult[];
  citationIntegrity: ResearchCitationIntegrity;
  /** Claims whose cited source is accessible and whose stored passage still contains the statement. */
  traceableCitations: number;
  claimCoverage: number | null;
  contradictionsResolved: boolean;
  unresolvedMaterialContradictions: number;
  completion: {
    evaluated: boolean;
    complete: boolean;
    gaps: string[];
    finalization: ResearchFinalizationState | null;
  };
  reasons: string[];
}

export interface EvaluateResearchOutcomeOptions {
  aborted?: boolean;
  failed?: boolean;
}

function emptySummary(): ResearchClaimEvidenceSummary {
  return {
    total: 0,
    proposed: 0,
    supported: 0,
    independentlyVerified: 0,
    contested: 0,
    refuted: 0,
    unresolved: 0,
    stale: 0,
    superseded: 0,
    criticalTotal: 0,
    criticalIndependentlyVerified: 0,
  };
}

function isUsableStatus(status: ClaimStatus): boolean {
  return status === 'supported' || status === 'verified';
}

function summarizeClaims(claims: readonly ResearchClaim[]): ResearchClaimEvidenceSummary {
  const summary = emptySummary();
  summary.total = claims.length;
  for (const claim of claims) {
    switch (claim.status) {
      case 'proposed': summary.proposed += 1; break;
      case 'supported': summary.supported += 1; break;
      case 'verified': summary.independentlyVerified += 1; break;
      case 'contested': summary.contested += 1; break;
      case 'refuted': summary.refuted += 1; break;
      case 'unresolved': summary.unresolved += 1; break;
      case 'stale': summary.stale += 1; break;
      case 'superseded': summary.superseded += 1; break;
    }
    if (claim.critical) {
      summary.criticalTotal += 1;
      if (claim.status === 'verified') summary.criticalIndependentlyVerified += 1;
    }
  }
  return summary;
}

/**
 * Distinct original publications behind a claim. Mirrors EvidenceGraph's rule:
 * the claim's own source plus corroborated sources, following SUPPORTS and
 * CORROBORATES edges, counted by originKey so multiple URLs from one origin
 * never inflate corroboration.
 */
function originKeysForClaim(
  claim: ResearchClaim,
  claimsById: ReadonlyMap<string, ResearchClaim>,
  sourcesById: ReadonlyMap<string, ResearchSource>,
  edges: ResearchRunState['evidence']['edges'],
  options: { accessibleOnly: boolean },
): Set<string> {
  const sourceIds = new Set<string>([claim.sourceId, ...claim.corroboratedBySourceIds]);
  for (const edge of edges) {
    if (edge.to !== claim.id && edge.from !== claim.id) continue;
    if (edge.kind !== 'SUPPORTS' && edge.kind !== 'CORROBORATES') continue;
    const otherId = edge.from === claim.id ? edge.to : edge.from;
    const otherClaim = claimsById.get(otherId);
    if (otherClaim) {
      sourceIds.add(otherClaim.sourceId);
      continue;
    }
    if (sourcesById.has(otherId)) sourceIds.add(otherId);
  }
  const origins = new Set<string>();
  for (const sourceId of sourceIds) {
    const source = sourcesById.get(sourceId);
    if (!source) continue;
    if (options.accessibleOnly && source.accessible === false) continue;
    origins.add(source.originKey || source.id);
  }
  return origins;
}

function isMaterialContradiction(
  record: ContradictionRecord,
  claimsById: ReadonlyMap<string, ResearchClaim>,
): boolean {
  if (record.resolved) return false;
  const relevant = (claimId: string): boolean => {
    const claim = claimsById.get(claimId);
    if (!claim) return true;
    return claim.status !== 'refuted' && claim.status !== 'superseded';
  };
  return record.claimIds.every(relevant);
}

interface RequirementContext {
  claimsById: ReadonlyMap<string, ResearchClaim>;
  sourcesById: ReadonlyMap<string, ResearchSource>;
  edges: ResearchRunState['evidence']['edges'];
  timeSensitive: boolean;
  materialContradictions: readonly ContradictionRecord[];
}

function requirementAppliesTo(requirement: VerificationRequirement, claim: ResearchClaim): boolean {
  if (requirement.appliesTo === 'critical') return claim.critical;
  return claim.status !== 'superseded';
}

function claimSatisfiesRequirement(
  requirement: VerificationRequirement,
  claim: ResearchClaim,
  context: RequirementContext,
): boolean {
  const minimum = Math.max(1, requirement.minimumEvidence);
  const graphOrigins = originKeysForClaim(claim, context.claimsById, context.sourcesById, context.edges, { accessibleOnly: false });
  const accessibleOrigins = originKeysForClaim(claim, context.claimsById, context.sourcesById, context.edges, { accessibleOnly: true });
  const source = context.sourcesById.get(claim.sourceId);

  switch (requirement.kind) {
    case 'claim_support': {
      if (!isUsableStatus(claim.status)) return false;
      const evidenceItems = Math.max(1, graphOrigins.size);
      return evidenceItems >= minimum;
    }
    case 'accessibility': {
      if (!source || source.accessible !== true) return false;
      return accessibleOrigins.size >= minimum;
    }
    case 'independent_corroboration': {
      if (!isUsableStatus(claim.status)) return false;
      return graphOrigins.size >= minimum;
    }
    case 'temporal': {
      if (claim.status === 'stale') return false;
      if (context.timeSensitive && !source?.publishedAt) return false;
      if (minimum <= 1) return true;
      const datedOrigins = new Set<string>();
      const candidates = new Set<string>([claim.sourceId, ...claim.corroboratedBySourceIds]);
      for (const sourceId of candidates) {
        const candidate = context.sourcesById.get(sourceId);
        if (!candidate || candidate.accessible === false || !candidate.publishedAt) continue;
        datedOrigins.add(candidate.originKey || candidate.id);
      }
      return datedOrigins.size >= minimum;
    }
    case 'contradiction': {
      if (claim.status === 'contested') return false;
      return !context.materialContradictions.some((record) => record.claimIds.includes(claim.id));
    }
    default:
      return false;
  }
}

function evaluateRequirements(
  requirements: readonly VerificationRequirement[],
  claims: readonly ResearchClaim[],
  context: RequirementContext,
): ResearchRequirementResult[] {
  return requirements.map((requirement) => {
    const applicable = claims.filter((claim) => requirementAppliesTo(requirement, claim));
    const satisfiedClaims = applicable.filter((claim) => claimSatisfiesRequirement(requirement, claim, context)).length;
    const satisfied = satisfiedClaims === applicable.length;
    const reason = applicable.length === 0
      ? `No ${requirement.appliesTo === 'critical' ? 'critical' : 'applicable'} claims for ${requirement.kind}; requirement is vacuous.`
      : satisfied
        ? `${satisfiedClaims}/${applicable.length} applicable claims satisfy ${requirement.kind} (minimum ${requirement.minimumEvidence}).`
        : `${satisfiedClaims}/${applicable.length} applicable claims satisfy ${requirement.kind}; ${requirement.minimumEvidence} evidence item(s) required.`;
    return {
      kind: requirement.kind,
      appliesTo: requirement.appliesTo,
      minimumEvidence: requirement.minimumEvidence,
      applicableClaims: applicable.length,
      satisfiedClaims,
      satisfied,
      reason,
    };
  });
}

function citationIntegrityFor(
  claims: readonly ResearchClaim[],
  sourcesById: ReadonlyMap<string, ResearchSource>,
  passagesById: ReadonlyMap<string, { text: string }>,
): { integrity: ResearchCitationIntegrity; traceable: number } {
  if (claims.length === 0) return { integrity: 'not_assessed', traceable: 0 };
  let traceable = 0;
  for (const claim of claims) {
    const source = sourcesById.get(claim.sourceId);
    const passage = passagesById.get(claim.passageId);
    if (source?.accessible === true && passage && passageSupportsClaim(claim, passage.text)) {
      traceable += 1;
    }
  }
  const integrity: ResearchCitationIntegrity = traceable === claims.length
    ? 'verified'
    : traceable === 0
      ? 'failed'
      : 'partial';
  return { integrity, traceable };
}

/**
 * Evaluate a finished research run. Missing or unreadable evidence can only
 * produce an unknown/failed classification; it never yields verified success.
 */
export function evaluateResearchOutcome(
  run: ResearchRunState | null | undefined,
  options: EvaluateResearchOutcomeOptions = {},
): ResearchOutcomeAssessment {
  if (!run) {
    const aborted = options.aborted === true;
    return {
      lifecycle: aborted ? 'aborted' : 'failed',
      executionCompleted: false,
      verificationSatisfied: false,
      evidenceOutcome: 'no_usable_evidence',
      claims: emptySummary(),
      requirements: [],
      citationIntegrity: 'not_assessed',
      traceableCitations: 0,
      claimCoverage: null,
      contradictionsResolved: false,
      unresolvedMaterialContradictions: 0,
      completion: { evaluated: false, complete: false, gaps: [], finalization: null },
      reasons: ['No research evidence state was available.'],
    };
  }

  const claims = run.evidence?.claims ?? [];
  const sources = run.evidence?.sources ?? [];
  const passages = run.evidence?.passages ?? [];
  const edges = run.evidence?.edges ?? [];
  const contradictions = run.evidence?.contradictions ?? [];
  const contract = run.contract;
  const verificationRequirements = contract?.verificationRequirements ?? [];
  const claimsById = new Map(claims.map((claim) => [claim.id, claim] as const));
  const sourcesById = new Map(sources.map((source) => [source.id, source] as const));
  const passagesById = new Map(passages.map((passage) => [passage.id, passage] as const));

  const summary = summarizeClaims(claims);
  const materialContradictions = contradictions.filter((record) => isMaterialContradiction(record, claimsById));
  const contradictionsResolved = contradictions.every((record) => record.resolved === true);
  const timeSensitive = contract?.scope ? isTimeSensitiveContract(contract) : false;

  const requirementContext: RequirementContext = {
    claimsById,
    sourcesById,
    edges,
    timeSensitive,
    materialContradictions,
  };
  const requirements = evaluateRequirements(verificationRequirements, claims, requirementContext);

  const aborted = options.aborted === true || run.stage === 'cancelled';
  const failed = options.failed === true || run.stage === 'failed';
  const executionCompleted = !aborted && !failed
    && run.stage !== 'failed'
    && run.stage !== 'cancelled'
    && run.stage !== 'paused';
  const completionEvaluated = run.completion !== undefined;
  const completionComplete = run.completion?.complete === true;
  const finalization = run.finalization?.state ?? null;
  const finalizationSatisfied = finalization === null || finalization === 'complete';

  const lifecycle: ResearchExecutionLifecycle = aborted
    ? 'aborted'
    : failed
      ? 'failed'
      : run.stage === 'paused' || !completionEvaluated || !completionComplete
        ? 'incomplete'
        : 'completed';

  const usableClaims = summary.supported + summary.independentlyVerified;
  const contestedOrContradicted = materialContradictions.length > 0
    || summary.contested > 0
    || summary.refuted > 0;
  const requirementsSatisfied = requirements.every((requirement) => requirement.satisfied);

  const citation = citationIntegrityFor(claims, sourcesById, passagesById);
  const verificationSatisfied = lifecycle === 'completed'
    && executionCompleted
    && finalizationSatisfied
    && requirementsSatisfied
    && citation.integrity === 'verified'
    && summary.total > 0
    && summary.independentlyVerified > 0
    && materialContradictions.length === 0;

  let evidenceOutcome: ResearchEvidenceOutcome;
  if (summary.total === 0 || (usableClaims === 0 && summary.contested === 0)) {
    evidenceOutcome = 'no_usable_evidence';
  } else if (contestedOrContradicted) {
    evidenceOutcome = 'contested';
  } else if (verificationSatisfied) {
    evidenceOutcome = 'verification_satisfied';
  } else if (lifecycle !== 'completed' || !finalizationSatisfied) {
    evidenceOutcome = 'incomplete_inconclusive';
  } else if (usableClaims > 0) {
    evidenceOutcome = 'provisionally_supported';
  } else {
    evidenceOutcome = 'incomplete_inconclusive';
  }

  const reasons: string[] = [];
  if (aborted) reasons.push('The research execution was aborted before completion.');
  if (failed) reasons.push(run.error ? `The research execution failed: ${run.error}` : 'The research execution failed.');
  if (!completionEvaluated) reasons.push('Research completion criteria were never evaluated.');
  if (completionEvaluated && !completionComplete) {
    reasons.push(`Research completion criteria are unmet: ${(run.completion?.gaps ?? []).join('; ') || 'no details reported'}.`);
  }
  if (!finalizationSatisfied) reasons.push(`Research finalization state is ${finalization}.`);
  for (const requirement of requirements) {
    if (!requirement.satisfied) reasons.push(requirement.reason);
  }
  if (summary.total > 0 && summary.independentlyVerified === 0) {
    reasons.push('No claim reached independent verification; findings remain provisional.');
  }
  if (materialContradictions.length > 0) {
    reasons.push(`${materialContradictions.length} material contradiction(s) remain unresolved.`);
  }

  return {
    lifecycle,
    executionCompleted,
    verificationSatisfied,
    evidenceOutcome,
    claims: summary,
    requirements,
    citationIntegrity: citation.integrity,
    traceableCitations: citation.traceable,
    claimCoverage: summary.total === 0 ? null : usableClaims / summary.total,
    contradictionsResolved,
    unresolvedMaterialContradictions: materialContradictions.length,
    completion: {
      evaluated: completionEvaluated,
      complete: completionComplete,
      gaps: [...(run.completion?.gaps ?? [])],
      finalization,
    },
    reasons,
  };
}
