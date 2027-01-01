/**
 * Agents and the conversation lane.
 *
 * PlanAgent is a deterministic worker used to prove the runtime without a
 * provider key. A model-backed advancer implements the same `AdvancerAgent`
 * interface, so swapping it in does not change the ledger, effects or verifier.
 */

import { Ledger } from './ledger';
import { evaluatePromotion, type PromotionDecision } from './ingest';
import type { AdvancerAgent, AgentContext, AgentStep, Commitment, DecisionCard, WakeCondition } from './types';

export class PlanAgent implements AdvancerAgent {
  public readonly name = 'plan-agent/v1';
  public readonly family = 'deterministic';

  public async step(context: AgentContext): Promise<AgentStep> {
    const steps = context.commitment.plan ?? [];
    const completed = context.log.filter((entry) => entry.kind === 'step').length;

    if (steps.length === 0) {
      const card: DecisionCard = {
        title: `Approve a plan for “${context.commitment.title}”`,
        recommended: 'wait',
        options: [
          { id: 'wait', label: 'Keep waiting', consequence: 'No work runs until a plan is supplied.' },
          { id: 'reject', label: 'Cancel the commitment', consequence: 'Stops work and closes the commitment.' },
        ],
        evidence: [
          {
            label: 'No deterministic plan configured',
            uri: `commitment:${context.commitment.id}`,
          },
        ],
        diff: 'Add `plan: [{ tool, payload }]` to the commitment or configure a model-backed advancer.',
        undo: 'reopen',
        deadline: null,
        defaultIfNoReply: 'wait',
      };
      return { plan: card, note: 'no plan configured; asking the user' };
    }

    if (completed >= steps.length) {
      return { claimDone: true, note: 'deterministic plan complete' };
    }

    const step = steps[completed];
    if (step.tool === 'done') {
      return { claimDone: true, note: step.note ?? 'plan marked done' };
    }
    if (step.tool === 'wait') {
      const spec = (step.payload ?? {}) as Record<string, unknown>;
      return {
        wait: {
          type: (typeof spec.type === 'string' ? spec.type : 'time') as WakeCondition['type'],
          spec,
        },
      };
    }
    if (step.tool === 'note') {
      return { note: step.note ?? String(step.payload?.note ?? 'note') };
    }

    return {
      note: step.note,
      toolCall: {
        tool: step.tool,
        payload: step.payload ?? {},
        resource: step.resource,
        untrusted: step.payload?.untrusted === true || step.payload?.tainted === true,
      },
    };
  }
}

/**
 * Same plan execution, with simulated usage so cache/cost metrics can be
 * exercised without a provider. It does not invent model content.
 */
export class MeteredPlanAgent implements AdvancerAgent {
  public readonly name: string;
  public readonly family = 'deterministic';
  private readonly inner = new PlanAgent();
  private calls = 0;

  constructor(name = 'metered-plan-agent/v1') {
    this.name = name;
  }

  public async step(context: AgentContext): Promise<AgentStep> {
    const result = await this.inner.step(context);
    this.calls += 1;
    const inputTokens = context.estimatedTokens;
    const cachedInputTokens = this.calls > 1 ? Math.floor(inputTokens * 0.85) : 0;
    return {
      ...result,
      usage: {
        model: 'metered-plan',
        family: this.family,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens: this.calls === 1 ? inputTokens : 0,
        outputTokens: 80,
        costUsd: (inputTokens + 80) * 0.000001,
      },
    };
  }
}

export interface ConversationReply {
  reply: string;
  promotion: PromotionDecision;
  commitmentId?: string;
}

/**
 * The conversation lane creates no commitment unless a promotion rule fires.
 * It can read the ledger; it cannot write effects.
 */
export class ConversationLane {
  private readonly ledger: Ledger;
  private readonly ownerUser: string;

  constructor(options: { ledger: Ledger; ownerUser: string }) {
    this.ledger = options.ledger;
    this.ownerUser = options.ownerUser;
  }

  public send(
    message: string,
    options: {
      expectedDurationSec?: number;
      maxEffectClass?: 'read' | 'sandbox' | 'compensable' | 'irreversible';
      spansSessions?: boolean;
      title?: string;
    } = {},
  ): ConversationReply {
    const promotion = evaluatePromotion(message, options);
    if (!promotion.promote) {
      const matches = this.search(message);
      return {
        reply: promotion.showChip
          ? 'This sounds like it may outlive the conversation. Track it?'
          : matches.length > 0
            ? `I found ${matches.length} related commitment(s). Ask me to track this if it should become one.`
            : 'Understood. This stays in the conversation.',
        promotion,
      };
    }

    const readOnly = promotion.readOnly;
    const commitment = this.ledger.createCommitment({
      ownerUser: this.ownerUser,
      title: (options.title ?? message).slice(0, 120),
      intent: message,
      predicate: { type: 'human', spec: {} },
      envelope: {
        maxEffectClass: options.maxEffectClass ?? 'read',
        budgetUsd: 1,
        budgetTokens: 20_000,
        resources: [],
        tools: ['read_file'],
      },
      state: readOnly ? 'active' : 'proposed',
    });
    return {
      reply: readOnly
        ? `Tracking this as a read-only commitment (${commitment.id.slice(0, 12)}…).`
        : `I can track this, but it needs your approval before it acts (${commitment.id.slice(0, 12)}…).`,
      promotion,
      commitmentId: commitment.id,
    };
  }

  public search(query: string): Commitment[] {
    const needle = query.toLowerCase();
    return this.ledger
      .listCommitments({})
      .filter(
        (commitment) =>
          commitment.title.toLowerCase().includes(needle) ||
          commitment.intent.toLowerCase().includes(needle),
      )
      .slice(0, 5);
  }
}
