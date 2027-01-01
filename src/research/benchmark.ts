/**
 * Research evaluation metrics.
 *
 * These are mechanical checks over a finished run, not opinions about prose:
 * a supported claim must still be an exact span of its stored passage, its
 * source must be accessible, and coverage must come from claims that survived
 * verification. The benchmark suite uses this module; production telemetry can
 * use the same numbers without importing test code.
 */

import type { ResearchRunState } from './types';

export interface ResearchMetrics {
  questions: number;
  answeredQuestions: number;
  questionCoverage: number;
  claims: number;
  supportedClaims: number;
  /** Supported claims whose statement is still an exact passage span. */
  claimSupport: number;
  /** Supported claims whose source and passage are present and accessible. */
  citationIntegrity: number;
  sources: number;
  independentOrigins: number;
  sharedOriginSources: number;
  contradictions: number;
  temporalSources: number;
  searches: number;
  opens: number;
  seconds: number;
  complete: boolean;
}

function coverageQuestions(run: ResearchRunState): ResearchRunState['contract']['subQuestions'] {
  return run.contract.subQuestions.filter(
    (question) => !/\b(contradict|undermine|refute|refutes|falsif|challenge)\b/i.test(question.question),
  );
}

export function evaluateResearchRun(run: ResearchRunState): ResearchMetrics {
  const claims = run.evidence.claims;
  const supported = claims.filter((claim) => claim.status === 'supported' || claim.status === 'verified');
  const coverage = coverageQuestions(run);
  const answered = new Set(supported.map((claim) => claim.questionId));

  let spanValid = 0;
  let citationValid = 0;
  for (const claim of supported) {
    const passage = run.evidence.passages.find((item) => item.id === claim.passageId);
    const source = run.evidence.sources.find((item) => item.id === claim.sourceId);
    const quote = passage?.text.slice(claim.charRange[0], claim.charRange[1]) ?? '';
    if (quote.trim() && quote.includes(claim.statement)) spanValid += 1;
    if (source?.accessible && passage) citationValid += 1;
  }

  const origins = new Set(run.evidence.sources.map((source) => source.originKey));
  return {
    questions: coverage.length,
    answeredQuestions: coverage.filter((question) => answered.has(question.id)).length,
    questionCoverage: coverage.length === 0 ? 1 : coverage.filter((question) => answered.has(question.id)).length / coverage.length,
    claims: claims.length,
    supportedClaims: supported.length,
    claimSupport: supported.length === 0 ? 1 : spanValid / supported.length,
    citationIntegrity: supported.length === 0 ? 1 : citationValid / supported.length,
    sources: run.evidence.sources.length,
    independentOrigins: origins.size,
    sharedOriginSources: run.evidence.sources.filter((source) => source.independence === 'shared_origin').length,
    contradictions: run.evidence.contradictions.length,
    temporalSources: run.evidence.sources.filter((source) => Boolean(source.publishedAt)).length,
    searches: run.usage.searches,
    opens: run.usage.opens,
    seconds: Math.max(0, Math.round(((run.usage.finishedAt ?? run.updatedAt) - run.usage.startedAt) / 100) / 10),
    complete: run.completion?.complete ?? false,
  };
}
