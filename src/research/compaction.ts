/**
 * Research context compaction.
 *
 * Research keeps its durable evidence graph as the authority. When a run's
 * context is projected for continuation or synthesis, full source text moves
 * to the bounded context archive and the structured summary keeps only claim
 * provenance, unresolved questions and archive references. Supported and
 * contested claims are never promoted to verified facts by compaction.
 */

import {
  checkSummaryIntegrity,
  parseCompactionSummary,
  renderCompactionNote,
  type CompactionSummary,
  type IntegrityReport,
} from '../context/compaction';
import {
  archiveToolOutput,
  type ContextArchiveStore,
} from '../context/archive';
import { buildPreparedSummary } from '../context/prepare';
import { buildCompactionReport, type CompactionReport } from '../context/policy';
import type { ResearchClaim, ResearchRunState } from './types';

export interface ResearchCompactionResult {
  summary: CompactionSummary;
  note: string;
  archiveIds: string[];
  integrity: IntegrityReport;
  report: CompactionReport;
}

function confidenceFor(claim: ResearchClaim): 'low' | 'medium' | 'high' {
  if (claim.status === 'verified' || claim.status === 'supported') {
    return claim.confidence >= 0.75 ? 'high' : claim.confidence >= 0.45 ? 'medium' : 'low';
  }
  if (claim.status === 'refuted' || claim.status === 'contested') return 'low';
  return claim.confidence >= 0.5 ? 'medium' : 'low';
}

export async function compactResearchContext(
  run: ResearchRunState,
  options: { archiveStore?: ContextArchiveStore; sessionId?: string; contextWindow?: number } = {},
): Promise<ResearchCompactionResult> {
  const sessionId = options.sessionId ?? run.conversationId ?? `research:${run.runId}`;
  const archiveIds: string[] = [];
  const sourceArchiveId = new Map<string, string>();
  const passagesBySource = new Map<string, string[]>();
  for (const passage of run.evidence.passages) {
    const list = passagesBySource.get(passage.sourceId) ?? [];
    list.push(passage.text);
    passagesBySource.set(passage.sourceId, list);
  }
  for (const source of run.evidence.sources.slice(0, 200)) {
    try {
      const sourceText = (passagesBySource.get(source.id) ?? []).join('\n\n').slice(0, 500_000);
      const entry = await archiveToolOutput(
        {
          sessionId,
          branchId: run.runId,
          toolName: 'research:source',
          messageId: `research_source_${source.id}`,
          content: `${source.title}\n${source.canonicalUrl}\n${source.domain}\n\n${sourceText}`,
          sourceRef: source.canonicalUrl,
          metadata: {
            researchRunId: run.runId,
            sourceId: source.id,
            trust: source.trust,
            category: source.category,
          },
        },
        options.archiveStore,
      );
      sourceArchiveId.set(source.id, entry.id);
      archiveIds.push(entry.id);
    } catch {
      // Archival is best-effort; the evidence graph still holds the source record.
    }
  }

  const verifiedClaims = run.evidence.claims.filter((claim) => claim.status === 'verified');
  const supportedClaims = run.evidence.claims.filter((claim) => claim.status === 'supported');
  const unresolvedClaims = run.evidence.claims.filter(
    (claim) => !['verified', 'supported'].includes(claim.status),
  );
  const findings = run.dossier?.sections.flatMap((section) => section.findings) ?? [];
  const unresolvedQuestions = findings
    .filter((finding) => finding.status === 'unresolved' || finding.status === 'contested')
    .map((finding) => finding.statement);
  const gaps = run.completion?.gaps ?? [];
  const contradictions = run.evidence.contradictions.map(
    (contradiction) => `${contradiction.claimIds.join(', ')}: ${contradiction.description}`.slice(0, 400),
  );

  const researchEvidence: NonNullable<CompactionSummary['researchEvidence']> = run.evidence.sources
    .slice(0, 100)
    .map((source) => {
      const claim = run.evidence.claims.find((entry) => entry.sourceId === source.id);
      return {
        id: source.id,
        ...(claim ? { claim: claim.statement.slice(0, 600) } : {}),
        source: source.title.slice(0, 200) || source.domain,
        url: source.canonicalUrl,
        status: claim?.status === 'verified' ? 'verified' as const
          : claim?.status === 'refuted' ? 'refuted' as const
            : 'unverified' as const,
        ...(sourceArchiveId.has(source.id) ? { archiveEntryId: sourceArchiveId.get(source.id)! } : {}),
      };
    });

  const summary = buildPreparedSummary({
    objective: run.contract.objective,
    assistantText: run.dossier?.executiveSummary ?? '',
    toolNames: ['web_search', 'web_open', 'research_evidence'],
    files: [],
    completed: run.stage === 'completed',
    verified: false,
    acceptanceCriteria: run.contract.completionCriteria.map((criterion) => criterion.description),
    constraints: [
      ...run.contract.scope.excluded.map((item) => `Out of scope: ${item}`),
      ...(run.contract.scope.temporalBoundary ? [`Temporal boundary: ${run.contract.scope.temporalBoundary}`] : []),
    ],
    verifiedFacts: verifiedClaims.map((claim) => ({
      fact: claim.statement,
      evidence: [
        `source:${claim.sourceId}`,
        `passage:${claim.passageId}`,
        ...claim.supportingEvidenceIds.slice(0, 4).map((id) => `evidence:${id}`),
      ],
    })),
    unverified: [
      ...supportedClaims.map((claim) => ({
        claim: `${claim.statement} [supported, not independently verified]`,
        confidence: confidenceFor(claim),
        source: `source:${claim.sourceId} passage:${claim.passageId}`,
      })),
      ...unresolvedClaims.map((claim) => ({
        claim: `${claim.statement} [${claim.status}]`,
        confidence: confidenceFor(claim),
        source: `source:${claim.sourceId} passage:${claim.passageId}`,
      })),
    ],
    verification: [
      {
        check: `research claim verification (${run.evidence.claims.length} claims)`,
        status: 'unverified',
      },
      ...(run.evidence.claims.length > 0 && unresolvedClaims.length === 0
        ? [{ check: 'all extracted claims were verified or supported', status: 'passed' as const }]
        : [{ check: 'unresolved or contested claims remain', status: 'failed' as const }]),
    ],
    completedWork: findings.map((finding) => `${finding.status}: ${finding.statement}`),
    activeWork: unresolvedQuestions.length > 0
      ? unresolvedQuestions.map((question) => `Unresolved: ${question}`)
      : ['No unresolved research questions recorded.'],
    failedApproaches: run.warnings.slice().reverse().slice(0, 10),
    nextActions: gaps.length > 0 ? gaps.map((gap) => `Close gap: ${gap}`) : ['Synthesize only claims backed by cited passages.'],
    researchEvidence,
    archiveRefs: archiveIds.slice(0, 40).map((id) => ({
      archiveId: id,
      kind: 'evidence' as const,
      label: 'archived research source',
    })),
    retrievalHints: run.evidence.sources.slice(0, 40).map((source) => ({
      kind: 'query' as const,
      ref: source.canonicalUrl,
    })),
    openQuestions: [...new Set([...unresolvedQuestions, ...gaps])].slice(0, 30),
    contradictions,
    pendingApprovals: run.challenges.filter((challenge) => challenge.status === 'open').map((challenge) => `adversarial:${challenge.id}`),
  });

  const parsed = parseCompactionSummary(summary);
  const integrity = checkSummaryIntegrity(parsed, {
    failedChecks: unresolvedClaims.length > 0 ? ['unresolved or contested claims remain'] : [],
    unverifiedClaims: [
      ...supportedClaims.map((claim) => `${claim.statement} [supported, not independently verified]`),
      ...unresolvedClaims.map((claim) => `${claim.statement} [${claim.status}]`),
    ],
    pendingApprovalIds: run.challenges.filter((challenge) => challenge.status === 'open').map((challenge) => `adversarial:${challenge.id}`),
  });

  const tokensBefore = Math.ceil(
    (run.evidence.passages.reduce((sum, passage) => sum + passage.text.length, 0)
      + JSON.stringify(run.evidence.claims).length) / 4,
  );
  const note = renderCompactionNote(parsed);
  const tokensAfter = Math.ceil(note.length / 4);
  const windowTokens = options.contextWindow ?? Math.max(tokensBefore, tokensAfter) + 4_096;
  const report = buildCompactionReport({
    summary: parsed,
    sessionId,
    branchId: run.runId,
    leafId: `research:${run.checkpoint}`,
    epoch: run.version,
    trigger: 'milestone',
    status: integrity.ok ? 'applied' : 'rejected',
    modelKey: 'research',
    tokensBefore,
    tokensAfter: integrity.ok ? tokensAfter : tokensBefore,
    preservedMessageCount: run.evidence.claims.length,
    archivedMessageCount: archiveIds.length,
    archivedEntryIds: archiveIds,
    headroomAfter: Math.max(0, windowTokens - (integrity.ok ? tokensAfter : tokensBefore)),
    validationOk: integrity.ok,
    validationIssues: integrity.issues,
  });

  return { summary: parsed, note, archiveIds, integrity, report };
}
