/**
 * Live chat wiring: observe turns, then extract on a debounce.
 *
 * The chat hot path only appends evidence. Model work happens after the answer
 * has been delivered, over a bounded window, so extraction can never delay or
 * fail a reply. Every decision still goes through `Palimpsest.extract`, which
 * keeps the journal and validators as the single source of truth.
 *
 * This module is browser- and provider-agnostic: the browser adapter injects
 * the LLM client, and tests inject a fake.
 */

import type { Palimpsest } from './engine';
import type { ExtractionResult, VerifierVerdict } from './extract';
import { PROMPTS, proposeClaims, verifyProposals, type LlmClient, type WindowEvent } from './llm';
import type { ExtractionWindow } from './observe';
import { estimateTokens } from './text';
import type { LedgerEvent } from './types';

/** Set to `1` in localStorage to turn live extraction on. */
export const PALIMPSEST_LIVE_FLAG = 'freebuff:palimpsest-live';

export function isPalimpsestLiveEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PALIMPSEST_LIVE_FLAG) === '1';
  } catch {
    return false;
  }
}

export interface LiveModel {
  providerId: string;
  modelId: string;
}

export interface LiveLlm {
  client: LlmClient;
  modelId: string;
}

export interface LiveTurn {
  sessionId: string;
  /** Stable per turn (the assistant message id) so retries cannot duplicate. */
  turnId: string;
  userText: string;
  assistantText?: string;
  userOccurredAt: string;
  assistantOccurredAt?: string;
  model: LiveModel;
}

export type LiveTurnReport =
  | { status: 'disabled' }
  | { status: 'observed'; scheduled: boolean; window?: ExtractionWindow }
  | { status: 'error'; error: string };

export type LiveExtractionReport =
  | {
      status: 'extracted';
      extraction: ExtractionResult;
      inputTokens: number;
      trimmedEvents: number;
    }
  | { status: 'empty' | 'backoff' | 'skipped'; reason?: string; retryAt?: number }
  | { status: 'error'; error: string; retryAt: number };

export interface LiveMemoryOptions {
  userId: string;
  scopeId: string;
  /** Injectable flag; defaults to the localStorage feature flag. */
  enabled?: () => boolean;
  /** Quiet period after the newest turn before any model call. */
  debounceMs?: number;
  /** Maximum evidence tokens sent to the proposer in one extraction. */
  maxWindowTokens?: number;
  /** Do not retry a failed extraction immediately; it may be an outage. */
  failureBackoffMs?: number;
  clock?: () => number;
}

interface PendingWindow {
  window: ExtractionWindow;
  model: LiveModel;
}

const DEFAULTS = {
  debounceMs: 1_500,
  maxWindowTokens: 4_000,
  failureBackoffMs: 5 * 60_000,
} as const;

export class PalimpsestLiveMemory {
  private readonly pending = new Map<string, PendingWindow>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<LiveExtractionReport>>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly enabled: () => boolean;
  private readonly debounceMs: number;
  private readonly maxWindowTokens: number;
  private readonly failureBackoffMs: number;
  private readonly clock: () => number;

  constructor(
    private readonly engine: Palimpsest,
    private readonly createClient: (model: LiveModel) => Promise<LiveLlm | null>,
    private readonly options: LiveMemoryOptions,
  ) {
    this.enabled = options.enabled ?? isPalimpsestLiveEnabled;
    this.debounceMs = options.debounceMs ?? DEFAULTS.debounceMs;
    this.maxWindowTokens = options.maxWindowTokens ?? DEFAULTS.maxWindowTokens;
    this.failureBackoffMs = options.failureBackoffMs ?? DEFAULTS.failureBackoffMs;
    this.clock = options.clock ?? Date.now;
  }

  /**
   * Append one completed chat turn. Never throws: a memory failure must not
   * surface as a chat failure.
   */
  async recordTurn(turn: LiveTurn): Promise<LiveTurnReport> {
    if (!this.enabled()) return { status: 'disabled' };
    if (!turn.userText.trim() && !turn.assistantText?.trim()) {
      return { status: 'observed', scheduled: false };
    }

    try {
      const observed = await this.engine.observe([
        {
          idempotencyKey: `palimpsest:${turn.sessionId}:${turn.turnId}:user`,
          userId: this.options.userId,
          scopeId: this.options.scopeId,
          sessionId: turn.sessionId,
          kind: 'message',
          principal: { kind: 'user' },
          occurredAt: turn.userOccurredAt,
          content: { text: turn.userText },
        },
        ...(turn.assistantText?.trim()
          ? [
              {
                idempotencyKey: `palimpsest:${turn.sessionId}:${turn.turnId}:assistant`,
                userId: this.options.userId,
                scopeId: this.options.scopeId,
                sessionId: turn.sessionId,
                kind: 'message' as const,
                principal: { kind: 'assistant' as const },
                occurredAt: turn.assistantOccurredAt ?? new Date(this.clock()).toISOString(),
                content: { text: turn.assistantText },
              },
            ]
          : []),
      ]);

      if (!observed.extraction) return { status: 'observed', scheduled: false };

      // A newer window supersedes an older pending one: extraction is a fold
      // over the ledger, so there is no reason to process the same span twice.
      this.pending.set(turn.sessionId, { window: observed.extraction, model: turn.model });
      this.schedule(turn.sessionId);
      return { status: 'observed', scheduled: true, window: observed.extraction };
    } catch (error) {
      return { status: 'error', error: messageOf(error) };
    }
  }

  /** Run a pending extraction now, cancelling its debounce timer. */
  async flush(sessionId: string): Promise<LiveExtractionReport> {
    const active = this.running.get(sessionId);
    if (active) {
      await active;
      return this.flush(sessionId);
    }

    const pending = this.pending.get(sessionId);
    if (!pending) return { status: 'empty' };

    const blockedUntil = this.blockedUntil.get(sessionId) ?? 0;
    if (this.clock() < blockedUntil) {
      return { status: 'backoff', retryAt: blockedUntil };
    }

    this.clearTimer(sessionId);
    this.pending.delete(sessionId);

    const task = this.runExtraction(pending).finally(() => {
      this.running.delete(sessionId);
    });
    this.running.set(sessionId, task);
    return task;
  }

  dispose(): void {
    for (const sessionId of this.timers.keys()) this.clearTimer(sessionId);
    this.pending.clear();
    this.blockedUntil.clear();
  }

  private schedule(sessionId: string): void {
    this.clearTimer(sessionId);
    const handle = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.flush(sessionId);
    }, this.debounceMs);
    (handle as { unref?: () => void }).unref?.();
    this.timers.set(sessionId, handle);
  }

  private clearTimer(sessionId: string): void {
    const handle = this.timers.get(sessionId);
    if (handle === undefined) return;
    clearTimeout(handle);
    this.timers.delete(sessionId);
  }

  private async runExtraction(pending: PendingWindow): Promise<LiveExtractionReport> {
    const { window } = pending;
    try {
      const events = await this.engine.readWindow(
        window.userId,
        window.sessionId,
        window.fromSeq,
        window.toSeq,
      );
      if (events.length === 0) return { status: 'skipped', reason: 'Extraction window is empty' };

      const selected = selectWindow(events, this.maxWindowTokens);
      const llm = await this.createClient(pending.model);
      if (!llm) return { status: 'skipped', reason: 'No provider key available for extraction' };

      const promptEvents = selected.events.map(toWindowEvent);
      const proposed = await proposeClaims(llm.client, promptEvents, PROMPTS);

      // An empty proposal array is still a decision worth recording: it
      // advances `extractedThrough` without inventing claims, so the same
      // window does not wake the model on every following turn.
      let verdicts: VerifierVerdict[] | undefined;
      let verifierPromptId: string | undefined;
      if (proposed.proposals.length > 0) {
        const verified = await verifyProposals(llm.client, promptEvents, proposed.proposals, PROMPTS);
        verdicts = verified.verdicts;
        verifierPromptId = verified.promptId;
      }

      const extraction = await this.engine.extract({
        userId: window.userId,
        scopeId: window.scopeId,
        sessionId: window.sessionId,
        fromSeq: window.fromSeq,
        toSeq: window.toSeq,
        proposals: proposed.proposals,
        ...(verdicts ? { verdicts } : {}),
        promptIds: {
          proposer: proposed.promptId,
          ...(verifierPromptId ? { verifier: verifierPromptId } : {}),
        },
        modelIds: { proposer: llm.modelId, verifier: llm.modelId },
      });

      return {
        status: 'extracted',
        extraction,
        inputTokens: selected.tokens,
        trimmedEvents: selected.trimmed,
      };
    } catch (error) {
      // Keep the window so a later flush can retry, but do not hammer a
      // failing provider every turn.
      if (!this.pending.has(window.sessionId)) {
        this.pending.set(window.sessionId, pending);
      }
      const retryAt = this.clock() + this.failureBackoffMs;
      this.blockedUntil.set(window.sessionId, retryAt);
      return { status: 'error', error: messageOf(error), retryAt };
    }
  }
}

/**
 * Keep the newest evidence that fits the budget. The ledger still retains
 * everything; this only bounds the one model call.
 */
export function selectWindow(
  events: readonly LedgerEvent[],
  maxTokens: number,
): { events: LedgerEvent[]; tokens: number; trimmed: number } {
  const chosen = new Set<LedgerEvent>();
  let tokens = 0;

  // User evidence is the point of extraction, so it gets the budget first.
  // Assistant text is context and is included only with the tokens left over.
  for (const userOnly of [true, false]) {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      if (!event || (event.principal.kind === 'user') !== userOnly) continue;
      const cost = estimateTokens(event.contentText ?? '');
      if (chosen.size > 0 && tokens + cost > maxTokens) continue;
      chosen.add(event);
      tokens += cost;
    }
  }

  // A window with no user and no assistant text still needs its newest event,
  // otherwise a tiny budget would silently skip the turn forever.
  const newest = events[events.length - 1];
  if (newest && chosen.size === 0) {
    chosen.add(newest);
    tokens = estimateTokens(newest.contentText ?? '');
  }

  return {
    events: events.filter((event) => chosen.has(event)),
    tokens,
    trimmed: events.length - chosen.size,
  };
}

function toWindowEvent(event: LedgerEvent): WindowEvent {
  return {
    id: event.id,
    seq: event.seq,
    occurredAt: event.occurredAt,
    principal: event.principal,
    contentText: event.contentText,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
