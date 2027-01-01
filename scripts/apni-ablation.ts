/**
 * APNI-X integration and ablation benchmark.
 *
 *   npm run bench:apni-ablation
 *   npm run bench:apni-ablation -- --json
 *
 * Deterministic simulated workloads over the real APNI modules. No provider is
 * called; see the report's limitations before citing any number.
 */

import { runAblationBenchmark } from '../src/apni/ablation';

const report = await runAblationBenchmark();
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('\nAPNI-X ablation benchmark');
  console.log(report.note);
  console.log(`\nScenarios: ${report.scenarios} (${report.kind})`);
  console.log('\nConfigurations');
  printRows(report.configurations);
  console.log('\nAblations (full minus one integration)');
  printRows(report.ablations);
  console.log('\nLimitations:');
  for (const limitation of report.limitations) console.log(`  - ${limitation}`);
  console.log('');
}

function printRows(rows: readonly { name: string; totals: {
  deliverySuccessRate: number; guidanceAccuracy: number | null; memoryUsefulness: number | null;
  toolCallsPerVerifiedSuccess: number | null; tokens: number; costUsd: number; latencyMs: number;
  longHorizonSuccessRate: number; generalizationSuccessRate: number | null; controlFailures: number;
  instability: number; lessonsActive: number; experiencesCaptured: number; rlmOutcomes: number;
  contextRecords: number; childOutcomes: number; improvementHypotheses: number; adaptationOverheadMs: number;
} }[]): void {
  for (const row of rows) {
    const t = row.totals;
    console.log(
      `  ${row.name.padEnd(24)} success=${pct(t.deliverySuccessRate)} guidance=${fmt(t.guidanceAccuracy)}`
      + ` memory=${fmt(t.memoryUsefulness)} tools/ok=${t.toolCallsPerVerifiedSuccess ?? 'n/a'}`
      + ` tokens=${t.tokens} cost=$${t.costUsd.toFixed(4)} latency=${t.latencyMs}ms`
      + ` long=${pct(t.longHorizonSuccessRate)} gen=${fmt(t.generalizationSuccessRate)} ctrlFail=${t.controlFailures}`
      + ` instability=${t.instability} lessons=${t.lessonsActive} exps=${t.experiencesCaptured}`
      + ` rlm=${t.rlmOutcomes} ctx=${t.contextRecords} children=${t.childOutcomes} hyps=${t.improvementHypotheses}`
      + ` overhead=${t.adaptationOverheadMs}ms`,
    );
  }
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function fmt(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(3);
}
