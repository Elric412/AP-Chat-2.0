/**
 * Research event bus.
 *
 * The engine emits real execution events; this module forwards them to any
 * mounted UI without coupling the engine to React. Events are untrusted data
 * for display only — they never drive authorisation or work.
 */

import type { ResearchEvent } from './types';

export interface LiveResearchEvent extends ResearchEvent {
  conversationId?: string;
}

type Listener = (event: LiveResearchEvent) => void;

const listeners = new Set<Listener>();

export function publishResearchEvent(event: ResearchEvent, conversationId?: string): void {
  const payload: LiveResearchEvent = conversationId ? { ...event, conversationId } : event;
  for (const listener of [...listeners]) {
    try {
      listener(payload);
    } catch {
      // A UI subscriber must never break a running investigation.
    }
  }
}

export function subscribeResearchEvents(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
