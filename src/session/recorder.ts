/**
 * Session recorder — bridges the live agent event stream into the log.
 *
 * Deltas are stored as deltas. The message tree keeps re-serialising a growing
 * `fullText`; the log must not copy that pattern, so each chunk is appended
 * once and the transcript is reconstructed by folding (audit finding H-03).
 *
 * Writes are batched and flushed on turn boundaries, so a fast stream does not
 * produce one IndexedDB transaction per token.
 */

import type { AgentEvent } from '../agent/types';
import { toolResultText } from '../agent/types';
import { liveInspectorBus } from '../inspector/live';
import { appendSessionEvents } from './log';
import type { SessionEventInput, SessionTurnStatus } from './types';

export type SessionAppend = (
  sessionId: string,
  inputs: readonly SessionEventInput[],
) => Promise<unknown>;

export interface SessionRecorderOptions {
  readonly append?: SessionAppend;
  readonly runId?: string;
  readonly turnId?: string;
}

const SECRET_ARG_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b(?:api[_-]?key|authorization|secret|token)\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}["']?/gi,
];
const SENSITIVE_KEY_NAME = /(?:api[_-]?key|secret|token|password|credential|authorization)/i;

function sanitizeToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (SENSITIVE_KEY_NAME.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    if (typeof value === 'string') {
      let redacted = value.slice(0, 240);
      for (const pattern of SECRET_ARG_PATTERNS) {
        redacted = redacted.replace(pattern, '[redacted]');
      }
      out[key] = redacted;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      out[key] = value;
    }
  }
  return out;
}

export class SessionRecorder {
  private buffer: SessionEventInput[] = [];
  private turnIndex = 0;
  private finished = false;
  /** True when the buffer was flushed immediately after a turn ended. */
  private lastWasTurnEnd = false;
  private readonly callNames = new Map<string, string>();
  private pending: Promise<void> = Promise.resolve();
  private readonly append: SessionAppend;
  private readonly runId?: string;
  private readonly turnId?: string;

  constructor(
    private readonly sessionId: string,
    appendOrOptions: SessionAppend | SessionRecorderOptions = appendSessionEvents,
    runContext?: { runId?: string; turnId?: string },
  ) {
    if (typeof appendOrOptions === 'function') {
      this.append = appendOrOptions;
      this.runId = runContext?.runId;
      this.turnId = runContext?.turnId;
    } else {
      this.append = appendOrOptions.append ?? appendSessionEvents;
      this.runId = appendOrOptions.runId ?? runContext?.runId;
      this.turnId = appendOrOptions.turnId ?? runContext?.turnId;
    }
  }

  private pushEvent(input: SessionEventInput, notifyLive = false): void {
    const stamped: SessionEventInput = {
      ...input,
      ...(this.runId && !input.runId ? { runId: this.runId } : {}),
      ...(this.turnId && !input.turnId ? { turnId: this.turnId } : {}),
    };
    this.buffer.push(stamped);
    if (notifyLive) {
      liveInspectorBus.publishInputs(this.sessionId, [stamped], {
        ...(stamped.runId ? { runId: stamped.runId } : {}),
        ...(stamped.turnId ? { turnId: stamped.turnId } : {}),
      });
    }
  }

  start(userText: string): void {
    this.lastWasTurnEnd = false;
    this.pushEvent({ type: 'turn/start', turnIndex: 0 }, true);
    this.pushEvent({ type: 'user/message', text: userText });
  }

  /**
   * Record a P1 metadata event. These carry run facts (profile, route,
   * accounting, usage), never raw prompts or provider payloads, and travel in
   * the same buffer as the transcript so ordering is preserved.
   */
  record(input: SessionEventInput): void {
    this.lastWasTurnEnd = false;
    this.pushEvent(input, true);
  }

  handle(event: AgentEvent): void {
    switch (event.type) {
      case 'text_delta':
        if (event.text) {
          this.lastWasTurnEnd = false;
          this.pushEvent({ type: 'assistant/delta', text: event.text });
        }
        break;
      case 'tool_call':
        this.lastWasTurnEnd = false;
        this.callNames.set(event.call.id, event.call.toolName);
        this.pushEvent(
          {
            type: 'tool/call',
            callId: event.call.id,
            toolName: event.call.toolName,
            args: sanitizeToolArgs(event.call.arguments ?? {}),
          },
          true,
        );
        break;
      case 'tool_result':
        this.lastWasTurnEnd = false;
        this.pushEvent(
          {
            type: 'tool/result',
            callId: event.callId,
            toolName: this.callNames.get(event.callId) ?? '',
            output: toolResultText(event.result),
            isError: event.result.isError,
          },
          true,
        );
        break;
      case 'turn_end':
        this.turnIndex = event.turnIndex;
        this.lastWasTurnEnd = true;
        this.pushEvent({ type: 'turn/end', turnIndex: event.turnIndex, status: 'complete' }, true);
        void this.flush();
        break;
      default:
        break;
    }
  }

  /** Close the turn if the run stopped without one (abort or thrown error). */
  finish(status: SessionTurnStatus): void {
    if (this.finished) return;
    this.finished = true;
    // The buffer may already have been flushed, so the flag — not the tail of
    // the buffer — is what tells us the turn is closed.
    if (this.lastWasTurnEnd) return;
    this.pushEvent({ type: 'turn/end', turnIndex: this.turnIndex, status }, true);
  }

  /** Persist everything buffered. Never throws: logging must not break chat. */
  flush(): Promise<void> {
    if (this.buffer.length === 0) return this.pending;
    const batch = this.buffer.splice(0);
    this.pending = this.pending
      .then(() => this.append(this.sessionId, batch))
      .then(() => undefined)
      .catch((error) => {
        console.warn('[session] failed to append events', error);
      });
    return this.pending;
  }
}
