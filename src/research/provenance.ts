/**
 * Research provenance validation and isolation.
 *
 * Shared memory or storage can contain sources from other runs and projects.
 * Before synthesis every source, claim and passage must belong to this run,
 * this project and this contract's questions. Foreign records are excluded and
 * reported; they never silently reach the dossier.
 */

import type { ResearchRunState } from './types';

export type ProvenanceViolationCode =
  | 'foreign_source_run'
  | 'foreign_source_project'
  | 'foreign_claim_run'
  | 'foreign_claim_project'
  | 'orphan_question'
  | 'missing_source'
  | 'missing_passage'
  | 'passage_source_mismatch'
  | 'passage_does_not_contain_claim'
  | 'duplicate_source_family';

export interface ProvenanceViolation {
  readonly code: ProvenanceViolationCode;
  readonly recordId: string;
  readonly message: string;
  /** True when synthesis must exclude the record. */
  readonly exclude: boolean;
}

export interface ResearchProvenanceReport {
  readonly ok: boolean;
  readonly violations: readonly ProvenanceViolation[];
  readonly checkedSources: number;
  readonly checkedClaims: number;
}

export function validateResearchProvenance(run: ResearchRunState): ResearchProvenanceReport {
  const violations: ProvenanceViolation[] = [];
  const sourceById = new Map(run.evidence.sources.map((source) => [source.id, source]));
  const passageById = new Map(run.evidence.passages.map((passage) => [passage.id, passage]));
  const questionIds = new Set(run.contract.subQuestions.map((question) => question.id));

  for (const source of run.evidence.sources) {
    if (source.runId && run.runId && source.runId !== run.runId) {
      violations.push({ code: 'foreign_source_run', recordId: source.id, message: `Source ${source.id} belongs to run ${source.runId}, not ${run.runId}.`, exclude: true });
    }
    if (source.projectId && run.projectId && source.projectId !== run.projectId) {
      violations.push({ code: 'foreign_source_project', recordId: source.id, message: `Source ${source.id} belongs to project ${source.projectId}, not ${run.projectId}.`, exclude: true });
    }
  }

  const families = new Map<string, string>();
  for (const source of run.evidence.sources) {
    const family = source.familyKey;
    if (!family) continue;
    const existing = families.get(family);
    if (existing && existing !== source.id) {
      // Same family is not necessarily contamination, but it is not an
      // independent origin either. Record it so synthesis does not double count.
      violations.push({ code: 'duplicate_source_family', recordId: source.id, message: `Source ${source.id} shares family ${family} with ${existing}.`, exclude: false });
    } else {
      families.set(family, source.id);
    }
  }

  for (const claim of run.evidence.claims) {
    if (claim.runId && run.runId && claim.runId !== run.runId) {
      violations.push({ code: 'foreign_claim_run', recordId: claim.id, message: `Claim ${claim.id} belongs to run ${claim.runId}, not ${run.runId}.`, exclude: true });
    }
    if (claim.projectId && run.projectId && claim.projectId !== run.projectId) {
      violations.push({ code: 'foreign_claim_project', recordId: claim.id, message: `Claim ${claim.id} belongs to project ${claim.projectId}, not ${run.projectId}.`, exclude: true });
    }
    if (!sourceById.has(claim.sourceId)) {
      violations.push({ code: 'missing_source', recordId: claim.id, message: `Claim ${claim.id} cites missing source ${claim.sourceId}.`, exclude: true });
    }
    const passage = passageById.get(claim.passageId);
    if (!passage) {
      violations.push({ code: 'missing_passage', recordId: claim.id, message: `Claim ${claim.id} cites missing passage ${claim.passageId}.`, exclude: true });
    } else if (passage.sourceId !== claim.sourceId) {
      violations.push({ code: 'passage_source_mismatch', recordId: claim.id, message: `Claim ${claim.id} passage belongs to a different source.`, exclude: true });
    }
    if (questionIds.size > 0 && claim.questionId && !questionIds.has(claim.questionId)) {
      violations.push({ code: 'orphan_question', recordId: claim.id, message: `Claim ${claim.id} answers question ${claim.questionId} outside this contract.`, exclude: true });
    }
  }

  return {
    ok: violations.every((violation) => !violation.exclude),
    violations,
    checkedSources: run.evidence.sources.length,
    checkedClaims: run.evidence.claims.length,
  };
}

/**
 * Enforce isolation in place before synthesis. Removes only records with hard
 * provenance failures (other run/project, missing source/passage, orphan
 * question). Returns what was removed so the engine can record it.
 */
export function isolateResearchEvidence(run: ResearchRunState): {
  report: ResearchProvenanceReport;
  removedSourceIds: string[];
  removedClaimIds: string[];
} {
  const report = validateResearchProvenance(run);
  const excludedSources = new Set(
    report.violations.filter((violation) => violation.exclude && violation.code.startsWith('foreign_source')).map((violation) => violation.recordId),
  );
  const excludedClaims = new Set(
    report.violations.filter((violation) => violation.exclude && !violation.code.startsWith('foreign_source')).map((violation) => violation.recordId),
  );

  const removedSourceIds = [...excludedSources].filter((id) => run.evidence.sources.some((source) => source.id === id));
  const removedClaimIds = [...excludedClaims].filter((id) => run.evidence.claims.some((claim) => claim.id === id));

  if (removedSourceIds.length > 0) {
    run.evidence.sources = run.evidence.sources.filter((source) => !excludedSources.has(source.id));
    run.evidence.passages = run.evidence.passages.filter((passage) => !excludedSources.has(passage.sourceId));
  }
  if (removedClaimIds.length > 0) {
    run.evidence.claims = run.evidence.claims.filter((claim) => !excludedClaims.has(claim.id));
    run.evidence.edges = run.evidence.edges.filter(
      (edge) => !excludedClaims.has(edge.from) && !excludedClaims.has(edge.to) && !excludedSources.has(edge.to),
    );
    run.evidence.contradictions = run.evidence.contradictions.filter(
      (contradiction) => contradiction.claimIds.every((id) => !excludedClaims.has(id)),
    );
  }
  return { report, removedSourceIds, removedClaimIds };
}

/** Compact provenance summary for diagnostics: no credentials or raw text. */
export function provenanceSummary(run: ResearchRunState): Record<string, unknown> {
  const report = validateResearchProvenance(run);
  return {
    ok: report.ok,
    checkedSources: report.checkedSources,
    checkedClaims: report.checkedClaims,
    violations: report.violations.map((violation) => ({
      code: violation.code,
      recordId: violation.recordId,
      exclude: violation.exclude,
    })),
  };
}
