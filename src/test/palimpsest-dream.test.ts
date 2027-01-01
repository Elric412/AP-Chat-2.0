/**
 * Dream evaluation.
 *
 * These tests run the real consolidation engine over claims produced by the
 * real detector and resolver. Nothing here needs a provider: the deterministic
 * path is the default, and the model path is exercised with a fake synthesizer
 * so a bad proposal is proven to be rejected rather than trusted.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_MEMORY_SETTINGS, MemoryService } from '../memory/memory-service';
import {
  auditPatternCandidate,
  cancelDreamJob,
  emptyDreamSummary,
  claimDueDreamJob,
  completeDreamJob,
  DEFAULT_DREAM_CONFIG,
  DREAM_LEASE_MS,
  failDreamJob,
  runDreamCycle,
  scheduleDreamJob,
} from '../memory/palimpsest/dream';
import { Palimpsest } from '../memory/palimpsest/engine';
import { DEFAULT_POLICY } from '../memory/palimpsest/policy';
import { createInMemoryRepository, emptyState, type MemoryRepository } from '../memory/palimpsest/store';
import type { Claim, Pattern } from '../memory/palimpsest/types';

const DAY = 86_400_000;
const START = Date.parse('2026-06-01T09:00:00.000Z');

function harness(options: { repository?: MemoryRepository } = {}) {
  let now = START;
  let counter = 0;
  const repository = options.repository ?? createInMemoryRepository();
  const engine = new Palimpsest({
    repository,
    clock: () => now,
    idFactory: () => `id_${++counter}`,
  });
  const service = new MemoryService({
    engine,
    userId: 'user_1',
    clock: () => now,
    settings: { ...DEFAULT_MEMORY_SETTINGS, dreamEnabled: true, dreamSynthesis: true },
  });
  let turns = 0;
  return {
    engine,
    service,
    repository,
    iso: () => new Date(now).toISOString(),
    advance(days: number) {
      now += days * DAY;
    },
    async say(text: string, sessionId = 'session_1') {
      return service.learnTurn({
        sessionId,
        turnId: `turn_${++turns}`,
        userText: text,
        occurredAt: new Date(now).toISOString(),
      });
    },
  };
}

/** Duplicate a live claim, simulating a migrated or re-imported row. */
async function cloneClaim(
  repository: MemoryRepository,
  sourceId: string,
  newId: string,
  overrides: Partial<Claim> = {},
): Promise<void> {
  await repository.write((state) => {
    const source = state.claims.find((claim) => claim.id === sourceId);
    if (!source) throw new Error(`missing source claim ${sourceId}`);
    state.claims.push({ ...structuredClone(source), id: newId, ...overrides });
  });
}

async function firstClaimId(service: MemoryService, predicate: string): Promise<string> {
  const views = await service.listClaims();
  const view = views.find((candidate) => candidate.claim.predicate === predicate);
  if (!view) throw new Error(`no ${predicate} claim`);
  return view.claim.id;
}

describe('dream: merge', () => {
  it('folds a duplicate into one canonical row and keeps the copy as history', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.");
    const sourceId = await firstClaimId(h.service, 'works_on');
    await cloneClaim(h.repository, sourceId, 'claim_duplicate', { observedOrder: [9, 0, 0] });

    const report = await h.engine.dream('user_1');
    expect(report.status).toBe('completed');
    expect(report.summary.merged).toBe(1);

    const views = await h.service.listClaims({ includeInactive: true, predicate: 'works_on' });
    const canonical = views.filter((view) => view.claim.status === 'asserted');
    expect(canonical).toHaveLength(1);
    const merged = views.find((view) => view.claim.id === 'claim_duplicate');
    expect(merged?.claim.status).toBe('superseded');
    expect(merged?.claim.supersededBy).toBeTruthy();

    // Nothing is erased: the duplicate remains inspectable as history.
    expect(report.summary.changes.some((change) => change.kind === 'merge')).toBe(true);
  });

  it('does not merge across different trust levels', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.");
    const sourceId = await firstClaimId(h.service, 'works_on');
    await cloneClaim(h.repository, sourceId, 'claim_lowtrust', { trust: 1, status: 'third_party_claim' });

    const report = await h.engine.dream('user_1');
    expect(report.summary.merged).toBe(0);
    expect(report.summary.rejectedReasons.some((reason) => reason.includes('mixed-trust'))).toBe(true);
  });
});

describe('dream: supersede', () => {
  it('closes a stale live value when a newer one already replaced it', async () => {
    const h = harness();
    await h.say('Our project must stay on Node 20.', 'session_1');
    h.advance(1);
    await h.say('Our project must stay on Node 22.', 'session_2');
    const claimId = await firstClaimId(h.service, 'project_constraint');

    // Simulate the state an older snapshot/import can leave behind: the
    // replaced value is live again beside its successor.
    await h.repository.write((state) => {
      const current = state.claims.find((claim) => claim.id === claimId);
      if (!current) return;
      const old: Claim = {
        ...structuredClone(current),
        id: 'claim_old_node20',
        object: { type: 'string', value: 'Node 20' },
        objectText: 'Node 20',
        observedOrder: [0, 0, 0],
        observedAt: '2026-01-01T00:00:00.000Z',
        status: 'asserted',
        validTo: undefined,
        supersededBy: undefined,
      };
      state.claims.push(old);
    });

    const report = await h.engine.dream('user_1');
    expect(report.summary.superseded).toBeGreaterThanOrEqual(1);

    const views = await h.service.listClaims({ predicate: 'project_constraint' });
    const current = views.map((view) => view.claim.objectText);
    expect(current).toContain('Node 22');
    expect(current).not.toContain('Node 20');

    const all = await h.service.listClaims({ predicate: 'project_constraint', includeInactive: true });
    const old = all.find((view) => view.claim.id === 'claim_old_node20');
    expect(old?.claim.status).toBe('superseded');
    expect(old?.claim.supersededBy).toBeTruthy();
  });
});

describe('dream: synthesis', () => {
  it('writes an additive pattern with traceable evidence and no duplicate on re-run', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say('I want to run my own studio.', 'session_1');
    h.advance(1);
    await h.say("I'm working on Nova, a search engine.", 'session_2');
    await h.say('I want to write a novel.', 'session_2');

    const first = await h.engine.dream('user_1');
    expect(first.status).toBe('completed');
    expect(first.summary.synthesized).toBeGreaterThanOrEqual(1);

    const patterns = await h.service.patterns();
    expect(patterns.length).toBeGreaterThanOrEqual(1);
    const projects = patterns.find((pattern) => pattern.axis === 'projects');
    expect(projects?.statement).toMatch(/Atlas|Nova/);

    const enginePatterns = await h.engine.patterns('user_1');
    for (const pattern of enginePatterns) {
      // Every cited claim must still exist and be live: a pattern is never
      // allowed to rest on a row that has been retired.
      const live = await h.service.listClaims();
      const liveIds = new Set(live.map((view) => view.claim.id));
      for (const id of pattern.supportClaimIds) expect(liveIds.has(id)).toBe(true);
      expect(pattern.supportEventIds.length).toBeGreaterThanOrEqual(2);
      expect(pattern.trust).toBeLessThanOrEqual(3);
    }

    const second = await h.engine.dream('user_1');
    expect(second.status).toBe('skipped');
    expect(second.summary.synthesized).toBe(0);
    expect((await h.service.patterns()).length).toBe(patterns.length);
  });

  it('adds patterns alongside the observations instead of replacing them', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say('I want to run my own studio.', 'session_1');
    h.advance(1);
    await h.say("I'm working on Nova, a search engine.", 'session_2');
    await h.say('I want to write a novel.', 'session_2');

    const before = (await h.service.listClaims()).length;
    await h.engine.dream('user_1');
    const after = await h.service.listClaims();
    expect(after.length).toBe(before);
  });

  it('does not synthesise from a single session of paraphrases', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say("I'm working on Nova, a search engine.", 'session_1');
    await h.say('I want to run my own studio.', 'session_1');
    await h.say('I want to write a novel.', 'session_1');

    const report = await h.engine.dream('user_1');
    expect(report.summary.synthesized).toBe(0);
    expect(report.summary.rejectedReasons.some((reason) => reason.includes('session'))).toBe(true);
  });
});

describe('dream: candidate gates', () => {
  it('rejects a pattern with missing evidence, one observation, or sensitive wording', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say("I'm working on Nova, a search engine.", 'session_2');
    const views = await h.service.listClaims();
    const ids = views.map((view) => view.claim.id);

    const base: Pattern = {
      id: 'pattern_test',
      userId: 'user_1',
      scopeId: 'personal',
      axis: 'projects',
      statement: 'Recurring project theme: Atlas; Nova.',
      supportClaimIds: ids,
      supportEventIds: [],
      sessions: 2,
      confidence: 0.8,
      trust: 3,
      buildId: 'build_test',
      createdAt: h.iso(),
    };

    expect(auditPatternCandidate(await readState(h.repository), 'user_1', base).some((check) => !check.ok)).toBe(true);

    const singleObservation = { ...base, supportEventIds: ['missing_event'] };
    const checks = auditPatternCandidate(await readState(h.repository), 'user_1', singleObservation);
    expect(checks.find((check) => check.name === 'pattern-evidence')?.ok).toBe(false);
    expect(checks.find((check) => check.name === 'pattern-independence')?.ok).toBe(false);

    const sensitive = { ...base, statement: 'Recurring API key: sk-live-1234.' };
    expect(
      auditPatternCandidate(await readState(h.repository), 'user_1', sensitive).find(
        (check) => check.name === 'pattern-evidence',
      )?.ok,
    ).toBe(false);
  });
});

describe('dream: model synthesis is proposed, never trusted', () => {
  const GOAL_A = 'I want to run my own studio.';
  const GOAL_B = 'I want to write a novel.';
  function synthesizingEngine(proposals: { statement: string; supportClaimIds: string[] }[]) {
    let now = START;
    let counter = 0;
    const engine = new Palimpsest({
      clock: () => now,
      idFactory: () => `syn_${++counter}`,
      synthesizer: async () => proposals,
      dreamConfig: { ...DEFAULT_DREAM_CONFIG, modelSynthesis: true },
    });
    const service = new MemoryService({
      engine,
      userId: 'user_1',
      clock: () => now,
      settings: { ...DEFAULT_MEMORY_SETTINGS, dreamEnabled: true, dreamSynthesis: true },
    });
    let turns = 0;
    return {
      engine,
      service,
      advance(days: number) {
        now += days * DAY;
      },
      async say(text: string, sessionId: string) {
        return service.learnTurn({
          sessionId,
          turnId: `turn_${++turns}`,
          userText: text,
          occurredAt: new Date(now).toISOString(),
        });
      },
    };
  }

  it('falls back to deterministic wording when a proposal cites no support', async () => {
    const h = synthesizingEngine([
      { statement: 'User is building two services and prefers a predictable stack.', supportClaimIds: [] },
    ]);
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say(GOAL_A, 'session_1');
    h.advance(1);
    await h.say("I'm working on Nova, a search engine.", 'session_2');
    await h.say(GOAL_B, 'session_2');

    // A proposal that cites nothing is not eligible, so the deterministic
    // wording is used instead of the model's sentence.
    await h.engine.dream('user_1');
    const patterns = await h.service.patterns();
    expect(patterns.some((pattern) => pattern.statement.startsWith('Recurring'))).toBe(true);
  });

  it('ignores a proposal citing a claim outside the candidate set', async () => {
    const h = synthesizingEngine([{ statement: 'User owns a datacentre.', supportClaimIds: ['claim_fabricated'] }]);
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say(GOAL_A, 'session_1');
    h.advance(1);
    await h.say("I'm working on Nova, a search engine.", 'session_2');
    await h.say(GOAL_B, 'session_2');

    await h.engine.dream('user_1');
    const patterns = await h.service.patterns();
    expect(patterns.every((pattern) => !pattern.statement.includes('datacentre'))).toBe(true);
  });
});

describe('dream: job lifecycle', () => {
  const deps = (now: string) => ({
    now: () => now,
    newId: (() => {
      let index = 0;
      return () => `job_${++index}`;
    })(),
    policy: DEFAULT_POLICY,
    config: DEFAULT_DREAM_CONFIG,
  });

  it('leases a job so two workers cannot run the same cycle', () => {
    const state = emptyState();
    const now = new Date(START).toISOString();
    const stable = deps(now);
    const job = scheduleDreamJob(state, 'user_1', stable, 'manual');
    expect(job).toBeTruthy();

    const first = claimDueDreamJob(state, 'user_1', 'worker_a', now);
    expect(first?.id).toBe(job?.id);
    expect(first?.attempts).toBe(1);
    expect(claimDueDreamJob(state, 'user_1', 'worker_b', now)).toBeNull();

    const afterLease = new Date(START + DREAM_LEASE_MS + 1).toISOString();
    const reclaimed = claimDueDreamJob(state, 'user_1', 'worker_b', afterLease);
    expect(reclaimed?.id).toBe(job?.id);
    expect(reclaimed?.attempts).toBe(2);
  });

  it('retries a failed job up to its attempt ceiling and then stops', () => {
    const state = emptyState();
    const now = new Date(START).toISOString();
    const job = scheduleDreamJob(state, 'user_1', deps(now), 'manual');
    if (!job) throw new Error('job not scheduled');

    for (let attempt = 0; attempt < 3; attempt++) {
      const claimed = claimDueDreamJob(state, 'user_1', 'worker', now);
      expect(claimed).not.toBeNull();
      failDreamJob(state, job.id, 'provider timeout', now);
    }
    expect(job.attempts).toBe(3);
    expect(job.status).toBe('failed');
    expect(claimDueDreamJob(state, 'user_1', 'worker', now)).toBeNull();
  });

  it('completes and cancels jobs, and a cancelled job is never claimed again', () => {
    const state = emptyState();
    const now = new Date(START).toISOString();
    const stable = deps(now);
    const job = scheduleDreamJob(state, 'user_1', stable, 'manual');
    if (!job) throw new Error('job not scheduled');

    expect(cancelDreamJob(state, job.id, now)).toBe(true);
    expect(job.status).toBe('cancelled');
    expect(claimDueDreamJob(state, 'user_1', 'worker', now)).toBeNull();

    const second = scheduleDreamJob(state, 'user_1', stable, 'manual');
    if (!second) throw new Error('second job not scheduled');
    const claimed = claimDueDreamJob(state, 'user_1', 'worker', now);
    if (!claimed) throw new Error('second job not claimed');
    expect(claimed.id).toBe(second.id);
    completeDreamJob(state, claimed.id, emptyDreamSummary(), undefined, now);
    expect(claimed.status).toBe('completed');
  });

  it('runs a cycle through the claimed job without double-counting attempts', async () => {
    const state = emptyState();
    const now = new Date(START).toISOString();
    const job = scheduleDreamJob(state, 'user_1', deps(now), 'manual');
    if (!job) throw new Error('job not scheduled');
    const claimed = claimDueDreamJob(state, 'user_1', 'worker', now);
    if (!claimed) throw new Error('job not claimed');

    const report = runDreamCycle(state, 'user_1', deps(now), undefined, claimed.id);
    expect(report.jobId).toBe(job.id);
    expect(job.attempts).toBe(1);
    expect(job.status).toBe('completed');
  });
});

describe('dream: rollback and forget', () => {
  it('rolls back to the previous pattern build and invalidates patterns on forget', async () => {
    const h = harness();
    await h.say("I'm working on Atlas, a billing service.", 'session_1');
    await h.say("I'm working on Nova, a search engine.", 'session_1');
    h.advance(1);
    await h.say("I'm working on Helios, a dashboard.", 'session_2');
    await h.say("I'm working on Vertex, a compiler.", 'session_2');

    const first = await h.engine.dream('user_1');
    expect(first.buildId).toBeTruthy();
    const firstPatterns = (await h.service.patterns()).length;
    expect(firstPatterns).toBeGreaterThan(0);

    // A later cycle adds a new facet, which produces a second build.
    h.advance(1);
    await h.say('I want to run my own studio.', 'session_3');
    h.advance(1);
    await h.say('I want to write a novel.', 'session_4');
    await h.say('I want to run a marathon.', 'session_4');
    const second = await h.engine.dream('user_1');
    expect(second.buildId).toBeTruthy();
    expect(second.buildId).not.toBe(first.buildId);

    const rolled = await h.engine.dreamRollback('user_1');
    expect(rolled.ok).toBe(true);
    expect(rolled.activeBuildId).toBe(first.buildId);
    const afterRollback = await h.service.patterns();
    expect(afterRollback.some((pattern) => pattern.axis === 'goals')).toBe(false);

    const forgotten = await h.service.forgetCategory({ axis: 'projects' });
    expect(forgotten).toBeGreaterThan(0);
    const remaining = await h.service.patterns();
    expect(remaining.some((pattern) => pattern.axis === 'projects')).toBe(false);
  });
});

describe('dream: contradictions', () => {
  it('reports a split slot without choosing a side', async () => {
    const h = harness();
    await h.say('I prefer tabs for indentation.');
    const claimId = await firstClaimId(h.service, 'prefers');
    await cloneClaim(h.repository, claimId, 'claim_spaces', {
      object: { type: 'string', value: 'spaces' },
      objectText: 'spaces',
      status: 'asserted',
    });

    const report = await h.engine.dream('user_1');
    expect(report.summary.contradictions).toBeGreaterThanOrEqual(1);
    const views = await h.service.listClaims({ predicate: 'prefers' });
    // Both values survive: uncertainty is preserved, not resolved by a coin flip.
    expect(views.map((view) => view.claim.objectText).sort()).toEqual(['spaces', 'tabs for indentation']);
  });
});

async function readState(repository: MemoryRepository) {
  return repository.read((state) => state);
}
