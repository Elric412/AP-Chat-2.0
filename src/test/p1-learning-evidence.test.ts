import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LEARNING_EVIDENCE_POLICY,
  evidenceSourceOf,
  learningEvidenceMetadata,
  outcomeDimensions,
  summarizeLearningEvidence,
} from '../intelligence/evidence';
import { buildExperience } from '../intelligence/learning/collector';
import { LessonEngine } from '../intelligence/learning/lessons';
import { MemoryIntelligenceStore } from '../intelligence/store';
import type { RunExperience } from '../intelligence/types';
import { toCollectExperienceInput } from '../apni/continual';
import type { InteractionEpisode } from '../apni/types';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 1);

let counter = 0;
function experience(overrides: Partial<Parameters<typeof buildExperience>[0]> = {}): RunExperience {
  counter += 1;
  const finishedAt = overrides.finishedAt ?? NOW - 1_000;
  return buildExperience({
    scope: 'local',
    surface: 'browser',
    goal: `Task ${counter} fix billing retry`,
    provider: 'openai',
    model: 'gpt-test',
    startedAt: finishedAt - 4_000,
    finishedAt,
    outcome: 'completed',
    verificationPassed: null,
    iterations: 3,
    replans: 0,
    invocations: [
      { toolName: 'read_file', status: 'success', durationMs: 20, attempts: 1 },
      { toolName: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
    ],
    usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    ...overrides,
  });
}

describe('P1 outcome dimensions', () => {
  it('keeps execution state, result quality and provenance separate', () => {
    const unverified = experience({ outcome: 'completed', verificationPassed: null });
    expect(outcomeDimensions(unverified)).toMatchObject({
      execution: 'completed',
      result: 'unverified',
    });

    const verified = experience({ outcome: 'verified', verificationPassed: true });
    expect(outcomeDimensions(verified).result).toBe('verified');

    const contradicted = experience({ outcome: 'failed', verificationPassed: false });
    expect(outcomeDimensions(contradicted)).toMatchObject({
      execution: 'failed',
      result: 'contradicted',
    });

    const aborted = experience({ outcome: 'aborted', verificationPassed: null });
    expect(outcomeDimensions(aborted)).toMatchObject({ execution: 'aborted', result: 'not_applicable' });
  });

  it('never upgrades a legacy record without verification metadata', () => {
    const legacy = { ...experience({ outcome: 'completed', verificationPassed: null }), provenance: undefined, schemaVersion: 1 };
    const metadata = learningEvidenceMetadata(legacy);
    expect(metadata.verificationState).toBe('unverified');
    expect(metadata.confidence).toBe(0.5);
    // No verification claim exists, so the provenance is not an invented test.
    expect(metadata.evidenceSource).not.toBe('automated_tests');
  });

  it('maps research episodes to research evidence without promoting provisional findings', () => {
    const episode = {
      id: 'ep-research-1',
      ownerId: 'u1',
      tenantId: 'u1',
      conversationId: null,
      projectId: null,
      missionId: null,
      surface: 'research',
      taskType: 'research',
      complexity: 'medium',
      promptDigest: 'abc',
      components: { modelId: 'm', providerId: 'openai', profileId: null, skills: [], tools: ['research'], strategy: 'deep' },
      policyId: 'p',
      policyVersion: 1,
      outcome: { completed: true, verified: false, tokens: 10, failureKinds: [], toolOutcomes: [] },
      evidenceIds: [],
      startedAt: NOW - 5_000,
      endedAt: NOW,
      research: { searchStrategy: 'deep', sources: 3, citationsVerified: 1, sourceKinds: ['web'], failedSearchPaths: 0, evidenceQuality: 'moderate' },
    } as unknown as InteractionEpisode;
    const input = toCollectExperienceInput(episode, { surface: 'server' });
    expect(input.verificationPassed).toBeNull();
    expect(input.provenance?.source).toBe('research-assessment');
    expect(input.provenance?.evidenceSource).toBe('research_evidence');
    const record = buildExperience({ ...input, scope: 'u1' });
    expect(outcomeDimensions(record)).toMatchObject({ execution: 'completed', result: 'unverified', evidenceSource: 'research_evidence' });
  });
});

describe('P1 learning evidence summary', () => {
  it('deduplicates repeated records of the same execution', () => {
    const verified = [experience({ outcome: 'verified', verificationPassed: true })];
    const summary = summarizeLearningEvidence([...verified, ...verified, ...verified], { now: NOW });
    expect(summary.samples).toBe(1);
    expect(summary.verifiedSamples).toBe(1);
    expect(summary.duplicateObservations).toBe(2);
    expect(summary.adoptionReady).toBe(false);
  });

  it('excludes stale evidence from adoption when evaluated against the current time', () => {
    const stale = Array.from({ length: 4 }, (_, index) => experience({
      outcome: 'verified',
      verificationPassed: true,
      finishedAt: NOW - (DEFAULT_LEARNING_EVIDENCE_POLICY.maxAgeDays + 5 + index) * DAY,
    }));
    const staleSummary = summarizeLearningEvidence(stale, { now: NOW });
    expect(staleSummary.verifiedSamples).toBe(0);
    expect(staleSummary.staleSamples).toBe(4);
    expect(staleSummary.adoptionReady).toBe(false);

    const fresh = Array.from({ length: 4 }, (_, index) => experience({
      outcome: 'verified',
      verificationPassed: true,
      finishedAt: NOW - index * 1_000,
    }));
    const freshSummary = summarizeLearningEvidence(fresh, { now: NOW });
    expect(freshSummary.verifiedSamples).toBe(4);
    expect(freshSummary.adoptionReady).toBe(true);
  });

  it('keeps unverified completions out of the verified evidence needed for adoption', () => {
    const unverified = Array.from({ length: 10 }, () => experience({ outcome: 'completed', verificationPassed: null }));
    const summary = summarizeLearningEvidence(unverified, { now: NOW });
    expect(summary.verifiedSamples).toBe(0);
    expect(summary.wilsonLower).toBe(0);
    expect(summary.adoptionReady).toBe(false);
    expect(summary.reasons.join(' ')).toMatch(/verified sample/i);
  });

  it('does not let a small or noisy verified sample pass the Wilson bound', () => {
    const mixed = [
      experience({ outcome: 'verified', verificationPassed: true }),
      experience({ outcome: 'verified', verificationPassed: true }),
      experience({ outcome: 'failed', verificationPassed: false }),
      experience({ outcome: 'failed', verificationPassed: false }),
    ];
    const summary = summarizeLearningEvidence(mixed, { now: NOW });
    expect(summary.verifiedSamples).toBe(2);
    expect(summary.failedSamples).toBe(2);
    expect(summary.wilsonLower).toBeLessThan(DEFAULT_LEARNING_EVIDENCE_POLICY.minWilsonLower);
    expect(summary.adoptionReady).toBe(false);
  });

  it('treats corrections as negative evidence, not positive reinforcement', () => {
    const corrected = experience({ outcome: 'failed', verificationPassed: false, feedback: 'correction' });
    const metadata = learningEvidenceMetadata(corrected);
    expect(metadata.confidence).toBe(0);
    expect(metadata.evidenceSource).toBe('user_feedback');
    expect(evidenceSourceOf(corrected)).toBe('user_feedback');
  });
});

describe('P1 procedure adoption integration', () => {
  it('cannot adopt a procedure from duplicated copies of one verified run', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    const run = experience({ outcome: 'verified', verificationPassed: true, finishedAt: NOW });
    const report = await engine.extract([run, run, run, run]);
    // Four copies of one execution are one observation: not enough to adopt,
    // and not even enough to record a candidate procedure.
    expect(report.procedures.every((procedure) => procedure.status !== 'adopted')).toBe(true);
    expect(report.procedures).toHaveLength(0);
    const summary = summarizeLearningEvidence([run, run, run, run], { now: NOW });
    expect(summary.verifiedSamples).toBe(1);
    expect(summary.duplicateObservations).toBe(3);
  });

  it('records the evidence basis behind an adopted procedure', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    const runs = [1, 2, 3].map((index) => experience({
      outcome: 'verified',
      verificationPassed: true,
      finishedAt: NOW - index * 1_000,
    }));
    await engine.extract(runs);
    const procedures = await store.list<{ status: string; evidenceBasis?: { verifiedSamples: number; adoptionReady: boolean } }>('procedures');
    const adopted = procedures.find((procedure) => procedure.status === 'adopted');
    expect(adopted).toBeDefined();
    expect(adopted?.evidenceBasis?.verifiedSamples).toBe(3);
    expect(adopted?.evidenceBasis?.adoptionReady).toBe(true);
  });
});
