import type { ToolResult } from '../types/messages';
import type { ResearchRunState } from './types';

/** One conversion used by both server and browser runtimes for the message UI. */
export function toResearchMetadata(run: ResearchRunState): NonNullable<ToolResult['research']> {
  const dossier = run.dossier;
  return {
    runId: run.runId,
    projectId: run.projectId,
    profile: run.profile,
    stage: run.stage,
    objective: run.contract.objective,
    ...(run.completion ? { complete: run.completion.complete, gaps: run.completion.gaps } : {}),
    ...(dossier
      ? {
          summary: dossier.executiveSummary,
          findings: dossier.keyFindings.map((finding) => ({
            claimId: finding.claimId,
            statement: finding.statement,
            status: finding.status,
            sources: finding.sources,
          })),
          contradictions: dossier.contradictions.map((contradiction) => contradiction.description),
          unresolved: dossier.unresolvedQuestions.map((question) => question.question),
          sources: dossier.sources.map((source) => ({
            title: source.title,
            url: source.url,
            domain: source.domain,
            category: source.category,
            independence: source.independence,
            ...(source.publishedAt ? { publishedAt: source.publishedAt } : {}),
          })),
          metrics: dossier.metrics,
        }
      : {}),
  };
}
