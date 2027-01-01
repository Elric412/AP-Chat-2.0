// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  VerifierRegistry,
  evaluateCompletion,
  isStrongEvidence,
  qualifyVerifier,
  qualifyVerifiers,
  type VerifierDefinition,
} from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { ToolRegistry } from '../execution/tools';
import type { EvidenceRecord, IntentContract, TaskSpec } from '../execution/types';

const tools = new ToolRegistry();

function compileFixture() {
  const compiled = compileTask({
    userId: 'user_verification',
    request: {
      request: 'Write a verified report.',
      deliverables: [
        { path: 'reports/a.json', content: '{"name":"Alpha","qty":1}', criterion: 'json_keys: name' },
      ],
    },
    tools: tools.descriptors(),
    now: 10,
  });
  if (compiled.status !== 'compiled') throw new Error('fixture did not compile');
  return { intent: compiled.intent as IntentContract, spec: compiled.spec as TaskSpec, graph: compiled.graph! };
}

function evidenceFor(
  intent: IntentContract,
  criterionId: string,
  overrides: Partial<EvidenceRecord> = {},
): EvidenceRecord {
  const criterion = intent.acceptanceCriteria.find((candidate) => candidate.id === criterionId)!;
  return {
    id: `ev_${criterionId}_${overrides.result ?? 'pass'}_${overrides.source ?? 'artifact_check'}`,
    runId: 'run_1',
    nodeId: 'node_1',
    criterionId,
    requirementId: criterion.requirementId,
    source: 'artifact_check',
    observationType: 'artifact.present',
    artifactRef: null,
    expected: 'expected',
    observed: 'observed',
    method: 'test',
    verifierId: 'artifact.file_exists',
    verifierVersion: '1',
    observedAt: 20,
    result: 'pass',
    confidence: 1,
    provenance: { trust: 'trusted', derivedFrom: [] },
    ...overrides,
  };
}

describe('verification engine', () => {
  it('qualifies every built-in verifier with zero false acceptance and rejection', () => {
    const report = qualifyVerifiers(new VerifierRegistry());
    expect(report.unqualified).toEqual([]);
    expect(report.falseAcceptanceRate).toBe(0);
    expect(report.falseRejectionRate).toBe(0);
    expect(report.qualified.length).toBeGreaterThanOrEqual(6);
    for (const result of report.results) {
      expect(result.total).toBeGreaterThanOrEqual(2);
      expect(result.detail).toEqual([]);
    }
  });

  it('disqualifies a verifier that accepts everything', () => {
    const alwaysPass: VerifierDefinition = {
      id: 'artifact.always_pass',
      version: '1',
      layer: 'artifact',
      description: 'bad verifier',
      supports: () => true,
      verify: () => [
        {
          source: 'artifact_check',
          observationType: 'bad',
          expected: 'anything',
          observed: 'anything',
          method: 'always_pass',
          result: 'pass',
          confidence: 1,
        },
      ],
      qualification: [
        {
          name: 'accepts valid',
          kind: 'positive',
          fixture: () => ({}) as never,
          expect: 'pass',
        },
        {
          name: 'should reject',
          kind: 'negative',
          fixture: () => ({}) as never,
          expect: 'fail',
        },
      ],
    };
    // The fixture deliberately throws for the positive case, but the verifier
    // ignores its context, so it still returns pass for every case.
    const result = qualifyVerifier(alwaysPass);
    expect(result.qualified).toBe(false);
    expect(result.falseAccepts).toContain('should reject');
  });

  it('requires trusted evidence for a VERIFIED verdict', () => {
    const { intent, spec, graph } = compileFixture();
    const fileCriterion = intent.acceptanceCriteria.find((criterion) => criterion.check?.type === 'file_exists')!;
    const execCriterion = intent.acceptanceCriteria.find((criterion) => criterion.check?.type === 'evidence_recorded')!;
    const allCriteria = [fileCriterion, execCriterion];

    const verified = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: allCriteria,
      evidence: [evidenceFor(intent, fileCriterion.id), evidenceFor(intent, execCriterion.id, { source: 'execution_result' })],
      executionComplete: true,
      graph,
      qualifiedVerifiers: qualifyVerifiers().qualified,
      now: 30,
    });
    expect(verified.verdict).toBe('VERIFIED');
    expect(verified.executionComplete).toBe(true);

    const modelOnly = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: allCriteria,
      evidence: [
        evidenceFor(intent, fileCriterion.id, { source: 'model_judgment' }),
        evidenceFor(intent, execCriterion.id, { source: 'execution_result' }),
      ],
      executionComplete: true,
      graph,
      qualifiedVerifiers: qualifyVerifiers().qualified,
      now: 30,
    });
    expect(modelOnly.verdict).toBe('PARTIALLY_VERIFIED');
    expect(modelOnly.criteria.find((criterion) => criterion.criterionId === fileCriterion.id)?.state).toBe('PARTIAL');

    const missing = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: allCriteria,
      evidence: [],
      executionComplete: true,
      graph,
      qualifiedVerifiers: qualifyVerifiers().qualified,
      now: 30,
    });
    expect(missing.verdict).toBe('UNVERIFIED');

    const failed = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: allCriteria,
      evidence: [
        evidenceFor(intent, fileCriterion.id, { result: 'fail' }),
        evidenceFor(intent, execCriterion.id, { source: 'execution_result' }),
      ],
      executionComplete: true,
      graph,
      qualifiedVerifiers: qualifyVerifiers().qualified,
      now: 30,
    });
    expect(failed.verdict).toBe('FAILED');

    const unverifiedWithoutExecution = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: allCriteria,
      evidence: [evidenceFor(intent, fileCriterion.id), evidenceFor(intent, execCriterion.id, { source: 'execution_result' })],
      executionComplete: false,
      graph,
      qualifiedVerifiers: qualifyVerifiers().qualified,
      now: 30,
    });
    expect(unverifiedWithoutExecution.verdict).toBe('INCONCLUSIVE');
  });

  it('treats a model assertion as weak evidence, even if repeated', () => {
    expect(isStrongEvidence('model_judgment')).toBe(false);
    expect(isStrongEvidence('artifact_check')).toBe(true);
    expect(isStrongEvidence('user_confirmation')).toBe(true);
    const { intent, spec, graph } = compileFixture();
    const criterion = intent.acceptanceCriteria.find((candidate) => candidate.check?.type === 'file_exists')!;
    const repeated = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: [criterion],
      evidence: [
        evidenceFor(intent, criterion.id, { source: 'model_judgment', observed: 'first model says yes' }),
        evidenceFor(intent, criterion.id, { source: 'model_judgment', observed: 'second model says yes' }),
        evidenceFor(intent, criterion.id, { source: 'model_judgment', observed: 'third model says yes' }),
      ],
      executionComplete: true,
      graph,
      qualifiedVerifiers: qualifyVerifiers().qualified,
      now: 30,
    });
    expect(repeated.verdict).not.toBe('VERIFIED');
    expect(repeated.verdict).toBe('PARTIALLY_VERIFIED');
  });

  it('marks criteria inconclusive when their verifier is not qualified', () => {
    const { intent, spec, graph } = compileFixture();
    const criterion = intent.acceptanceCriteria.find((candidate) => candidate.check?.type === 'file_exists')!;
    const report = evaluateCompletion({
      runId: 'run_1',
      revisionId: 'rev_1',
      spec,
      criteria: [criterion],
      evidence: [evidenceFor(intent, criterion.id)],
      executionComplete: true,
      graph,
      qualifiedVerifiers: [],
      now: 30,
    });
    expect(report.verdict).toBe('INCONCLUSIVE');
    expect(report.criteria[0].detail).toContain('not qualified');
  });
});
