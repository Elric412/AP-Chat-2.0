// @vitest-environment node
/**
 * Frontier-intelligence increment: intent analysis, verification planning and
 * failure prediction, exercised through the real compiler and the real journal
 * adapter. Expected values come from the contract described in each test, not
 * from whatever the code happens to print.
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileTask } from '../execution/compiler';
import { ExecutionStore } from '../execution/store';
import { ExecutionKernel } from '../execution/kernel';
import { VerifierRegistry } from '../execution/verification';
import { checkHealth } from '../execution/health';
import { analyzeIntent } from '../execution/intent-analysis';
import { assessGeneratedTestSuite, deriveVerificationPlan } from '../execution/verification-plan';
import { predictFailure, stepsFromJournal, type StepSignal } from '../execution/failure-prediction';
import { ToolRegistry } from '../execution/tools';
import type { IntentContract, JournalEntry, Requirement } from '../execution/types';

const tools = new ToolRegistry();
const descriptors = tools.descriptors();
const healthDirs: string[] = [];

afterEach(() => {
  while (healthDirs.length > 0) {
    const dir = healthDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function compile(request: string, deliverables: Array<{ path: string; content: string; criterion?: string }> = []) {
  return compileTask({ userId: 'user_frontier', request: { request, deliverables }, tools: descriptors, now: 1_700_000_000_000 });
}

function requirement(id: string, text: string): Requirement {
  return { id, text, kind: 'constraint_hard', provenance: { source: 'user_explicit', confidence: 1 }, mandatory: true };
}

function entry(kind: JournalEntry['kind'], payload: Record<string, unknown>, ts: number): JournalEntry {
  return { seq: ts, runSeq: ts, runId: 'run_1', ts, kind, causationId: null, correlationId: null, payload };
}

function step(overrides: Partial<StepSignal> = {}): StepSignal {
  return {
    toolId: 'fs.write',
    nodeId: 'node_a',
    ok: true,
    failureClass: null,
    changedWorkspace: true,
    latencyMs: 40,
    ...overrides,
  };
}

describe('intent analysis', () => {
  it('reports a requirement and its negation as one contradiction', () => {
    const analysis = analyzeIntent([
      requirement('req_1', 'You must use tabs for indentation.'),
      requirement('req_2', 'You must not use tabs for indentation.'),
    ]);
    expect(analysis.contradictions).toHaveLength(1);
    expect(analysis.contradictions[0].resolved).toBe(false);
    expect(analysis.contradictions[0].impact).toBe('deliverable');
    expect(analysis.blocksCompilation).toBe(true);
  });

  it('treats a contradiction about data as an authorization question', () => {
    const analysis = analyzeIntent([
      requirement('req_1', 'Delete the archived users.'),
      requirement('req_2', 'Do not delete the archived users.'),
    ]);
    expect(analysis.contradictions).toHaveLength(1);
    expect(analysis.contradictions[0].impact).toBe('both');
  });

  it('flags a destructive action with no bounded target', () => {
    const analysis = analyzeIntent([requirement('req_1', 'Delete all files in the workspace.')]);
    expect(analysis.authorizationAmbiguities).toHaveLength(1);
    expect(analysis.authorizationAmbiguities[0].impact).toBe('authorization');
    expect(analysis.blocksCompilation).toBe(true);
  });

  it('does not treat amplification wording as a conflict', () => {
    const analysis = analyzeIntent([
      requirement('req_1', 'You must include both products in the summary.'),
      requirement('req_2', 'Do not include duplicate products in the summary.'),
    ]);
    expect(analysis.ambiguities).toHaveLength(0);
    expect(analysis.blocksCompilation).toBe(false);
  });

  it('blocks compilation of a contradictory request even when deliverables are complete', () => {
    const compiled = compile('Write reports/notes.md. You must use tabs. You must not use tabs.', [
      { path: 'reports/notes.md', content: '# Notes\n' },
    ]);
    expect(compiled.status).toBe('needs_clarification');
    expect(compiled.graph).toBeNull();
    expect(compiled.problems.some((problem) => problem.includes('both requires and forbids'))).toBe(true);
    expect(compiled.verificationPlan.intentId).toBe(compiled.intent.id);
  });

  it('blocks a destructive request with an unbounded scope before planning it', () => {
    const compiled = compile('Delete all files in the workspace and write reports/cleanup.md.', [
      { path: 'reports/cleanup.md', content: '# Cleanup\n' },
    ]);
    expect(compiled.status).toBe('needs_clarification');
    expect(compiled.intent.ambiguities.some((ambiguity) => ambiguity.impact === 'authorization')).toBe(true);
  });

  it('leaves an ordinary negated constraint compilable', () => {
    const compiled = compile('Write reports/a.md. Do not include secrets in it.', [
      { path: 'reports/a.md', content: '# A\n' },
    ]);
    expect(compiled.status).toBe('compiled');
    expect(compiled.intent.ambiguities.some((ambiguity) => ambiguity.impact === 'both')).toBe(false);
  });
});

describe('verification planning', () => {
  it('derives deterministic checks plus type/test checks for code deliverables', () => {
    const compiled = compile('Write src/add.ts and make it add two numbers.', [
      { path: 'src/add.ts', content: 'export const add = (a: number, b: number) => a + b;\n' },
    ]);
    expect(compiled.status).toBe('compiled');
    const families = compiled.verificationPlan.steps.map((item) => item.family);
    expect(families).toContain('artifact_integrity');
    expect(families).toContain('execution_evidence');
    expect(families).toContain('typecheck');
    expect(families).toContain('unit_tests');
    const unit = compiled.verificationPlan.steps.find((item) => item.family === 'unit_tests')!;
    expect(unit.mandatory).toBe(true);
    expect(unit.executor).toBe('agent_generated');
    expect(compiled.verificationPlan.blindSpots.length).toBeGreaterThan(0);
  });

  it('turns a semantic criterion into a human review step instead of a fake check', () => {
    const intent: IntentContract = {
      id: 'intent_1',
      version: 1,
      createdAt: 1,
      userId: 'user_1',
      originalRequest: 'Write a persuasive essay.',
      normalizedObjective: 'Write a persuasive essay.',
      requirements: [],
      assumptions: [],
      ambiguities: [],
      deliverables: [],
      acceptanceCriteria: [
        {
          id: 'crit_1',
          requirementId: 'req_1',
          description: 'the essay is persuasive',
          criterionClass: 'human',
          mandatory: true,
        },
      ],
      riskClass: 'low',
      verificationRequirement: 'standard',
    };
    const plan = deriveVerificationPlan(intent);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].family).toBe('human_review');
    expect(plan.steps[0].executor).toBe('human');
    expect(plan.steps[0].mandatory).toBe(true);
    expect(plan.deterministicShare).toBe(0);
  });

  it('requires security review for a high-risk contract', () => {
    const compiled = compile('Write reports/audit.md and change the schema.', [
      { path: 'reports/audit.md', content: '# Audit\n' },
    ]);
    const intent = { ...compiled.intent, riskClass: 'high' as const };
    const plan = deriveVerificationPlan(intent);
    expect(plan.steps.find((item) => item.family === 'security')?.mandatory).toBe(true);
  });

  it('rejects a generated suite that cannot fail', () => {
    expect(assessGeneratedTestSuite([]).verdict).toBe('rejected');
    const noAssertions = assessGeneratedTestSuite([
      { name: 'runs without crashing', assertions: 0, covers: 'positive' },
    ]);
    expect(noAssertions.verdict).toBe('rejected');
    expect(noAssertions.vacuous).toEqual(['runs without crashing']);
    const literal = assessGeneratedTestSuite([
      { name: 'literal', assertions: 1, assertsOnLiteral: true, covers: 'positive' },
    ]);
    expect(literal.verdict).toBe('rejected');
  });

  it('accepts a suite with real positive and negative cases, and asks for a negative one otherwise', () => {
    const good = assessGeneratedTestSuite([
      { name: 'adds numbers', assertions: 2, covers: 'positive' },
      { name: 'rejects non-numbers', assertions: 1, covers: 'negative' },
    ]);
    expect(good.verdict).toBe('accepted');
    expect(good.findings).toHaveLength(0);

    const happyOnly = assessGeneratedTestSuite([{ name: 'adds numbers', assertions: 2, covers: 'positive' }]);
    expect(happyOnly.verdict).toBe('needs_work');
    expect(happyOnly.findings[0].message).toContain('no negative case');
  });
});

describe('failure prediction', () => {
  it('reports no risk for a productive trajectory', () => {
    const prediction = predictFailure([
      step({ nodeId: 'a' }),
      step({ nodeId: 'b' }),
      step({ nodeId: 'c' }),
      step({ nodeId: 'd' }),
    ]);
    expect(prediction.risk).toBe('none');
    expect(prediction.halt).toBe(false);
    expect(prediction.intervention).toBe('continue');
    expect(prediction.signals).toHaveLength(0);
  });

  it('does not alarm on one failure or one slow step', () => {
    const prediction = predictFailure([
      step({ nodeId: 'a' }),
      step({ nodeId: 'b', ok: false, failureClass: 'timeout', changedWorkspace: false, latencyMs: 5_000 }),
      step({ nodeId: 'c' }),
    ]);
    expect(prediction.risk).toBe('none');
    expect(prediction.halt).toBe(false);
  });

  it('identifies a repeated failing action and recommends a route change', () => {
    const failing = step({ nodeId: 'node_a', ok: false, failureClass: 'permanent', changedWorkspace: false });
    const prediction = predictFailure([failing, failing, failing, failing]);
    expect(prediction.risk).toBe('high');
    expect(prediction.signals.map((signal) => signal.id)).toEqual(
      expect.arrayContaining(['repeated_action', 'repeated_failure', 'no_progress']),
    );
    expect(prediction.intervention).toBe('switch_route');
    expect(prediction.halt).toBe(true);
  });

  it('recommends a replan for a repeat that still succeeds, without halting', () => {
    const repeated = step({ nodeId: 'node_read', toolId: 'fs.read', changedWorkspace: false });
    const prediction = predictFailure([repeated, repeated, repeated]);
    expect(prediction.risk).toBe('moderate');
    expect(prediction.intervention).toBe('replan');
    expect(prediction.halt).toBe(false);
  });

  it('reports context pressure and rising latency as low risk with a checkpoint', () => {
    const prediction = predictFailure([
      step({ nodeId: 'a', latencyMs: 100 }),
      step({ nodeId: 'b', latencyMs: 200 }),
      step({ nodeId: 'c', latencyMs: 400 }),
      step({ nodeId: 'd', latencyMs: 900, changedWorkspace: false, tokens: 5_000 }),
    ]);
    expect(prediction.risk).toBe('low');
    expect(prediction.intervention).toBe('checkpoint');
    expect(prediction.halt).toBe(false);
  });

  it('builds steps from the real journal, pairing dispatch with result and abort', () => {
    const entries: JournalEntry[] = [
      entry('attempt_dispatched', { attemptId: 'att_1', toolId: 'fs.write', nodeId: 'node_a' }, 100),
      entry('attempt_result', { attemptId: 'att_1', artifacts: ['a.md'] }, 140),
      entry('attempt_dispatched', { attemptId: 'att_2', toolId: 'fs.write', nodeId: 'node_b' }, 150),
      entry('attempt_aborted', { attemptId: 'att_2', failure: { class: 'timeout' } }, 460),
      entry('attempt_dispatched', { attemptId: 'att_3', toolId: 'fs.write', nodeId: 'node_c' }, 470),
    ];
    const steps = stepsFromJournal(entries);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ toolId: 'fs.write', nodeId: 'node_a', ok: true, changedWorkspace: true, latencyMs: 40 });
    expect(steps[1]).toMatchObject({ nodeId: 'node_b', ok: false, failureClass: 'timeout', changedWorkspace: false, latencyMs: 310 });
  });

  it('surfaces a deteriorating run in the health report without changing the run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontier-health-'));
    healthDirs.push(dir);
    const store = new ExecutionStore(path.join(dir, 'health.db'));
    const kernel = new ExecutionKernel({
      store,
      tools,
      verifiers: new VerifierRegistry(),
      dataDir: dir,
      hostId: 'health-host',
    });
    const compiled = compile('Write reports/health.md.', [{ path: 'reports/health.md', content: '# H\n' }]);
    const created = kernel.createRun(compiled);
    for (let index = 0; index < 4; index += 1) {
      store.appendJournal({
        runId: created.runId,
        ts: 1_000 + index * 2,
        kind: 'attempt_dispatched',
        causationId: null,
        correlationId: null,
        payload: { attemptId: `att_${index}`, toolId: 'fs.write', nodeId: 'node_health' },
      });
      store.appendJournal({
        runId: created.runId,
        ts: 1_001 + index * 2,
        kind: 'attempt_aborted',
        causationId: null,
        correlationId: null,
        payload: { attemptId: `att_${index}`, failure: { class: 'permanent' } },
      });
    }

    const report = checkHealth(store, { dataDir: dir, now: 2_000 });
    const finding = report.findings.find((item) => item.id === `failure-risk:${created.runId}`);
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe('warning');
    expect((finding?.detail as { haltRecommended?: boolean } | undefined)?.haltRecommended).toBe(true);
    expect(store.getRun(created.runId)?.status).toBe('READY');
  });
});
