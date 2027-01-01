/**
 * APNI-X adaptation benchmark.
 *
 * Runs the deterministic simulated-user suite and prints a per-scenario and
 * total comparison against the baselines. This measures the adaptation layer,
 * not model quality: no provider is called.
 *
 *   npm run bench:apni
 */

import { runAdaptationBenchmark, adaptationLift } from '../src/apni/evaluation';

const report = runAdaptationBenchmark();

console.log('\nAPNI-X adaptation benchmark');
console.log(report.note);
console.log(`\nScenarios: ${report.scenarios.length}`);
for (const scenario of report.scenarios) {
  console.log(`\n  ${scenario.scenario} (${scenario.lever})`);
  for (const metrics of scenario.metrics) {
    console.log(
      `    ${metrics.baseline.padEnd(14)} precision=${fmt(metrics.inferencePrecision)} recall=${fmt(metrics.recall)}`
      + ` latency=${metrics.adaptationLatency ?? 'n/a'} over=${metrics.overAdaptation} under=${metrics.underAdaptation} instability=${metrics.instability}`,
    );
  }
}

console.log('\nTotals');
for (const total of report.totals) {
  console.log(
    `  ${total.baseline.padEnd(14)} precision=${fmt(total.inferencePrecision)} recall=${fmt(total.recall)}`
    + ` over=${total.overAdaptation} under=${total.underAdaptation} instability=${total.instability}`,
  );
}

console.log(`\nLift over static: ${fmt(adaptationLift(report, 'static'))}`);
console.log(`Lift over explicit-only: ${fmt(adaptationLift(report, 'explicit_only'))}`);
console.log('\nLimitations:');
for (const limitation of report.limitations) console.log(`  - ${limitation}`);
console.log('');

function fmt(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(3);
}
