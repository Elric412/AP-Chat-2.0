// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { reconstructRun } from '../execution/replay';
import { ReplayMigrationRegistry } from '../execution/migrations';

const NOW = 1_700_000_000_000;
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-migrations-'));
  cleanup.push(dir);
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const kernel = new ExecutionKernel({
    store,
    tools: new ToolRegistry(),
    verifiers: new VerifierRegistry(),
    dataDir: dir,
    now: () => NOW,
  });
  return { store, kernel };
}

function createHistoricalRun(store: ExecutionStore, kernel: ExecutionKernel, version: string): string {
  const compiled = compileTask({
    userId: 'user_migrations',
    request: {
      request: 'Write the migration fixture.',
      deliverables: [{ path: 'reports/migration.md', content: '# Migration\n' }],
    },
    tools: kernel.tools.descriptors(),
    now: NOW,
  });
  if (compiled.status !== 'compiled') throw new Error('fixture failed');
  const created = kernel.createRun(compiled);
  // Simulate a history written before runtime versions were recorded.
  store.appendJournal({
    runId: created.runId,
    ts: NOW,
    kind: 'run_created',
    correlationId: null,
    causationId: null,
    payload: { runtimeVersion: version },
  });
  return created.runId;
}

describe('replay migrations', () => {
  it('refuses an unregistered historical version instead of reinterpreting it', () => {
    const { store, kernel } = harness();
    const runId = createHistoricalRun(store, kernel, 'execution-kernel/0.9.0');

    const reconstruction = reconstructRun(store, runId, { migrations: new ReplayMigrationRegistry() })!;

    expect(reconstruction.compatibility.status).toBe('requires_migration');
    expect(reconstruction.compatibility.reasons.join(' ')).toContain('execution-kernel/0.9.0');
    store.close();
  });

  it('applies an explicit versioned handler and records what ran', () => {
    const { store, kernel } = harness();
    const runId = createHistoricalRun(store, kernel, 'execution-kernel/0.9.0');
    const migrations = new ReplayMigrationRegistry().register(
      'execution-kernel/0.9.0',
      'drop obsolete note nodes',
      (graph) => ({ ...graph, nodes: graph.nodes.filter((node) => node.kind !== 'note') }),
    );

    const reconstruction = reconstructRun(store, runId, { migrations })!;

    expect(reconstruction.compatibility.status).toBe('compatible');
    expect(reconstruction.compatibility.appliedMigrations).toEqual([
      'execution-kernel/0.9.0 → execution-kernel/1.0.0: drop obsolete note nodes',
    ]);
    store.close();
  });

  it('rejects a duplicate migration for the same source version', () => {
    const migrations = new ReplayMigrationRegistry().register('v1', 'first', (graph) => graph);
    expect(() => migrations.register('v1', 'second', (graph) => graph)).toThrow(/already registered/);
  });
});
