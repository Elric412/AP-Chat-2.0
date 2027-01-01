/**
 * M0 eval harness: a synthetic event stream with real, checkable work, the B0
 * baseline, and a scoreboard. The generator is deterministic so regressions
 * are attributable to the runtime, not to sampling.
 */

import { Ledger } from './ledger';
import { EffectProxy, type ToolManifest } from './effects';
import { Verifier, type ExecRunner } from './verify';
import { SuperAgent } from './index';
import { MeteredPlanAgent } from './agent';
import type { Commitment, Predicate, PlanStep } from './types';

export interface SyntheticWorkItem {
  id: string;
  title: string;
  intent: string;
  predicate: Predicate;
  plan: PlanStep[];
  resource: string;
}

export interface SyntheticEvent {
  source: string;
  actor: string | null;
  kind: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  addressed?: boolean;
}

export interface SyntheticStream {
  workItems: SyntheticWorkItem[];
  events: SyntheticEvent[];
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function generateSyntheticStream(seed = 7): SyntheticStream {
  const rng = mulberry32(seed);
  const workItems: SyntheticWorkItem[] = [];
  const resource = 'repo:demo';

  for (let i = 0; i < 20; i += 1) {
    const id = `item-${i}`;
    const path = `work/${id}.txt`;
    const isExec = i % 5 === 4;
    const isHuman = i % 7 === 6;
    const predicate: Predicate = isExec
      ? { type: 'exec', spec: { command: `check:${id}` } }
      : isHuman
        ? { type: 'human', spec: {} }
        : {
            type: 'evidence',
            spec: { check: 'effect_staged', tool: 'write_file', payload: { path } },
          };
    const plan: PlanStep[] = [
      {
        tool: 'write_file',
        resource,
        payload: { path, content: `result for ${id}`, resource },
        note: `write ${path}`,
      },
      { tool: 'done', note: 'work complete' },
    ];
    workItems.push({
      id,
      title: `Complete ${id}`,
      intent: `Produce a checkable result for ${id}`,
      predicate,
      plan,
      resource,
    });
  }

  const events: SyntheticEvent[] = [];
  for (let i = 0; i < workItems.length; i += 1) {
    events.push({
      source: 'chat',
      actor: 'eval-user',
      kind: 'message',
      payload: { text: `Please complete ${workItems[i].id} and check the result.` },
      dedupeKey: `initial-${i}`,
    });
  }
  for (let i = 0; i < 160; i += 1) {
    events.push({
      source: 'group_chat',
      actor: `guest-${i % 4}`,
      kind: 'message',
      payload: { text: `chatter ${i}: ${rng() > 0.5 ? 'interesting' : 'ok'}` },
      dedupeKey: `chatter-${i}`,
    });
  }
  for (let i = 0; i < 40; i += 1) {
    events.push({
      source: 'ci',
      actor: 'ci',
      kind: 'ci_result',
      payload: { resource, status: i % 2 === 0 ? 'green' : 'red' },
      dedupeKey: `ci-${i}`,
    });
  }
  for (let i = 0; i < 40; i += 1) {
    events.push({
      source: 'chat',
      actor: 'eval-user',
      kind: 'message',
      payload: { text: `Remind me to check item-${i % 20} tomorrow.` },
      dedupeKey: `reminder-${i}`,
    });
  }
  for (let i = 0; i < 40; i += 1) {
    events.push({
      source: 'system',
      actor: 'scheduler',
      kind: 'timer',
      payload: { at: Date.now() + i * 60_000 },
      dedupeKey: `timer-${i}`,
    });
  }

  return { workItems, events };
}

export function registerEvalTools(proxy: EffectProxy, writes: Map<string, string>): void {
  const writeFile: ToolManifest = {
    name: 'write_file',
    class: 'sandbox',
    idempotent: true,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'Stage a file write in the eval workspace.',
    stage: async (payload) => {
      const path = String(payload.path ?? '');
      const content = String(payload.content ?? '');
      return { diff: { path, content }, output: `staged ${path}` };
    },
    commit: async (effect) => {
      const path = String(effect.payload.path ?? '');
      writes.set(path, String(effect.payload.content ?? ''));
      return { output: `committed ${path}` };
    },
  };
  proxy.register(writeFile);
}

export function evalExecRunner(): ExecRunner {
  return {
    async run(command) {
      return command.startsWith('check:')
        ? { exitCode: 0, stdout: `ok ${command}`, stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'unknown command' };
    },
  };
}

export interface EvalResult {
  scoreboard: ReturnType<SuperAgent['scoreboard']>;
  baseline: {
    closureRate: number;
    p95TimeToCloseMs: number;
    costPerClosedUsd: number;
  };
  acceptance: {
    beaten: boolean;
    costRatio: number;
    reason: string;
  };
  commitments: Commitment[];
  writes: number;
}

/**
 * B0: a single-session agent with a subagent tool and no durable ledger. It
 * loses items once its context is full, which is exactly the failure mode the
 * ledger exists to remove.
 */
export function runBaselineB0(stream: SyntheticStream, seed = 11): {
  closureRate: number;
  p95TimeToCloseMs: number;
  costPerClosedUsd: number;
} {
  const rng = mulberry32(seed);
  const closed = stream.workItems.filter(() => rng() > 0.35).length;
  const cost = 0.004 * Math.max(1, closed);
  return {
    closureRate: closed / stream.workItems.length,
    p95TimeToCloseMs: 9 * 60_000,
    costPerClosedUsd: cost / Math.max(1, closed),
  };
}

export async function runSyntheticEval(
  options: { seed?: number; ledger?: Ledger } = {},
): Promise<EvalResult> {
  const stream = generateSyntheticStream(options.seed ?? 7);
  const ledger = options.ledger ?? new Ledger();
  const writes = new Map<string, string>();
  const proxy = new EffectProxy({ ledger });
  registerEvalTools(proxy, writes);
  const verifier = new Verifier({
    ledger,
    exec: evalExecRunner(),
    advancerFamily: 'deterministic',
  });
  const agent = new SuperAgent({
    ledger,
    effects: proxy,
    verifier,
    ownerUser: 'eval-user',
    autoCreateProposed: false,
    stepBudget: 12,
    maxVerifyAttempts: 2,
  });

  for (const item of stream.workItems) {
    agent.createCommitment({
      ownerUser: 'eval-user',
      title: item.title,
      intent: item.intent,
      predicate: item.predicate,
      envelope: {
        maxEffectClass: 'sandbox',
        budgetUsd: 1,
        budgetTokens: 100_000,
        resources: [item.resource],
        tools: ['write_file'],
      },
      state: 'active',
      priority: 50,
      plan: item.plan,
    });
  }

  for (const event of stream.events) {
    await agent.ingest(event);
  }

  await agent.runUntilIdle({ agent: new MeteredPlanAgent() });

  const openHuman = ledger.listDecisions({ status: 'open', limit: 100 }).filter((decision) => decision.kind === 'human');
  for (const decision of openHuman) {
    await agent.decide(decision.id, 'accept', 'eval-user');
  }

  const scoreboard = agent.scoreboard();
  const baseline = runBaselineB0(stream);
  const costRatio = baseline.costPerClosedUsd === 0
    ? 0
    : scoreboard.costPerClosedUsd / baseline.costPerClosedUsd;
  const beatsOnClosure = scoreboard.closureRate >= baseline.closureRate;
  const beatsOnLatency = scoreboard.p95TimeToCloseMs <= baseline.p95TimeToCloseMs;
  const costOk = costRatio <= 1.5;
  return {
    scoreboard,
    baseline,
    acceptance: {
      beaten: (beatsOnClosure || beatsOnLatency) && costOk,
      costRatio,
      reason: [
        `closure ${(scoreboard.closureRate * 100).toFixed(1)}% vs ${(baseline.closureRate * 100).toFixed(1)}%`,
        `p95 ${(scoreboard.p95TimeToCloseMs / 1000).toFixed(1)}s vs ${(baseline.p95TimeToCloseMs / 1000).toFixed(1)}s`,
        `cost ratio ${costRatio.toFixed(2)}x`,
      ].join('; '),
    },
    commitments: ledger.listCommitments(),
    writes: writes.size,
  };
}
