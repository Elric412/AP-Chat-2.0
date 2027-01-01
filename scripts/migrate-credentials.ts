/**
 * Migrate legacy encrypted credentials to the v2 format.
 *
 * Usage:
 *   npm run migrate:credentials            # dry run (default)
 *   npm run migrate:credentials -- --apply # write migrated records
 *
 * Prints only non-secret aggregates.
 */
import { serverCredentials } from '../src/server/security/credentials';
import { durableStore } from '../src/server/storage/durable-store';

function arg(name: string): boolean {
  return process.argv.includes(name);
}

const apply = arg('--apply');
const report = serverCredentials.migrateCredentials({ dryRun: !apply, apply });
if (apply) durableStore.flushSync();
console.log(JSON.stringify(report, null, 2));
if (report.failed > 0) process.exitCode = 1;
