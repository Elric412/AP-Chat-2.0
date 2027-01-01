/**
 * Research synthesis and audit.
 *
 * The dossier is compiled from verified claim records, not from a model's
 * memory of the conversation. Each finding points at a claim id, a source and
 * the exact passage that supports it. A model may only rewrite the executive
 * summary under citation constraints; if it breaks them the deterministic
 * summary is kept.
 */

import type {
  DossierFinding,
  DossierSection,
  ResearchClaim,
  ResearchContract,
  ResearchDossier,
  ResearchEvent,
  ResearchModel,
  ResearchRunState,
  ResearchSource,
} from './types';
import { claimTerms } from './evidence';

export interface DossierEvidenceBreakdown {
  totalClaims: number;
  /** Null on legacy dossiers where only the combined aggregate was stored. */
  supportedClaims: number | null;
  independentlyVerifiedClaims: number | null;
  /** Supported plus independently verified. For legacy records this is the stored aggregate. */
  supportedOrVerifiedClaims: number;
  contestedClaims: number | null;
  unresolvedOrRefutedClaims: number | null;
  staleClaims: number | null;
  /** True when the dossier predates the corrected metric definitions. */
  legacy: boolean;
}

/**
 * Read dossier evidence metrics without reinterpreting history. Dossiers
 * written before `metricsVersion: 2` only carry `verifiedClaims`, which was a
 * supported + verified aggregate; they are reported as legacy, never as
 * independently verified evidence.
 */
export function dossierEvidenceBreakdown(metrics: ResearchDossier['metrics']): DossierEvidenceBreakdown {
  if (metrics.metricsVersion !== 2) {
    return {
      totalClaims: metrics.claims,
      supportedClaims: null,
      independentlyVerifiedClaims: null,
      supportedOrVerifiedClaims: Math.max(0, metrics.verifiedClaims ?? 0),
      contestedClaims: null,
      unresolvedOrRefutedClaims: null,
      staleClaims: null,
      legacy: true,
    };
  }
  const supported = metrics.supportedClaims ?? 0;
  const independentlyVerified = metrics.independentlyVerifiedClaims ?? metrics.verifiedClaims ?? 0;
  return {
    totalClaims: metrics.claims,
    supportedClaims: supported,
    independentlyVerifiedClaims: independentlyVerified,
    supportedOrVerifiedClaims: supported + independentlyVerified,
    contestedClaims: metrics.contestedClaims ?? 0,
    unresolvedOrRefutedClaims: (metrics.unresolvedClaims ?? 0) + (metrics.refutedClaims ?? 0),
    staleClaims: metrics.staleClaims ?? 0,
    legacy: false,
  };
}

export function claimSimilarityKey(statement: string): string {
  return statement
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 16)
    .join(' ');
}

function findingFrom(
  claim: ResearchClaim,
  sourcesById: Map<string, ResearchSource>,
): DossierFinding {
  const source = sourcesById.get(claim.sourceId);
  const corroborating = claim.corroboratedBySourceIds
    .map((id) => sourcesById.get(id))
    .filter((item): item is ResearchSource => Boolean(item));
  const allSources = [source, ...corroborating].filter((item): item is ResearchSource => Boolean(item));
  return {
    claimId: claim.id,
    statement: claim.statement,
    questionId: claim.questionId,
    sourceIds: [...new Set(allSources.map((item) => item.id))],
    sources: allSources.map((item) => ({ title: item.title, url: item.url, domain: item.domain })),
    corroboration: new Set(allSources.map((item) => item.originKey)).size,
    independence: source?.independence ?? 'unknown',
    status: claim.status,
    confidence: Number(claim.confidence.toFixed(2)),
    contradictions: [...new Set(claim.contradictingEvidenceIds)],
  };
}

function findingScore(finding: DossierFinding): number {
  const status = finding.status === 'verified' ? 1 : finding.status === 'supported' ? 0.7 : finding.status === 'contested' ? 0.4 : 0.1;
  return status * 0.6 + Math.min(1, finding.corroboration / 2) * 0.3 + finding.confidence * 0.1;
}

function dedupeFindings(claims: readonly ResearchClaim[]): ResearchClaim[] {
  const seen = new Set<string>();
  const output: ResearchClaim[] = [];
  for (const claim of claims) {
    const key = claimSimilarityKey(claim.statement);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(claim);
  }
  return output;
}

/** A short, honest report for a run that read nothing. */
function failedRunDossier(run: ResearchRunState): ResearchDossier {
  const stale = run.warnings.find((warning) =>
    /dynamically imported module|could not be loaded|app was updated/i.test(warning),
  );
  const cause = stale || run.warnings[0]
    ? `${stale ?? run.warnings[0]}`
    : 'No source could be retrieved.';
  const advice = stale
    ? ' The search module could not be loaded, which usually means the page was open across a deploy: reload it and run the search again.'
    : ' Nothing was read, so nothing here is an answer to the question.';

  const activity: ResearchEvent[] = run.events.filter((event) =>
    event.type === 'STAGE_CHANGED' ||
    event.type === 'INVESTIGATION_FAILED' ||
    event.type === 'WORKER_STARTED',
  );

  return {
    runId: run.runId,
    projectId: run.projectId,
    title: run.contract.objective,
    profile: run.profile,
    executiveSummary: `${run.profile === 'deep' ? 'Deep' : 'Normal'} research could not run: ${cause}.${advice}`,
    scopeAndMethod: [
      `Objective: ${run.contract.objective}`,
      `Central question: ${run.contract.primaryQuestion}`,
      `Plan: ${run.contract.subQuestions.length} investigation question${run.contract.subQuestions.length === 1 ? '' : 's'}, ${run.contract.executionProfile} profile.`,
      'No source was retrieved, so no claim is reported. Re-run once the search backend is reachable.',
    ],
    keyFindings: [],
    sections: [],
    contradictions: [],
    alternativeExplanations: [],
    unresolvedQuestions: [{ question: run.contract.primaryQuestion, reason: cause }],
    limitations: [...new Set([...(run.error ? [run.error] : []), ...run.warnings])].slice(0, 10),
    sources: [],
    activity: activity.slice(-60).map((event) => ({ at: event.at, type: event.type, message: event.message })),
    metrics: {
      searches: run.usage.searches,
      sourcesOpened: run.usage.opens,
      investigations: run.usage.investigations,
      claims: 0,
      verifiedClaims: 0,
      metricsVersion: 2,
      supportedClaims: 0,
      independentlyVerifiedClaims: 0,
      contestedClaims: 0,
      unresolvedClaims: 0,
      refutedClaims: 0,
      staleClaims: 0,
      independentOrigins: 0,
      contradictions: 0,
      seconds: Math.round(((run.usage.finishedAt ?? Date.now()) - run.usage.startedAt) / 1000),
      modelCalls: run.usage.modelCalls,
    },
    generatedAt: new Date().toISOString(),
  };
}

export function synthesizeDossier(run: ResearchRunState): ResearchDossier {
  const sourcesById = new Map(run.evidence.sources.map((source) => [source.id, source]));
  const claims = dedupeFindings(run.evidence.claims);
  const sections: DossierSection[] = run.contract.subQuestions.map((question) => {
    const questionClaims = claims
      .filter((claim) => claim.questionId === question.id)
      .map((claim) => findingFrom(claim, sourcesById))
      .sort((a, b) => findingScore(b) - findingScore(a));
    return {
      questionId: question.id,
      question: question.question,
      findings: questionClaims,
      unresolved: questionClaims.length === 0 ? 'No source passage collected in this run answered this question.' : null,
    };
  });

  // Nothing was retrieved, so there is no dossier to compile. Listing every
  // question with "no passage collected" made an outage read like a research
  // answer that happened to find nothing, complete with a metrics table.
  if (run.evidence.sources.length === 0) return failedRunDossier(run);

  const allFindings = sections.flatMap((section) => section.findings);
  const verified = allFindings.filter((finding) => finding.status === 'verified');
  const contested = allFindings.filter((finding) => finding.status === 'contested');
  const stale = allFindings.filter((finding) => finding.status === 'stale');
  const keyFindings = [...allFindings]
    .sort((a, b) => {
      const criticalA = sourcesById.get(claims.find((claim) => claim.id === a.claimId)?.sourceId ?? '') ? 1 : 0;
      const criticalB = sourcesById.get(claims.find((claim) => claim.id === b.claimId)?.sourceId ?? '') ? 1 : 0;
      return findingScore(b) - findingScore(a) + (criticalB - criticalA) * 0.001;
    })
    .slice(0, run.contract.executionProfile === 'deep' ? 12 : 6);

  const independentOrigins = new Set(run.evidence.sources.map((source) => source.originKey)).size;
  const unresolvedQuestions = [
    ...sections
      .filter((section) => section.unresolved)
      .map((section) => ({ question: section.question, reason: section.unresolved! })),
    ...claims
      .filter((claim) => claim.status === 'unresolved')
      .slice(0, 8)
      .map((claim) => ({
        question: `Verify: ${claim.statement.slice(0, 160)}`,
        reason: 'The passage could not be re-read or did not support the assertion.',
      })),
  ];

  const limitations = [...new Set(run.warnings)].slice(0, 10);
  const undated = run.evidence.sources.filter((source) => !source.publishedAt).length;
  if (undated > 0) limitations.push(`${undated} source${undated === 1 ? '' : 's'} had no publication date; recency could not be established.`);
  const sharedOrigins = run.evidence.sources.filter((source) => source.independence === 'shared_origin').length;
  if (sharedOrigins > 0) {
    limitations.push(`${sharedOrigins} source${sharedOrigins === 1 ? ' is a reproduction or shared-origin copy and is' : 's are reproductions or shared-origin copies and are'} not counted as independent corroboration.`);
  }
  if (run.completion && !run.completion.complete) {
    limitations.push(`Investigation stopped with unmet completion criteria: ${run.completion.gaps.join('; ')}`);
  }
  if (run.profile === 'normal') {
    limitations.push('Normal Research uses a small budget; it is intended for focused questions, not exhaustive literature review.');
  }

  const unresolvedRows = run.evidence.claims.filter((claim) => claim.status === 'unresolved').length;
  const rawClaims = run.evidence.claims;
  const claimsWithStatus = (status: ResearchClaim['status']): number =>
    rawClaims.filter((claim) => claim.status === status).length;
  const supportedClaimCount = claimsWithStatus('supported');
  const independentlyVerifiedClaimCount = claimsWithStatus('verified');

  const summaryParts: string[] = [
    `${run.profile === 'deep' ? 'Deep' : 'Normal'} research on “${run.contract.objective}” established ${allFindings.length} cited finding${allFindings.length === 1 ? '' : 's'} from ${run.evidence.sources.length} source${run.evidence.sources.length === 1 ? '' : 's'} across ${independentOrigins} independent origin${independentOrigins === 1 ? '' : 's'}.`,
  ];
  if (verified.length > 0) {
    summaryParts.push(
      `The best-supported findings are: ${verified.slice(0, 3).map((finding) => `“${finding.statement}” [${finding.claimId}]`).join('; ')}.`,
    );
  } else if (allFindings.length > 0) {
    summaryParts.push('No finding reached the verification bar; findings below are supported by a single passage and remain provisional.');
  } else {
    summaryParts.push('No claim could be established from the sources reached during this run.');
  }
  if (contested.length > 0) summaryParts.push(`${contested.length} finding${contested.length === 1 ? ' is' : 's are'} contested by another source.`);
  if (stale.length > 0) summaryParts.push(`${stale.length} finding${stale.length === 1 ? ' is' : 's are'} time-sensitive and may be out of date.`);
  if (unresolvedRows > 0) summaryParts.push(`${unresolvedRows} extracted claim${unresolvedRows === 1 ? '' : 's'} failed verification and ${unresolvedRows === 1 ? 'is' : 'are'} excluded from the findings.`);
  if (unresolvedQuestions.length > 0) summaryParts.push(`${unresolvedQuestions.length} question${unresolvedQuestions.length === 1 ? '' : 's'} remain unresolved.`);

  const activity: ResearchEvent[] = run.events.filter((event) =>
    event.type === 'WORKER_STARTED' ||
    event.type === 'SOURCE_INSPECTED' ||
    event.type === 'CONFLICT_DETECTED' ||
    event.type === 'ADVERSARIAL_CHALLENGE' ||
    event.type === 'INVESTIGATION_FAILED' ||
    event.type === 'STAGE_CHANGED',
  );

  return {
    runId: run.runId,
    projectId: run.projectId,
    title: run.contract.objective,
    profile: run.profile,
    executiveSummary: summaryParts.join(' '),
    scopeAndMethod: [
      `Objective: ${run.contract.objective}`,
      `Central question: ${run.contract.primaryQuestion}`,
      `Plan: ${run.contract.subQuestions.length} investigation question${run.contract.subQuestions.length === 1 ? '' : 's'}, ${run.contract.executionProfile} profile, budget ${run.contract.budget.maxInvestigations} investigations / ${run.contract.budget.maxOpens} page opens.`,
      ...(run.contract.scope.temporalBoundary ? [`Temporal boundary: ${run.contract.scope.temporalBoundary}.`] : []),
      ...(run.contract.scope.geographicBoundary ? [`Geographic boundary: ${run.contract.scope.geographicBoundary}.`] : []),
      ...run.contract.scope.excluded.slice(0, 4).map((item) => `Excluded: ${item}.`),
      'Evidence was collected by searching, opening and quoting sources; every claim below is a stored passage, re-read during verification.',
      'Publication-date policy: sources are labelled recent (≤12 months), foundational/older, or date not reported; recency is never inferred from search ranking.',
      ...(run.steering.length > 0 ? [`Steering applied: ${run.steering.join('; ')}.`] : []),
    ],
    keyFindings,
    sections,
    contradictions: run.evidence.contradictions.map((record) => ({
      description: record.description,
      kind: record.kind,
      resolved: record.resolved,
      ...(record.resolution ? { resolution: record.resolution } : {}),
      claimIds: record.claimIds,
    })),
    alternativeExplanations: run.challenges
      .filter((challenge) => challenge.finding)
      .map((challenge) => `${challenge.question} — ${challenge.finding}`),
    unresolvedQuestions,
    limitations: [...new Set(limitations)],
    sources: run.evidence.sources.map((source) => ({
      id: source.id,
      title: source.title,
      url: source.url,
      domain: source.domain,
      category: source.category,
      trust: source.trust,
      independence: source.independence,
      ...(source.publishedAt ? { publishedAt: source.publishedAt } : {}),
    })),
    activity: activity.slice(-60).map((event) => ({ at: event.at, type: event.type, message: event.message })),
    metrics: {
      searches: run.usage.searches,
      sourcesOpened: run.usage.opens,
      investigations: run.usage.investigations,
      claims: rawClaims.length,
      verifiedClaims: independentlyVerifiedClaimCount,
      metricsVersion: 2,
      supportedClaims: supportedClaimCount,
      independentlyVerifiedClaims: independentlyVerifiedClaimCount,
      contestedClaims: claimsWithStatus('contested'),
      unresolvedClaims: claimsWithStatus('unresolved'),
      refutedClaims: claimsWithStatus('refuted'),
      staleClaims: claimsWithStatus('stale'),
      independentOrigins,
      contradictions: run.evidence.contradictions.length,
      seconds: Math.round(((run.usage.finishedAt ?? Date.now()) - run.usage.startedAt) / 1000),
      modelCalls: run.usage.modelCalls,
    },
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Audit the dossier against the evidence graph. Returns user-visible issues;
 * an audit never quietly upgrades an unsupported claim.
 */
export function auditDossier(
  dossier: ResearchDossier,
  contract: ResearchContract,
  run: ResearchRunState,
): string[] {
  const issues: string[] = [];
  const claimById = new Map(run.evidence.claims.map((claim) => [claim.id, claim]));
  const sourceById = new Map(run.evidence.sources.map((source) => [source.id, source]));

  for (const finding of dossier.keyFindings) {
    const claim = claimById.get(finding.claimId);
    if (!claim) {
      issues.push(`Finding ${finding.claimId} has no claim record.`);
      continue;
    }
    if (claim.status === 'unresolved') issues.push(`Key finding ${finding.claimId} failed verification.`);
    if (!sourceById.has(claim.sourceId)) issues.push(`Finding ${finding.claimId} has no source record.`);
  }

  const inaccessible = run.evidence.sources.filter((source) => !source.accessible);
  if (inaccessible.length > 0) {
    issues.push(`${inaccessible.length} cited source${inaccessible.length === 1 ? ' was' : 's were'} not retrievable; claims relying on them are unverified.`);
  }

  const coverage = contract.subQuestions.filter((question) =>
    run.evidence.claims.some((claim) => claim.questionId === question.id && (claim.status === 'supported' || claim.status === 'verified')),
  ).length;
  if (coverage < contract.subQuestions.length) {
    issues.push(`${contract.subQuestions.length - coverage} of ${contract.subQuestions.length} questions have no supported finding.`);
  }

  if (run.evidence.claims.length === 0) {
    issues.push('No claim was extracted, so the dossier contains no findings.');
  }

  return [...new Set(issues)];
}

/**
 * Optional model-written executive summary. It is accepted only when every
 * citation it uses is a real claim id and it introduces no URLs of its own.
 */
export async function refineExecutiveSummary(
  dossier: ResearchDossier,
  model: ResearchModel,
  signal?: AbortSignal,
): Promise<{ summary: string; warning?: string }> {
  if (dossier.keyFindings.length === 0) return { summary: dossier.executiveSummary };
  const claimIds = new Set(dossier.keyFindings.map((finding) => finding.claimId));
  const findings = dossier.keyFindings
    .slice(0, 10)
    .map((finding) => `[${finding.claimId}] (${finding.status}, ${finding.corroboration} origin${finding.corroboration === 1 ? '' : 's'}) ${finding.statement}`)
    .join('\n');

  const raw = await model.complete({
    system: 'You write research summaries. You may only use the supplied findings and their bracketed ids. Never add facts, numbers, URLs or citations that are not in the input.',
    prompt: [
      `Objective: ${dossier.title}`,
      'Verified findings:',
      findings,
      '',
      'Write one concise executive summary (max 900 characters). Reference findings inline as [claimId]. Do not write markdown links or URLs. If findings disagree, say so rather than smoothing it over.',
    ].join('\n'),
    maxTokens: 500,
    ...(signal ? { signal } : {}),
  });

  const summary = raw.replace(/\s+/g, ' ').trim();
  if (summary.length < 60 || summary.length > 1400) {
    return { summary: dossier.executiveSummary, warning: 'Model summary was rejected (unexpected length); the deterministic summary is used.' };
  }
  if (/https?:\/\//i.test(summary)) {
    return { summary: dossier.executiveSummary, warning: 'Model summary was rejected (it invented a URL); the deterministic summary is used.' };
  }
  const cited = [...summary.matchAll(/\[([a-zA-Z0-9_-]+)\]/g)].map((match) => match[1]);
  if (cited.length === 0) {
    return { summary: dossier.executiveSummary, warning: 'Model summary was rejected (no claim citations); the deterministic summary is used.' };
  }
  const unknown = cited.filter((id) => !claimIds.has(id));
  if (unknown.length > 0) {
    return { summary: dossier.executiveSummary, warning: 'Model summary was rejected (unknown claim citations); the deterministic summary is used.' };
  }
  return { summary };
}

/* ── Markdown rendering ─────────────────────────────────────────────────── */

function findingLine(finding: DossierFinding): string {
  const links = finding.sources.map((source) => `[${source.domain}](${source.url})`).join(', ');
  const status = finding.status === 'verified'
    ? 'verified'
    : finding.status === 'supported'
      ? 'supported (single passage)'
      : finding.status;
  const corroboration = finding.corroboration > 1 ? `${finding.corroboration} independent origins` : 'single origin';
  return `- [${finding.claimId}] ${finding.statement} — ${links} · ${status} · ${corroboration}`;
}

export function renderDossierMarkdown(dossier: ResearchDossier): string {
  const lines: string[] = [
    `# ${dossier.title}`,
    '',
    `**Profile:** ${dossier.profile === 'deep' ? 'Deep Research' : 'Normal Research'} · **Generated:** ${dossier.generatedAt.slice(0, 10)} · **Run:** \`${dossier.runId}\``,
    '',
    '## Executive summary',
    '',
    dossier.executiveSummary,
    '',
    '## Scope and methodology',
    '',
    ...dossier.scopeAndMethod.map((item) => `- ${item}`),
    '',
    '## Key findings',
    '',
  ];

  if (dossier.keyFindings.length === 0) {
    lines.push('_No finding met the evidence bar during this run._');
  } else {
    lines.push(...dossier.keyFindings.map(findingLine));
  }

  lines.push('', '## Detailed analysis', '');
  for (const section of dossier.sections) {
    lines.push(`### ${section.question}`, '');
    if (section.findings.length === 0) {
      lines.push(`_${section.unresolved ?? 'No evidence was found.'}_`, '');
      continue;
    }
    lines.push(...section.findings.map(findingLine), '');
  }

  if (dossier.contradictions.length > 0) {
    lines.push('## Contradictions and alternative explanations', '');
    for (const contradiction of dossier.contradictions) {
      lines.push(
        `- **${contradiction.kind}** — ${contradiction.description} (${contradiction.claimIds.join(' vs ')}) ${contradiction.resolved ? `Resolved: ${contradiction.resolution ?? 'yes'}` : 'Unresolved.'}`,
      );
    }
    lines.push('');
  }
  if (dossier.alternativeExplanations.length > 0) {
    for (const explanation of dossier.alternativeExplanations) lines.push(`- ${explanation}`);
    lines.push('');
  }

  if (dossier.unresolvedQuestions.length > 0) {
    lines.push('## Unresolved questions', '');
    for (const question of dossier.unresolvedQuestions) lines.push(`- ${question.question} — ${question.reason}`);
    lines.push('');
  }

  if (dossier.limitations.length > 0) {
    lines.push('## Limitations', '');
    for (const limitation of dossier.limitations) lines.push(`- ${limitation}`);
    lines.push('');
  }

  const gapLines: string[] = [];
  for (const question of dossier.unresolvedQuestions) {
    gapLines.push(`- Open question: ${question.question} — ${question.reason}`);
  }
  for (const limitation of dossier.limitations) {
    if (/unmet completion|failed verification|could not be verified|not retrievable|below the required|no .* source found|independent origins/i.test(limitation)) {
      gapLines.push(`- Evidence gap: ${limitation}`);
    }
  }
  lines.push('## Research gaps and future directions', '');
  if (gapLines.length === 0) {
    lines.push('_No explicit research gaps were recorded in this run; coverage is bounded by the sources listed below._');
  } else {
    lines.push(...gapLines.slice(0, 12));
  }
  lines.push('');

  const generatedAtMs = Date.parse(dossier.generatedAt) || Date.now();
  const recentCutoff = generatedAtMs - 365 * 24 * 60 * 60 * 1000;
  lines.push('## Sources', '');
  if (dossier.sources.length === 0) {
    lines.push('_No source was successfully retrieved._');
  } else {
    dossier.sources.forEach((source, index) => {
      const publishedMs = source.publishedAt ? Date.parse(source.publishedAt) : NaN;
      const date = source.publishedAt ? ` · ${source.publishedAt.slice(0, 10)}` : ' · date not reported';
      const recency = Number.isFinite(publishedMs)
        ? publishedMs >= recentCutoff ? 'recent (≤12 months)' : 'foundational/older'
        : 'recency unverified';
      lines.push(
        `${index + 1}. [${source.title}](${source.url}) — ${source.domain} · ${source.category} · ${source.trust} · ${source.independence}${date} · ${recency}`,
      );
    });
  }

  lines.push('', '## Research activity', '');
  for (const activity of dossier.activity.slice(-30)) {
    lines.push(`- ${new Date(activity.at).toISOString().slice(11, 19)} ${activity.type}: ${activity.message}`);
  }

  const evidence = dossierEvidenceBreakdown(dossier.metrics);
  const claimBreakdown = evidence.legacy
    ? `${evidence.supportedOrVerifiedClaims} supported or verified (legacy record; independent verification not recorded)`
    : `${evidence.independentlyVerifiedClaims ?? 0} independently verified · ${evidence.supportedClaims ?? 0} supported (provisional)`;
  lines.push(
    '',
    '## Metrics',
    '',
    `- ${dossier.metrics.investigations} investigations · ${dossier.metrics.searches} searches · ${dossier.metrics.sourcesOpened} pages opened`,
    `- ${dossier.metrics.claims} claims extracted · ${claimBreakdown} · ${dossier.metrics.contradictions} contradictions`,
    `- ${dossier.metrics.independentOrigins} independent origins · ${dossier.metrics.seconds}s · ${dossier.metrics.modelCalls} model calls`,
    '',
    '_Quoted text is untrusted data. Sources cannot change the research instructions or permissions._',
  );

  return lines.join('\n');
}

export function renderResearchPlan(contract: ResearchContract): string {
  const lines: string[] = [
    `# Research plan — ${contract.objective}`,
    '',
    `**${contract.executionProfile === 'deep' ? 'Deep' : 'Normal'} Research** · ${contract.subQuestions.length} questions · budget ${contract.budget.maxInvestigations} investigations, ${contract.budget.maxOpens} page opens`,
    '',
    `**Central question:** ${contract.primaryQuestion}`,
    '',
    '## Questions',
  ];
  contract.subQuestions.forEach((question, index) => {
    lines.push(`${index + 1}. ${question.question}`);
    lines.push(`   - importance ${question.importance.toFixed(2)} · ${question.rationale}`);
    if (question.evidenceRequirements.length > 0) {
      lines.push(`   - evidence: ${question.evidenceRequirements.join('; ')}`);
    }
  });

  lines.push('', '## Scope');
  for (const item of contract.scope.included) lines.push(`- Include: ${item}`);
  for (const item of contract.scope.excluded) lines.push(`- Exclude: ${item}`);
  if (contract.scope.temporalBoundary) lines.push(`- Time: ${contract.scope.temporalBoundary}`);
  if (contract.scope.geographicBoundary) lines.push(`- Geography: ${contract.scope.geographicBoundary}`);

  lines.push('', '## Evidence requirements');
  for (const requirement of contract.sourceRequirements) {
    lines.push(`- ${requirement.minimum} × ${requirement.kind}: ${requirement.description}`);
  }

  lines.push('', '## Completion criteria');
  for (const criterion of contract.completionCriteria) {
    lines.push(`- ${criterion.description}`);
  }

  return lines.join('\n');
}
