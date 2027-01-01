import { describe, expect, it } from 'vitest';
import { Ledger } from '../superagent/ledger';
import { EffectProxy, type ToolManifest } from '../superagent/effects';
import { Verifier } from '../superagent/verify';
import { SuperAgent } from '../superagent/index';
import { PlanAgent } from '../superagent/agent';
import { checkInvariants } from '../superagent/invariants';
import { runSyntheticEval } from '../superagent/evals';
import type { Commitment, Envelope, PlanStep, Predicate } from '../superagent/types';

const envelope: Envelope = {
  maxEffectClass: 'sandbox',
  budgetUsd: 1,
  budgetTokens: 100_000,
  resources: ['repo:demo'],
  tools: ['write_file', 'read_file'],
};

const plan: PlanStep[] = [
  {
    tool: 'write_file',
    resource: 'repo:demo',
    payload: { path: 'notes/result.md', content: 'checkable result', resource: 'repo:demo' },
    note: 'write the result',
  },
  { tool: 'done', note: 'finished' },
];

function setup(predicate: Predicate = { type: 'evidence', spec: { check: 'effect_staged', tool: 'write_file' } }) {
  const ledger = new Ledger();
  const writes = new Map<string, string>();
  const proxy = new EffectProxy({ ledger });
  let commits = 0;
  const writeFile: ToolManifest = {
    name: 'write_file',
    class: 'sandbox',
    idempotent: true,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'stage a write',
    stage: async (payload) => ({ diff: { path: payload.path }, output: 'staged' }),
    commit: async (effect) => {
      commits += 1;
      writes.set(String(effect.payload.path), String(effect.payload.content));
      return { output: 'committed' };
    },
  };
  proxy.register(writeFile);
  const verifier = new Verifier({
    ledger,
    exec: {
      async run(command) {
        return { exitCode: command.startsWith('check:') ? 0 : 1, stdout: 'ok', stderr: '' };
      },
    },
    advancerFamily: 'deterministic',
  });
  const agent = new SuperAgent({
    ledger,
    effects: proxy,
    verifier,
    ownerUser: 'alice',
    stepBudget: 10,
    maxVerifyAttempts: 2,
  });
  const commitment = agent.createCommitment({
    ownerUser: 'alice',
    title: 'Produce the result',
    intent: 'Write a file and prove it',
    predicate,
    envelope,
    state: 'active',
    plan,
  });
  return { ledger, proxy, agent, commitment, writes, commits: () => commits };
}

describe('advance workflow', () => {
  it('runs a plan, verifies evidence, commits the staged write and delivers', async () => {
    const f = setup();
    const result = await f.agent.advance(f.commitment.id, new PlanAgent());
    expect(result.status).toBe('delivered');
    expect(f.ledger.getCommitment(f.commitment.id)?.state).toBe('delivered');
    expect(f.writes.get('notes/result.md')).toBe('checkable result');
    expect(f.ledger.listEvidence(f.commitment.id).length).toBeGreaterThan(0);
    expect(f.ledger.listEffects(f.commitment.id)).toHaveLength(1);
    expect(f.commits()).toBe(1);
    expect(checkInvariants(f.ledger)).toEqual([]);
  });

  it('routes a human predicate to the inbox and delivers only on acceptance', async () => {
    const f = setup({ type: 'human', spec: {} });
    const result = await f.agent.advance(f.commitment.id, new PlanAgent());
    expect(result.status).toBe('awaiting_human');
    expect(f.ledger.getCommitment(f.commitment.id)?.state).toBe('awaiting_human');
    expect(f.writes.size).toBe(0);

    const decision = f.ledger.listDecisions({ commitmentId: f.commitment.id, status: 'open' })[0];
    expect(decision.kind).toBe('human');
    await f.agent.decide(decision.id, 'accept', 'alice');
    expect(f.ledger.getCommitment(f.commitment.id)?.state).toBe('delivered');
    expect(f.writes.get('notes/result.md')).toBe('checkable result');
    expect(f.ledger.listEvidence(f.commitment.id).some((row) => row.kind === 'human_ack')).toBe(true);
    expect(checkInvariants(f.ledger)).toEqual([]);
  });

  it('resumes after a crash without repeating the committed side effect', async () => {
    const f = setup();
    let crash = true;
    await expect(
      f.agent.advance(f.commitment.id, new PlanAgent(), {
        afterEffect: () => {
          if (crash) {
            crash = false;
            throw new Error('simulated crash');
          }
        },
      }),
    ).rejects.toThrow('simulated crash');
    expect(f.ledger.getCommitment(f.commitment.id)?.state).toBe('active');
    expect(f.ledger.listEffects(f.commitment.id)).toHaveLength(1);

    const resumed = await f.agent.advance(f.commitment.id, new PlanAgent());
    expect(resumed.status).toBe('delivered');
    expect(f.ledger.listEffects(f.commitment.id)).toHaveLength(1);
    expect(f.commits()).toBe(1);
    expect(checkInvariants(f.ledger)).toEqual([]);
  });

  it('serializes two writers on one resource', async () => {
    const ledger = new Ledger();
    const proxy = new EffectProxy({ ledger });
    const verifier = new Verifier({ ledger, advancerFamily: 'deterministic' });
    const agent = new SuperAgent({ ledger, effects: proxy, verifier, ownerUser: 'alice' });
    proxy.register({
      name: 'write_file',
      class: 'sandbox',
      idempotent: true,
      egress: [],
      secrets: [],
      resourceParam: 'resource',
      description: 'stage a write',
      stage: async () => ({ output: 'staged' }),
      commit: async () => ({ output: 'committed' }),
    });
    const make = (title: string) =>
      agent.createCommitment({
        ownerUser: 'alice',
        title,
        intent: 'write',
        predicate: { type: 'evidence', spec: { check: 'effect_staged', tool: 'write_file' } },
        envelope,
        state: 'active',
        plan,
      });
    const a = make('A');
    const b = make('B');
    ledger.acquireLeases(['repo:demo'], a.id, 60_000);

    const blocked = await agent.advance(b.id, new PlanAgent());
    expect(blocked.status).toBe('lease_blocked');
    expect(ledger.getCommitment(b.id)?.state).toBe('waiting');
    expect(checkInvariants(ledger)).toEqual([]);

    ledger.releaseLeases(a.id);
    ledger.setWake(b.id, { type: 'time', spec: { at: ledger.now() } });
    ledger.transition(b.id, 'active');
    const result = await agent.advance(b.id, new PlanAgent());
    expect(result.status).toBe('delivered');
  });

  it('uses an exec predicate as the strongest check', async () => {
    const f = setup({ type: 'exec', spec: { command: 'check:result' } });
    const result = await f.agent.advance(f.commitment.id, new PlanAgent());
    expect(result.status).toBe('delivered');
    expect(f.ledger.listEvidence(f.commitment.id).some((row) => row.kind === 'test_result')).toBe(true);
    expect(checkInvariants(f.ledger)).toEqual([]);
  });

  it('survives repeated crash/resume interleavings with one effect and zero invariant violations', async () => {
    for (let iteration = 0; iteration < 5; iteration += 1) {
      const f = setup();
      let crashes = 1;
      await expect(
        f.agent.advance(f.commitment.id, new PlanAgent(), {
          afterEffect: () => {
            if (crashes > 0) {
              crashes -= 1;
              throw new Error('crash');
            }
          },
        }),
      ).rejects.toThrow('crash');
      const resumed = await f.agent.advance(f.commitment.id, new PlanAgent());
      expect(resumed.status).toBe('delivered');
      expect(f.ledger.listEffects(f.commitment.id)).toHaveLength(1);
      expect(checkInvariants(f.ledger)).toEqual([]);
    }
  });
});

describe('synthetic eval', () => {
  it('beats the B0 baseline on closure without exceeding 1.5x cost per closed commitment', async () => {
    const result = await runSyntheticEval({ seed: 7 });
    expect(result.commitments).toHaveLength(20);
    expect(result.scoreboard.closureRate).toBeGreaterThanOrEqual(result.baseline.closureRate);
    expect(result.acceptance.beaten).toBe(true);
    expect(result.acceptance.costRatio).toBeLessThanOrEqual(1.5);
    expect(result.scoreboard.orphanViolations).toBe(0);
    expect(result.writes).toBe(20);
  }, 60_000);
});
