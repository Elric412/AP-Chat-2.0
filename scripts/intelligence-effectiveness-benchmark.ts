/**
 * Real-provider intelligence effectiveness benchmark CLI.
 *
 * Usage:
 *   npm run bench:effectiveness -- --provider openai --model gpt-4o-mini --trials 1
 *
 * Requires the provider's API key in the environment. With no key it exits
 * non-zero and writes no report, so a synthetic run is never mistaken for a
 * real-provider evaluation.
 */

import { parseBenchmarkArgs, runEffectivenessBenchmark } from '../src/bench/effectiveness/runner';

async function main(): Promise<void> {
  let args;
  try {
    args = parseBenchmarkArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  try {
    const report = await runEffectivenessBenchmark(args, (line) => console.log(line));
    console.log('\nConfiguration summary (quality and efficiency reported separately):');
    for (const summary of report.configurations) {
      const comparison = summary.comparisonToBaseline;
      console.log(
        `- ${summary.configuration}: acceptance ${summary.quality.meanAcceptanceScore.toFixed(3)}, pass ${summary.quality.passRate.toFixed(3)}, `
        + `mean tokens ${summary.efficiency.meanTotalTokens ?? 'n/a'}, mean latency ${Math.round(summary.efficiency.meanLatencyMs)} ms, failures ${summary.failures}`
        + (comparison
          ? `, lift vs baseline ${comparison.qualityLift ?? 'n/a'}, token ratio ${comparison.totalTokenRatio ?? 'n/a'}`
          : ''),
      );
    }
    console.log(`\nEvidence class: ${report.evidenceClass}. Report written to ${args.outputPath}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

void main();
