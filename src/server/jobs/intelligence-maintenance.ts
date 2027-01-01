/**
 * Intelligence maintenance pass for the persistent server host.
 *
 * Reuses the existing BackgroundJobRuntime maintenance cadence and the existing
 * IntelligenceStore; it adds no timer, queue or kernel of its own. Each pass
 * aggregates triggers, recovers stale experiment leases and executes at most one
 * queued experiment per user scope with that scope's last recorded autonomy
 * mode. The engine's permission table remains the authority: a mode persisted
 * by a client cannot grant capabilities the backend does not implement.
 */

import { serverIntelligenceStore } from '../agent/intelligence-store';
import { RsiEngine } from '../../intelligence/rsi/engine';
import { ImprovementEffectLedger } from '../../intelligence/rsi/ledger';
import { runRsiMaintenance, type MaintenanceResult } from '../../intelligence/rsi/triggers';
import type { RsiAutonomyMode } from '../../intelligence/settings';
import type { IntelligenceMeta, IntelligenceStore, RunExperience } from '../../intelligence/types';
import { isMemoryLearningEnabled } from '../../memory/capability';

function parseMode(raw: unknown, fallback: RsiAutonomyMode): RsiAutonomyMode {
  switch (raw) {
    case 'observe':
    case 'suggest':
    case 'controlled_adaptive':
    case 'research':
      return raw;
    default:
      return fallback;
  }
}

/** Server default is conservative; a user scope opts into more via recorded settings. */
function envDefaultMode(): RsiAutonomyMode {
  return parseMode(process.env.AP_RSI_AUTONOMY_MODE, 'suggest');
}

export interface ScopeMaintenanceResult {
  scope: string;
  mode: RsiAutonomyMode;
  maintenance: MaintenanceResult;
  queued: Awaited<ReturnType<RsiEngine['runQueuedExperiment']>>;
}

export interface IntelligenceMaintenanceResult {
  skipped: boolean;
  scopes: ScopeMaintenanceResult[];
}

export async function runServerIntelligenceMaintenance(input: {
  store?: IntelligenceStore;
  now?: number;
  workerId?: string;
  maxScopes?: number;
} = {}): Promise<IntelligenceMaintenanceResult> {
  if (process.env.AP_INTELLIGENCE === 'off') return { skipped: true, scopes: [] };
  const now = input.now ?? Date.now();
  const store = input.store ?? serverIntelligenceStore;
  const [experiences, metas] = await Promise.all([
    store.list<RunExperience>('experiences'),
    store.list<IntelligenceMeta>('meta'),
  ]);

  const byScope = new Map<string, RunExperience[]>();
  for (const experience of experiences) {
    const scope = experience.scope ?? '';
    if (!scope.startsWith('user:')) continue;
    const list = byScope.get(scope) ?? [];
    list.push(experience);
    byScope.set(scope, list);
  }

  const limit = Math.max(1, input.maxScopes ?? 25);
  const selected = [...byScope.entries()]
    .sort(([leftScope, leftRows], [rightScope, rightRows]) => {
      const leftLast = Math.max(0, ...leftRows.map((row) => row.finishedAt || row.createdAt));
      const rightLast = Math.max(0, ...rightRows.map((row) => row.finishedAt || row.createdAt));
      return rightLast - leftLast || leftScope.localeCompare(rightScope);
    })
    .slice(0, limit);

  const results: ScopeMaintenanceResult[] = [];
  for (const [scope, scopeExperiences] of selected) {
    // A user who turned Memory & Learning off is skipped by background RSI.
    const userId = scope.startsWith('user:') ? scope.slice(5) : undefined;
    if (!isMemoryLearningEnabled(userId)) continue;
    const meta = metas.find((record) => record.scope === scope);
    const mode = parseMode(meta?.rsiAutonomyMode, envDefaultMode());
    const ledger = new ImprovementEffectLedger(store, scope, () => now);
    const maintenance = await runRsiMaintenance({
      store,
      scope,
      experiences: scopeExperiences,
      ledger: await ledger.list(),
      mode,
      now,
    });
    const engine = new RsiEngine(store, scope, { autonomyMode: mode, now: () => now });
    const queued = await engine.runQueuedExperiment(input.workerId ?? 'background-maintenance', scopeExperiences);
    results.push({ scope, mode, maintenance, queued });
  }
  return { skipped: false, scopes: results };
}
