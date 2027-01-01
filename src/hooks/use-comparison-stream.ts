/**
 * useComparisonStream — Drives server-owned parallel inference across 2–4 models
 *
 * Parallel inference is executed server-side under a unified durable comparison run.
 * The browser client streams pane updates via SSE and remains fully resilient to refresh.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { useAppStore } from '../store';
import { apiClient } from '../lib/api-client';
import { loadDesignSystemSettings } from '../design-systems/settings-repo';
import { getProjectDesignSelection, getTaskDesignExclusions } from '../design-systems/session-repo';
import { MODEL_REGISTRY } from '../constants/model-registry';
import type { ComparisonSession } from '../store/comparison-slice';
import { getDecryptedKey } from '../vault/vault-manager';
import { soundManager } from '../lib/sound';
import { resolveEffectiveInferenceParams } from '../lib/thinking-pref';

interface UseComparisonStreamReturn {
  startParallelStreams: (conversationId: string, text: string) => Promise<void>;
  abortAll: () => void;
  isAnyStreaming: boolean;
}

export function useComparisonStream(): UseComparisonStreamReturn {
  const activeRunIdRef = useRef<string | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const isStreamingRef = useRef(false);
  const [isAnyStreaming, setIsAnyStreaming] = useState(false);

  useEffect(() => {
    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  }, []);

  const abortAll = useCallback(() => {
    if (activeRunIdRef.current) {
      apiClient.cancelRun(activeRunIdRef.current).catch(console.error);
    }
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
    isStreamingRef.current = false;
    setIsAnyStreaming(false);
    activeRunIdRef.current = null;

    const store = useAppStore.getState();
    const active = store.activeComparison;
    if (active) {
      for (const pane of active.panes) {
        if (pane.status === 'streaming' || pane.status === 'idle') {
          store.updatePane(active.id, pane.id, {
            status: 'aborted',
            error: 'Comparison cancelled',
          });
        }
      }
    }
  }, []);

  const startParallelStreams = useCallback(async (
    conversationId: string,
    text: string,
  ): Promise<void> => {
    const store = useAppStore.getState();
    const session = store.startComparison(conversationId, text);
    const modelIds = session.panes.map((p) => p.modelId);

    if (modelIds.length === 0) return;

    soundManager.play('message.send', { dedupeKey: `send:${session.id}`, dedupeWindowMs: 2000 });

    return new Promise<void>((resolve) => {
      let resolved = false;
      let terminalCuePlayed = false;
      const finishExecution = () => {
        if (resolved) return;
        resolved = true;
        isStreamingRef.current = false;
        setIsAnyStreaming(false);
        activeRunIdRef.current = null;
        if (unsubscribeRef.current) {
          unsubscribeRef.current();
          unsubscribeRef.current = null;
        }
        resolve();
      };

      isStreamingRef.current = true;
      setIsAnyStreaming(true);

      const run = async () => {
        try {
          const credentials: Record<string, string> = {};
          for (const modelId of modelIds) {
            const m = MODEL_REGISTRY.find((entry) => entry.id === modelId);
            if (m) {
              const key = await getDecryptedKey(m.providerId);
              if (key) credentials[m.providerId] = key;
            }
          }

          const { runId } = await apiClient.createRun({
            conversationId,
            type: 'comparison',
            config: {
              modelId: modelIds[0],
              providerId: 'google',
              // Sparse overrides only; the comparison executor resolves each
              // pane against that pane's own model.
              parameters: resolveEffectiveInferenceParams(useAppStore.getState().inferenceParams),
              design: loadDesignSystemSettings(),
              designProject: (() => { const sel = getProjectDesignSelection(conversationId); return sel ? { id: sel.id, contentHash: sel.contentHash } : null; })(),
              designExcludeIds: getTaskDesignExclusions(conversationId),
              comparisonModelIds: modelIds,
              credentials,
            },
            input: {
              text,
              parentId: null,
              rootNodeId: 'root',
            },
          });

          activeRunIdRef.current = runId;
          for (const pane of session.panes) {
            store.setPaneStatus(session.id, pane.id, 'streaming');
          }

          const unsubscribe = apiClient.subscribeRun(runId, {
            onEvent: (event) => {
              if (event.type === 'comparison_pane_delta') {
                const modelId = event.payload.modelId as string;
                const textDelta = event.payload.textDelta as string | undefined;
                const thinkingDelta = event.payload.thinkingDelta as string | undefined;
                const matchingPane = session.panes.find((p) => p.modelId === modelId);
                if (matchingPane) {
                  // The server sends chunks, not snapshots: append to whatever
                  // this pane already holds (a reconnect replays only gaps).
                  const pane = useAppStore.getState().activeComparison?.panes
                    .find((p) => p.id === matchingPane.id);
                  const update: Partial<{ status: 'streaming'; text: string; thinkingContent: string }> = {};
                  if (pane?.status === 'idle') update.status = 'streaming';
                  if (textDelta) update.text = (pane?.text ?? '') + textDelta;
                  if (thinkingDelta) update.thinkingContent = (pane?.thinkingContent ?? '') + thinkingDelta;
                  if (Object.keys(update).length > 0) {
                    store.updatePane(session.id, matchingPane.id, update);
                  }
                }
              } else if (event.type === 'comparison_pane_complete') {
                const modelId = event.payload.modelId as string;
                const paneData = event.payload.pane as { status?: string; latency?: number; error?: string };
                const matchingPane = session.panes.find((p) => p.modelId === modelId);
                if (matchingPane && paneData) {
                  store.updatePane(session.id, matchingPane.id, {
                    status: (paneData.status as never) || 'complete',
                    latencyMs: paneData.latency || 0,
                    error: paneData.error,
                  });
                }
              } else if (event.type === 'run_completed' || event.type === 'run_failed' || event.type === 'run_cancelled') {
                if (event.type === 'run_cancelled') {
                  terminalCuePlayed = true;
                  const active = useAppStore.getState().activeComparison;
                  for (const pane of active?.panes ?? []) {
                    if (pane.status === 'streaming' || pane.status === 'idle') {
                      store.updatePane(session.id, pane.id, { status: 'aborted', error: 'Comparison cancelled' });
                    }
                  }
                } else if (!terminalCuePlayed) {
                  terminalCuePlayed = true;
                  soundManager.play(
                    event.type === 'run_failed' ? 'action.error' : 'response.complete',
                    { dedupeKey: `cmp-term:${session.id}`, dedupeWindowMs: 60000, allowWhenHidden: true },
                  );
                }
                finishExecution();
              }
            },
            onComplete: () => {
              if (!terminalCuePlayed) {
                terminalCuePlayed = true;
                soundManager.play('response.complete', {
                  dedupeKey: `cmp-term:${session.id}`,
                  dedupeWindowMs: 60000,
                  allowWhenHidden: true,
                });
              }
              finishExecution();
            },
            onError: (err) => {
              if (resolved) return;
              // Retries are exhausted: mark the panes failed instead of leaving
              // them streaming forever or pretending the run completed.
              console.warn('[useComparisonStream] SSE connection lost:', err);
              if (!terminalCuePlayed) {
                terminalCuePlayed = true;
                soundManager.play('action.error', {
                  dedupeKey: `cmp-term:${session.id}`,
                  dedupeWindowMs: 60000,
                  allowWhenHidden: true,
                });
              }
              const reason = err instanceof Error && err.message
                ? err.message
                : 'Lost connection to the run stream';
              const active = useAppStore.getState().activeComparison;
              for (const pane of active?.panes ?? []) {
                if (pane.status === 'streaming' || pane.status === 'idle') {
                  store.updatePane(session.id, pane.id, { status: 'error', error: reason });
                }
              }
              finishExecution();
            },
          });

          unsubscribeRef.current = unsubscribe;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!terminalCuePlayed) {
            terminalCuePlayed = true;
            soundManager.play('action.error', {
              dedupeKey: `cmp-term:${session.id}`,
              dedupeWindowMs: 60000,
              allowWhenHidden: true,
            });
          }
          for (const pane of session.panes) {
            store.updatePane(session.id, pane.id, { status: 'error', error: msg });
          }
          finishExecution();
        }
      };

      void run();
    });
  }, []);

  return {
    startParallelStreams,
    abortAll,
    isAnyStreaming,
  };
}
