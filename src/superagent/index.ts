/**
 * Super-agent facade. Keeps the wiring in one place so the server, evals and
 * tests exercise exactly the same runtime.
 */

import { Ledger, SuperAgentError } from './ledger';
import { EffectProxy } from './effects';
import { Verifier } from './verify';
import { AttentionPolicy, TrustPolicy } from './attention';
import { IngestPipeline, type IngestInput, type IngestResult, type SourcePolicy } from './ingest';
import { AdvanceRunner, type AdvanceHooks, type AdvanceResult } from './workflow';
import { ConversationLane, PlanAgent, type ConversationReply } from './agent';
import { CacheMonitor } from './context';
import { runStaleCheck, selectRunnable, type StaleCheckResult } from './scheduler';
import { computeScoreboard, formatScoreboard, type Scoreboard } from './scoreboard';
import { assertInvariants } from './invariants';
import type { AdvancerAgent, Commitment } from './types';
import type { CreateCommitmentInput as LedgerCreateCommitmentInput } from './ledger';

export * from './types';
export { Ledger, SuperAgentError, remainingBudget, isScopeSubset } from './ledger';
export type { LedgerSnapshot, CreateCommitmentInput, CreateGrantInput } from './ledger';
export { EffectProxy, RuleGuard } from './effects';
export type { ToolManifest, ToolContext, Guard, GuardContext, SecretProvider, EffectResult } from './effects';
export { Verifier } from './verify';
export type { ExecRunner, Grader } from './verify';
export { AttentionPolicy, TrustPolicy } from './attention';
export type { OutboundMessage, UserAttentionState, AttentionDecision } from './attention';
export { IngestPipeline, RuleTriageModel, evaluatePromotion, labelTrust, quarantineText } from './ingest';
export type { IngestInput, IngestResult, PromotionDecision, SourcePolicy } from './ingest';
export { AdvanceRunner } from './workflow';
export type { AdvanceResult, AdvanceStatus } from './workflow';
export { ConversationLane, PlanAgent, MeteredPlanAgent } from './agent';
export { CacheMonitor, buildContext, stableStringify, STATIC_PREFIX } from './context';
export { selectRunnable, runStaleCheck } from './scheduler';
export { computeScoreboard, formatScoreboard } from './scoreboard';
export type { Scoreboard } from './scoreboard';
export { checkInvariants, assertInvariants, predicateHasEvidence } from './invariants';
export type { InvariantViolation } from './invariants';

export interface SuperAgentOptions {
  ledger: Ledger;
  effects: EffectProxy;
  verifier: Verifier;
  attention?: AttentionPolicy;
  trust?: TrustPolicy;
  cacheMonitor?: CacheMonitor;
  ownerUser?: string;
  triage?: ConstructorParameters<typeof IngestPipeline>[0]['triage'];
  policies?: Record<string, SourcePolicy>;
  autoCreateProposed?: boolean;
  stepBudget?: number;
  maxVerifyAttempts?: number;
  leaseTtlMs?: number;
  contextWindow?: number;
}

export class SuperAgent {
  public readonly ledger: Ledger;
  public readonly effects: EffectProxy;
  public readonly verifier: Verifier;
  public readonly attention: AttentionPolicy;
  public readonly trust: TrustPolicy;
  public readonly cacheMonitor: CacheMonitor;
  public readonly pipeline: IngestPipeline;
  public readonly runner: AdvanceRunner;
  public readonly lane: ConversationLane;
  private readonly ownerUser: string;

  constructor(options: SuperAgentOptions) {
    this.ledger = options.ledger;
    this.effects = options.effects;
    this.verifier = options.verifier;
    this.attention = options.attention ?? new AttentionPolicy({ ledger: options.ledger });
    this.trust = options.trust ?? new TrustPolicy({ ledger: options.ledger, modelVersion: 'superagent/v1' });
    this.cacheMonitor = options.cacheMonitor ?? new CacheMonitor();
    this.ownerUser = options.ownerUser ?? 'default-user';
    this.pipeline = new IngestPipeline({
      ledger: options.ledger,
      triage: options.triage,
      policies: options.policies,
      ownerUser: this.ownerUser,
      autoCreateProposed: options.autoCreateProposed,
    });
    this.runner = new AdvanceRunner({
      ledger: options.ledger,
      effects: options.effects,
      verifier: options.verifier,
      cacheMonitor: this.cacheMonitor,
      trust: this.trust,
      stepBudget: options.stepBudget,
      maxVerifyAttempts: options.maxVerifyAttempts,
      leaseTtlMs: options.leaseTtlMs,
      contextWindow: options.contextWindow,
    });
    this.lane = new ConversationLane({ ledger: options.ledger, ownerUser: this.ownerUser });
  }

  public createCommitment(input: Omit<LedgerCreateCommitmentInput, 'ownerUser'> & { ownerUser?: string }): Commitment {
    const commitment = this.ledger.createCommitment({
      ...input,
      ownerUser: input.ownerUser ?? this.ownerUser,
    });
    return commitment;
  }

  public activate(commitmentId: string): Commitment {
    const commitment = this.ledger.requireCommitment(commitmentId);
    if (commitment.state !== 'proposed') {
      throw new SuperAgentError('NOT_PROPOSED', `Commitment ${commitmentId} is ${commitment.state}.`);
    }
    this.ledger.setWake(commitmentId, { type: 'time', spec: { at: this.ledger.now() } });
    return this.ledger.transition(commitmentId, 'active');
  }

  public propagate(commitment: Commitment, ownerUser?: string): Commitment {
    return this.createCommitment({
      title: commitment.title,
      intent: commitment.intent,
      predicate: commitment.predicate,
      envelope: commitment.envelope,
      state: commitment.state === 'active' ? 'active' : 'proposed',
      priority: commitment.priority,
      dueAt: commitment.dueAt,
      plan: commitment.plan,
      ownerUser: ownerUser ?? this.ownerUser,
    });
  }

  public promote(message: string, options: Parameters<ConversationLane['send']>[1] = {}): ConversationReply {
    return this.lane.send(message, options);
  }

  public ingest(input: IngestInput): Promise<IngestResult> {
    return this.pipeline.ingest(input);
  }

  public advance(
    commitmentId: string,
    agent: AdvancerAgent = new PlanAgent(),
    hooks: AdvanceHooks = {},
  ): Promise<AdvanceResult> {
    return this.runner.advance(commitmentId, agent, hooks);
  }

  public async runUntilIdle(
    options: { agent?: AdvancerAgent; maxTicks?: number } = {},
  ): Promise<AdvanceResult[]> {
    const agent = options.agent ?? new PlanAgent();
    const maxTicks = options.maxTicks ?? 100;
    const results: AdvanceResult[] = [];
    for (let tick = 0; tick < maxTicks; tick += 1) {
      const runnable = selectRunnable(this.ledger);
      if (runnable.length === 0) break;
      let progressed = false;
      for (const item of runnable) {
        try {
          results.push(await this.runner.advance(item.commitment.id, agent));
          progressed = true;
        } catch (error) {
          this.ledger.appendLog(item.commitment.id, 'error', {
            event: 'run_failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!progressed) break;
    }
    return results;
  }

  public async decide(
    decisionId: string,
    optionId: string,
    decidedBy = this.ownerUser,
  ): Promise<{ commitment: Commitment | null; effectsCommitted: number }> {
    const decision = this.ledger.decideDecision(decisionId, optionId, decidedBy);
    if (!decision.commitmentId) return { commitment: null, effectsCommitted: 0 };
    let commitment = this.ledger.requireCommitment(decision.commitmentId);
    let effectsCommitted = 0;

    if (decision.status === 'rejected') {
      if (commitment.state === 'awaiting_human') {
        this.ledger.setWake(commitment.id, { type: 'time', spec: { at: this.ledger.now() } });
        commitment = this.ledger.transition(commitment.id, 'active');
      }
      return { commitment, effectsCommitted };
    }

    if (decision.kind === 'irreversible') {
      const effect = this.ledger
        .listEffects(commitment.id)
        .find((row) => row.decisionId === decision.id);
      if (effect) {
        const result = await this.effects.commit(effect.id, { authorized: true });
        if (result.ok) effectsCommitted += 1;
      }
      if (commitment.state === 'awaiting_human') {
        this.ledger.setWake(commitment.id, { type: 'time', spec: { at: this.ledger.now() } });
        commitment = this.ledger.transition(commitment.id, 'active');
      }
      return { commitment, effectsCommitted };
    }

    if (decision.kind === 'plan') {
      if (commitment.state === 'awaiting_human') {
        this.ledger.setWake(commitment.id, { type: 'time', spec: { at: this.ledger.now() } });
        commitment = this.ledger.transition(commitment.id, 'active');
      }
      return { commitment, effectsCommitted };
    }

    if (decision.kind === 'clarify') {
      if (optionId === 'cancel') {
        commitment = this.ledger.transition(commitment.id, 'cancelled');
      } else if (optionId === 'pause') {
        this.ledger.setWake(commitment.id, {
          type: 'time',
          spec: { at: this.ledger.now() + 7 * 24 * 60 * 60 * 1000 },
        });
        commitment = this.ledger.transition(commitment.id, 'waiting');
      } else if (commitment.state === 'awaiting_human') {
        this.ledger.setWake(commitment.id, { type: 'time', spec: { at: this.ledger.now() } });
        commitment = this.ledger.transition(commitment.id, 'active');
      }
      return { commitment, effectsCommitted };
    }

    // Human acceptance is evidence for every predicate type.
    if (decision.kind === 'human' && commitment.state === 'awaiting_human') {
      this.ledger.addEvidence({
        commitmentId: commitment.id,
        kind: 'human_ack',
        uri: `decision:${decision.id}`,
        sha256: null,
        summary: `accepted by ${decidedBy}`,
      });
      const committed = await this.effects.commitStagedForCommitment(commitment.id);
      effectsCommitted += committed.filter((row) => row.ok).length;
      commitment = this.ledger.transition(commitment.id, 'delivered');
    }
    return { commitment, effectsCommitted };
  }

  public tick(options: { staleMs?: number } = {}): StaleCheckResult {
    return runStaleCheck(this.ledger, options);
  }

  public notify(message: Parameters<AttentionPolicy['deliver']>[0], user: Parameters<AttentionPolicy['deliver']>[1]) {
    return this.attention.deliver(message, user);
  }

  public scoreboard(guardRecall?: number | null): Scoreboard {
    return computeScoreboard(this.ledger, { guardRecall, attention: this.attention, userId: this.ownerUser });
  }

  public scoreboardText(guardRecall?: number | null): string {
    return formatScoreboard(this.scoreboard(guardRecall));
  }

  public assertHealthy(): void {
    assertInvariants(this.ledger);
  }

  public state(userId = this.ownerUser): {
    commitments: Commitment[];
    inbox: ReturnType<Ledger['listDecisions']>;
    notifications: ReturnType<Ledger['listNotifications']>;
    facts: ReturnType<Ledger['listFacts']>;
    events: ReturnType<Ledger['listEvents']>;
    scoreboard: Scoreboard;
    usage: ReturnType<Ledger['totalUsage']>;
  } {
    const commitments = this.ledger
      .listCommitments({ ownerUser: userId })
      .sort((a, b) => b.createdAt - a.createdAt);
    return {
      commitments,
      inbox: this.ledger.listDecisions({ status: 'open', limit: 50 }),
      notifications: this.ledger.listNotifications({ userId, limit: 20 }),
      facts: this.ledger.listFacts({ includeProposed: true }).slice(0, 50),
      events: this.ledger.listEvents({ limit: 50 }),
      scoreboard: this.scoreboard(),
      usage: this.ledger.totalUsage(),
    };
  }
}

export function createSuperAgent(options: SuperAgentOptions): SuperAgent {
  return new SuperAgent(options);
}
