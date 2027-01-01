// @vitest-environment jsdom
/**
 * Continual harness: evidence gate, bounded rendering, versioning and the
 * deterministic refiner. These are the properties that keep a learned harness
 * from becoming an unverified instruction channel.
 */

import { describe, expect, it } from 'vitest';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { ContinualHarness, HARNESS_LIMITS } from '../intelligence/harness/registry';
import { HarnessRefiner } from '../intelligence/harness/refine';
import type { RefineObservation } from '../intelligence/harness/types';

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
  };
}

function observation(overrides: Partial<RefineObservation> = {}): RefineObservation {
  return {
    id: 'exp-1',
    category: 'coding',
    outcome: 'failed',
    feedback: 'none',
    failures: 1,
    tools: [{ name: 'edit_file', status: 'error', errorCategory: 'invalid_arguments' }],
    sequence: ['edit_file'],
    constraints: [],
    rlmUsed: false,
    ...overrides,
  };
}

describe('continual harness registry', () => {
  it('never injects a single-observation entry', async () => {
    const store = new MemoryIntelligenceStore();
    const time = clock();
    const harness = new ContinualHarness(store, 'local', time.now);

    const entry = await harness.create({
      kind: 'prompt',
      name: 'recover-edit-file',
      description: 'Recovery',
      body: 'Read the schema before editing.',
      trigger: { tools: ['edit_file'] },
      evidence: ['exp-1'],
    });

    expect(entry.status).toBe('candidate');
    expect(await harness.active({ tools: ['edit_file'] })).toHaveLength(0);
  });

  it('activates after repeated evidence and renders within the cap', async () => {
    const store = new MemoryIntelligenceStore();
    const time = clock();
    const harness = new ContinualHarness(store, 'local', time.now);
    const result = await harness.apply([
      {
        id: 'refine:edit',
        kind: 'prompt',
        name: 'recover-edit-file',
        description: 'Recovery',
        body: 'edit_file failed with invalid_arguments twice. Read the schema first.',
        trigger: { tools: ['edit_file'], categories: ['coding'] },
        action: 'create',
        evidence: ['exp-1', 'exp-2'],
        confidence: 0.6,
        reason: 'repeated failure',
      },
    ]);

    expect(result.applied).toHaveLength(1);
    expect(result.applied[0]!.entry.status).toBe('active');
    const selection = harness.render(await harness.active({ category: 'coding', tools: ['edit_file'] }));
    expect(selection.block).toContain('<continual_harness>');
    expect(selection.block).toContain('recover-edit-file');
    expect(selection.chars).toBeLessThanOrEqual(HARNESS_LIMITS.blockChars + 200);
    expect(selection.counts.prompt).toBe(1);
  });

  it('respects triggers: an entry for another tool is not injected', async () => {
    const store = new MemoryIntelligenceStore();
    const harness = new ContinualHarness(store, 'local', clock().now);
    await harness.apply([
      {
        id: 'p',
        kind: 'prompt',
        name: 'web-only',
        description: 'web',
        body: 'Use two queries.',
        trigger: { tools: ['web_search'] },
        action: 'create',
        evidence: ['a', 'b'],
        confidence: 0.6,
        reason: 'r',
      },
    ]);
    expect(await harness.active({ tools: ['edit_file'] })).toHaveLength(0);
    expect(await harness.active({ tools: ['web_search'] })).toHaveLength(1);
  });

  it('versions every write and restores an earlier body on rollback', async () => {
    const store = new MemoryIntelligenceStore();
    const time = clock();
    const harness = new ContinualHarness(store, 'local', time.now);
    const created = await harness.create({
      kind: 'memory',
      name: 'format',
      description: 'Format',
      body: 'Use bullets.',
      status: 'active',
      provenance: 'user',
    });
    time.advance(10);
    const updated = await harness.update(created.id, { body: 'Use tables.' });
    expect(updated?.version).toBe(2);
    time.advance(10);
    const rolled = await harness.rollback(created.id, 1);
    expect(rolled?.body).toBe('Use bullets.');
    expect(rolled?.version).toBe(3);
    const history = await harness.history(created.id);
    expect(history.map((record) => record.action)).toContain('rollback');
  });

  it('retires an entry that only ever failed, and keeps valid candidates', async () => {
    const store = new MemoryIntelligenceStore();
    const harness = new ContinualHarness(store, 'local', clock().now);
    const entry = await harness.create({
      kind: 'prompt',
      name: 'bad-advice',
      description: 'Bad',
      body: 'Always retry.',
      status: 'active',
      evidence: ['a', 'b'],
    });
    await harness.recordOutcome(entry.id, false);
    await harness.recordOutcome(entry.id, false);
    await harness.recordOutcome(entry.id, false);
    const after = await harness.get(entry.id);
    expect(after?.status).toBe('retired');
    expect(await harness.active()).toHaveLength(0);
  });

  it('accumulates evidence across refinement passes before activating', async () => {
    const store = new MemoryIntelligenceStore();
    const harness = new ContinualHarness(store, 'local', clock().now);
    const proposal = {
      kind: 'prompt' as const,
      name: 'verify-before-claiming',
      description: 'Verify the change',
      body: 'Run one concrete check before claiming success.',
      trigger: {},
      action: 'create' as const,
      confidence: 0.5,
      reason: 'unverified completion',
    };

    // One observation in each of two passes is still two independent observations.
    const first = await harness.apply([{ ...proposal, id: 'pass-1', evidence: ['exp-1'] }]);
    expect(first.applied[0]!.entry.status).toBe('candidate');

    const second = await harness.apply([{ ...proposal, id: 'pass-2', evidence: ['exp-2'] }]);
    expect(second.applied[0]!.entry.status).toBe('active');
    expect(second.applied[0]!.entry.evidence).toEqual(['exp-1', 'exp-2']);
    expect(await harness.active()).toHaveLength(1);
  });

  it('holds new entries back when one pass would exceed the entry cap', async () => {
    const store = new MemoryIntelligenceStore();
    const harness = new ContinualHarness(store, 'local', clock().now);
    for (let index = 0; index < HARNESS_LIMITS.entries - 1; index += 1) {
      await harness.create({
        kind: 'prompt',
        name: `seed-${index}`,
        description: 'seed',
        body: 'seed advice',
      });
    }

    const make = (name: string) => ({
      id: name,
      kind: 'prompt' as const,
      name,
      description: name,
      body: 'new advice',
      trigger: {},
      action: 'create' as const,
      evidence: ['a', 'b'],
      confidence: 0.6,
      reason: 'test',
    });
    const result = await harness.apply([make('cap-one'), make('cap-two')]);
    expect(result.applied).toHaveLength(1);
    expect(result.deferred.map((proposal) => proposal.name)).toEqual(['cap-two']);
  });

  it('isolates scopes', async () => {
    const store = new MemoryIntelligenceStore();
    const local = new ContinualHarness(store, 'local', clock().now);
    const other = new ContinualHarness(store, 'user:other', clock().now);
    await local.create({
      kind: 'prompt',
      name: 'only-local',
      description: 'x',
      body: 'x',
      status: 'active',
      evidence: ['a', 'b'],
    });
    expect(await other.active()).toHaveLength(0);
  });
});

describe('harness refiner', () => {
  it('proposes recovery guidance from repeated identical failures', () => {
    const proposals = new HarnessRefiner().propose(
      [
        observation({ id: 'exp-1' }),
        observation({ id: 'exp-2' }),
      ],
      [],
    );
    const recovery = proposals.find((proposal) => proposal.name.includes('recover-edit-file'));
    expect(recovery).toBeDefined();
    expect(recovery?.evidence).toEqual(['exp-1', 'exp-2']);
    expect(recovery?.action).toBe('create');
  });

  it('does not propose from a single observation', () => {
    const proposals = new HarnessRefiner().propose([observation({ id: 'only' })], []);
    expect(proposals.find((proposal) => proposal.name.includes('recover'))).toBeUndefined();
  });

  it('learns a procedure only from repeated verified sequences', () => {
    const verified = (id: string) =>
      observation({ id, outcome: 'verified', failures: 0, sequence: ['read_file', 'edit_file'], tools: [] });
    const proposals = new HarnessRefiner().propose([verified('v1'), verified('v2')], []);
    const skill = proposals.find((proposal) => proposal.kind === 'skill');
    expect(skill).toBeDefined();
    expect(skill?.body).toContain('read_file → edit_file');
  });

  it('proposes retirement for a learned entry that never helped', () => {
    const proposals = new HarnessRefiner().propose([], [
      {
        id: 'entry-1',
        scope: 'local',
        kind: 'prompt',
        name: 'bad',
        description: 'bad',
        body: 'bad advice',
        trigger: {},
        status: 'active',
        confidence: 0.5,
        successCount: 0,
        failureCount: 3,
        evidence: ['a', 'b'],
        provenance: 'refine',
        version: 2,
        createdAt: 1,
        updatedAt: 2,
        retiredAt: null,
        spec: null,
      },
    ]);
    expect(proposals.some((proposal) => proposal.action === 'retire')).toBe(true);
  });

  it('holds a one-evidence proposal as a candidate through the registry gate', async () => {
    const store = new MemoryIntelligenceStore();
    const harness = new ContinualHarness(store, 'local', clock().now);
    const result = await harness.apply([
      {
        id: 'refine:solo',
        kind: 'prompt',
        name: 'single-observation',
        description: 'Proposed from one run',
        body: 'Something to watch for.',
        trigger: {},
        action: 'create',
        evidence: ['solo'],
        confidence: 0.4,
        reason: 'one observation',
      },
    ]);
    expect(result.applied[0]!.entry.status).toBe('candidate');
    expect(await harness.active()).toHaveLength(0);
  });
});
