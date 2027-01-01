import type { AdaptiveDecision } from '../profiles/adaptive/types';
import type { SessionEvent, SessionEventInput } from '../session/types';

export interface LiveSessionUpdate {
  readonly sessionId: string;
  readonly events: readonly SessionEvent[];
  readonly adaptiveDecision: AdaptiveDecision | null;
}

type Listener = (update: LiveSessionUpdate) => void;

const MAX_LIVE_EVENTS_PER_SESSION = 600;

class LiveInspectorBus {
  private readonly eventsBySession = new Map<string, SessionEvent[]>();
  private readonly adaptiveBySession = new Map<string, AdaptiveDecision>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private localSeq = 1;

  publishInputs(
    sessionId: string,
    inputs: readonly SessionEventInput[],
    meta?: { runId?: string; turnId?: string },
  ): void {
    if (!sessionId || inputs.length === 0) return;
    const now = Date.now();
    const list = this.eventsBySession.get(sessionId) ?? [];
    const stamped: SessionEvent[] = [];

    for (const input of inputs) {
      const seq = this.localSeq++;
      const evt = {
        ...input,
        id: `live:${sessionId}:${seq}`,
        sessionId,
        seq,
        at: now,
        ...(meta?.runId ? { runId: meta.runId } : {}),
        ...(meta?.turnId ? { turnId: meta.turnId } : {}),
      } as SessionEvent;
      stamped.push(evt);
      if (evt.type === 'profile/adaptive_decision') {
        this.adaptiveBySession.set(sessionId, evt.decision);
      }
    }

    const next = [...list, ...stamped];
    if (next.length > MAX_LIVE_EVENTS_PER_SESSION) {
      next.splice(0, next.length - MAX_LIVE_EVENTS_PER_SESSION);
    }
    this.eventsBySession.set(sessionId, next);
    this.notify(sessionId);
  }

  setAdaptiveDecision(sessionId: string, decision: AdaptiveDecision): void {
    if (!sessionId) return;
    this.adaptiveBySession.set(sessionId, decision);
    this.notify(sessionId);
  }

  getLiveEvents(sessionId: string | null | undefined): readonly SessionEvent[] {
    if (!sessionId) return [];
    return this.eventsBySession.get(sessionId) ?? [];
  }

  getLatestAdaptiveDecision(sessionId: string | null | undefined): AdaptiveDecision | null {
    if (!sessionId) return null;
    return this.adaptiveBySession.get(sessionId) ?? null;
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(sessionId);
    };
  }

  clearSession(sessionId: string): void {
    this.eventsBySession.delete(sessionId);
    this.adaptiveBySession.delete(sessionId);
    this.notify(sessionId);
  }

  private notify(sessionId: string): void {
    const set = this.listeners.get(sessionId);
    if (!set || set.size === 0) return;
    const payload: LiveSessionUpdate = {
      sessionId,
      events: this.eventsBySession.get(sessionId) ?? [],
      adaptiveDecision: this.adaptiveBySession.get(sessionId) ?? null,
    };
    for (const listener of set) {
      try {
        listener(payload);
      } catch {
        // Isolate subscriber errors so telemetry never interrupts execution.
      }
    }
  }
}

export const liveInspectorBus = new LiveInspectorBus();
