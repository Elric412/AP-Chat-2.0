import express from 'express';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiagnosticCollector } from '../diagnostics/collector';
import { ServerDiagnosticStore } from '../diagnostics/store-server';
import { MemoryIntelligenceStore } from '../intelligence/store';
import type { HarnessPolicy, ImprovementCandidate, IntelligenceMeta, RunExperience } from '../intelligence/types';
import { createDiagnosticsRouter } from '../server/api/diagnostics-routes';
import { ArtifactRegistry } from '../intelligence/rsi/artifacts';
import { validateAndRecordArtifact } from '../intelligence/rsi/validation';

const userScope = (actor: string): string => `user:${actor}`;

let diagStore: ServerDiagnosticStore;
let collector: DiagnosticCollector;
let iStore: MemoryIntelligenceStore;
let server: http.Server;
let baseUrl: string;

async function fetchJson<T>(path: string, tenant = 'user_alpha', init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-tenant': tenant,
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function makeExp(id: string, scope: string, opts: { verified?: boolean; at: number; policy?: RunExperience['policy'] }): RunExperience {
  const verified = opts.verified ?? true;
  return {
    id,
    scope,
    surface: 'server',
    createdAt: opts.at,
    finishedAt: opts.at + 50,
    goalKey: 'update-billing',
    goalSummary: 'Update billing logic',
    category: 'coding',
    provider: 'openai',
    model: 'test-model',
    outcome: verified ? 'verified' : 'completed',
    verificationPassed: verified ? true : null,
    iterations: 3,
    replans: 0,
    toolCalls: 2,
    failures: verified ? 0 : 1,
    tools: verified
      ? [
          { name: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
          { name: 'run_shell', status: 'success', durationMs: 40, attempts: 1 },
        ]
      : [
          { name: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
          { name: 'run_shell', status: 'error', errorCategory: 'execution', durationMs: 40, attempts: 1 },
        ],
    sequence: ['edit_file', 'run_shell'],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1_000 },
    durationMs: 2_000,
    sensitivity: 'normal',
    ...(opts.policy ? { policy: opts.policy } : {}),
  };
}

beforeAll(async () => {
  diagStore = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
  collector = new DiagnosticCollector({ store: diagStore, level: 'debug' });
  iStore = new MemoryIntelligenceStore();

  const router = createDiagnosticsRouter({
    store: () => diagStore,
    collector: () => collector,
    intelligenceStore: () => iStore,
    resolveActor: (req) => String(req.headers['x-tenant'] ?? 'user_alpha'),
    rsiReflector: () => async () => [
      {
        problem: 'Coding runs fail on edit_file without verifying.',
        hypothesis: 'Adding a targeted coding strategy cuts unverified edits.',
        patch: {
          knob: 'prompt.strategy',
          value: {
            id: 'strat-server-verify-after-edit',
            rule: 'Always read modified files and run relevant checks before declaring a coding task done.',
            categories: ['coding'],
            tools: ['edit_file'],
          },
          categories: ['coding'],
        },
        expectedBenefit: 'Higher verified rate in coding tasks.',
        risks: ['Adds one guideline line to coding runs with edit_file.'],
        categories: ['coding'],
      },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use('/api', router);

  server = await new Promise<http.Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind server');
  baseUrl = `http://127.0.0.1:${address.port}/api`;
});

afterAll(async () => {
  await collector.shutdown();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  diagStore.close();
});

describe('server RSI routes & actor scope isolation', () => {
  it('isolates state meta by actor scope instead of matching local only', async () => {
    const alphaScope = userScope('user_alpha');
    const betaScope = userScope('user_beta');

    const metaA: IntelligenceMeta = {
      id: `${alphaScope}:meta`,
      scope: alphaScope,
      updatedAt: 100,
      runsSinceConsolidation: 2,
      runsSinceRsi: 1,
      lastConsolidationAt: 100,
      lastRsiAt: 100,
      rlm: {},
      canaryAttempts: {},
    };
    const metaB: IntelligenceMeta = {
      id: `${betaScope}:meta`,
      scope: betaScope,
      updatedAt: 200,
      runsSinceConsolidation: 4,
      runsSinceRsi: 2,
      lastConsolidationAt: 200,
      lastRsiAt: 200,
      rlm: {},
      canaryAttempts: {},
    };
    await iStore.upsert('meta', metaA);
    await iStore.upsert('meta', metaB);

    const alphaState = await fetchJson<{ available: boolean; state: { scope: string; maintenance: { runsSinceRsi: number | null } } }>(
      '/intelligence/state',
      'user_alpha',
    );
    const betaState = await fetchJson<{ available: boolean; state: { scope: string; maintenance: { runsSinceRsi: number | null } } }>(
      '/intelligence/state',
      'user_beta',
    );

    expect(alphaState.status).toBe(200);
    expect(alphaState.data.state.scope).toBe(alphaScope);
    expect(alphaState.data.state.maintenance.runsSinceRsi).toBe(1);
    expect(betaState.data.state.scope).toBe(betaScope);
    expect(betaState.data.state.maintenance.runsSinceRsi).toBe(2);
  });

  it('runs reflective RSI cycle, evaluates canary evidence, promotes, and rolls back cleanly', async () => {
    const scope = userScope('user_alpha');
    const baseAt = Date.now() - 60_000;
    for (let idx = 0; idx < 10; idx += 1) {
      await iStore.upsert(
        'experiences',
        makeExp(`alpha-seed-${idx}`, scope, {
          verified: idx % 2 === 0,
          at: baseAt + idx * 500,
        }),
      );
    }

    const runRes = await fetchJson<{
      report: {
        created: ImprovementCandidate[];
        canariesStarted: ImprovementCandidate[];
      };
      effectivePolicy: HarnessPolicy;
    }>('/intelligence/rsi/run', 'user_alpha', { method: 'POST' });

    expect(runRes.status).toBe(200);
    expect(runRes.data.report.created.some((c) => c.origin === 'reflective')).toBe(true);
    expect(runRes.data.report.canariesStarted.length).toBeGreaterThanOrEqual(1);
    const activeCanary = runRes.data.effectivePolicy.canary;
    expect(activeCanary).toBeDefined();

    // Seed medium-risk candidate to verify /approve promotes it straight to canary when no canary is active later,
    // first evaluate and promote the active low-risk canary.
    const evalClock = Date.now() + 1_000;
    for (let idx = 0; idx < 5; idx += 1) {
      await iStore.upsert(
        'experiences',
        makeExp(`alpha-t-${idx}`, scope, {
          verified: true,
          at: evalClock + idx * 100,
          policy: {
            version: runRes.data.effectivePolicy.version,
            active: [activeCanary!.patch.knob],
            applied: [activeCanary!.patch.knob],
            canary: activeCanary!.patch.knob,
          },
        }),
      );
      await iStore.upsert(
        'experiences',
        makeExp(`alpha-c-${idx}`, scope, {
          verified: false,
          at: evalClock + 1_000 + idx * 100,
          policy: {
            version: runRes.data.effectivePolicy.version,
            active: [],
            applied: [],
            canary: null,
          },
        }),
      );
    }

    const evalRes = await fetchJson<{
      candidate: ImprovementCandidate;
      effectivePolicy: HarnessPolicy;
    }>(`/intelligence/rsi/candidates/${activeCanary!.candidateId}/evaluate`, 'user_alpha', {
      method: 'POST',
    });
    expect(evalRes.status).toBe(200);
    expect(evalRes.data.candidate.status).toBe('promoted');
    expect(evalRes.data.effectivePolicy.canary).toBeNull();
    expect(evalRes.data.effectivePolicy.patches.some((p) => p.knob === activeCanary!.patch.knob)).toBe(true);

    // Promote endpoint enforces passing evaluation when called manually on a non-passing candidate.
    const notReady = runRes.data.report.created.find((c) => c.id !== activeCanary!.candidateId);
    expect(notReady).toBeDefined();
    const badPromote = await fetchJson<{ error: string }>(
      `/intelligence/rsi/candidates/${notReady!.id}/promote`,
      'user_alpha',
      { method: 'POST' },
    );
    expect(badPromote.status).toBe(400);

    // Approve + start canary on another proposed candidate now that canary slot is free.
    const approveRes = await fetchJson<{
      candidate: ImprovementCandidate;
      effectivePolicy: HarnessPolicy;
    }>(`/intelligence/rsi/candidates/${notReady!.id}/approve`, 'user_alpha', {
      method: 'POST',
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.candidate.status).toBe('canary');
    expect(approveRes.data.effectivePolicy.canary?.candidateId).toBe(notReady!.id);

    // Roll back the promoted candidate cleanly.
    const rollbackRes = await fetchJson<{
      candidate: ImprovementCandidate;
      effectivePolicy: HarnessPolicy;
    }>(`/intelligence/rsi/candidates/${activeCanary!.candidateId}/rollback`, 'user_alpha', {
      method: 'POST',
    });
    expect(rollbackRes.status).toBe(200);
    expect(rollbackRes.data.candidate.status).toBe('rolled_back');

    const detailsRes = await fetchJson<{
      scope: string;
      digest: { sampleSize: number } | null;
      experiments: unknown[];
    }>('/intelligence/rsi/details', 'user_alpha');
    expect(detailsRes.status).toBe(200);
    expect(detailsRes.data.scope).toBe(scope);
    expect(detailsRes.data.digest?.sampleSize).toBeGreaterThanOrEqual(10);
    expect(detailsRes.data.experiments.length).toBeGreaterThanOrEqual(1);
  });

  it('exposes RSI-X targets, observe-mode cycles, artifact activation/rollback and tenant isolation', async () => {
    const targetsRes = await fetchJson<{ supported: Array<{ id: string }>; unsupported: Array<{ id: string }> }>('/intelligence/rsi/x/targets', 'user_alpha');
    expect(targetsRes.status).toBe(200);
    expect(targetsRes.data.supported.length).toBeGreaterThan(10);
    expect(targetsRes.data.unsupported.some((target) => target.id === 'protected.permissions' || target.id === 'meta.protected_evaluator')).toBe(true);

    const cycleRes = await fetchJson<{
      report: { autonomy: { mode: string }; artifactsStaged: string[]; artifactsActivated?: string[] };
      autonomyMode: string;
    }>('/intelligence/rsi/x/cycle', 'user_alpha', {
      method: 'POST',
      body: JSON.stringify({ autonomyMode: 'observe' }),
    });
    expect(cycleRes.status).toBe(200);
    expect(cycleRes.data.autonomyMode).toBe('observe');
    expect(cycleRes.data.report.autonomy.mode).toBe('observe');
    expect(cycleRes.data.report.artifactsStaged).toHaveLength(0);
    expect(cycleRes.data.report.artifactsActivated ?? []).toHaveLength(0);

    const maintenanceRes = await fetchJson<{ maintenance: { enqueued: boolean }; queued: { item: { status: string } } | null }>(
      '/intelligence/rsi/x/maintenance',
      'user_alpha',
      { method: 'POST', body: JSON.stringify({ autonomyMode: 'suggest' }) },
    );
    expect(maintenanceRes.status).toBe(200);

    const scope = userScope('user_alpha');
    const registry = new ArtifactRegistry(iStore, scope);
    const staged = await registry.stage({
      targetId: 'harness.instruction',
      type: 'instruction',
      payload: {
        kind: 'instruction',
        id: 'route-verify-before-claim',
        text: 'Always run the focused check and report its actual result before claiming completion.',
        categories: ['coding'],
      },
    });
    const validated = await validateAndRecordArtifact({ store: iStore, scope, artifact: staged });

    const foreign = await fetchJson<{ error: string }>(
      `/intelligence/rsi/artifacts/${validated.artifact.id}/activate`,
      'user_beta',
      { method: 'POST' },
    );
    expect(foreign.status).toBe(404);

    const activateRes = await fetchJson<{
      artifact: { id: string; status: string; version: number };
      activation: { artifactId: string; artifactVersion: number; consumers: string[] };
      ledger: { effectState: string; proofStatus: string; activatedVersion: number };
    }>(`/intelligence/rsi/artifacts/${validated.artifact.id}/activate`, 'user_alpha', { method: 'POST' });
    expect(activateRes.status).toBe(200);
    expect(activateRes.data.artifact.status).toBe('active');
    expect(activateRes.data.activation.artifactVersion).toBe(1);
    expect(activateRes.data.activation.consumers.length).toBeGreaterThan(0);
    expect(activateRes.data.ledger.effectState).toBe('activated');
    expect(activateRes.data.ledger.proofStatus).not.toBe('proven');

    const listRes = await fetchJson<{ active: Array<{ id: string }>; ledger: Array<{ artifactId: string }> }>('/intelligence/rsi/x/artifacts', 'user_alpha');
    expect(listRes.status).toBe(200);
    expect(listRes.data.active.some((artifact) => artifact.id === validated.artifact.id)).toBe(true);

    const rollbackRes = await fetchJson<{
      artifact: { status: string };
      ledger: { effectState: string; rollbackHistory: unknown[] };
    }>(`/intelligence/rsi/artifacts/${validated.artifact.id}/rollback`, 'user_alpha', {
      method: 'POST',
      body: JSON.stringify({ reason: 'route test rollback' }),
    });
    expect(rollbackRes.status).toBe(200);
    expect(rollbackRes.data.artifact.status).toBe('rolled_back');
    expect(rollbackRes.data.ledger.effectState).toBe('rolled_back');
    expect(rollbackRes.data.ledger.rollbackHistory.length).toBeGreaterThanOrEqual(1);

    const ledgerRes = await fetchJson<{ records: Array<{ artifactId: string }> }>('/intelligence/rsi/x/ledger', 'user_alpha');
    expect(ledgerRes.status).toBe(200);
    expect(ledgerRes.data.records.some((record) => record.artifactId === validated.artifact.id)).toBe(true);
  });
});
