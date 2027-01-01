/**
 * Ingest, fast filter, triage, matcher and the two-lane promotion rule.
 *
 * Untrusted text is quarantined before it can reach an advancer. The triage
 * model sees a bounded summary, not raw instructions.
 */

import { Ledger } from './ledger';
import {
  type Commitment,
  type CommitmentState,
  type EventRecord,
  type Predicate,
  type TriageModel,
  type TriageOutput,
  type Trust,
} from './types';

export interface SourcePolicy {
  mode: 'ignore' | 'candidate' | 'explicit_only';
}

export const DEFAULT_SOURCE_POLICIES: Record<string, SourcePolicy> = {
  chat: { mode: 'candidate' },
  system: { mode: 'candidate' },
  timer: { mode: 'candidate' },
  github: { mode: 'candidate' },
  ci: { mode: 'candidate' },
  email: { mode: 'candidate' },
  calendar: { mode: 'candidate' },
  group_chat: { mode: 'explicit_only' },
  web: { mode: 'ignore' },
};

export function labelTrust(source: string, actor: string | null, ownerUser: string): Trust {
  if (source === 'system' || source === 'timer') return 'trusted';
  if (source === 'chat' && actor === ownerUser) return 'trusted';
  return 'untrusted';
}

export function quarantineText(event: EventRecord): {
  source: string;
  kind: string;
  trust: Trust;
  summary: string;
  truncated: boolean;
} {
  const raw =
    typeof event.payload.text === 'string'
      ? event.payload.text
      : typeof event.payload.summary === 'string'
        ? event.payload.summary
        : typeof event.payload.body === 'string'
          ? event.payload.body
          : JSON.stringify(event.payload);
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const summary = clean.slice(0, 500);
  return {
    source: event.source,
    kind: event.kind,
    trust: event.trust,
    summary,
    truncated: clean.length > summary.length,
  };
}

/** Deterministic fallback triage. No model, no network, fail closed. */
export class RuleTriageModel implements TriageModel {
  public readonly name = 'rule-triage/v1';

  public async triage(input: {
    event: EventRecord;
    active: Commitment[];
    sourcePolicy: string;
  }): Promise<{
    output: TriageOutput;
    alternatives: Array<{ action: TriageOutput['action']; confidence: number }>;
  }> {
    const { event } = input;
    const text = quarantineText(event).summary;
    const explicit = event.payload.addressed === true || event.kind === 'mention' || event.kind === 'direct_message';

    if (event.trust === 'untrusted' && !explicit) {
      return {
        output: {
          action: 'ignore',
          confidence: 0.9,
          reason: 'untrusted source without an explicit address',
        },
        alternatives: [
          { action: 'ask', confidence: 0.08 },
          { action: 'answer', confidence: 0.02 },
        ],
      };
    }

    const mentioned = input.active.find((commitment) => text.includes(commitment.title) || text.includes(commitment.id));
    if (mentioned && /update|comment|review|merged|failed|green|ready|done/i.test(text)) {
      return {
        output: {
          action: 'advance',
          commitmentId: mentioned.id,
          confidence: 0.82,
          reason: `event references active commitment “${mentioned.title}”`,
        },
        alternatives: [
          { action: 'answer', confidence: 0.12 },
          { action: 'ignore', confidence: 0.06 },
        ],
      };
    }

    if (/\b(remind|track|watch|follow up|keep an eye|when .+ (happens|merges|ships|is green)|every (day|week|month))\b/i.test(text)) {
      return {
        output: {
          action: 'promote',
          confidence: 0.86,
          reason: 'the message asks for work that outlives this turn',
        },
        alternatives: [
          { action: 'ask', confidence: 0.1 },
          { action: 'ignore', confidence: 0.04 },
        ],
      };
    }

    if (/\?\s*$/.test(text) || /^(what|how|why|when|where|who|can you explain)\b/i.test(text)) {
      return {
        output: {
          action: 'answer',
          confidence: 0.72,
          reason: 'question that the conversation lane can answer',
        },
        alternatives: [
          { action: 'ask', confidence: 0.2 },
          { action: 'ignore', confidence: 0.08 },
        ],
      };
    }

    return {
      output: {
        action: event.trust === 'trusted' ? 'ask' : 'ignore',
        confidence: 0.55,
        reason: 'no clear action; trusted events ask, untrusted events are ignored',
      },
      alternatives: [
        { action: 'ignore', confidence: 0.35 },
        { action: 'promote', confidence: 0.1 },
      ],
    };
  }
}

export interface PromotionDecision {
  promote: boolean;
  confidence: number;
  reasons: string[];
  showChip: boolean;
  readOnly: boolean;
}

/**
 * Section 6.2: explicit requests, long-running work, effects above sandbox and
 * cross-session work are promoted. Low confidence produces an inline chip, not
 * an interrupting card.
 */
export function evaluatePromotion(
  message: string,
  options: {
    expectedDurationSec?: number;
    maxEffectClass?: 'read' | 'sandbox' | 'compensable' | 'irreversible';
    spansSessions?: boolean;
  } = {},
): PromotionDecision {
  const reasons: string[] = [];
  let confidence = 0;
  const explicit = /\b(remind|track|watch|follow up|keep an eye|when .+ (happens|merges|ships|is green)|every (day|week|month))\b/i.test(message);
  if (explicit) {
    reasons.push('explicit tracking language');
    confidence = Math.max(confidence, 0.92);
  }
  if ((options.expectedDurationSec ?? 0) > 60) {
    reasons.push('expected duration exceeds 60 seconds');
    confidence = Math.max(confidence, 0.8);
  }
  if (options.maxEffectClass && options.maxEffectClass !== 'read') {
    reasons.push(`needs ${options.maxEffectClass} effects`);
    confidence = Math.max(confidence, 0.9);
  }
  if (options.spansSessions) {
    reasons.push('work spans sessions');
    confidence = Math.max(confidence, 0.8);
  }
  if (reasons.length === 0 && /\b(now|today|this|please)\b/i.test(message) && message.trim().length > 40) {
    confidence = 0.45;
    reasons.push('substantial request without explicit tracking language');
  }
  return {
    promote: confidence >= 0.7,
    confidence,
    reasons,
    showChip: confidence > 0 && confidence < 0.7,
    readOnly: (options.maxEffectClass ?? 'read') === 'read',
  };
}

export interface IngestInput {
  source: string;
  actor?: string | null;
  kind: string;
  payload: Record<string, unknown>;
  dedupeKey?: string | null;
  addressed?: boolean;
  origin?: 'chat' | 'connector' | 'timer' | 'system';
}

export interface IngestResult {
  event: EventRecord;
  duplicate: boolean;
  action: 'ignored' | 'ignored_policy' | 'triaged' | 'woken' | 'promoted';
  triage?: TriageOutput;
  wokenIds: string[];
  createdCommitmentId?: string;
}

export interface IngestPipelineOptions {
  ledger: Ledger;
  triage?: TriageModel;
  policies?: Record<string, SourcePolicy>;
  ownerUser: string;
  /** Create a proposed commitment on a promote decision. */
  autoCreateProposed?: boolean;
}

export class IngestPipeline {
  private readonly ledger: Ledger;
  private readonly triage: TriageModel;
  private readonly policies: Record<string, SourcePolicy>;
  private readonly ownerUser: string;
  private readonly autoCreateProposed: boolean;

  constructor(options: IngestPipelineOptions) {
    this.ledger = options.ledger;
    this.triage = options.triage ?? new RuleTriageModel();
    this.policies = options.policies ?? DEFAULT_SOURCE_POLICIES;
    this.ownerUser = options.ownerUser;
    this.autoCreateProposed = options.autoCreateProposed ?? true;
  }

  public async ingest(input: IngestInput): Promise<IngestResult> {
    const trust = labelTrust(input.source, input.actor ?? null, this.ownerUser);
    const payload = input.addressed === true ? { ...input.payload, addressed: true } : input.payload;
    const { event, duplicate } = this.ledger.appendEvent({
      source: input.source,
      actor: input.actor ?? null,
      trust,
      kind: input.kind,
      payload,
      dedupeKey: input.dedupeKey,
    });

    const policy = this.policies[input.source] ?? { mode: 'candidate' as const };
    if (policy.mode === 'ignore' || duplicate) {
      return { event, duplicate, action: 'ignored_policy', wokenIds: [] };
    }
    if (policy.mode === 'explicit_only' && input.addressed !== true) {
      return { event, duplicate, action: 'ignored_policy', wokenIds: [] };
    }

    const woken = this.matchAndWake(event);
    if (woken.length > 0) {
      return { event, duplicate, action: 'woken', wokenIds: woken };
    }

    const active = this.ledger.listCommitments({
      state: ['proposed', 'active', 'waiting', 'verifying', 'awaiting_human'],
    });
    const triaged = await this.triage.triage({
      event,
      active,
      sourcePolicy: policy.mode,
    });
    const output = triaged.output;
    this.ledger.recordTriage({
      eventId: event.id,
      model: this.triage.name,
      input: {
        event: quarantineText(event),
        policy: policy.mode,
        active: active.slice(0, 20).map((commitment) => ({ id: commitment.id, title: commitment.title })),
      },
      output,
      alternatives: triaged.alternatives,
    });

    if (output.action === 'advance' && output.commitmentId) {
      const commitment = this.ledger.getCommitment(output.commitmentId);
      if (commitment && commitment.state === 'waiting') {
        this.ledger.setWake(commitment.id, { type: 'time', spec: { at: this.ledger.now() } });
        this.ledger.transition(commitment.id, 'active');
        return { event, duplicate, action: 'woken', triage: output, wokenIds: [commitment.id] };
      }
    }

    if (output.action === 'promote' && trust === 'trusted' && this.autoCreateProposed) {
      const text = quarantineText(event).summary;
      const commitment = this.ledger.createCommitment({
        ownerUser: this.ownerUser,
        title: text.slice(0, 80) || 'Untitled commitment',
        intent: text,
        predicate: humanPredicate(),
        envelope: {
          maxEffectClass: 'read',
          budgetUsd: 1,
          budgetTokens: 20_000,
          resources: [],
          tools: ['read_file'],
        },
        state: 'proposed',
        originEvent: event.id,
      });
      return {
        event,
        duplicate,
        action: 'promoted',
        triage: output,
        wokenIds: [],
        createdCommitmentId: commitment.id,
      };
    }

    return { event, duplicate, action: 'triaged', triage: output, wokenIds: [] };
  }

  private matchAndWake(event: EventRecord): string[] {
    const candidates = this.ledger.listCommitments({
      state: ['waiting', 'active', 'proposed'] as CommitmentState[],
    });
    const resource = typeof event.payload.resource === 'string' ? event.payload.resource : null;
    const woken: string[] = [];
    for (const commitment of candidates) {
      const wake = commitment.wake;
      const wakeKind = typeof wake?.spec.kind === 'string' ? wake.spec.kind : null;
      const wakeSource = typeof wake?.spec.source === 'string' ? wake.spec.source : null;
      const wakeResource = typeof wake?.spec.resource === 'string' ? wake.spec.resource : null;
      const eventMatches =
        wake?.type === 'event' &&
        (wakeKind === null || wakeKind === event.kind) &&
        (wakeSource === null || wakeSource === event.source);
      const resourceMatches = wakeResource !== null && wakeResource === resource;
      const envelopeMatches = resource !== null && commitment.envelope.resources.includes(resource);
      if (!eventMatches && !resourceMatches && !envelopeMatches) continue;
      if (commitment.state === 'waiting' || commitment.state === 'proposed') {
        this.ledger.setWake(commitment.id, { type: 'time', spec: { at: this.ledger.now() } });
        this.ledger.transition(commitment.id, 'active');
      }
      this.ledger.appendLog(commitment.id, 'note', {
        event: 'woken',
        by: event.id,
        source: event.source,
        kind: event.kind,
      });
      woken.push(commitment.id);
    }
    return woken;
  }
}

export function humanPredicate(spec: Record<string, unknown> = {}): Predicate {
  return { type: 'human', spec };
}
