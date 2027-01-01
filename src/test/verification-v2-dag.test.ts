import { describe, expect, it } from 'vitest';
import {
  clearQualificationCache,
  getQualifiedVerifiers,
  qualifyVerifiers,
  VerifierRegistry,
  type VerifierDefinition,
} from '../execution/verification';
import {
  computeCheckFingerprint,
  executeVerificationDag,
  selectAffectedChecks,
  VerificationEvidenceCache,
  type VerificationCheckInput,
} from '../execution/verification-dag';

describe('verifier qualification cache', () => {
  it('reuses cached qualification results and invalidates when version or code changes', () => {
    clearQualificationCache();
    const registry = new VerifierRegistry();
    const first = getQualifiedVerifiers(registry);
    const second = getQualifiedVerifiers(registry);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);

    let runs = 0;
    const customV1: VerifierDefinition = {
      id: 'custom.echo',
      version: '1',
      layer: 'artifact',
      description: 'Checks echo output',
      supports: (check) => check.type === 'evidence_recorded',
      verify: (ctx) => {
        runs += 1;
        return [{
          source: 'execution_result',
          observationType: 'test',
          expected: 'ok',
          observed: String(ctx.output?.val ?? ''),
          method: 'custom_check',
          result: ctx.output?.val === 'ok' ? 'pass' : 'fail',
          confidence: 1,
        }];
      },
      qualification: [
        {
          name: 'pos',
          kind: 'positive',
          expect: 'pass',
          fixture: () => ({
            runId: 'r',
            nodeId: 'n',
            criterion: { id: 'c', requirementId: 'req', description: 'pos', criterionClass: 'deterministic', mandatory: true },
            output: { val: 'ok' },
            artifacts: [],
            readArtifact: () => null,
          }),
        },
        {
          name: 'neg',
          kind: 'negative',
          expect: 'fail',
          fixture: () => ({
            runId: 'r',
            nodeId: 'n',
            criterion: { id: 'c', requirementId: 'req', description: 'neg', criterionClass: 'deterministic', mandatory: true },
            output: { val: 'bad' },
            artifacts: [],
            readArtifact: () => null,
          }),
        },
      ],
    };
    const r1 = new VerifierRegistry([customV1]);
    const report1 = getQualifiedVerifiers(r1);
    expect(report1.qualified).toContain('custom.echo@1');
    const runsAfterFirst = runs;
    expect(runsAfterFirst).toBe(2);
    getQualifiedVerifiers(r1);
    expect(runs).toBe(runsAfterFirst);

    const r2 = new VerifierRegistry([{ ...customV1, version: '2' }]);
    const report2 = getQualifiedVerifiers(r2);
    expect(runs).toBeGreaterThan(runsAfterFirst);
    expect(report2.qualified).toContain('custom.echo@2');
  });

  it('demonstrates measurable speedup over uncached qualification', () => {
    clearQualificationCache();
    const registry = new VerifierRegistry();
    // Warm cache once (mirrors steady-state verification loops).
    getQualifiedVerifiers(registry);

    const iterations = 500;
    const tUncachedStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      qualifyVerifiers(registry);
    }
    const uncachedMs = performance.now() - tUncachedStart;

    const tCachedStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      getQualifiedVerifiers(registry);
    }
    const cachedMs = performance.now() - tCachedStart;

    expect(cachedMs).toBeLessThan(uncachedMs);
  });
});

describe('incremental verification DAG and evidence cache', () => {
  const sampleChecks: VerificationCheckInput[] = [
    { id: 'typecheck', version: '1', level: 'level1_static', deterministic: true, alwaysRun: true, run: async () => ({ passed: true, summary: 'ok' }) },
    { id: 'ui-tests', version: '1', level: 'level2_targeted', deterministic: true, matchedPaths: ['src/components/**', '*.css'], dependsOn: ['typecheck'], run: async () => ({ passed: true, summary: 'ok' }) },
    { id: 'server-tests', version: '1', level: 'level2_targeted', deterministic: true, matchedPaths: ['src/server/**'], dependsOn: ['typecheck'], run: async () => ({ passed: true, summary: 'ok' }) },
    { id: 'regression', version: '1', level: 'level3_regression', deterministic: true, matchedPaths: ['src/core/**'], run: async () => ({ passed: true, summary: 'ok' }) },
  ];

  it('selects only affected checks and pulls in dependencies', () => {
    const selected = selectAffectedChecks(['src/components/Button.tsx'], sampleChecks);
    expect(selected.map((c) => c.id)).toEqual(['typecheck', 'ui-tests']);

    const widened = selectAffectedChecks(['package.json'], sampleChecks);
    expect(widened.map((c) => c.id)).toEqual(['typecheck', 'ui-tests', 'server-tests', 'regression']);
  });

  it('runs independent checks concurrently and isolates branch failures', async () => {
    let active = 0;
    let peak = 0;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const report = await executeVerificationDag(
      [
        {
          id: 'fail-branch',
          version: '1',
          level: 'level2_targeted',
          deterministic: true,
          run: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await wait(25);
            active -= 1;
            return { passed: false, summary: 'boom' };
          },
        },
        {
          id: 'dependent',
          version: '1',
          level: 'level3_regression',
          deterministic: true,
          dependsOn: ['fail-branch'],
          run: async () => ({ passed: true, summary: 'should not run' }),
        },
        {
          id: 'independent',
          version: '1',
          level: 'level2_targeted',
          deterministic: true,
          run: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await wait(25);
            active -= 1;
            return { passed: true, summary: 'still ran' };
          },
        },
      ],
      { maxConcurrency: 3 },
    );
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(report.passed).toBe(false);
    expect(report.results.find((r) => r.id === 'dependent')?.skipped).toBe(true);
    expect(report.results.find((r) => r.id === 'independent')?.passed).toBe(true);
  });

  it('caches only deterministic checks and invalidates when input contents change', async () => {
    const cache = new VerificationEvidenceCache();
    let detRuns = 0;
    let nonDetRuns = 0;
    const checks: VerificationCheckInput[] = [
      {
        id: 'det',
        version: '1',
        level: 'level1_static',
        deterministic: true,
        run: async () => {
          detRuns += 1;
          return { passed: true, summary: 'ok' };
        },
      },
      {
        id: 'nondet',
        version: '1',
        level: 'level4_semantic',
        deterministic: false,
        run: async () => {
          nonDetRuns += 1;
          return { passed: true, summary: 'ok' };
        },
      },
    ];

    const first = await executeVerificationDag(checks, {
      cache,
      inputFilesByCheck: { det: { 'a.ts': 'export const a = 1;' }, nondet: { 'a.ts': 'export const a = 1;' } },
    });
    expect(first.cacheHitCount).toBe(0);
    expect(detRuns).toBe(1);
    expect(nonDetRuns).toBe(1);

    const second = await executeVerificationDag(checks, {
      cache,
      inputFilesByCheck: { det: { 'a.ts': 'export const a = 1;' }, nondet: { 'a.ts': 'export const a = 1;' } },
    });
    expect(second.cacheHitCount).toBe(1);
    expect(detRuns).toBe(1);
    expect(nonDetRuns).toBe(2);

    const third = await executeVerificationDag(checks, {
      cache,
      inputFilesByCheck: { det: { 'a.ts': 'export const a = 2;' }, nondet: { 'a.ts': 'export const a = 2;' } },
    });
    expect(third.cacheHitCount).toBe(0);
    expect(detRuns).toBe(2);

    const fp1 = computeCheckFingerprint({ id: 'det', version: '1', inputContents: { 'a.ts': '1' } });
    const fp2 = computeCheckFingerprint({ id: 'det', version: '1', inputContents: { 'a.ts': '2' } });
    expect(fp1).not.toBe(fp2);
  });
});
