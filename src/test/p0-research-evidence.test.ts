import { describe, expect, it } from 'vitest';
import { compileResearchContract } from '../research/compiler';
import { evaluateResearchOutcome } from '../research/outcome';
import {
  researchApniSignals,
  researchEffectivenessOutcome,
  researchEvidenceQuality,
  researchLearningOutcome,
  researchRlmSignals,
  researchSkillSignal,
} from '../research/outcome-signals';
import { dossierEvidenceBreakdown, renderDossierMarkdown, synthesizeDossier } from '../research/synthesize';
import type {
  ClaimStatus,
  ContradictionRecord,
  EvidenceEdge,
  ResearchClaim,
  ResearchContract,
  ResearchDossier,
  ResearchQuestion,
  ResearchRunState,
  ResearchSource,
  VerificationRequirement,
} from '../research/types';

const NOW = Date.parse('2026-11-07T12:00:00Z');

const NORMAL_REQUIREMENTS: VerificationRequirement[] = [
  { kind: 'claim_support', minimumEvidence: 1, appliesTo: 'all_claims' },
  { kind: 'accessibility', minimumEvidence: 1, appliesTo: 'all_claims' },
];

const DEEP_REQUIREMENTS: VerificationRequirement[] = [
  ...NORMAL_REQUIREMENTS,
  { kind: 'independent_corroboration', minimumEvidence: 2, appliesTo: 'critical' },
  { kind: 'contradiction', minimumEvidence: 1, appliesTo: 'critical' },
];

async function buildContract(requirements: VerificationRequirement[]): Promise<ResearchContract> {
  const { contract } = await compileResearchContract({
    objective: 'Compare static site generator build performance for documentation sites',
    profile: 'deep',
    now: () => NOW,
  });
  const question: ResearchQuestion = {
    id: 'q1',
    question: 'How fast is each generator?',
    rationale: 'Directly answers the objective.',
    importance: 1,
    evidenceRequirements: ['benchmark table'],
    dependsOn: [],
    status: 'completed',
  };
  return {
    ...contract,
    subQuestions: [question],
    verificationRequirements: requirements,
  };
}

function makeSource(id: string, overrides: Partial<ResearchSource> = {}): ResearchSource {
  const url = `https://${id}.example/${id}`;
  return {
    id,
    url,
    canonicalUrl: url,
    domain: `${id}.example`,
    title: `Source ${id}`,
    category: 'primary',
    trust: 'primary',
    publishedAt: '2026-09-01T00:00:00Z',
    fetchedAt: NOW - 5_000,
    accessible: true,
    contentHash: `hash-${id}`,
    originKey: `origin-${id}`,
    independence: 'independent',
    assessment: [],
    extractionQuality: 0.85,
    selfInterested: false,
    ...overrides,
  };
}

const STATEMENT = 'Static generator Alpha builds documentation sites in 2.4 seconds on the reference benchmark.';
const STATEMENT_TWO = 'Static generator Beta builds documentation sites in 4.1 seconds on the reference benchmark.';

function makeClaim(
  id: string,
  sourceId: string,
  status: ClaimStatus,
  overrides: Partial<ResearchClaim> = {},
): ResearchClaim {
  return {
    id,
    statement: STATEMENT,
    questionId: 'q1',
    sourceId,
    passageId: `p-${id}`,
    charRange: [0, STATEMENT.length],
    status,
    supportingEvidenceIds: [],
    contradictingEvidenceIds: [],
    qualifyingEvidenceIds: [],
    qualifications: [],
    corroboratedBySourceIds: [],
    confidence: 0.8,
    critical: true,
    createdAt: new Date(NOW - 5_000).toISOString(),
    updatedAt: new Date(NOW - 1_000).toISOString(),
    ...overrides,
  };
}

interface RunOptions {
  requirements: VerificationRequirement[];
  sources: ResearchSource[];
  claims: ResearchClaim[];
  contradictions?: ContradictionRecord[];
  edges?: EvidenceEdge[];
  complete?: boolean;
  stage?: ResearchRunState['stage'];
  finalization?: ResearchRunState['finalization'];
  omitCompletion?: boolean;
  omitEvidence?: boolean;
}

async function makeRun(options: RunOptions): Promise<ResearchRunState> {
  const contract = await buildContract(options.requirements);
  const passages = options.claims.map((claim) => ({
    id: `p-${claim.id}`,
    sourceId: claim.sourceId,
    chunkId: 'c0',
    charRange: [0, claim.statement.length] as [number, number],
    text: claim.statement,
  }));
  const complete = options.complete ?? true;
  const run: ResearchRunState = {
    runId: 'run-p0',
    projectId: 'proj-p0',
    profile: 'deep',
    stage: options.stage ?? 'completed',
    contract,
    investigation: { nodes: [], edges: [] },
    evidence: {
      sources: options.sources,
      passages,
      claims: options.claims,
      edges: options.edges ?? [],
      contradictions: options.contradictions ?? [],
    },
    challenges: [],
    events: [],
    usage: {
      searches: 3,
      opens: options.sources.length,
      investigations: 2,
      modelCalls: 2,
      startedAt: NOW - 5_000,
      finishedAt: NOW,
    },
    warnings: [],
    steering: [],
    checkpoint: 1,
    version: 1,
    priorRuns: [],
    createdAt: NOW - 5_000,
    updatedAt: NOW,
    ...(options.omitCompletion ? {} : {
      completion: {
        complete,
        gaps: complete ? [] : ['coverage 50% is below the required 85%'],
      },
    }),
    ...(options.finalization ? { finalization: options.finalization } : {}),
  };
  if (options.omitEvidence) {
    (run as { evidence: unknown }).evidence = undefined;
  }
  return run;
}

const CONTEXT = { executedOk: true, aborted: false };

describe('P0 research evidence: outcome evaluator', () => {
  it('does not classify a run with only provisionally supported claims as independently verified', async () => {
    const run = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1')],
      claims: [makeClaim('c1', 's1', 'supported', { critical: false })],
    });
    const assessment = evaluateResearchOutcome(run);
    expect(assessment.executionCompleted).toBe(true);
    expect(assessment.verificationSatisfied).toBe(false);
    expect(assessment.evidenceOutcome).toBe('provisionally_supported');
    expect(assessment.claims.supported).toBe(1);
    expect(assessment.claims.independentlyVerified).toBe(0);
  });

  it('allows a verified outcome only when the contract verification requirements are satisfied', async () => {
    const run = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] })],
    });
    const assessment = evaluateResearchOutcome(run);
    expect(assessment.verificationSatisfied).toBe(true);
    expect(assessment.evidenceOutcome).toBe('verification_satisfied');
    expect(assessment.requirements.every((requirement) => requirement.satisfied)).toBe(true);
    expect(assessment.citationIntegrity).toBe('verified');
    expect(assessment.claims.independentlyVerified).toBe(1);
  });

  it('does not let one verified claim verify the run when other required claims or completion criteria are unmet', async () => {
    const unmetClaims = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [
        makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] }),
        makeClaim('c2', 's1', 'unresolved', { critical: false, statement: STATEMENT_TWO }),
      ],
    });
    const unmetClaimAssessment = evaluateResearchOutcome(unmetClaims);
    expect(unmetClaimAssessment.verificationSatisfied).toBe(false);
    expect(unmetClaimAssessment.requirements.find((requirement) => requirement.kind === 'claim_support')?.satisfied).toBe(false);
    expect(unmetClaimAssessment.evidenceOutcome).not.toBe('verification_satisfied');

    const unmetCompletion = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] })],
      complete: false,
    });
    const completionAssessment = evaluateResearchOutcome(unmetCompletion);
    expect(completionAssessment.verificationSatisfied).toBe(false);
    expect(completionAssessment.lifecycle).toBe('incomplete');
    expect(completionAssessment.evidenceOutcome).toBe('incomplete_inconclusive');
    expect(completionAssessment.executionCompleted).toBe(true);
  });

  it('prevents an overall verified outcome when a material contradiction is unresolved', async () => {
    const run = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [
        makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] }),
        makeClaim('c2', 's2', 'supported', { critical: false, statement: STATEMENT_TWO }),
      ],
      contradictions: [{
        id: 'ctr-1',
        claimIds: ['c1', 'c2'],
        kind: 'numeric',
        description: 'The two sources report different build times.',
        resolved: false,
      }],
    });
    const assessment = evaluateResearchOutcome(run);
    expect(assessment.unresolvedMaterialContradictions).toBe(1);
    expect(assessment.contradictionsResolved).toBe(false);
    expect(assessment.verificationSatisfied).toBe(false);
    expect(assessment.evidenceOutcome).toBe('contested');

    const resolved = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [
        makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] }),
        makeClaim('c2', 's2', 'supported', { critical: false, statement: STATEMENT_TWO }),
      ],
      contradictions: [{
        id: 'ctr-1',
        claimIds: ['c1', 'c2'],
        kind: 'numeric',
        description: 'The two sources report different build times.',
        resolved: true,
        resolution: 'Measured on different hardware generations.',
      }],
    });
    const resolvedAssessment = evaluateResearchOutcome(resolved);
    expect(resolvedAssessment.unresolvedMaterialContradictions).toBe(0);
    expect(resolvedAssessment.contradictionsResolved).toBe(true);
    expect(resolvedAssessment.verificationSatisfied).toBe(true);
  });

  it('never produces a verified result from missing evidence', async () => {
    const missingEvidence = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1')],
      claims: [makeClaim('c1', 's1', 'verified')],
      omitEvidence: true,
    });
    const missingAssessment = evaluateResearchOutcome(missingEvidence);
    expect(missingAssessment.verificationSatisfied).toBe(false);
    expect(missingAssessment.evidenceOutcome).toBe('no_usable_evidence');
    expect(missingAssessment.citationIntegrity).toBe('not_assessed');

    const absent = evaluateResearchOutcome(undefined);
    expect(absent.verificationSatisfied).toBe(false);
    expect(absent.lifecycle).toBe('failed');
    expect(absent.evidenceOutcome).toBe('no_usable_evidence');

    const noCompletion = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] })],
      omitCompletion: true,
    });
    const noCompletionAssessment = evaluateResearchOutcome(noCompletion);
    expect(noCompletionAssessment.verificationSatisfied).toBe(false);
    expect(noCompletionAssessment.lifecycle).toBe('incomplete');
  });

  it('keeps successful execution distinct from verification (provisional run is completed, not failed)', async () => {
    const run = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1')],
      claims: [makeClaim('c1', 's1', 'supported', { critical: false })],
    });
    const assessment = evaluateResearchOutcome(run);
    expect(assessment.executionCompleted).toBe(true);
    expect(assessment.verificationSatisfied).toBe(false);
    expect(researchSkillSignal(assessment, CONTEXT)).toBe('skill_completed');
    expect(researchEffectivenessOutcome(assessment, CONTEXT)).toBe('completed');
    expect(researchLearningOutcome(assessment, CONTEXT)).toBe('unverified');
  });

  it('produces citation integrity and independent claim verification as separate results', async () => {
    const provisional = await makeRun({
      requirements: NORMAL_REQUIREMENTS,
      sources: [makeSource('s1')],
      claims: [makeClaim('c1', 's1', 'supported', { critical: false })],
    });
    const provisionalAssessment = evaluateResearchOutcome(provisional);
    expect(provisionalAssessment.citationIntegrity).toBe('verified');
    expect(provisionalAssessment.verificationSatisfied).toBe(false);

    const brokenCitation = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [makeClaim('c1', 's1', 'verified', {
        corroboratedBySourceIds: ['s2'],
        // The stored passage no longer matches the quoted statement.
        statement: STATEMENT,
        passageId: 'p-missing',
      })],
    });
    const brokenAssessment = evaluateResearchOutcome(brokenCitation);
    expect(brokenAssessment.citationIntegrity).toBe('failed');
    expect(brokenAssessment.verificationSatisfied).toBe(false);
  });

  it('does not let multiple URLs sharing one origin inflate corroboration', async () => {
    const sharedOrigin = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [
        makeSource('s1', { originKey: 'origin-shared' }),
        makeSource('s2', { originKey: 'origin-shared' }),
        makeSource('s3', { originKey: 'origin-shared' }),
      ],
      claims: [makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2', 's3'] })],
    });
    const sharedAssessment = evaluateResearchOutcome(sharedOrigin);
    const corroboration = sharedAssessment.requirements.find((requirement) => requirement.kind === 'independent_corroboration');
    expect(corroboration?.satisfied).toBe(false);
    expect(sharedAssessment.verificationSatisfied).toBe(false);
    expect(sharedAssessment.evidenceOutcome).not.toBe('verification_satisfied');

    const distinctOrigin = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1', { originKey: 'origin-a' }), makeSource('s2', { originKey: 'origin-b' })],
      claims: [makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] })],
    });
    expect(evaluateResearchOutcome(distinctOrigin).verificationSatisfied).toBe(true);
  });

  it('preserves the intended semantics of non-critical claims', async () => {
    const run = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [
        makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] }),
        makeClaim('c2', 's1', 'supported', { critical: false, statement: STATEMENT_TWO }),
      ],
    });
    const assessment = evaluateResearchOutcome(run);
    expect(assessment.claims.supported).toBe(1);
    expect(assessment.claims.independentlyVerified).toBe(1);
    // Non-critical claims are legitimately supported and do not block a
    // verified critical claim that met every requirement.
    expect(assessment.verificationSatisfied).toBe(true);
    expect(assessment.claimCoverage).toBe(1);
  });

  it('carries one consistent outcome across skills, APNI, RLM, effectiveness and continual learning', async () => {
    const provisional = evaluateResearchOutcome(await makeRun({
      requirements: NORMAL_REQUIREMENTS,
      sources: [makeSource('s1')],
      claims: [makeClaim('c1', 's1', 'supported', { critical: false })],
    }));
    expect(researchSkillSignal(provisional, CONTEXT)).toBe('skill_completed');
    expect(researchApniSignals(provisional, CONTEXT)).toEqual({
      completed: true,
      verified: false,
      verificationMethod: 'none',
      lifecycle: 'completed',
    });
    expect(researchRlmSignals(provisional, CONTEXT)).toEqual({ verified: false, completed: true });
    expect(researchEffectivenessOutcome(provisional, CONTEXT)).toBe('completed');
    expect(researchLearningOutcome(provisional, CONTEXT)).toBe('unverified');
    expect(researchEvidenceQuality(provisional)).toBe(0.5);

    const verifiedRun = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources: [makeSource('s1'), makeSource('s2')],
      claims: [makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] })],
    });
    const verified = evaluateResearchOutcome(verifiedRun);
    expect(researchSkillSignal(verified, CONTEXT)).toBe('skill_verified');
    expect(researchApniSignals(verified, CONTEXT)).toEqual({
      completed: true,
      verified: true,
      verificationMethod: 'source_backed',
      lifecycle: 'completed',
    });
    expect(researchRlmSignals(verified, CONTEXT)).toEqual({ verified: true, completed: true });
    expect(researchEffectivenessOutcome(verified, CONTEXT)).toBe('verified');
    expect(researchLearningOutcome(verified, CONTEXT)).toBe('verified');
    expect(researchEvidenceQuality(verified)).toBe(1);

    const failed = evaluateResearchOutcome(undefined, { failed: true });
    expect(researchSkillSignal(failed, { executedOk: false, aborted: false })).toBe('skill_failed');
    expect(researchEffectivenessOutcome(failed, { executedOk: false, aborted: false })).toBe('failed');
    expect(researchLearningOutcome(failed, { executedOk: false, aborted: false })).toBe('failure');

    const aborted = evaluateResearchOutcome(verifiedRun, { aborted: true });
    expect(researchSkillSignal(aborted, { executedOk: true, aborted: true })).toBe('skill_failed');
    expect(researchEffectivenessOutcome(aborted, { executedOk: true, aborted: true })).toBe('aborted');
    expect(researchApniSignals(aborted, { executedOk: true, aborted: true }).lifecycle).toBe('aborted');
    expect(researchLearningOutcome(aborted, { executedOk: true, aborted: true })).toBe('aborted');
  });
});

describe('P0 research evidence: dossier metrics', () => {
  it('exposes distinct counts and never counts supported claims as independently verified', async () => {
    const sources = [
      makeSource('s1', { originKey: 'o1' }),
      makeSource('s2', { originKey: 'o2' }),
      makeSource('s3', { originKey: 'o3' }),
    ];
    const run = await makeRun({
      requirements: DEEP_REQUIREMENTS,
      sources,
      claims: [
        makeClaim('c1', 's1', 'verified', { corroboratedBySourceIds: ['s2'] }),
        makeClaim('c2', 's1', 'supported', { critical: false }),
        makeClaim('c3', 's2', 'contested', { critical: false }),
        makeClaim('c4', 's2', 'unresolved', { critical: false }),
        makeClaim('c5', 's3', 'refuted', { critical: false }),
        makeClaim('c6', 's3', 'stale', { critical: false }),
      ],
    });
    const dossier = synthesizeDossier(run);
    expect(dossier.metrics.metricsVersion).toBe(2);
    expect(dossier.metrics.claims).toBe(6);
    expect(dossier.metrics.supportedClaims).toBe(1);
    expect(dossier.metrics.independentlyVerifiedClaims).toBe(1);
    expect(dossier.metrics.verifiedClaims).toBe(1);
    expect(dossier.metrics.contestedClaims).toBe(1);
    expect(dossier.metrics.unresolvedClaims).toBe(1);
    expect(dossier.metrics.refutedClaims).toBe(1);
    expect(dossier.metrics.staleClaims).toBe(1);
    const breakdown = dossierEvidenceBreakdown(dossier.metrics);
    expect(breakdown.legacy).toBe(false);
    expect(breakdown.independentlyVerifiedClaims).toBe(1);
    expect(breakdown.supportedClaims).toBe(1);
    expect(breakdown.supportedOrVerifiedClaims).toBe(2);

    const markdown = renderDossierMarkdown(dossier);
    expect(markdown).toContain('1 independently verified');
    expect(markdown).toContain('1 supported (provisional)');
  });

  it('reads legacy persisted dossiers as a combined aggregate instead of reinterpreting them as verified', () => {
    const legacyMetrics = {
      searches: 2,
      sourcesOpened: 3,
      investigations: 2,
      claims: 5,
      // Written before metricsVersion: 2, this was supported + verified.
      verifiedClaims: 4,
      independentOrigins: 3,
      contradictions: 1,
      seconds: 12,
      modelCalls: 2,
    };
    const breakdown = dossierEvidenceBreakdown(legacyMetrics);
    expect(breakdown.legacy).toBe(true);
    expect(breakdown.independentlyVerifiedClaims).toBeNull();
    expect(breakdown.supportedClaims).toBeNull();
    expect(breakdown.supportedOrVerifiedClaims).toBe(4);

    const legacyDossier = {
      runId: 'legacy-run',
      projectId: 'legacy-project',
      title: 'Legacy dossier',
      profile: 'normal',
      executiveSummary: 'A legacy dossier produced before the metric correction.',
      scopeAndMethod: [],
      keyFindings: [],
      sections: [],
      contradictions: [],
      alternativeExplanations: [],
      unresolvedQuestions: [],
      limitations: [],
      sources: [],
      activity: [],
      metrics: legacyMetrics,
      generatedAt: new Date(NOW).toISOString(),
    } as ResearchDossier;
    const markdown = renderDossierMarkdown(legacyDossier);
    expect(markdown).toContain('4 supported or verified (legacy record; independent verification not recorded)');
    expect(markdown).not.toContain('4 independently verified');
  });
});
