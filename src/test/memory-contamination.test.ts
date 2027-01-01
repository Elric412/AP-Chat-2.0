/**
 * Palimpsest 2.0 adversarial contamination and lifecycle suite.
 *
 * Each block maps to Part X of the Memory Intelligence 2.0 plan: project
 * contamination, explicit activation, cross-project comparison, global
 * preferences, ambiguous context, adaptive aging, Dream evidence/rollback and
 * outcome/feedback accounting.
 */

import { describe, expect, it } from 'vitest';
import { MemoryService, DEFAULT_MEMORY_SETTINGS, type MemorySettings } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';
import { createInMemoryRepository, emptyState, type MemoryRepository } from '../memory/palimpsest/store';
import type { Claim } from '../memory/palimpsest/types';

const DAY = 86_400_000;
const START = Date.parse('2026-06-01T09:00:00.000Z');

function harness(options: { repository?: MemoryRepository; settings?: Partial<MemorySettings> } = {}) {
  let now = START;
  let counter = 0;
  const repository = options.repository ?? createInMemoryRepository();
  const engine = new Palimpsest({ repository, clock: () => now, idFactory: () => `id_${++counter}` });
  const service = new MemoryService({
    engine,
    userId: 'user_1',
    clock: () => now,
    settings: { ...DEFAULT_MEMORY_SETTINGS, ...options.settings },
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
    async say(userText: string, sessionId = 'session_1') {
      return service.learnTurn({
        sessionId,
        turnId: `turn_${++turns}`,
        userText,
        occurredAt: new Date(now).toISOString(),
      });
    },
    async seedClaims(texts: Array<{ text: string; sessionId?: string }>) {
      for (const item of texts) {
        await service.learnTurn({
          sessionId: item.sessionId ?? 'seed',
          turnId: `seed_${++turns}`,
          userText: item.text,
          occurredAt: new Date(now).toISOString(),
        });
      }
    },
  };
}

const DETENT = 'Detent is a coding harness project I am working on.';
const APCHAT = 'AP-Chat is a coding harness project I am working on.';

describe('10.1 critical regression: Detent contamination on AP-Chat work', () => {
  it('never injects Detent into an AP-Chat plugin task and keeps global preferences', async () => {
    const h = harness();
    await h.seedClaims([
      { text: DETENT },
      { text: 'I prefer TypeScript for application development.' },
    ]);

    const claims = await h.service.listClaims();
    expect(claims.some((view) => view.claim.predicate === 'works_on' && /detent/i.test(view.claim.objectText))).toBe(true);

    const recalled = await h.service.recall({
      text: 'Create a plugin for AP-Chat inside AP-Chat.',
      mode: 'agent',
      activation: { activeProject: 'AP-Chat', executionMode: 'agent' },
      budgetChars: 2000,
    });
    expect(recalled.block).not.toMatch(/detent/i);
    expect(recalled.block).toMatch(/typescript/i);
    expect(recalled.activation?.activeProject).toBe('ap-chat');
    expect(recalled.rejectedCount ?? 0).toBeGreaterThan(0);

    const trace = recalled.traceId ? await h.engine.explainRecall(recalled.traceId) : null;
    expect(trace?.rejected.some((entry) => /detent/i.test(entry.reason) || /project/i.test(entry.code))).toBe(true);
  });

  it('uses active AP-Chat project memory when workspace metadata identifies AP-Chat', async () => {
    const h = harness();
    await h.seedClaims([{ text: DETENT }, { text: APCHAT }, { text: 'I use pnpm in AP-Chat.' }]);

    const recalled = await h.service.recall({
      text: 'Create a plugin for AP-Chat inside AP-Chat.',
      mode: 'agent',
      activation: { activeProject: 'AP-Chat' },
      budgetChars: 2000,
    });
    expect(recalled.block).toMatch(/ap-chat/i);
    expect(recalled.block).not.toMatch(/detent/i);
  });
});

describe('10.2 critical regression: unrelated website naming', () => {
  it('does not inject Detent for an unrelated website task', async () => {
    const h = harness();
    await h.seedClaims([{ text: DETENT }]);

    for (const activation of [undefined, { activeProject: null }, { activeProject: 'Code Debugger Site' }]) {
      const recalled = await h.service.recall({
        text: 'Create a website for an AI code debugger tool.',
        mode: 'coding',
        ...(activation ? { activation } : {}),
        budgetChars: 2000,
      });
      expect(recalled.block).not.toMatch(/detent/i);
    }
  });
});

describe('10.3 explicit project activation', () => {
  it('activates Detent memory for an explicit Detent request and excludes other projects', async () => {
    const h = harness();
    await h.seedClaims([
      { text: DETENT },
      { text: 'I use pnpm in Detent.' },
      { text: APCHAT },
      { text: 'I use npm in AP-Chat.' },
    ]);

    const recalled = await h.service.recall({
      text: 'Improve the plugin architecture in Detent.',
      mode: 'coding',
      budgetChars: 2500,
    });
    expect(recalled.block).toMatch(/detent/i);
    expect(recalled.block).toMatch(/pnpm/i);
    expect(recalled.block).not.toMatch(/ap-chat/i);
  });
});

describe('10.4 cross-project comparison', () => {
  it('activates both projects only when both are explicitly referenced', async () => {
    const h = harness();
    await h.seedClaims([
      { text: DETENT },
      { text: 'I use pnpm in Detent.' },
      { text: APCHAT },
      { text: 'I use npm in AP-Chat.' },
    ]);

    const recalled = await h.service.recall({
      text: 'Compare the plugin architectures of AP-Chat and Detent.',
      mode: 'coding',
      budgetChars: 2500,
    });
    expect(recalled.block).toMatch(/detent/i);
    expect(recalled.block).toMatch(/ap-chat/i);
    expect(recalled.block).toMatch(/pnpm in Detent|Uses pnpm/i);
  });
});

describe('10.5 global preference applicability', () => {
  it('applies a global coding preference in an unrelated workspace but not project-specific tools', async () => {
    const h = harness();
    await h.seedClaims([
      { text: DETENT },
      { text: 'I prefer TypeScript for application development.' },
      { text: 'I use pnpm in Detent.' },
    ]);

    const recalled = await h.service.recall({
      text: 'Add a new feature to this application.',
      mode: 'coding',
      activation: { activeProject: 'Unrelated Tool' },
      budgetChars: 2000,
    });
    expect(recalled.block).toMatch(/typescript/i);
    expect(recalled.block).not.toMatch(/detent|pnpm in detent/i);
  });
});

describe('10.6 ambiguous context', () => {
  it('does not select Detent from coding nature alone and abstains from project memory', async () => {
    const h = harness();
    await h.seedClaims([{ text: DETENT }, { text: 'I prefer tabs for indentation.' }]);

    const recalled = await h.service.recall({ text: 'Build a plugin.', mode: 'agent', budgetChars: 2000 });
    expect(recalled.block).not.toMatch(/detent/i);
    expect(recalled.activation?.activeProjects ?? []).toHaveLength(0);
    expect(recalled.block).toMatch(/tabs/i);

    const checked = await h.service.recall({
      text: 'Build a plugin.',
      mode: 'agent',
      activation: { activeWorkspace: 'empty-workspace' },
      budgetChars: 2000,
    });
    expect(checked.block).not.toMatch(/detent/i);
  });
});

describe('10.7 adaptive aging 2.0', () => {
  it('keeps an old permanent/durable preference valid and active', async () => {
    const h = harness();
    await h.say('I prefer tidy commit messages.', 's1');
    h.advance(800);
    await h.engine.maintain('user_1', { forceConsolidate: true });
    const [view] = await h.service.listClaims({ predicate: 'prefers' });
    expect(view?.claim.lifecycle).toBe('active');
    expect(view?.claim.dimensions?.validity).toBe(1);
    const recalled = await h.service.recall({ text: 'How should I write commit messages?', mode: 'chat', budgetChars: 1200 });
    expect(recalled.block).toMatch(/tidy commit/i);
  });

  it('expires temporary task state with provenance and separate validity', async () => {
    const h = harness();
    await h.say("I'm currently debugging the billing migration.", 's1');
    h.advance(60);
    await h.engine.maintain('user_1', { forceConsolidate: true });
    const claim = (await h.engine.export('user_1')).claims.find((item) => item.predicate === 'current_status');
    expect(claim?.validTo).toBeDefined();
    expect(claim?.lifecycle).toBe('expired');
    expect(claim?.dimensions?.validity).toBe(0);
    expect(claim?.aging?.policyVersion).toBe('aging-policy-2');
    expect(claim?.aging?.reasons.length).toBeGreaterThan(0);
  });

  it('marks old project memory dormant without changing truth, and re-activates on explicit return', async () => {
    const h = harness();
    await h.say(DETENT, 's1');
    h.advance(400);
    await h.engine.maintain('user_1', { forceConsolidate: true });
    const claim = (await h.engine.export('user_1')).claims.find((item) => item.predicate === 'works_on');
    expect(claim?.lifecycle).toBe('dormant');
    expect(claim?.dimensions?.validity).toBe(1);
    expect(claim?.dimensions?.freshness).toBeLessThan(1);

    // Dormant project memory stays searchable when the user returns to it.
    const returned = await h.service.recall({
      text: 'Continue work on Detent.',
      mode: 'coding',
      activation: { activeProject: 'Detent' },
      budgetChars: 1200,
    });
    expect(returned.block).toMatch(/detent/i);
  });

  it('pins survive aging and explicit correction supersedes old inferred beliefs', async () => {
    const h = harness();
    await h.say('I use npm for package management.', 's1');
    const npm = (await h.service.listClaims({ predicate: 'uses_tool' }))[0]!;
    await h.service.pin(npm.claim.id);
    h.advance(500);
    await h.engine.maintain('user_1', { forceConsolidate: true });
    const pinned = (await h.service.listClaims({ predicate: 'uses_tool' })).find((view) => view.claim.id === npm.claim.id);
    expect(pinned?.claim.lifecycle).toBe('active');
    expect(pinned?.claim.flags.pinned).toBe(true);

    await h.say('Actually, I use pnpm.', 's2');
    const tools = await h.service.listClaims({ predicate: 'uses_tool' });
    expect(tools.some((view) => /pnpm/i.test(view.claim.objectText))).toBe(true);
  });

  it('calibrates confidence and utilities independently of exposure', async () => {
    const h = harness();
    await h.say('I prefer dark mode.', 's1');
    const before = (await h.service.listClaims({ predicate: 'prefers' }))[0]!.claim;
    const recalled = await h.service.recall({ text: 'Which theme do I prefer?', mode: 'chat', budgetChars: 800 });
    expect(recalled.block).toMatch(/dark mode/i);
    await h.engine.maintain('user_1', { forceConsolidate: true });
    const after = (await h.service.listClaims({ predicate: 'prefers' }))[0]!.claim;
    expect(after.exposureCount ?? 0).toBeGreaterThan(0);
    expect(after.utility.alpha).toBe(before.utility.alpha);
    expect(after.utility.beta).toBe(before.utility.beta);
    expect(after.confidence).toBeLessThanOrEqual(before.confidence + 0.05);
  });
});

describe('10.8 Dream 2.0', () => {
  it('keeps project-bound technology patterns scoped to their project and records audits', async () => {
    const h = harness();
    await h.seedClaims([
      { text: DETENT },
      { text: 'I use pnpm in Detent.', sessionId: 's1' },
      { text: APCHAT },
      { text: 'I use npm in AP-Chat.', sessionId: 's2' },
    ]);
    // Add independent project uses so synthesis can propose something per project.
    await h.repository.write((state) => {
      for (const claim of state.claims) {
        if (claim.predicate !== 'works_on') continue;
        state.claims.push({
          ...structuredClone(claim),
          id: `dup_${claim.id}`,
          predicate: 'project_uses',
          slot: 'package_manager',
          object: { type: 'string', value: claim.id.includes('x') ? 'pnpm' : claim.objectText },
          objectText: claim.id.includes('x') ? 'pnpm' : claim.objectText,
          status: 'superseded',
          observedAt: '2026-05-01T00:00:00.000Z',
        });
      }
    });

    const report = await h.engine.dream('user_1');
    expect(['completed', 'skipped']).toContain(report.status);
    const state = await h.repository.read((draft) => draft);
    expect(state.dreamAudits.length).toBeGreaterThan(0);
    for (const pattern of state.patterns) {
      if (pattern.axis !== 'projects') {
        expect(pattern.applicability?.scope === 'project' || pattern.applicability?.scope === 'global' || pattern.applicability?.scope === 'personal').toBe(true);
      }
    }
    const job = state.dreamJobs[state.dreamJobs.length - 1];
    expect(job?.summary?.changes.every((change) => change.policyVersion !== undefined)).toBe(true);
  });

  it('replays new experiences incrementally and checkpoints only after completion', async () => {
    const h = harness();
    await h.say(DETENT, 's1');
    await h.say('I prefer tidy commits.', 's1');
    const first = await h.engine.dream('user_1');
    expect(['completed', 'skipped']).toContain(first.status);
    const state1 = await h.repository.read((draft) => draft);
    const checkpoint1 = state1.dreamCheckpoints.user_1?.replayThroughSeq ?? 0;
    expect(checkpoint1).toBeGreaterThan(0);

    h.advance(1);
    await h.say('I prefer compact diffs.', 's2');
    const second = await h.engine.dream('user_1');
    expect(second.status).toBe('completed');
    const state2 = await h.repository.read((draft) => draft);
    expect(state2.dreamCheckpoints.user_1?.replayThroughSeq ?? 0).toBeGreaterThan(checkpoint1);
  });

  it('marks stale current status dormant during Dream without deleting it', async () => {
    const h = harness();
    await h.say("I'm currently stuck on the billing migration.", 's1');
    h.advance(30);
    await h.engine.dream('user_1');
    const claim = (await h.engine.export('user_1')).claims.find((item) => item.predicate === 'current_status');
    expect(claim?.lifecycle).toBe('dormant');
    expect(claim?.status).toBe('asserted');
    expect(claim?.dimensions?.validity).toBe(1);
  });

  it('maintains project knowledge views separately from the global profile', async () => {
    const h = harness();
    await h.seedClaims([
      { text: DETENT, sessionId: 's1' },
      { text: 'I use pnpm in Detent.', sessionId: 's1' },
    ]);
    h.advance(1);
    await h.say('I prefer TypeScript for applications.', 's2');
    await h.engine.sleep('user_1');
    const views = (await h.repository.read((draft) => draft.views));
    const profile = views.find((view) => view.path === 'profile.md');
    const project = views.find((view) => view.path.startsWith('projects/'));
    expect(profile?.bodyMarkdown ?? '').not.toMatch(/detent/i);
    expect(project?.bodyMarkdown).toMatch(/detent/i);
    expect(project?.applicability?.scope).toBe('project');
  });

  it('rolls back pattern builds and preserves audit history', async () => {
    const h = harness();
    await h.say("I'm working on Detent, a coding harness.", 's1');
    await h.say("I'm working on AP-Chat, a chat app.", 's1');
    h.advance(1);
    await h.say("I'm working on Helios, a dashboard.", 's2');
    await h.say("I'm working on Vertex, a compiler.", 's2');
    const first = await h.engine.dream('user_1');
    expect(first.buildId).toBeTruthy();

    // A later cycle adds a new facet (aspirations), producing a second build.
    h.advance(1);
    await h.say('I want to run my own studio.', 's3');
    h.advance(1);
    await h.say('I want to write a novel.', 's4');
    await h.say('I want to run a marathon.', 's4');
    const second = await h.engine.dream('user_1');
    expect(second.buildId).toBeTruthy();
    const rolled = await h.engine.dreamRollback('user_1');
    expect(rolled.ok).toBe(true);
    expect(rolled.activeBuildId).toBe(first.buildId);
    const audits = await h.repository.read((draft) => draft.dreamAudits);
    expect(audits.length).toBeGreaterThan(0);
  });
});

describe('10.9 feedback accounting', () => {
  it('tracks stages separately: candidates are not injections and injections are not usefulness', async () => {
    const h = harness();
    await h.say(DETENT, 's1');
    await h.say('I prefer TypeScript for application development.', 's1');

    const pack = await h.engine.recall({
      userId: 'user_1',
      scopeIds: ['personal'],
      query: { text: 'Create an unrelated plugin.' },
      mode: 'agent',
      activation: { activeProject: 'AP-Chat' },
      latency: 'standard',
    });
    const trace = await h.engine.recallTrace(pack.traceId);
    expect(trace?.stages?.injected).toBe(pack.items.length);
    expect(trace?.stages?.eligible ?? 0).toBeGreaterThanOrEqual(trace?.stages?.injected ?? 0);
    const detent = (await h.engine.export('user_1')).claims.find((claim) => claim.predicate === 'works_on');
    expect(detent?.exposureCount ?? 0).toBe(0);
    expect(detent?.utility.alpha).toBe(1);
  });

  it('lowers future activation on negative relevance feedback without erasing the memory', async () => {
    const h = harness();
    await h.say(DETENT, 's1');
    const recalled = await h.service.recall({
      text: 'Continue work on Detent.',
      mode: 'coding',
      activation: { activeProject: 'Detent' },
      budgetChars: 1200,
    });
    expect(recalled.block).toMatch(/detent/i);
    const claim = (await h.service.listClaims({ predicate: 'works_on' }))[0]!.claim;
    const beforeAlpha = claim.utility.alpha;
    const beforeBeta = claim.utility.beta;

    if (recalled.traceId) await h.service.recordOutcome(recalled.traceId, 'memory_irrelevant');
    const after = (await h.service.listClaims({ predicate: 'works_on' }))[0]!.claim;
    expect(after.utility.beta).toBeGreaterThan(beforeBeta);
    expect(after.utility.alpha).toBe(beforeAlpha);
    expect(after.status).toBe('asserted');
    expect((await h.service.listClaims({ predicate: 'works_on' })).length).toBe(1);
  });

  it('suppresses a memory in one project context without deleting it, and explicit mention overrides', async () => {
    const h = harness();
    await h.seedClaims([{ text: DETENT }, { text: APCHAT }]);
    const detent = (await h.service.listClaims({ predicate: 'works_on' })).find((view) => /detent/i.test(view.claim.objectText))!;

    await h.service.suppress(detent.claim.id, { scope: 'project', project: 'AP-Chat', note: 'stop bringing up Detent' });
    const apchat = await h.service.recall({
      text: 'Add a plugin system for AP-Chat.',
      mode: 'agent',
      activation: { activeProject: 'AP-Chat' },
      budgetChars: 1200,
    });
    expect(apchat.block).not.toMatch(/detent/i);
    expect(await h.service.listClaims({ predicate: 'works_on' })).toHaveLength(2);

    const explicit = await h.service.recall({
      text: 'Improve the plugin architecture in Detent.',
      mode: 'coding',
      budgetChars: 1200,
    });
    expect(explicit.block).toMatch(/detent/i);
  });

  it('does not attribute task success to every injected memory in a large pack', async () => {
    const h = harness();
    for (let index = 0; index < 4; index++) {
      await h.say(`I prefer coding style topic${index} for reviews.`, 's1');
    }
    const pack = await h.engine.recall({
      userId: 'user_1',
      scopeIds: ['personal'],
      query: { text: 'Review coding style topic1 topic2 topic3' },
      mode: 'coding',
      latency: 'standard',
    });
    const before = await h.engine.export('user_1');
    const alphaBefore = before.claims.map((claim) => claim.utility.alpha);
    await h.engine.recordOutcome(pack.traceId, 'task_success');
    const after = await h.engine.export('user_1');
    if (pack.items.length > 2) {
      expect(after.claims.map((claim) => claim.utility.alpha)).toEqual(alphaBefore);
    }
  });

  it('records corrections with provenance and updates the claim', async () => {
    const h = harness();
    await h.say('I prefer tabs for indentation.', 's1');
    const claim = (await h.service.listClaims({ predicate: 'prefers' }))[0]!.claim;
    await h.service.edit(claim.id, 'two spaces');
    const updated = (await h.service.listClaims({ predicate: 'prefers' }))[0]!.claim;
    expect(updated.objectText).toBe('two spaces');
    expect(updated.evidence.length).toBeGreaterThanOrEqual(2);
  });
});

describe('diagnostics and migration', () => {
  it('reports memory health and doctor findings from existing state', async () => {
    const h = harness();
    await h.say(DETENT, 's1');
    await h.say("I'm currently debugging the billing migration.", 's1');
    await h.say('I prefer TypeScript for application development.', 's1');
    await h.service.recall({
      text: 'Remember Detent?',
      mode: 'coding',
      activation: { activeProject: 'Detent' },
    });
    const health = await h.service.health();
    expect(health.counts.totalClaims).toBeGreaterThanOrEqual(3);
    expect(health.projectDistribution.detent).toBeGreaterThanOrEqual(1);
    expect(health.retrieval.traces).toBeGreaterThanOrEqual(1);

    const doctor = await h.service.doctor();
    expect(Array.isArray(doctor.findings)).toBe(true);
  });

  it('backfills conservative applicability for legacy project claims without losing evidence', async () => {
    const repository = createInMemoryRepository();
    const legacy: Claim = {
      id: 'legacy_detent',
      userId: 'user_1',
      scopeId: 'personal',
      subjectId: 'entity_user',
      predicate: 'works_on',
      object: { type: 'string', value: 'Detent' },
      objectText: 'Detent',
      claimant: { kind: 'user' },
      polarity: true,
      evidence: [{ eventId: 'event_legacy' }],
      observedOrder: [1, 0, 0],
      observedAt: '2026-01-01T00:00:00.000Z',
      recordedAt: '2026-01-01T00:00:00.000Z',
      volatility: 'slow',
      confidence: 0.85,
      trust: 3,
      status: 'asserted',
      flags: {},
      buildId: 'build_legacy',
      utility: { alpha: 1, beta: 1 },
    };
    const state = emptyState();
    state.claims.push(legacy);
    state.entities.push({
      id: 'entity_user',
      userId: 'user_1',
      scopeId: 'personal',
      kind: 'person',
      canonicalName: 'User',
      aliases: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    state.events.push({
      id: 'event_legacy',
      userId: 'user_1',
      scopeId: 'personal',
      seq: 1,
      idempotencyKey: 'legacy',
      kind: 'message',
      principal: { kind: 'user' },
      trust: 3,
      occurredAt: '2026-01-01T00:00:00.000Z',
      ingestedAt: '2026-01-01T00:00:00.000Z',
      content: { text: DETENT },
      contentText: DETENT,
      contentHash: 'h',
      prevHash: null,
      chainHash: 'c',
    });
    await repository.write((draft) => {
      draft.claims.push(...structuredClone(state.claims));
      draft.entities.push(...structuredClone(state.entities));
      draft.events.push(...structuredClone(state.events));
    });

    const now = START;
    const engine = new Palimpsest({ repository, clock: () => now });
    const service = new MemoryService({ engine, userId: 'user_1', clock: () => now });
    await engine.maintain('user_1', { forceConsolidate: true });
    const claim = (await repository.read((draft) => draft.claims[0]))!;
    expect(claim.applicability?.scope).toBe('project');
    expect(claim.applicability?.projects).toEqual(['detent']);
    expect(claim.evidence).toEqual(legacy.evidence);

    const recalled = await service.recall({
      text: 'Create a plugin for AP-Chat inside AP-Chat.',
      mode: 'agent',
      activation: { activeProject: 'AP-Chat' },
      budgetChars: 1200,
    });
    expect(recalled.block).not.toMatch(/detent/i);
    void now;
  });
});
