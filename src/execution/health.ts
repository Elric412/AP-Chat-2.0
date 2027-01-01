/**
 * Runtime health.
 *
 * Diagnostic only: nothing here changes policy, budgets or permissions. A health
 * signal is attributed to a layer so an operator can act, and a warning never
 * silently disables execution.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ExecutionStore } from './store';
import { predictFailure, stepsFromJournal } from './failure-prediction';
import type { HealthFinding, HealthReport, RunStatus } from './types';

export interface HealthOptions {
  dataDir?: string;
  now?: number;
  staleLeaseMs?: number;
  journalLagWarningMs?: number;
}

export function checkHealth(store: ExecutionStore, options: HealthOptions = {}): HealthReport {
  const now = options.now ?? Date.now();
  const staleLeaseMs = options.staleLeaseMs ?? 30_000;
  const journalLagWarningMs = options.journalLagWarningMs ?? 60_000;
  const findings: HealthFinding[] = [];
  const integrity = store.integrityCheck();
  if (!integrity.ok) {
    findings.push({
      id: 'integrity',
      severity: 'critical',
      layer: 'infrastructure',
      message: `database integrity check failed: ${integrity.messages.join('; ')}`,
    });
  }
  const counts = store.healthCounts(now, staleLeaseMs);

  if (counts.attemptsUnknown > 0) {
    findings.push({
      id: 'unknown-outcomes',
      severity: 'critical',
      layer: 'harness',
      message: `${counts.attemptsUnknown} attempt(s) may have caused an external effect whose outcome is unresolved`,
      detail: { attempts: counts.attemptsUnknown },
    });
  }
  if (counts.staleLeases > 0) {
    findings.push({
      id: 'stale-leases',
      severity: 'warning',
      layer: 'infrastructure',
      message: `${counts.staleLeases} dispatched attempt(s) hold an expired lease`,
      detail: { staleLeases: counts.staleLeases },
    });
  }
  if (counts.outboxBacklog > 50) {
    findings.push({
      id: 'outbox-backlog',
      severity: 'warning',
      layer: 'infrastructure',
      message: `${counts.outboxBacklog} pending outbox rows suggest the scheduler is not keeping up`,
      detail: { backlog: counts.outboxBacklog },
    });
  }
  if (counts.runsActive > 0 && counts.journalLagMs > journalLagWarningMs) {
    findings.push({
      id: 'journal-lag',
      severity: 'warning',
      layer: 'harness',
      message: `${counts.runsActive} active run(s) but the journal has been quiet for ${Math.round(counts.journalLagMs / 1000)}s`,
      detail: { lagMs: counts.journalLagMs },
    });
  }
  const host = store.getHost();
  if (host && host.expiresAt < now) {
    findings.push({
      id: 'host-lease-expired',
      severity: 'warning',
      layer: 'infrastructure',
      message: `execution-host lease held by ${host.owner} expired ${Math.round((now - host.expiresAt) / 1000)}s ago`,
    });
  }

  // Verification rejection rate, from the durable verdict journal.
  const verdicts = store
    .listRuns({ limit: 200 })
    .flatMap((run) => store.listJournal(run.id).filter((entry) => entry.kind === 'verdict'))
    .slice(-50);
  const rejected = verdicts.filter((entry) => ['FAILED', 'UNVERIFIED', 'INCONCLUSIVE'].includes(String(entry.payload.verdict)));
  if (verdicts.length >= 10 && rejected.length / verdicts.length > 0.5) {
    findings.push({
      id: 'verification-rejections',
      severity: 'info',
      layer: 'verification',
      message: `${rejected.length}/${verdicts.length} recent verdicts were not VERIFIED; check whether criteria are too strict or deliverables are incomplete`,
    });
  }

  // Repeated tool failures, attributed to the tool layer.
  const toolFailures = new Map<string, number>();
  for (const run of store.listRuns({ limit: 200 })) {
    for (const entry of store.listJournal(run.id)) {
      if (entry.kind !== 'attempt_aborted') continue;
      const tool = typeof entry.payload.tool === 'string'
        ? entry.payload.tool
        : typeof entry.payload.attemptId === 'string'
          ? store.getAttempt(entry.payload.attemptId)?.toolId
          : null;
      if (tool) toolFailures.set(tool, (toolFailures.get(tool) ?? 0) + 1);
    }
  }
  for (const [tool, count] of toolFailures) {
    if (count >= 3) {
      findings.push({
        id: `tool-failures:${tool}`,
        severity: 'warning',
        layer: 'tool',
        message: `${tool} failed ${count} times in recent history`,
        detail: { tool, failures: count },
      });
    }
  }

  // Deteriorating trajectories, from the same journal the kernel writes.
  // Advisory: a prediction never pauses or cancels a run by itself.
  const liveStatuses: readonly RunStatus[] = ['READY', 'RUNNING', 'WAITING', 'SUSPENDED', 'NEEDS_ATTENTION'];
  for (const run of store.listRuns({ limit: 100 })) {
    if (!liveStatuses.includes(run.status)) continue;
    const prediction = predictFailure(stepsFromJournal(store.listJournal(run.id)));
    if (prediction.risk !== 'moderate' && prediction.risk !== 'high') continue;
    findings.push({
      id: `failure-risk:${run.id}`,
      severity: prediction.risk === 'high' ? 'warning' : 'info',
      layer: 'harness',
      message: `run ${run.id} shows ${prediction.risk} failure risk (${prediction.signals.map((signal) => signal.id).join(', ')}); suggested action: ${prediction.intervention}`,
      runId: run.id,
      detail: {
        score: prediction.score,
        signals: prediction.signals,
        intervention: prediction.intervention,
        haltRecommended: prediction.halt,
      },
    });
  }

  // Orphaned and missing artifacts.
  let orphanArtifacts = 0;
  if (options.dataDir && fs.existsSync(options.dataDir)) {
    const referenced = new Set<string>();
    for (const run of store.listRuns({ limit: 500 })) {
      for (const artifact of store.listArtifacts(run.id)) {
        if (typeof artifact.metadata.storedPath === 'string') referenced.add(path.resolve(artifact.metadata.storedPath));
        else {
          findings.push({
            id: `artifact-missing-object:${artifact.id}`,
            severity: 'warning',
            layer: 'harness',
            message: `artifact ${artifact.path} has no stored object reference`,
            runId: run.id,
          });
        }
      }
    }
    const runsDir = path.join(options.dataDir, 'runs');
    if (fs.existsSync(runsDir)) {
      for (const runDir of fs.readdirSync(runsDir)) {
        const objects = path.join(runsDir, runDir, 'artifacts', 'objects');
        if (!fs.existsSync(objects)) continue;
        for (const object of fs.readdirSync(objects)) {
          const absolute = path.resolve(objects, object);
          if (!referenced.has(absolute)) {
            orphanArtifacts += 1;
            findings.push({
              id: `orphan-artifact:${runDir}:${object}`,
              severity: 'info',
              layer: 'harness',
              message: `artifact object ${object} has no database record (possible crash between write and commit)`,
              runId: runDir,
            });
          }
        }
      }
    }
  }

  const critical = findings.some((finding) => finding.severity === 'critical');
  return {
    ok: !critical,
    checkedAt: now,
    findings,
    metrics: {
      runsActive: counts.runsActive,
      attemptsUnknown: counts.attemptsUnknown,
      staleLeases: counts.staleLeases,
      outboxBacklog: counts.outboxBacklog,
      journalLagMs: counts.journalLagMs,
      verificationRejections: rejected.length,
      orphanArtifacts,
    },
  };
}
