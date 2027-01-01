/**
 * Durable advance workflow.
 *
 * This implementation checkpoints every completed model/tool step in the
 * append-only commitment log and relies on effect idempotency keys. A crash
 * between steps resumes from the log; a crash after an effect re-issues the
 * same call and receives the recorded effect instead of repeating it.
 *
 * In production this loop should run inside DBOS/Temporal. The orchestration
 * surface is intentionally small (`advance`, `resume`) so that swap is local.
 */

import { Ledger, SuperAgentError } from './ledger';
import { buildContext, CacheMonitor, DEFAULT_CONTEXT_WINDOW } from './context';
import { effectClassAtMost, type AdvancerAgent, type AgentContext, type Commitment, type Effect, type Evidence, type ModelUsage } from './types';
import type { EffectProxy, EffectResult } from './effects';
import type { Verifier } from './verify';
import type { TrustPolicy } from './attention';

export type AdvanceStatus =
  | 'delivered'
  | 'waiting'
  | 'awaiting_human'
  | 'failed'
  | 'retry'
  | 'lease_blocked';

export interface AdvanceResult {
  commitmentId: string;
  status: AdvanceStatus;
  steps: number;
  reason?: string;
  evidence: Evidence[];
}

export interface AdvanceRunnerOptions {
  ledger: Ledger;
  effects: EffectProxy;
  verifier: Verifier;
  cacheMonitor?: CacheMonitor;
  trust?: TrustPolicy;
  stepBudget?: number;
  maxVerifyAttempts?: number;
  leaseTtlMs?: number;
  contextWindow?: number;
  spill?: (commitmentId: string, entries: import('./types').CommitmentLogEntry[]) => string;
}

export interface AdvanceHooks {
  /** Test seam: runs after an effect completes, before the step is logged. */
  afterEffect?: (effect: Effect, result: EffectResult) => void;
}

function sleepWake(now: number): { type: 'time'; spec: { at: number } } {
  return { type: 'time', spec: { at: now } };
}

export class AdvanceRunner {
  private readonly ledger: Ledger;
  private readonly effects: EffectProxy;
  private readonly verifier: Verifier;
  private readonly cacheMonitor: CacheMonitor;
  private readonly trust?: TrustPolicy;
  private readonly stepBudget: number;
  private readonly maxVerifyAttempts: number;
  private readonly leaseTtlMs: number;
  private readonly contextWindow: number;
  private readonly spill?: AdvanceRunnerOptions['spill'];

  constructor(options: AdvanceRunnerOptions) {
    this.ledger = options.ledger;
    this.effects = options.effects;
    this.verifier = options.verifier;
    this.cacheMonitor = options.cacheMonitor ?? new CacheMonitor();
    this.trust = options.trust;
    this.stepBudget = options.stepBudget ?? 40;
    this.maxVerifyAttempts = options.maxVerifyAttempts ?? 2;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    this.spill = options.spill;
  }

  public async advance(
    commitmentId: string,
    agent: AdvancerAgent,
    hooks: AdvanceHooks = {},
  ): Promise<AdvanceResult> {
    const commitment = this.ledger.requireCommitment(commitmentId);
    if (commitment.state !== 'active') {
      throw new SuperAgentError(
        'NOT_ACTIVE',
        `Commitment ${commitmentId} is ${commitment.state}; only active commitments advance.`,
      );
    }

    const acquired = this.ledger.acquireLeases(commitment.envelope.resources, commitmentId, this.leaseTtlMs);
    if (!acquired.ok) {
      this.ledger.setWake(commitmentId, { type: 'event', spec: { kind: 'lease_released' } });
      this.ledger.transition(commitmentId, 'waiting');
      this.ledger.appendLog(commitmentId, 'lease', { event: 'blocked', conflicts: acquired.conflicts });
      return {
        commitmentId,
        status: 'lease_blocked',
        steps: 0,
        reason: `resources held: ${acquired.conflicts.join(', ')}`,
        evidence: [],
      };
    }
    this.ledger.appendLog(commitmentId, 'lease', {
      event: 'acquired',
      resources: commitment.envelope.resources,
    });

    let steps = 0;
    let claimedDone = false;
    try {
      const grantId = this.ensureRootGrant(commitment);
      while (steps < this.stepBudget) {
        if (this.isOverBudget(commitment)) {
          const failed = await this.fail(commitment, 'budget exhausted');
          return failed;
        }

        const log = this.ledger.listLog(commitmentId);
        const stepIndex = log.filter((entry) => entry.kind === 'step').length + 1;
        const lastStep = [...log].reverse().find((entry) => entry.kind === 'step');
        const eventWatermark = Number(lastStep?.payload.eventWatermark ?? commitment.originEvent ?? 0);
        const events = this.ledger.listEvents({ since: eventWatermark, limit: 25 });
        const built = buildContext(this.ledger, commitment, {
          tools: this.effects.list().map((manifest) => ({
            name: manifest.name,
            class: manifest.class,
            description: manifest.description,
            available: commitment.envelope.tools.includes(manifest.name) &&
              effectClassAtMost(manifest.class, commitment.envelope.maxEffectClass),
            maskReason: commitment.envelope.tools.includes(manifest.name) ? undefined : 'not in envelope',
          })),
          facts: this.ledger.listFacts({}),
          eventsSince: eventWatermark,
          contextWindow: this.contextWindow,
          spill: this.spill,
        });

        const untrustedPreviously = log.some(
          (entry) => entry.kind === 'tool_result' && entry.payload.untrusted === true,
        );
        const untrustedContent = events.some((event) => event.trust === 'untrusted') || built.quarantined || untrustedPreviously;
        const outboundTools = built.tools.filter(
          (tool) => tool.available && (tool.class === 'compensable' || tool.class === 'irreversible'),
        );
        const privateDataAccess = built.facts.some((fact) => fact.status === 'active' && fact.trust === 'trusted');
        const outbound = outboundTools.length > 0 && !untrustedContent;
        this.ledger.appendLog(commitmentId, 'session', {
          sessionId: `advance:${commitmentId}:${stepIndex}`,
          privateDataAccess,
          untrustedContent,
          outbound,
          quarantined: built.quarantined,
        });

        const context: AgentContext = {
          commitment,
          log,
          events,
          tools: built.tools,
          facts: built.facts,
          staticPrefix: built.staticPrefix,
          userSnapshot: built.userSnapshot,
          commitmentHeader: built.commitmentHeader,
          logSlice: built.logSlice,
          volatileTail: built.volatileTail,
          estimatedTokens: built.estimatedTokens,
          cacheKeyPrefix: built.cacheKeyPrefix,
          quarantined: built.quarantined,
        };

        const step = await agent.step(context);
        steps += 1;

        if (step.usage) {
          this.recordUsage(commitmentId, step.usage);
        }
        if (step.note) {
          this.ledger.appendLog(commitmentId, 'note', { note: step.note, agent: agent.name, step: stepIndex });
        }
        if (step.reply) {
          this.ledger.appendLog(commitmentId, 'note', { reply: step.reply, agent: agent.name, step: stepIndex });
        }

        if (step.plan) {
          const decision = this.ledger.createDecision({
            commitmentId,
            kind: 'plan',
            card: step.plan,
          });
          this.ledger.appendLog(commitmentId, 'step', {
            step: stepIndex,
            agent: agent.name,
            action: 'plan',
            decisionId: decision.id,
            eventWatermark: this.latestEventId(),
          });
          this.ledger.transition(commitmentId, 'awaiting_human');
          return {
            commitmentId,
            status: 'awaiting_human',
            steps,
            reason: 'plan approval required',
            evidence: [],
          };
        }

        let effectResult: EffectResult | null = null;
        if (step.toolCall) {
          if (untrustedContent && this.isOutbound(step.toolCall.tool)) {
            this.ledger.appendLog(commitmentId, 'tool_result', {
              tool: step.toolCall.tool,
              ok: false,
              status: 'denied',
              reason: 'session isolation: outbound tool with untrusted content',
            });
            this.ledger.appendLog(commitmentId, 'step', {
              step: stepIndex,
              agent: agent.name,
              action: 'tool_denied',
              tool: step.toolCall.tool,
              eventWatermark: this.latestEventId(),
            });
            continue;
          }
          effectResult = await this.effects.call(step.toolCall, grantId);
          hooks.afterEffect?.(effectResult.effect, effectResult);
          this.ledger.appendLog(commitmentId, 'step', {
            step: stepIndex,
            agent: agent.name,
            action: 'tool',
            tool: step.toolCall.tool,
            effectId: effectResult.effect.id,
            effectStatus: effectResult.status,
            eventWatermark: this.latestEventId(),
          });
          if (effectResult.status === 'awaiting_decision') {
            this.ledger.transition(commitmentId, 'awaiting_human');
            return {
              commitmentId,
              status: 'awaiting_human',
              steps,
              reason: 'irreversible effect needs approval',
              evidence: [],
            };
          }
          if (effectResult.status === 'failed') {
            this.ledger.appendLog(commitmentId, 'error', {
              event: 'tool_failed',
              tool: step.toolCall.tool,
              error: effectResult.error ?? 'unknown error',
            });
          }
        } else {
          this.ledger.appendLog(commitmentId, 'step', {
            step: stepIndex,
            agent: agent.name,
            action: step.claimDone ? 'done' : step.wait ? 'wait' : 'observe',
            eventWatermark: this.latestEventId(),
          });
        }

        if (step.wait) {
          this.ledger.setWake(commitmentId, step.wait);
          this.ledger.transition(commitmentId, 'waiting');
          return {
            commitmentId,
            status: 'waiting',
            steps,
            reason: 'wait condition set',
            evidence: [],
          };
        }

        if (step.claimDone) {
          this.ledger.transition(commitmentId, 'verifying');
          claimedDone = true;
          break;
        }
      }

      if (!claimedDone) {
        return await this.fail(commitment, `step budget exhausted after ${steps} steps`);
      }
      return await this.verifyAndDeliver(commitment, steps);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.ledger.appendLog(commitmentId, 'error', { event: 'advance_crashed', error: message, steps });
      const current = this.ledger.getCommitment(commitmentId);
      if (current && current.state === 'verifying') {
        this.ledger.setWake(commitmentId, sleepWake(this.ledger.now()));
        this.ledger.transition(commitmentId, 'active');
      } else if (current && current.state === 'active') {
        this.ledger.setWake(commitmentId, sleepWake(this.ledger.now()));
      }
      throw error;
    } finally {
      this.ledger.releaseLeases(commitmentId);
      const current = this.ledger.getCommitment(commitmentId);
      if (current?.state === 'active' && !current.wake) {
        this.ledger.setWake(commitmentId, sleepWake(this.ledger.now()));
      }
    }
  }

  public resume(commitmentId: string, agent: AdvancerAgent, hooks: AdvanceHooks = {}): Promise<AdvanceResult> {
    return this.advance(commitmentId, agent, hooks);
  }

  private async verifyAndDeliver(commitment: Commitment, steps: number): Promise<AdvanceResult> {
    const attempts = this.ledger
      .listLog(commitment.id)
      .filter((entry) => entry.kind === 'verification').length;
    const result = await this.verifier.verify(commitment);
    const evidence: Evidence[] = [];
    for (const row of result.evidence) {
      evidence.push(
        this.ledger.addEvidence({
          commitmentId: commitment.id,
          kind: row.kind,
          uri: row.uri,
          sha256: row.sha256 ?? null,
          summary: row.summary ?? null,
        }),
      );
    }
    this.ledger.appendLog(commitment.id, 'verification', {
      attempt: attempts + 1,
      ok: result.ok,
      needsHuman: result.needsHuman === true,
      detail: result.detail ?? null,
      evidence: evidence.map((row) => ({ id: row.id, kind: row.kind, uri: row.uri })),
    });

    if (result.needsHuman) {
      const open = this.ledger.listDecisions({ commitmentId: commitment.id, status: 'open' });
      if (open.length === 0) {
        this.ledger.createDecision({
          commitmentId: commitment.id,
          kind: 'human',
          card: {
            title: `Accept “${commitment.title}”?`,
            recommended: 'accept',
            options: [
              { id: 'accept', label: 'Accept', consequence: 'Marks the commitment delivered.' },
              { id: 'reject', label: 'Not yet', consequence: 'Returns the commitment to active work.' },
            ],
            evidence: evidence.map((row) => ({ label: row.kind, uri: row.uri })),
            undo: 'reopen',
            deadline: null,
            defaultIfNoReply: 'accept',
          },
        });
      }
      const current = this.ledger.getCommitment(commitment.id);
      if (current?.state === 'verifying') this.ledger.transition(commitment.id, 'awaiting_human');
      return {
        commitmentId: commitment.id,
        status: 'awaiting_human',
        steps,
        reason: result.detail ?? 'human confirmation required',
        evidence,
      };
    }

    if (result.ok) {
      const commits = await this.effects.commitStagedForCommitment(commitment.id);
      const failed = commits.filter((commit) => !commit.ok);
      if (failed.length > 0) {
        this.ledger.appendLog(commitment.id, 'error', {
          event: 'staged_commit_failed',
          failures: failed.map((commit) => ({ effectId: commit.effect.id, error: commit.error })),
        });
        if (attempts + 1 >= this.maxVerifyAttempts) {
          return this.fail(commitment, 'staged effects could not be committed');
        }
        this.ledger.setWake(commitment.id, sleepWake(this.ledger.now()));
        this.ledger.transition(commitment.id, 'active');
        return {
          commitmentId: commitment.id,
          status: 'retry',
          steps,
          reason: 'staged effects could not be committed',
          evidence,
        };
      }
      this.ledger.transition(commitment.id, 'delivered');
      if (this.trust) {
        const actionClass = commitment.envelope.maxEffectClass;
        this.trust.recordVerifiedSuccess(
          commitment.ownerUser,
          actionClass,
          actionClass === 'read' || actionClass === 'sandbox',
        );
      }
      return { commitmentId: commitment.id, status: 'delivered', steps, evidence };
    }

    if (attempts + 1 >= this.maxVerifyAttempts) {
      return this.fail(commitment, result.detail ?? 'verification failed');
    }
    this.ledger.setWake(commitment.id, sleepWake(this.ledger.now()));
    this.ledger.transition(commitment.id, 'active');
    return {
      commitmentId: commitment.id,
      status: 'retry',
      steps,
      reason: result.detail ?? 'verification failed',
      evidence,
    };
  }

  private async fail(commitment: Commitment, reason: string): Promise<AdvanceResult> {
    const current = this.ledger.getCommitment(commitment.id);
    if (current && ['active', 'verifying', 'awaiting_human', 'waiting'].includes(current.state)) {
      this.ledger.appendLog(commitment.id, 'summary', { event: 'failed', reason });
      this.ledger.transition(commitment.id, 'failed');
    }
    return { commitmentId: commitment.id, status: 'failed', steps: 0, reason, evidence: [] };
  }

  private isOverBudget(commitment: Commitment): boolean {
    const usage = this.ledger.usageFor(commitment.id);
    const tokens = usage.inputTokens + usage.outputTokens;
    if (commitment.envelope.budgetTokens > 0 && tokens >= commitment.envelope.budgetTokens) return true;
    if (commitment.envelope.budgetUsd > 0 && usage.costUsd >= commitment.envelope.budgetUsd) return true;
    return false;
  }

  private recordUsage(commitmentId: string, usage: ModelUsage): void {
    this.ledger.recordUsage(commitmentId, usage);
    this.cacheMonitor.recordModelUsage(usage);
  }

  private latestEventId(): number {
    const events = this.ledger.listEvents();
    return events.length > 0 ? events[events.length - 1].id : 0;
  }

  private isOutbound(toolName: string): boolean {
    const manifest = this.effects.get(toolName);
    return manifest.class === 'compensable' || manifest.class === 'irreversible';
  }

  private ensureRootGrant(commitment: Commitment): string {
    const grants = this.ledger
      .listGrants(commitment.id)
      .filter((grant) => !grant.parent && !grant.revokedAt && grant.expiresAt > this.ledger.now());
    if (grants.length > 0) return grants[grants.length - 1].id;
    const grant = this.ledger.createGrant({
      commitmentId: commitment.id,
      scope: {
        tools: commitment.envelope.tools,
        resources: commitment.envelope.resources,
        maxEffectClass: commitment.envelope.maxEffectClass,
      },
      budget: {
        usd: Math.max(0, commitment.envelope.budgetUsd),
        tokens: Math.max(0, commitment.envelope.budgetTokens),
        calls: Math.max(8, this.stepBudget * 4),
      },
      expiresAt: this.ledger.now() + Math.max(this.leaseTtlMs, 24 * 60 * 60 * 1000),
    });
    return grant.id;
  }
}
