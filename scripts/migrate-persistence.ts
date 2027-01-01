/**
 * Migrate a local DurableStore snapshot and its run-event journals into the
 * configured shared persistence backend.
 *
 *   npm run migrate:persistence -- [--dry-run] [--verify] [--source <dataDir>]
 *
 * The source directory is only read. Re-running is safe: identical records are
 * skipped and nothing is deleted.
 */

import { resolveDataDir } from '../src/server/storage/paths';
import { createPersistenceStore } from '../src/server/storage/persistence';
import { migrateLocalSnapshotToStore } from '../src/server/storage/persistence/migrate';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const verify = args.includes('--verify');
  const sourceIndex = args.indexOf('--source');
  const sourceDir = sourceIndex >= 0 ? args[sourceIndex + 1] : resolveDataDir();
  if (!sourceDir) {
    throw new Error('--source requires a directory path.');
  }
  const target = createPersistenceStore();
  await target.init();
  try {
    const report = await migrateLocalSnapshotToStore({ dataDir: sourceDir, target, dryRun, verify });
    console.log(JSON.stringify({ event: 'persistence.migration', backend: target.kind, ...report }, null, 2));
    if (!dryRun && (!report.verified || report.failures.length > 0 || report.conflicts.length > 0)) {
      process.exitCode = 1;
    }
  } finally {
    await target.close();
  }
}

main().catch((error: unknown) => {
  console.error('[migrate:persistence] failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
