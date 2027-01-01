/**
 * Live research state for the UI.
 *
 * The engine already emits real execution events and checkpoints the full run
 * to IndexedDB. This hook turns those two facts into a view: an event tells the
 * panel which run to follow, and the persisted checkpoint supplies the plan,
 * claims, sources and dossier. Nothing here advances research or invents state.
 */

import { useEffect, useState } from 'react';

import { subscribeResearchEvents, type LiveResearchEvent } from './event-bus';
import { browserResearchRunStore } from './repo';
import type { ResearchEvent, ResearchRunState, ResearchStage } from './types';
import { canTransitionResearchStage } from './types';

const REFRESH_DEBOUNCE_MS = 140;

export function useLiveResearch(conversationId: string | undefined): ResearchRunState | undefined {
  const [run, setRun] = useState<ResearchRunState | undefined>(undefined);

  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const refresh = async (runId: string): Promise<void> => {
      try {
        const state = await browserResearchRunStore.load(runId);
        if (!cancelled && state) setRun(state);
      } catch {
        // The panel can fall back to the tool result; a read failure is not an
        // investigation failure and must not break the conversation view.
      }
    };

    const unsubscribe = subscribeResearchEvents((event) => {
      if (event.conversationId !== conversationId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void refresh(event.runId);
      }, REFRESH_DEBOUNCE_MS);
    });

    return () => {
      cancelled = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [conversationId]);

  return run;
}

export interface ResearchLiveNotice {
  runId: string;
  stage?: ResearchStage;
  message: string;
  events: ResearchEvent[];
}

/**
 * Transport-level view for runs whose authoritative state lives on another
 * surface (the durable server). It shows only events the server actually
 * emitted; it never estimates progress from elapsed time.
 */
export function useResearchNotice(conversationId: string | undefined): ResearchLiveNotice | undefined {
  const [notice, setNotice] = useState<ResearchLiveNotice | undefined>(undefined);

  useEffect(() => {
    if (!conversationId) return;
    return subscribeResearchEvents((event: LiveResearchEvent) => {
      if (event.conversationId !== conversationId) return;
      setNotice((previous) => {
        const events = [...(previous?.runId === event.runId ? previous.events : []), event].slice(-40);
        const currentStage = previous?.runId === event.runId ? previous.stage : undefined;
        const nextStage =
          event.stage && canTransitionResearchStage(currentStage, event.stage)
            ? event.stage
            : currentStage;
        return {
          runId: event.runId,
          ...(nextStage ? { stage: nextStage } : {}),
          message: event.message,
          events,
        };
      });
    });
  }, [conversationId]);

  return notice;
}
