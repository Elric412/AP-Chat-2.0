/**
 * Run the intelligence benchmarks and print measured results.
 *
 *   npx tsx scripts/intelligence-benchmark.ts
 *
 * Exits non-zero when a threshold regresses, so it can gate a change.
 */

import { formatBenchmarkReport, runIntelligenceBenchmarks } from '../src/intelligence/benchmarks';

const report = await runIntelligenceBenchmarks();
console.log(formatBenchmarkReport(report));

const failures: string[] = [];
const context = report.cases.find((testCase) => testCase.name === 'rlm/context-selection');
const learning = report.cases.find((testCase) => testCase.name === 'learning/memory');
const rsi = report.cases.find((testCase) => testCase.name === 'rsi/pipeline');

if (!context) failures.push('missing rlm benchmark');
else {
  if (context.metrics.recursiveAccuracy < 0.9) failures.push(`recursive accuracy ${context.metrics.recursiveAccuracy} < 0.90`);
  if (context.metrics.accuracyLift < 0.3) failures.push(`accuracy lift ${context.metrics.accuracyLift} < 0.30`);
  if (context.metrics.citationAccuracy < 0.9) failures.push(`citation accuracy ${context.metrics.citationAccuracy} < 0.90`);
}

const evidence = report.cases.find((testCase) => testCase.name === 'rlm/evidence');
if (!evidence) failures.push('missing rlm evidence benchmark');
else {
  for (const key of [
    'sourceFilterCorrect',
    'unsafePatternRejected',
    'uniqueParallelCallIds',
    'cancellationSpentNothing',
  ]) {
    if (evidence.metrics[key] !== 1) failures.push(`${key} = ${evidence.metrics[key]} (expected 1)`);
  }
  if (evidence.metrics.fabricatedCitationsAccepted !== 0) {
    failures.push(`fabricated citations accepted: ${evidence.metrics.fabricatedCitationsAccepted}`);
  }
  if (evidence.metrics.verbatimCitationsVerified < 1) {
    failures.push(`verbatim citations verified: ${evidence.metrics.verbatimCitationsVerified}`);
  }
}

const outcomes = report.cases.find((testCase) => testCase.name === 'learning/outcomes');
if (!outcomes) failures.push('missing outcome-semantics benchmark');
else {
  if (outcomes.metrics.unverifiedClassifiedAsSuccess !== 0) {
    failures.push('an unverified completion was classified as a verified success');
  }
  if (outcomes.metrics.adoptedFromUnverifiedOnly !== 0) {
    failures.push(`procedures adopted from unverified evidence: ${outcomes.metrics.adoptedFromUnverifiedOnly}`);
  }
  if (outcomes.metrics.unverifiedEvidenceWeight >= 1) {
    failures.push(`unverified evidence weight ${outcomes.metrics.unverifiedEvidenceWeight} (expected < 1)`);
  }
}

if (!learning) failures.push('missing learning benchmark');
else {
  for (const key of ['preferenceRetention', 'contradictionResolved', 'lessonAdoptedAndRecalled', 'duplicatesCollapsed', 'deletionEffective']) {
    if (learning.metrics[key] !== 1) failures.push(`${key} = ${learning.metrics[key]} (expected 1)`);
  }
  if (learning.metrics.crossUserLeaks !== 0) failures.push(`cross-user leaks: ${learning.metrics.crossUserLeaks}`);
}

if (!rsi) failures.push('missing rsi benchmark');
else {
  if (rsi.metrics.diagnosisRecall < 0.5) failures.push(`diagnosis recall ${rsi.metrics.diagnosisRecall} < 0.50`);
  if (rsi.metrics.falsePositivesOnNoise !== 0) failures.push(`false positives on noise: ${rsi.metrics.falsePositivesOnNoise}`);
  if (rsi.metrics.rollbackRate !== 1) failures.push(`rollback rate ${rsi.metrics.rollbackRate} (expected 1)`);
  if (rsi.metrics.promotedWithoutCanaryEvidence !== 0) {
    failures.push(`promotions without canary evidence: ${rsi.metrics.promotedWithoutCanaryEvidence}`);
  }
  if (rsi.metrics.canariesStarted < 1) failures.push('no canary was started for a measured weakness');
  if (rsi.metrics.experimentsRecorded < 1) failures.push('no experiment evidence was persisted');
  if (rsi.metrics.intervalWidth <= 0) failures.push('evaluation reported no confidence interval');
  if (rsi.metrics.verdictReproducible !== 1) {
    failures.push('a stored verdict could not be re-derived from its own record');
  }
}

if (failures.length > 0) {
  console.error('\nFAILED thresholds:');
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('\nAll benchmark thresholds passed.');
}
