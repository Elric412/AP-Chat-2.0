/**
 * Run the RSI-X benchmark and print measured results.
 *
 *   npm run bench:rsi-x
 *
 * Deterministic and model-free. Exits non-zero when a measured gate fails.
 */

import { rsiXBenchmarkFailures, runRsiXBenchmark } from '../src/intelligence/rsi/x-benchmark';

const result = await runRsiXBenchmark();
console.log(JSON.stringify(result, null, 2));
const failures = rsiXBenchmarkFailures(result);
if (failures.length > 0) {
  console.error('\nFAILED thresholds:');
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('\nAll RSI-X benchmark thresholds passed.');
}
