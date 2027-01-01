/**
 * Swarm UI slice — wires the server-owned durable Swarm execution to the store
 * and surfaces real-time events (graph, node statuses, messages, final answer) for the panel.
 *
 * Runs and sub-agent loops are owned and executed by the backend RunManager & Worker pool.
 * A browser refresh or disconnect re-attaches to the active server run seamlessly!
 */
import type { StateCreator } from 'zustand';
import type { SerializedGraph, TaskStatus } from '../types/swarm/task-graph';
import type { AgentStatus } from '../types/swarm/agent';
import { cloneCostRollup, type SwarmRun, type RunStatus, type CostRollup } from '../types/swarm/run';
import type { AgentId, TaskId, RunId } from '../types/swarm/ids';
import type { ProviderId } from '../types/models';
import type { AgentMessage } from '../types/swarm/messages';
import type { BlackboardEntry } from '../types/swarm/blackboard';
import type { MessageNode } from '../types/messages';
import { MODEL_REGISTRY, findModel } from '../constants/model-registry';
import { PROVIDER_META } from '../constants/provider-meta';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { resolveEffectiveInferenceParams } from '../lib/thinking-pref';
import { uuidv7 } from '../lib/uuid';
import { extractAttachmentText } from '../engine/attachment-context';
import { getIntelligenceSettings } from '../intelligence/settings';
import { resolveDesignSystemsForTaskLazy } from '../design-systems/lazy-resolve';
import type { ResolvedDesignContext } from '../design-systems/browser-repository';
import { markDesignSelectionVerification, rememberDesignSelection } from '../design-systems/session-repo';
import { constraintSummary } from '../design-systems/constraints';
import { createDesignOutcomeRecord, recordDesignOutcome } from '../design-systems/outcomes';
import { verifyDesignArtifactsWithRender } from '../design-systems/render';
import type { ProcessedAttachment } from '../engine/attachment-processor';
import { putMessage, putMessages } from '../db/messages-repo';
import {
  putRun,
  putGraph,
  putBlackboardEntry,
  putAgentMessage,
  listRuns,
  getGraph,
  listBlackboardEntries,
  listAgentMessages,
} from '../db/swarm-repo';
import { apiClient } from '../lib/api-client';
import { getServerCapabilities, isServerApiAvailable } from '../adapters/provider-fetch';
import { getDecryptedKey } from '../vault/vault-manager';
import {
  makeExecutionEvent,
  mergeExecutionEvent,
  taskFinishedEvent,
  taskProgressEvent,
  taskStartedEvent,
  verificationEvent,
} from '../lib/execution-events';
import { compileTurnCapabilities, readInteractionMode, writeInteractionMode, type InteractionMode } from '../lib/interaction-modes';
import { toolProtocolFor } from '../agent/tool-protocol';
import { canTransitionSwarmRun, TERMINAL_SWARM_RUN_STATUSES } from '../swarm/run-state-machine';
import { shouldSwarm } from '../swarm/routing';
import { transitionMessageNode } from '../lib/message-lifecycle';
import { createTraceContext } from '../diagnostics/ids';

let cachedDiagModule: Promise<typeof import('../diagnostics/browser-runtime')> | null = null;
function loadBrowserDiagnosticCollector() {
  if (!cachedDiagModule) {
    cachedDiagModule = import('../diagnostics/browser-runtime');
  }
  return cachedDiagModule.then((m) => m.getBrowserDiagnosticCollector());
}
import { resolveMemoryEnabled } from '../memory/policy';
import { soundManager } from '../lib/sound';
import {
  DEFAULT_SWARM_PREFERENCES,
  buildSwarmConfigOverrides,
  normalizeSwarmPreferences,
  readSwarmPreferences,
  writeSwarmPreferences,
  type SwarmPreferences,
} from '../swarm/preferences';
import type { SwarmRunsState } from '../types/swarm/agent-runs';
import type { ReviewVerdict } from '../types/swarm/verification';
import {
  applyCostToAgentRuns,
  createInitialAgentRunsState,
  hydrateAgentRunsFromEvents,
  hydrateAgentRunsFromLegacy,
  normalizeServerRunEvent,
  reduceAgentRunsEvent,
} from '../lib/agent-runs';

const ARCHIVED_RUNS_STORAGE_KEY = 'ap_swarm_agent_runs_v1';
const MAX_LOCAL_ARCHIVED_RUNS = 15;

export interface ArchivedSwarmTrace {
  agentRuns: SwarmRunsState;
  graph: SerializedGraph | null;
  verdicts: Record<string, ReviewVerdict>;
  blackboard: Record<string, BlackboardEntry>;
  messages: AgentMessage[];
}

function readStoredAgentRunsMap(): Record<string, SwarmRunsState> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(ARCHIVED_RUNS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, SwarmRunsState>;
  } catch {
    return {};
  }
}

function persistStoredAgentRun(state: SwarmRunsState): void {
  if (typeof window === 'undefined' || !window.localStorage || !state.runId) return;
  try {
    const map = readStoredAgentRunsMap();
    map[state.runId] = {
      ...state,
      seenEventIds: [],
    };
    const entries = Object.entries(map)
      .sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
      .slice(0, MAX_LOCAL_ARCHIVED_RUNS);
    window.localStorage.setItem(ARCHIVED_RUNS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage quota failures should not interrupt active runs.
  }
}

function applySwarmStatus(s: SwarmSliceState, next: RunStatus): void {
  if (canTransitionSwarmRun(s.status, next)) {
    s.status = next;
  }
  s.running = !TERMINAL_SWARM_RUN_STATUSES.has(s.status) && s.status !== 'queued';
}

interface ResolvedSwarmModel {
  ok: boolean;
  provider: ProviderId;
  modelId: string;
  error: string | null;
}

export interface SwarmSliceState {
  swarmMode: boolean;
  panelOpen: boolean;
  activeRunId: RunId | null;
  status: RunStatus;
  rootTask: string;
  graph: SerializedGraph | null;
  nodeStatus: Record<string, TaskStatus>;
  agentStatus: Record<string, AgentStatus>;
  nodeResults: Record<string, string>;
  blackboard: Record<string, BlackboardEntry>;
  verdicts: Record<string, ReviewVerdict>;
  finalAnswer: string | null;
  errorMessage: string | null;
  messages: AgentMessage[];
  cost: SwarmRun['cost'] | null;
  running: boolean;
  rehydrated: boolean;
  runStartedAt: number | null;
  agentRuns: SwarmRunsState | null;
  archivedAgentRuns: Record<string, SwarmRunsState>;
  archivedSwarmTraces: Record<string, ArchivedSwarmTrace>;
  loadingArchivedRuns: Record<string, boolean>;
  /** Why the last start did or did not become a swarm run. */
  routing: import('../swarm/routing').SwarmRoutingDecision | null;
  /** The user overrode the router and asked for a swarm anyway. */
  forceSwarm: boolean;
  /** User-configured swarm execution, agent count, and model role preferences. */
  swarmPreferences: SwarmPreferences;
}

export interface SwarmSlice extends SwarmSliceState {
  setSwarmMode: (active: boolean) => void;
  setSwarmPanelOpen: (open: boolean) => void;
  setSwarmPreferences: (patch: Partial<SwarmPreferences>) => void;
  resetSwarmPreferences: () => void;
  startSwarmRun: (task: string) => Promise<void>;
  setForceSwarm: (force: boolean) => void;
  runSwarmInChat: (
    conversationId: string,
    text: string,
    parentId: string | null,
    rootNodeId: string,
    attachments?: ProcessedAttachment[],
  ) => Promise<void>;
  abortSwarmRun: () => void;
  resetSwarmRun: () => void;
  rehydrateSwarm: () => Promise<void>;
  loadArchivedSwarmRun: (runId: string) => Promise<void>;
}

const initialPrefs = readSwarmPreferences();

const INITIAL: SwarmSliceState = {
  swarmMode: readInteractionMode() === 'swarm',
  panelOpen: false,
  activeRunId: null,
  status: 'queued',
  rootTask: '',
  graph: null,
  nodeStatus: {},
  agentStatus: {},
  nodeResults: {},
  blackboard: {},
  verdicts: {},
  finalAnswer: null,
  errorMessage: null,
  messages: [],
  cost: null,
  running: false,
  rehydrated: false,
  runStartedAt: null,
  agentRuns: null,
  archivedAgentRuns: {},
  archivedSwarmTraces: {},
  loadingArchivedRuns: {},
  routing: null,
  forceSwarm: initialPrefs.forceSwarm,
  swarmPreferences: initialPrefs,
};

let activeUnsubscribe: (() => void) | null = null;
/** Abort handle for a browser-executed swarm (no run server present). */
let activeLocalAbort: AbortController | null = null;

export const createSwarmSlice: StateCreator<
  SwarmSlice,
  [['zustand/immer', never]],
  [],
  SwarmSlice
> = (set, get) => ({
  ...INITIAL,

  setSwarmMode: (active) => set((s) => {
    s.swarmMode = active;
    const targetMode: InteractionMode = active ? 'swarm' : ((s as unknown as { interactionMode: InteractionMode }).interactionMode === 'swarm' ? 'chat' : (s as unknown as { interactionMode: InteractionMode }).interactionMode);
    (s as unknown as { interactionMode: InteractionMode }).interactionMode = targetMode;
    writeInteractionMode(targetMode);
  }),

  setSwarmPanelOpen: (open) => set((s) => {
    s.panelOpen = open;
    if (open) {
      const uiState = s as unknown as { workspaceOpen: boolean; workspaceView: string };
      uiState.workspaceOpen = true;
      uiState.workspaceView = 'swarm';
    }
  }),

  setSwarmPreferences: (patch) => set((s) => {
    const next = normalizeSwarmPreferences({ ...s.swarmPreferences, ...patch });
    s.swarmPreferences = next;
    s.forceSwarm = next.forceSwarm;
    writeSwarmPreferences(next);
  }),

  resetSwarmPreferences: () => set((s) => {
    const next = { ...DEFAULT_SWARM_PREFERENCES };
    s.swarmPreferences = next;
    s.forceSwarm = next.forceSwarm;
    writeSwarmPreferences(next);
  }),

  abortSwarmRun: () => {
    const activeId = get().activeRunId;
    if (activeLocalAbort) {
      activeLocalAbort.abort();
    } else if (activeId && !String(activeId).startsWith('local-')) {
      apiClient.cancelRun(activeId).catch(console.error);
    }
    if (activeUnsubscribe) {
      activeUnsubscribe();
      activeUnsubscribe = null;
    }
    set((s) => {
      applySwarmStatus(s, 'aborted');
      if (s.agentRuns) {
        s.agentRuns = reduceAgentRunsEvent(s.agentRuns, {
          type: 'run_cancelled',
          runId: s.agentRuns.runId,
          timestamp: Date.now(),
        });
      }
    });
  },

  resetSwarmRun: () => {
    const activeId = get().activeRunId;
    const wasRunning = get().running;
    if (activeLocalAbort) {
      activeLocalAbort.abort();
      activeLocalAbort = null;
    } else if (wasRunning && activeId && !String(activeId).startsWith('local-')) {
      apiClient.cancelRun(activeId).catch(console.error);
    }
    if (activeUnsubscribe) {
      activeUnsubscribe();
      activeUnsubscribe = null;
    }
    set((s) => {
      Object.assign(s, INITIAL, {
        panelOpen: s.panelOpen,
        rehydrated: s.rehydrated,
        swarmMode: s.swarmMode,
        swarmPreferences: s.swarmPreferences,
        forceSwarm: s.forceSwarm,
        archivedAgentRuns: s.archivedAgentRuns,
        archivedSwarmTraces: s.archivedSwarmTraces,
      });
    });
  },

  /** Rehydrate active server runs on app startup / page refresh */
  rehydrateSwarm: async () => {
    if (get().rehydrated || get().running) return;
    try {
      const serverRuns = await apiClient.listRuns({ limit: 10 }).catch(() => []);
      const activeServerRun = serverRuns.find((r) => isLiveSwarmRun(r));

      if (activeServerRun) {
        const pastEvents = await apiClient.getEvents(activeServerRun.id, 0).catch(() => []);
        const lastSeq = pastEvents.length > 0
          ? Math.max(...pastEvents.map((e) => e.sequence ?? 0))
          : 0;
        const startedAt = activeServerRun.startedAt || activeServerRun.createdAt;

        set((s) => {
          s.activeRunId = activeServerRun.id as unknown as RunId;
          applySwarmStatus(s, activeServerRun.status === 'running' ? 'running' : 'planning');
          s.running = true;
          s.rootTask = activeServerRun.input.text;
          s.runStartedAt = startedAt;
          s.agentRuns = createInitialAgentRunsState(activeServerRun.id, activeServerRun.input.text, startedAt);
          for (const ev of pastEvents) {
            applySwarmEventToState(s, ev);
          }
          s.rehydrated = true;
        });

        activeUnsubscribe = apiClient.subscribeRun(activeServerRun.id, {
          since: lastSeq,
          onEvent: (ev) => {
            handleSwarmEvent(set, ev);
          },
          onComplete: async () => {
            const finalRun = await apiClient.getRun(activeServerRun.id).catch(() => null);
            set((s) => {
              if (!TERMINAL_SWARM_RUN_STATUSES.has(s.status)) {
                applySwarmStatus(s, 'done');
              } else {
                s.running = false;
              }
              if (finalRun && s.agentRuns) {
                s.agentRuns = reduceAgentRunsEvent(s.agentRuns, {
                  type: finalRun.status === 'failed' ? 'run_failed' : finalRun.status === 'cancelled' ? 'run_cancelled' : 'run_completed',
                  runId: activeServerRun.id,
                  output: finalRun.output,
                  error: finalRun.error ?? undefined,
                  timestamp: finalRun.finishedAt ?? Date.now(),
                });
                cacheRunArchive(s, s.agentRuns);
              }
            });
          },
          onError: () => {
            set((s) => {
              applySwarmStatus(s, 'failed');
              s.errorMessage = 'Lost connection to the swarm run stream';
              if (s.agentRuns) {
                s.agentRuns = reduceAgentRunsEvent(s.agentRuns, {
                  type: 'run_failed',
                  runId: activeServerRun.id,
                  error: 'Lost connection to the swarm run stream',
                  timestamp: Date.now(),
                });
              }
            });
          },
        });
        return;
      }

      const runs = await listRuns();
      const storedMap = readStoredAgentRunsMap();
      if (runs.length === 0) {
        set((s) => {
          s.archivedAgentRuns = { ...storedMap, ...s.archivedAgentRuns };
          s.rehydrated = true;
        });
        return;
      }
      const latest = runs.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
      const [graph, entries, messages] = await Promise.all([
        getGraph(latest.id),
        listBlackboardEntries(latest.id),
        listAgentMessages(latest.id),
      ]);

      set((s) => {
        if (s.running) return;
        s.activeRunId = latest.id;
        s.status = latest.status === 'running' || latest.status === 'planning' || latest.status === 'synthesizing'
          ? 'aborted'
          : latest.status;
        s.running = !TERMINAL_SWARM_RUN_STATUSES.has(s.status) && s.status !== 'queued';
        s.rootTask = latest.rootTask;
        s.finalAnswer = latest.finalAnswer;
        s.cost = latest.cost
          ? {
              ...latest.cost,
              perAgent: latest.cost.perAgent ?? {},
            }
          : null;
        s.errorMessage = latest.error ? formatErr(latest.error) : null;
        s.graph = graph ?? null;
        s.blackboard = {};
        for (const e of entries) s.blackboard[e.key] = e;
        s.messages = messages;

        s.nodeStatus = {};
        s.nodeResults = {};
        if (graph) {
          for (const n of graph.nodes) {
            const statusEntry = entries.find((e) => e.key === `task:${n.id}:status`);
            s.nodeStatus[n.id] = (statusEntry?.value as TaskStatus) ?? n.status;
            const outEntry = entries.find((e) => e.key === `task:${n.id}:output`);
            if (typeof outEntry?.value === 'string') s.nodeResults[n.id] = outEntry.value;
            else if (n.result) s.nodeResults[n.id] = n.result;
          }
        }
        const savedSnapshot = storedMap[String(latest.id)];
        s.agentRuns = savedSnapshot ?? hydrateAgentRunsFromLegacy({
          runId: String(latest.id),
          swarmRun: { ...latest, status: s.status },
          graph: s.graph,
          blackboard: entries,
          messages,
        });
        s.archivedAgentRuns = { ...storedMap, ...s.archivedAgentRuns, [String(latest.id)]: s.agentRuns };
        s.rehydrated = true;
      });
    } catch (e) {
      console.error('[swarm] rehydrate failed', e);
      set((s) => { s.rehydrated = true; });
    }
  },

  loadArchivedSwarmRun: async (runId) => {
    if (!runId) return;
    const state = get();
    if (state.activeRunId === runId && state.agentRuns) return;
    if (state.archivedSwarmTraces[runId] || state.loadingArchivedRuns[runId]) return;

    set((s) => {
      s.loadingArchivedRuns[runId] = true;
    });

    try {
      const storedMap = readStoredAgentRunsMap();
      const [serverRun, serverEvents] = await Promise.all([
        apiClient.getRun(runId).catch(() => null),
        apiClient.getEvents(runId, 0).catch(() => []),
      ]);

      if (serverEvents.length > 0) {
        let graph: SerializedGraph | null = null;
        const verdicts: Record<string, ReviewVerdict> = {};
        const blackboard: Record<string, BlackboardEntry> = {};
        const messages: AgentMessage[] = [];
        for (const ev of serverEvents) {
          const p = (ev.payload ?? {}) as Record<string, unknown>;
          if (ev.type === 'graph_updated' && p.graph) graph = p.graph as SerializedGraph;
          else if (ev.type === 'verification_completed' && p.taskId && p.verdict) {
            verdicts[String(p.taskId)] = p.verdict as ReviewVerdict;
          } else if (ev.type === 'blackboard_updated' && p.entry) {
            const entry = p.entry as BlackboardEntry;
            blackboard[entry.key] = entry;
          } else if (ev.type === 'agent_message' && p.message) {
            messages.push(p.message as AgentMessage);
          }
        }
        let agentRuns = hydrateAgentRunsFromEvents(runId, serverEvents, {
          rootTask: serverRun?.input?.text ?? '',
          startedAt: serverRun?.startedAt ?? serverRun?.createdAt ?? null,
        });
        if (serverRun?.output?.finalAnswer || serverRun?.output?.text) {
          const answer = serverRun.output.finalAnswer || serverRun.output.text || '';
          if (answer && !agentRuns.synthesis.finalAnswer) {
            agentRuns = {
              ...agentRuns,
              synthesis: { ...agentRuns.synthesis, finalAnswer: answer },
            };
          }
        }
        set((s) => {
          s.archivedAgentRuns[runId] = agentRuns;
          s.archivedSwarmTraces[runId] = { agentRuns, graph, verdicts, blackboard, messages };
          delete s.loadingArchivedRuns[runId];
        });
        return;
      }

      const [runs, graph, entries, messages] = await Promise.all([
        listRuns(),
        getGraph(runId as RunId),
        listBlackboardEntries(runId as RunId),
        listAgentMessages(runId as RunId),
      ]);
      const matchedRun = runs.find((r) => String(r.id) === runId) ?? null;
      const blackboard: Record<string, BlackboardEntry> = {};
      for (const e of entries) blackboard[e.key] = e;
      const savedSnapshot = storedMap[runId];
      const agentRuns = savedSnapshot ?? hydrateAgentRunsFromLegacy({
        runId,
        swarmRun: matchedRun,
        graph: graph ?? null,
        blackboard: entries,
        messages,
      });

      set((s) => {
        s.archivedAgentRuns[runId] = agentRuns;
        s.archivedSwarmTraces[runId] = {
          agentRuns,
          graph: graph ?? null,
          verdicts: {},
          blackboard,
          messages,
        };
        delete s.loadingArchivedRuns[runId];
      });
    } catch {
      set((s) => {
        delete s.loadingArchivedRuns[runId];
      });
    }
  },

  setForceSwarm: (force) => set((s) => {
    s.forceSwarm = force;
    const next = normalizeSwarmPreferences({ ...s.swarmPreferences, forceSwarm: force });
    s.swarmPreferences = next;
    writeSwarmPreferences(next);
  }),

  startSwarmRun: async (task) => {
    if (get().running) {
      const current = get();
      const runId = current.activeRunId ? String(current.activeRunId) : null;
      const live = runId ? await apiClient.getRun(runId).catch(() => null) : null;
      if (live && (live.status === 'running' || live.status === 'queued')) {
        emitToast(get, 'A swarm run is already in progress. Stop it or wait for it to finish.');
        return;
      }
      // Stale lock: the run this flag belonged to is gone. Releasing it keeps a
      // crashed run from disabling swarm mode for the rest of the session.
      if (activeUnsubscribe) {
        activeUnsubscribe();
        activeUnsubscribe = null;
      }
      if (activeLocalAbort) {
        activeLocalAbort.abort();
        activeLocalAbort = null;
      }
      set((s) => { s.running = false; s.activeRunId = null; s.errorMessage = null; });
    }
    // A swarm spends several times an Agent turn's tokens, so it runs only when
    // the task actually decomposes. The decision is shown before the run, and
    // the user can override it.
    const routing = shouldSwarm(task, { force: get().forceSwarm });
    set((s) => { s.routing = routing; s.rootTask = task; s.panelOpen = true; });
    if (!routing.swarm) return;
    const resolved: ResolvedSwarmModel = resolveSwarmModel(get);
    if (!resolved.ok) {
      const error = resolved.error ?? 'Swarm could not start.';
      soundManager.play('action.error');
      set((s) => {
        Object.assign(s, INITIAL, {
          panelOpen: true,
          rehydrated: true,
          swarmMode: s.swarmMode,
          swarmPreferences: s.swarmPreferences,
          forceSwarm: s.forceSwarm,
        });
        s.errorMessage = error;
        s.rootTask = task;
      });
      emitToast(get, error);
      return;
    }
    set((s) => { s.panelOpen = true; });
    await executeSwarm(set, get, task, { onFinal: undefined });
  },

  runSwarmInChat: async (conversationId, text, parentId, rootNodeId, attachments) => {
    if (get().running) {
      const current = get();
      const runId = current.activeRunId ? String(current.activeRunId) : null;
      const live = runId ? await apiClient.getRun(runId).catch(() => null) : null;
      if (live && (live.status === 'running' || live.status === 'queued')) {
        emitToast(get, 'A swarm run is already in progress. Stop it or wait for it to finish.');
        return;
      }
      // Stale lock: the run this flag belonged to is gone. Releasing it keeps a
      // crashed run from disabling swarm mode for the rest of the session.
      if (activeUnsubscribe) {
        activeUnsubscribe();
        activeUnsubscribe = null;
      }
      if (activeLocalAbort) {
        activeLocalAbort.abort();
        activeLocalAbort = null;
      }
      set((s) => { s.running = false; s.activeRunId = null; s.errorMessage = null; });
    }

    const resolved: ResolvedSwarmModel = resolveSwarmModel(get);
    if (!resolved.ok) {
      const error = resolved.error ?? 'Swarm could not start.';
      soundManager.play('action.error');
      emitToast(get, error);
      set((s) => { s.errorMessage = error; });
      return;
    }

    const userNodeId = uuidv7();
    const assistantNodeId = uuidv7();
    const actualParentId = parentId ?? rootNodeId;
    const now = Date.now();

    const userNode = makeNode({
      id: userNodeId,
      conversationId,
      parentId: actualParentId,
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: now,
    });

    const assistantNode = makeNode({
      id: assistantNodeId,
      conversationId,
      parentId: userNodeId,
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      model: resolved.modelId,
      provider: resolved.provider,
      status: 'streaming',
      timestamp: now,
      metadata: { pinned: false, bookmarked: false },
      executionEvents: [
        taskStartedEvent(assistantNodeId, 'Decomposing task…', now),
      ],
    });

    set((s) => {
      const map = (s as unknown as { messageMap: Map<string, MessageNode> }).messageMap;
      const parent = map.get(actualParentId);
      if (parent) {
        parent.childIds.push(userNodeId);
        parent.activeChildIndex = parent.childIds.length - 1;
        parent._clock += 1;
      }
      userNode.childIds = [assistantNodeId];
      userNode.activeChildIndex = 0;
      map.set(userNodeId, userNode);
      map.set(assistantNodeId, assistantNode);
      // A breadcrumb jump ends once the swarm turn is appended.
      (s as unknown as { activeBranchFocus: string | null }).activeBranchFocus = null;
    });

    await putMessages([userNode, assistantNode]);
    soundManager.play('message.send', { dedupeKey: `send:${userNodeId}`, dedupeWindowMs: 2000 });
    // Local-only installs have no run server; the IDB write above is the truth.
    await apiClient.saveMessages([userNode, assistantNode]).catch(() => undefined);

    let stamped = false;
    // Documents reach a swarm through the task text; the bubble keeps what the
    // user actually typed.
    const attachmentContext = extractAttachmentText(attachments).block;
    const taskText = attachmentContext ? `${text}\n\n${attachmentContext}` : text;
    await executeSwarm(set, get, taskText, {
      conversationId,
      parentId: userNodeId,
      rootNodeId,
      // The server must write its final message under this node's id, otherwise
      // the stored answer and the visible bubble are two different nodes.
      placeholderMessageId: assistantNodeId,
      onRunId: (runId) => {
        if (stamped) return;
        stamped = true;
        set((s) => {
          const map = (s as unknown as { messageMap: Map<string, MessageNode> }).messageMap;
          const node = map.get(assistantNodeId);
          if (node) {
            node.metadata = { ...node.metadata, swarmRunId: runId };
            node._clock += 1;
          }
        });
      },
      onFinal: (answer, errorMessage, cost) => {
        set((s) => {
          const map = (s as unknown as { messageMap: Map<string, MessageNode> }).messageMap;
          const node = map.get(assistantNodeId);
          if (!node) return;
          if (errorMessage && !answer) {
            transitionMessageNode(node, 'error');
            node.content = [{ type: 'text', text: '' }];
            node.error = { type: 'unknown', message: errorMessage, retryable: true };
          } else {
            transitionMessageNode(node, 'complete');
            node.content = [{ type: 'text', text: answer ?? '' }];
          }
          if (cost) {
            node.tokenCounts = {
              input: cost.inputTokens || 0,
              output: cost.outputTokens || 0,
              thinking: 0,
              cached: 0,
            };
          }
          node.latency = Date.now() - now;
          node._clock += 1;
        });
        // Persist the finished bubble under the same id the server stored, so a
        // refresh shows the answer instead of the empty placeholder.
        const map = (get() as unknown as { messageMap: Map<string, MessageNode> }).messageMap;
        const persisted = map?.get(assistantNodeId);
        if (persisted) void putMessage(persisted);
        const dedupeKey = `swarm-term:${assistantNodeId}`;
        if (persisted?.status === 'cancelled') return;
        if (errorMessage && !answer) {
          soundManager.play('agent.failed', { dedupeKey, dedupeWindowMs: 60000, allowWhenHidden: true });
        } else if (persisted?.status === 'complete') {
          soundManager.play('agent.completed', { dedupeKey, dedupeWindowMs: 60000, allowWhenHidden: true });
        }
      },
    });
  },
});

/** How long a swarm run may go without a heartbeat and still be adopted. */
const STALE_SWARM_RUN_MS = 3 * 60_000;

/**
 * A swarm run may hold the composer only while it is genuinely alive. After a
 * server restart (or a crashed worker) the durable record can still say
 * `running`, and adopting that record left this session's `running` flag stuck
 * true — every later swarm turn then returned without doing anything.
 */
function isLiveSwarmRun(run: {
  type?: string;
  status?: string;
  updatedAt?: number;
  createdAt?: number;
  leaseExpiresAt?: number | null;
}): boolean {
  if (run.type !== 'swarm') return false;
  if (run.status !== 'running' && run.status !== 'queued') return false;
  const lastSeen = run.updatedAt ?? run.createdAt ?? 0;
  if (lastSeen > 0 && Date.now() - lastSeen > STALE_SWARM_RUN_MS) return false;
  if (typeof run.leaseExpiresAt === 'number' && run.leaseExpiresAt < Date.now()) return false;
  return true;
}

function findSwarmMessage(s: SwarmSlice, runId: string): MessageNode | undefined {
  const map = (s as unknown as { messageMap?: Map<string, MessageNode> }).messageMap;
  if (!map) return undefined;
  for (const node of map.values()) {
    if (runId && node.metadata?.swarmRunId === runId) return node;
  }
  return undefined;
}

function cacheRunArchive(s: SwarmSliceState, agentRuns: SwarmRunsState): void {
  s.archivedAgentRuns[agentRuns.runId] = agentRuns;
  s.archivedSwarmTraces[agentRuns.runId] = {
    agentRuns,
    graph: s.graph,
    verdicts: { ...s.verdicts },
    blackboard: { ...s.blackboard },
    messages: [...s.messages],
  };
  persistStoredAgentRun(agentRuns);
}

function applySwarmEventToState(s: SwarmSlice, ev: import('../server/types').RunEvent): void {
  const p = (ev.payload ?? {}) as Record<string, unknown>;
  const runId = String(p.runId ?? ev.runId ?? s.activeRunId ?? '');
  if (!s.agentRuns && runId) {
    s.agentRuns = createInitialAgentRunsState(runId, s.rootTask, s.runStartedAt);
  }
  if (s.agentRuns) {
    const normalized = normalizeServerRunEvent(ev, runId);
    if (normalized) {
      s.agentRuns = reduceAgentRunsEvent(s.agentRuns, normalized);
    }
  }

  switch (ev.type) {
    case 'run_status': {
      const next = String(p.status ?? '') as RunStatus;
      if (next === 'planning' || next === 'running' || next === 'synthesizing' || next === 'done' || next === 'failed' || next === 'aborted') {
        applySwarmStatus(s, next);
      }
      break;
    }
    case 'graph_updated': {
      s.graph = p.graph as SerializedGraph;
      applySwarmStatus(s, 'running');
      const graph = p.graph as SerializedGraph | undefined;
      const node = findSwarmMessage(s, runId);
      if (node && Array.isArray(graph?.nodes)) {
        for (const task of graph.nodes) {
          node.executionEvents = mergeExecutionEvent(
            node.executionEvents ?? [],
            makeExecutionEvent({
              id: `agent:${runId}:${task.id}:created`,
              kind: 'agent_created',
              executionId: runId || node.id,
              taskId: String(task.id),
              ...(task.assignedAgentId ? { agentId: String(task.assignedAgentId) } : {}),
              label: task.agentRole ? `${task.agentRole} agent` : 'Agent created',
              detail: task.title,
              at: task.startedAt ?? Date.now(),
              status: 'info',
              metadata: {
                taskId: String(task.id),
                ...(task.agentRole ? { agentRole: task.agentRole } : {}),
              },
            }),
          );
        }
      }
      break;
    }
    case 'agent_status': {
      if (p.agentId && p.status) {
        s.agentStatus[String(p.agentId)] = p.status as AgentStatus;
      }
      break;
    }
    case 'task_started': {
      if (p.taskId) {
        s.nodeStatus[String(p.taskId)] = 'running';
      }
      break;
    }
    case 'task_failed': {
      if (p.taskId) {
        s.nodeStatus[String(p.taskId)] = 'failed';
      }
      break;
    }
    case 'task_blocked': {
      if (p.taskId) {
        s.nodeStatus[String(p.taskId)] = 'blocked';
      }
      break;
    }
    case 'task_progress': {
      if (p.taskId) {
        s.nodeStatus[p.taskId as string] = p.status as TaskStatus;
        if (p.result) s.nodeResults[p.taskId as string] = String(p.result);
        const node = findSwarmMessage(s, runId);
        if (node) {
          const task = s.graph?.nodes.find(
            (entry) => String(entry.id) === String(p.taskId),
          );
          node.executionEvents = mergeExecutionEvent(
            node.executionEvents ?? [],
            taskProgressEvent(
              runId || node.id,
              String(p.taskId),
              String(p.status ?? 'running'),
              task?.title ?? String(p.taskId),
            ),
          );
        }
      }
      break;
    }
    case 'agent_message':
      if (p.message) s.messages.push(p.message as AgentMessage);
      break;
    case 'blackboard_updated':
      if (p.entry) {
        const entry = p.entry as BlackboardEntry;
        s.blackboard[entry.key] = entry;
      }
      break;
    case 'verification_completed':
      if (p.taskId && p.verdict) {
        s.verdicts[p.taskId as string] = p.verdict as ReviewVerdict;
        const node = findSwarmMessage(s, runId);
        if (node) {
          const verdict = p.verdict as { passed?: boolean; issues?: string[] };
          node.executionEvents = mergeExecutionEvent(
            node.executionEvents ?? [],
            verificationEvent(
              runId || node.id,
              verdict.passed === false ? 'failed' : 'success',
              verdict.issues?.join('; '),
            ),
          );
        }
      }
      break;
    case 'text_delta': {
      const delta = (p.delta as string) || '';
      if (delta) {
        s.finalAnswer = p.finalAnswer === true ? delta : `${s.finalAnswer ?? ''}${delta}`;
        const map = (s as unknown as { messageMap?: Map<string, MessageNode> }).messageMap;
        if (map && s.activeRunId) {
          for (const node of map.values()) {
            if (node.metadata?.swarmRunId === s.activeRunId) {
              node.content = [{ type: 'text', text: s.finalAnswer || '' }];
              node._clock += 1;
              break;
            }
          }
        }
      }
      break;
    }
    case 'message_complete': {
      const msg = p.message as MessageNode;
      if (msg) {
        const map = (s as unknown as { messageMap?: Map<string, MessageNode> }).messageMap;
        if (map) {
          map.set(msg.id, msg);
        }
      }
      break;
    }
    case 'usage': {
      const costRollup = p.cost as CostRollup | undefined;
      if (costRollup) {
        s.cost = cloneCostRollup(costRollup);
      } else if (typeof p.inputTokens === 'number' || typeof p.outputTokens === 'number' || typeof p.totalCost === 'number') {
        s.cost = {
          tokenCounts: {
            input: typeof p.inputTokens === 'number' ? p.inputTokens : (s.cost?.tokenCounts.input ?? 0),
            output: typeof p.outputTokens === 'number' ? p.outputTokens : (s.cost?.tokenCounts.output ?? 0),
            thinking: s.cost?.tokenCounts.thinking ?? 0,
            cached: s.cost?.tokenCounts.cached ?? 0,
          },
          costEstimate: {
            inputCost: s.cost?.costEstimate.inputCost ?? 0,
            outputCost: s.cost?.costEstimate.outputCost ?? 0,
            thinkingCost: s.cost?.costEstimate.thinkingCost ?? 0,
            cachedDiscount: s.cost?.costEstimate.cachedDiscount ?? 0,
            totalCost: typeof p.totalCost === 'number' ? p.totalCost : (s.cost?.costEstimate.totalCost ?? 0),
          },
          perAgent: s.cost?.perAgent ?? {},
        };
      }
      if (s.agentRuns && s.cost) {
        s.agentRuns = applyCostToAgentRuns(s.agentRuns, s.cost);
      }
      break;
    }
    case 'run_completed': {
      applySwarmStatus(s, 'done');
      const node = findSwarmMessage(s, runId);
      if (node) {
        node.executionEvents = mergeExecutionEvent(
          node.executionEvents ?? [],
          taskFinishedEvent(runId || node.id, 'success', Date.now()),
        );
      }
      if (s.agentRuns) cacheRunArchive(s, s.agentRuns);
      break;
    }
    case 'run_failed':
      applySwarmStatus(s, 'failed');
      s.errorMessage = (p.error as string) || 'Swarm run failed';
      {
        const map = (s as unknown as { messageMap?: Map<string, MessageNode> }).messageMap;
        if (map && s.activeRunId) {
          for (const node of map.values()) {
            if (node.metadata?.swarmRunId === s.activeRunId) {
              transitionMessageNode(node, 'error');
              node.error = { type: 'unknown', message: s.errorMessage, retryable: true };
              node.executionEvents = mergeExecutionEvent(
                node.executionEvents ?? [],
                taskFinishedEvent(
                  String(s.activeRunId),
                  'failed',
                  Date.now(),
                  s.errorMessage ?? undefined,
                ),
              );
              node._clock += 1;
              break;
            }
          }
        }
      }
      if (s.agentRuns) cacheRunArchive(s, s.agentRuns);
      break;
    case 'run_cancelled': {
      applySwarmStatus(s, 'aborted');
      s.runStartedAt = null;
      const node = findSwarmMessage(s, runId);
      if (node) {
        transitionMessageNode(node, 'cancelled');
        if (!node.content.some((part) => part.type === 'text' && part.text.trim())) {
          node.content = [{ type: 'text', text: s.finalAnswer ?? '' }];
        }
        node.executionEvents = mergeExecutionEvent(
          node.executionEvents ?? [],
          taskFinishedEvent(runId || node.id, 'cancelled', Date.now()),
        );
        node._clock += 1;
      }
      if (s.agentRuns) cacheRunArchive(s, s.agentRuns);
      break;
    }
  }
}

function handleSwarmEvent(set: (fn: (s: SwarmSlice) => void) => void, ev: import('../server/types').RunEvent) {
  set((s) => {
    applySwarmEventToState(s, ev);
  });
}

function resolveSwarmModel(get: () => SwarmSlice): ResolvedSwarmModel {
  const root = get() as unknown as {
    selectedModelId?: string;
    keyRecords?: Array<{ providerId: ProviderId }>;
    vaultStatus?: string;
  };
  const selectedId = root.selectedModelId;
  // Before the composer has a selection there is nothing to disagree with.
  if (!selectedId) {
    return { ok: true, provider: 'google', modelId: 'gemini-3.1-flash-lite', error: null };
  }
  const model = findModel(selectedId);
  if (!model) {
    // Never substitute a different model silently: the user would pay for, and
    // judge, a model they did not choose.
    return {
      ok: false,
      provider: 'google',
      modelId: selectedId,
      error: `"${selectedId}" is not in the model registry. Pick a model in the composer, then start the swarm again.`,
    };
  }
  const provider = model.providerId as ProviderId;
  // A swarm is a fan-out of text agents. Only reject models with no text output.
  if (!model.modalities.output.includes('text')) {
    return {
      ok: false,
      provider,
      modelId: model.id,
      error: `${model.displayName} does not generate text, so it cannot plan and coordinate a swarm. Switch to a text model for Swarm mode.`,
    };
  }
  return { ok: true, provider, modelId: model.id, error: null };
}

interface ExecuteSwarmHooks {
  conversationId?: string;
  parentId?: string | null;
  rootNodeId?: string;
  /** Chat runs: the assistant placeholder node the server should reuse. */
  placeholderMessageId?: string;
  onRunId?: (runId: RunId) => void;
  onFinal?: (answer: string | null, errorMessage: string | null, cost: { totalCost: number; inputTokens: number; outputTokens: number } | null) => void;
}

async function executeSwarm(
  set: (fn: (s: SwarmSlice) => void) => void,
  get: () => SwarmSlice,
  task: string,
  hooks: ExecuteSwarmHooks,
): Promise<void> {
  const resolved: ResolvedSwarmModel = resolveSwarmModel(get);
  const root = get() as unknown as {
    activeConversationId?: string | null;
    sandboxEnabled?: boolean;
    webSearchEnabled?: boolean;
    memoryEnabled?: boolean;
    inferenceParams?: Partial<import('../types/parameters').InferenceParameters>;
    swarmPreferences?: SwarmPreferences;
  };
  const swarmPrefs = root.swarmPreferences ?? get().swarmPreferences ?? DEFAULT_SWARM_PREFERENCES;
  const swarmOverrides = buildSwarmConfigOverrides(swarmPrefs, resolved.provider, resolved.modelId);
  const conversationId = hooks.conversationId || root.activeConversationId || 'swarm-session';

  return new Promise<void>((resolve) => {
    let resolvedPromise = false;
    const finish = () => {
      if (resolvedPromise) return;
      resolvedPromise = true;
      resolve();
    };

    const run = async () => {
      try {
        set((s) => {
          Object.assign(s, INITIAL, {
            panelOpen: s.panelOpen,
            rehydrated: true,
            swarmMode: s.swarmMode,
            swarmPreferences: s.swarmPreferences,
            forceSwarm: s.forceSwarm,
            archivedAgentRuns: s.archivedAgentRuns,
            archivedSwarmTraces: s.archivedSwarmTraces,
          });
          s.running = true;
          s.rootTask = task;
          s.runStartedAt = Date.now();
          applySwarmStatus(s, 'planning');
        });

        const neededProviders = Array.from(
          new Set<ProviderId>([
            resolved.provider,
            swarmOverrides.decomposeModel?.provider ?? resolved.provider,
            swarmOverrides.synthesizeModel?.provider ?? resolved.provider,
          ]),
        );
        const credentials: Record<string, string> = {};
        for (const p of neededProviders) {
          try {
            const k = await getDecryptedKey(p);
            if (k && k.trim()) credentials[p] = k.trim();
          } catch {
            /* ignore unavailable provider key */
          }
        }
        const userApiKey = credentials[resolved.provider] ?? null;

        const serverCaps = await getServerCapabilities().catch(() => ({
          api: false,
          geminiProxy: false,
          geminiConfigured: false,
          durableRuns: false,
        }));
        const useSharedGeminiBrowserPath =
          !userApiKey
          && resolved.provider === 'google'
          && serverCaps.geminiProxy
          && serverCaps.geminiConfigured;

        // Route keyless Gemini through the browser proxy so AI Studio runs work without a server credential grant.
        if (!serverCaps.api || !serverCaps.durableRuns || useSharedGeminiBrowserPath) {
          await executeSwarmLocally(set, get, task, hooks, resolved, root);
          finish();
          return;
        }

        // Keep unused import guard satisfied for callers/tests inspecting isServerApiAvailable.
        void isServerApiAvailable;

        // The server run and the local run compile the same capabilities, so a
        // turn cannot have tools locally and none remotely.
        const caps = compileSwarmCapabilities(root, resolved.modelId);

        const { runId } = await apiClient.createRun({
          conversationId,
          type: 'swarm',
          config: {
            modelId: resolved.modelId,
            providerId: resolved.provider,
            parameters: { ...DEFAULT_PARAMETERS, ...resolveEffectiveInferenceParams(root.inferenceParams ?? {}) },
            // Sub-agents get exactly the capabilities the user switched on —
            // never a hard-coded grant that bypasses the sandbox/search gates.
            sandboxEnabled: caps.grants.sandbox,
            webSearchEnabled: caps.grants.search,
            swarmConfig: swarmOverrides as Record<string, unknown>,
            // The durable executor builds sub-agent prompts from these, so a
            // server swarm has to be told the user's voice and privacy
            // choices or it would answer in the default persona.
            systemPrompt: (
              get() as unknown as { getEffectiveSystemPrompt?: (id?: string | null) => string }
            ).getEffectiveSystemPrompt?.(conversationId) ?? '',
            memoryEnabled: root.memoryEnabled !== false,
            intelligence: getIntelligenceSettings(),
            apiKey: userApiKey || undefined,
            credentials: Object.keys(credentials).length > 0 ? credentials : undefined,
          },
          input: {
            text: task,
            parentId: hooks.parentId || null,
            rootNodeId: hooks.rootNodeId || 'root',
            placeholderMessageId: hooks.placeholderMessageId,
          },
        });

        set((s) => {
          s.activeRunId = runId as unknown as RunId;
          s.agentRuns = createInitialAgentRunsState(runId, task, s.runStartedAt);
        });
        hooks.onRunId?.(runId as unknown as RunId);

        // Subscribe to durable server SSE stream
        activeUnsubscribe = apiClient.subscribeRun(runId, {
          onEvent: (ev) => {
            handleSwarmEvent(set, ev);
          },
          onComplete: async () => {
            const finalRun = await apiClient.getRun(runId).catch(() => null);
            set((s) => {
              s.running = false;
              s.runStartedAt = null;
              if (finalRun) {
                s.finalAnswer = finalRun.output.finalAnswer || finalRun.output.text || null;
                s.cost = cloneCostRollup({
                  tokenCounts: {
                    input: finalRun.tokenUsage.inputTokens,
                    output: finalRun.tokenUsage.outputTokens,
                    thinking: finalRun.tokenUsage.thinkingTokens,
                    cached: finalRun.tokenUsage.cachedTokens,
                  },
                  costEstimate: {
                    inputCost: s.cost?.costEstimate?.inputCost ?? 0,
                    outputCost: s.cost?.costEstimate?.outputCost ?? 0,
                    thinkingCost: s.cost?.costEstimate?.thinkingCost ?? 0,
                    cachedDiscount: s.cost?.costEstimate?.cachedDiscount ?? 0,
                    totalCost: finalRun.cost.totalCost,
                  },
                  perAgent: s.cost?.perAgent ?? {},
                });
                if (s.agentRuns) {
                  s.agentRuns = reduceAgentRunsEvent(s.agentRuns, {
                    type: finalRun.status === 'failed' ? 'run_failed' : finalRun.status === 'cancelled' ? 'run_cancelled' : 'run_completed',
                    runId,
                    output: finalRun.output,
                    error: finalRun.error ?? undefined,
                    timestamp: finalRun.finishedAt ?? Date.now(),
                  });
                  s.agentRuns = applyCostToAgentRuns(s.agentRuns, s.cost);
                  cacheRunArchive(s, s.agentRuns);
                }
              }
            });
            hooks.onFinal?.(
              finalRun?.output?.finalAnswer || finalRun?.output?.text || null,
              finalRun?.error || null,
              finalRun ? { totalCost: finalRun.cost.totalCost, inputTokens: finalRun.tokenUsage.inputTokens, outputTokens: finalRun.tokenUsage.outputTokens } : null,
            );
            if (!hooks.onFinal) {
              if (finalRun?.error) {
                soundManager.play('agent.failed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
              } else {
                soundManager.play('agent.completed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
              }
            }
            finish();
          },
          onError: (err) => {
            if (resolvedPromise) return;
            void (async () => {
              // The server may have reached a terminal state right as SSE dropped.
              const finalRun = await apiClient.getRun(runId).catch(() => null);
              if (resolvedPromise) return;
              if (finalRun && (finalRun.status === 'completed' || finalRun.status === 'cancelled' || finalRun.status === 'failed')) {
                const status = finalRun.status === 'completed'
                  ? 'done'
                  : finalRun.status === 'cancelled'
                    ? 'aborted'
                    : 'failed';
                const recoveredAnswer = finalRun.output?.finalAnswer || finalRun.output?.text || null;
                set((s) => {
                  s.running = false;
                  s.runStartedAt = null;
                  applySwarmStatus(s, status);
                  if (recoveredAnswer) s.finalAnswer = recoveredAnswer;
                  if (finalRun.error) s.errorMessage = finalRun.error;
                  s.cost = cloneCostRollup({
                    tokenCounts: {
                      input: finalRun.tokenUsage.inputTokens,
                      output: finalRun.tokenUsage.outputTokens,
                      thinking: finalRun.tokenUsage.thinkingTokens,
                      cached: finalRun.tokenUsage.cachedTokens,
                    },
                    costEstimate: {
                      inputCost: s.cost?.costEstimate?.inputCost ?? 0,
                      outputCost: s.cost?.costEstimate?.outputCost ?? 0,
                      thinkingCost: s.cost?.costEstimate?.thinkingCost ?? 0,
                      cachedDiscount: s.cost?.costEstimate?.cachedDiscount ?? 0,
                      totalCost: finalRun.cost.totalCost,
                    },
                    perAgent: s.cost?.perAgent ?? {},
                  });
                  if (s.agentRuns) {
                    s.agentRuns = reduceAgentRunsEvent(s.agentRuns, finalRun.status === 'completed'
                      ? { type: 'run_completed', runId, timestamp: Date.now() }
                      : finalRun.status === 'cancelled'
                        ? { type: 'run_cancelled', runId, timestamp: Date.now() }
                        : { type: 'run_failed', runId, error: finalRun.error || 'Swarm run failed', timestamp: Date.now() });
                    s.agentRuns = applyCostToAgentRuns(s.agentRuns, s.cost);
                    cacheRunArchive(s, s.agentRuns);
                  }
                });
                hooks.onFinal?.(
                  recoveredAnswer,
                  finalRun.error || null,
                  { totalCost: finalRun.cost.totalCost, inputTokens: finalRun.tokenUsage.inputTokens, outputTokens: finalRun.tokenUsage.outputTokens },
                );
                if (!hooks.onFinal) {
                  soundManager.play(finalRun.error ? 'agent.failed' : 'agent.completed', {
                    dedupeKey: `swarm-term:${runId}`,
                    dedupeWindowMs: 60000,
                    allowWhenHidden: true,
                  });
                }
                finish();
                return;
              }

              // Retries exhausted: the run is no longer observable. Fail loudly
              // rather than leaving the panel spinning forever.
              console.warn('[swarm-slice] Swarm stream lost:', err);
              const reason = 'Lost connection to the swarm run stream';
              set((s) => {
                s.running = false;
                s.runStartedAt = null;
                applySwarmStatus(s, 'failed');
                s.errorMessage = reason;
                if (s.agentRuns) {
                  s.agentRuns = reduceAgentRunsEvent(s.agentRuns, {
                    type: 'run_failed',
                    runId,
                    error: reason,
                    timestamp: Date.now(),
                  });
                  cacheRunArchive(s, s.agentRuns);
                }
              });
              hooks.onFinal?.(null, reason, null);
              if (!hooks.onFinal) {
                soundManager.play('agent.failed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
              }
              finish();
            })();
          },
        });
      } catch (e: unknown) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        set((s) => {
          s.errorMessage = errorMsg;
          s.running = false;
          applySwarmStatus(s, 'failed');
        });
        hooks.onFinal?.(null, errorMsg, null);
        if (!hooks.onFinal) {
          soundManager.play('agent.failed', { dedupeKey: `swarm-term:${task.slice(0, 40)}`, dedupeWindowMs: 60000, allowWhenHidden: true });
        }
        finish();
      }
    };

    void run();
  });
}

/**
 * Browser execution path for Agent Swarm.
 *
 * The swarm orchestrator is isomorphic: the same graph, agents, verification and
 * tool runner can execute against the browser vault instead of the run server.
 * This is the fallback the documented local-first install needs — without it,
 * Swarm was the only mode that hard-required a backend.
 */
/** One compiled capability set for both swarm execution paths. */
function compileSwarmCapabilities(
  root: { sandboxEnabled?: boolean; webSearchEnabled?: boolean; memoryEnabled?: boolean },
  modelId: string,
) {
  const model = findModel(modelId);
  // Per-model, not per-provider: a model with no tool calling still swarms, but
  // its specialists must not be promised search or code tools.
  const toolProtocol = model
    ? toolProtocolFor({ providerId: model.providerId, capabilities: model.capabilities })
    : 'native';
  return compileTurnCapabilities({
    mode: 'swarm',
    supportsWebSearch: model?.capabilities.supportsWebSearch === true,
    supportsToolUse: toolProtocol !== 'none',
    legacyWebSearch: root.webSearchEnabled === true,
    legacySandbox: root.sandboxEnabled === true,
    memoryEnabled: root.memoryEnabled !== false,
  });
}

/**
 * Choose the browser checkpoint slot for one logical turn. An explicit
 * caller id wins. Otherwise the stable turn identity (chat placeholder
 * node or root node) is used, so a retry after a refresh finds the same
 * slot. The per-process run id is only a last resort. The slot never
 * derives from the task text or the model.
 */
export function browserCheckpointSlotId(input: {
  explicitId?: string;
  conversationId: string;
  turnId?: string | null;
  runId: string;
}): string {
  if (input.explicitId) return String(input.explicitId);
  if (input.turnId) return `browser-turn:${input.conversationId}:${input.turnId}`;
  return `browser-run:${input.runId}`;
}

async function executeSwarmLocally(
  set: (fn: (s: SwarmSlice) => void) => void,
  get: () => SwarmSlice,
  task: string,
  hooks: ExecuteSwarmHooks,
  resolved: ResolvedSwarmModel,
  root: {
    activeConversationId?: string | null;
    sandboxEnabled?: boolean;
    webSearchEnabled?: boolean;
    memoryEnabled?: boolean;
    inferenceParams?: Partial<import('../types/parameters').InferenceParameters>;
    swarmPreferences?: SwarmPreferences;
  },
): Promise<void> {
  const conversationId = hooks.conversationId || root.activeConversationId || 'swarm-session';
  const runId = `local-${uuidv7()}`;
  const controller = new AbortController();
  activeLocalAbort = controller;
  activeUnsubscribe = null;

  set((s) => {
    Object.assign(s, INITIAL, {
      panelOpen: s.panelOpen,
      rehydrated: true,
      swarmMode: s.swarmMode,
      swarmPreferences: s.swarmPreferences,
      forceSwarm: s.forceSwarm,
      archivedAgentRuns: s.archivedAgentRuns,
      archivedSwarmTraces: s.archivedSwarmTraces,
    });
    const started = Date.now();
    s.running = true;
    s.rootTask = task;
    s.runStartedAt = started;
    applySwarmStatus(s, 'planning');
    s.activeRunId = runId as unknown as RunId;
    s.agentRuns = createInitialAgentRunsState(runId, task, started);
  });
  hooks.onRunId?.(runId as unknown as RunId);

  let localSeq = 0;
  const emit = (type: string, payload: Record<string, unknown>, ts = Date.now()): void => {
    const seq = ++localSeq;
    handleSwarmEvent(set, {
      id: `${runId}:${seq}`,
      type,
      runId,
      sequence: seq,
      createdAt: ts,
      timestamp: ts,
      payload: { ...payload, runId },
    } as unknown as import('../server/types').RunEvent);
  };

  try {
    const serverCaps = await getServerCapabilities().catch(() => ({ api: false, geminiProxy: false, geminiConfigured: false }));
    const canProxyGemini =
      resolved.provider === 'google' && serverCaps.geminiProxy && serverCaps.geminiConfigured;
    const apiKey = (await getDecryptedKey(resolved.provider).catch(() => null)) ?? undefined;
    if (!apiKey && resolved.provider !== 'ollama' && !canProxyGemini) {
      throw new Error(
        `No ${resolved.provider} API key is available. Add one in Settings to run Agent Swarm in the browser, or start the run server.`,
      );
    }

    const { Orchestrator, defaultSwarmConfig } = await import('../swarm/orchestrator');
    const { buildConversationDigest } = await import('../swarm/context');
    let digest = '';
    try {
      const state = get() as unknown as { getActiveBranchMessages?: () => MessageNode[] };
      digest = buildConversationDigest(state.getActiveBranchMessages?.() ?? [], undefined, { taskText: task });
    } catch {
      digest = '';
    }
    const capabilities = compileSwarmCapabilities(root, resolved.modelId);
    const webSearchEnabled = capabilities.grants.search;
    const sandboxEnabled = root.sandboxEnabled === true;
    const swarmPrefs = root.swarmPreferences ?? get().swarmPreferences ?? DEFAULT_SWARM_PREFERENCES;
    const swarmOverrides = buildSwarmConfigOverrides(swarmPrefs, resolved.provider, resolved.modelId);
    const providerKeys: Partial<Record<ProviderId, string>> = {};
    if (apiKey) providerKeys[resolved.provider] = apiKey;
    for (const p of [swarmOverrides.decomposeModel?.provider, swarmOverrides.synthesizeModel?.provider]) {
      if (p && !providerKeys[p]) {
        const k = (await getDecryptedKey(p).catch(() => null)) ?? undefined;
        if (k) providerKeys[p] = k;
      }
    }

    const { browserCheckpointStore } = await import('../swarm/checkpoint');
    // One checkpoint slot per logical browser turn. The slot id is the stable
    // turn identity (the chat placeholder node, else the root node), never a
    // task+model hash, so one task cannot silently reuse another run's work
    // while a retry after a refresh still finds the same slot. A fresh
    // per-process turn id is only a last resort. An explicit caller-supplied
    // id wins over the turn identity.
    const checkpoints = browserCheckpointStore(undefined, (message) => emitToast(get, message));
    const checkpointId = browserCheckpointSlotId({
      explicitId: (root as unknown as { swarmCheckpointId?: string }).swarmCheckpointId,
      conversationId,
      turnId: hooks.placeholderMessageId || hooks.rootNodeId,
      runId,
    });
    const priorCheckpoint = await checkpoints.load(checkpointId);

    const diagCollector = await loadBrowserDiagnosticCollector();
    const diagTrace = createTraceContext({
      runId,
      conversationId,
      source: 'browser',
    });

    let designContext = '';
    let designOutcomeContext: {
      constraints: NonNullable<ResolvedDesignContext['constraints']>;
      intent: ResolvedDesignContext['route']['intent'];
      surface: ResolvedDesignContext['route']['surface'];
    } | null = null;
    try {
      const resolvedDesign = await resolveDesignSystemsForTaskLazy(task, conversationId);
      designContext = resolvedDesign.block;
      if (resolvedDesign.route.selected.length > 0 && resolvedDesign.loaded[0]) {
        if (resolvedDesign.constraints) {
          designOutcomeContext = {
            constraints: resolvedDesign.constraints,
            intent: resolvedDesign.route.intent,
            surface: resolvedDesign.route.surface,
          };
        }
        rememberDesignSelection(conversationId, {
          id: resolvedDesign.loaded[0].id,
          contentHash: resolvedDesign.loaded[0].contentHash,
          name: resolvedDesign.loaded[0].name,
          intent: resolvedDesign.route.intent,
          sections: resolvedDesign.selected[0]?.sections ?? [],
          tokenEstimate: resolvedDesign.tokenEstimate,
          explanation: resolvedDesign.route.explanation,
          ...(resolvedDesign.constraints ? {
            palette: resolvedDesign.constraints.palette.slice(0, 6),
            constraintSummary: constraintSummary(resolvedDesign.constraints),
          } : {}),
        });
      } else {
        rememberDesignSelection(conversationId, null);
      }
    } catch {
      designContext = '';
    }

    const orchestrator = new Orchestrator({
      availableSkills: ((get() as { skills?: import('../types/skills').Skill[] }).skills ?? []).filter((skill) => skill.enabled),
      traceContext: diagTrace,
      diagnosticCollector: diagCollector,
      config: defaultSwarmConfig(resolved.provider, resolved.modelId, {
        conversationId,
        // The browser orchestrates its own swarm, so it has to hand over the
        // user's personality and instructions itself — the durable executor
        // does the same from the run config.
        personalization: (
          get() as unknown as { getEffectiveSystemPrompt?: (id?: string | null) => string }
        ).getEffectiveSystemPrompt?.(conversationId) ?? null,
        designContext: designContext || null,
        design: designOutcomeContext ? { constraints: designOutcomeContext.constraints } : null,
        capabilities: [
          ...(webSearchEnabled ? (['web_search'] as const) : []),
          ...(sandboxEnabled ? (['code', 'files'] as const) : []),
        ],
        apiKey,
        providerKeys,
        ...(() => {
          const effective = resolveEffectiveInferenceParams(root.inferenceParams ?? {});
          return effective.thinkingEnabled !== undefined || effective.thinkingLevel !== undefined
            ? {
                parameters: {
                  ...(effective.thinkingEnabled !== undefined
                    ? { thinkingEnabled: effective.thinkingEnabled }
                    : {}),
                  ...(effective.thinkingLevel !== undefined
                    ? { thinkingLevel: effective.thinkingLevel }
                    : {}),
                },
              }
            : {};
        })(),
        ...swarmOverrides,
      }),
      context: { digest },
      nativeRunner: true,
      ...(priorCheckpoint ? { resume: priorCheckpoint } : {}),
      checkpointRunId: checkpointId,
      checkpointStore: checkpoints,
      executionContext: {
        rootTask: task,
        modelId: `${resolved.provider}/${resolved.modelId}`,
        ownerUserId: 'local',
        isolationScope: 'local',
      },
      onCheckpoint: async (_entry, snapshot) => {
        await checkpoints.save(snapshot);
      },
      toolDeps: {
        execute: async (call, convId) => {
          const { executeTool } = await import('../engine/tool-executor');
          return executeTool(call as never, convId || conversationId, undefined, controller.signal);
        },
      },
      // Each sub-agent receives one budgeted block for its own task, not the
      // whole user profile. A memory fault leaves the agent unaffected.
      memoryProvider: async ({ instruction }) => {
        if (!resolveMemoryEnabled(root.memoryEnabled)) return '';
        const { memoryServiceFor, readBrowserMemoryPolicySnapshot } = await import('../memory/palimpsest/browser-service');
        const { applyMemoryPolicy } = await import('../memory/memory-service');
        const { memoryPolicyFor } = await import('../memory/policy');
        const policy = memoryPolicyFor(true, readBrowserMemoryPolicySnapshot());
        if (!policy.recallAllowed) return '';
        const recalled = await applyMemoryPolicy(memoryServiceFor(), policy).recall({
          text: instruction,
          mode: 'agent',
          sessionId: conversationId,
          budgetChars: 1800,
          activation: {
            conversationId,
            sessionId: conversationId,
            executionMode: 'swarm',
            objective: instruction,
          },
        });
        return recalled.block;
      },
    });

    let finalAnswer = '';
    let fatalError: string | null = null;
    let lastSwarmError: string | null = null;
    for await (const event of orchestrator.run(task, controller.signal)) {
      switch (event.type) {
        case 'run_status':
          emit('run_status', { status: event.status });
          break;
        case 'planning_started':
          emit('planning_started', {});
          break;
        case 'planning_progress':
          emit('run_progress', {
            status: 'planning',
            message: event.detail ? `${event.stage}: ${event.detail}` : event.stage,
            planningProgress: {
              stage: event.stage,
              timestamp: event.timestamp,
              elapsedMs: event.elapsedMs,
              detail: event.detail,
              taskId: event.taskId,
              agentId: event.agentId,
            },
          });
          break;
        case 'graph_built':
          emit('graph_updated', { graph: event.graph });
          void putGraph(event.graph);
          break;
        case 'task_ready':
          emit('task_ready', { taskId: event.taskId });
          break;
        case 'agent_queued':
          emit('agent_queued', {
            taskId: event.taskId,
            title: event.title,
            role: event.role,
            reason: event.reason,
          }, event.timestamp);
          break;
        case 'agent_spawned':
          emit('agent_spawned', {
            taskId: event.taskId,
            agentId: event.agentId,
            parentAgentId: event.parentAgentId,
            parentTaskId: event.parentTaskId,
            name: event.name,
            role: event.role,
            taskDescription: event.taskDescription,
            attemptIndex: event.attemptIndex,
            depth: event.depth,
          }, event.timestamp);
          break;
        case 'task_started':
          emit('task_started', {
            taskId: event.taskId,
            agentId: event.agentId,
            attemptIndex: event.attemptIndex,
          });
          break;
        case 'task_retrying':
          emit('task_retrying', {
            taskId: event.taskId,
            attemptIndex: event.attemptIndex,
            error: event.error,
          });
          break;
        case 'task_blocked':
          emit('task_blocked', { taskId: event.taskId, reason: event.reason });
          break;
        case 'task_failed':
          emit('task_failed', { taskId: event.taskId, error: event.error });
          break;
        case 'node_status':
          emit('task_progress', {
            taskId: event.taskId,
            status: event.status,
            result: event.result,
            error: event.error,
          });
          break;
        case 'agent_status':
          emit('agent_status', {
            agentId: event.agentId,
            taskId: event.taskId,
            status: event.status,
          }, event.timestamp);
          break;
        case 'agent_activity':
          emit('agent_activity', {
            taskId: event.taskId,
            agentId: event.agentId,
            activity: event.activity,
            stepId: event.stepId,
            status: event.status,
          }, event.timestamp);
          break;
        case 'agent_reasoning':
          emit('agent_reasoning', {
            taskId: event.taskId,
            agentId: event.agentId,
            delta: event.delta,
          }, event.timestamp);
          break;
        case 'agent_waiting':
          emit('agent_waiting', {
            taskId: event.taskId,
            agentId: event.agentId,
            reason: event.reason,
            detail: event.detail,
          }, event.timestamp);
          break;
        case 'agent_tool_start':
          emit('agent_tool_start', {
            taskId: event.taskId,
            agentId: event.agentId,
            callId: event.callId,
            toolName: event.toolName,
            summary: event.summary,
            status: event.status,
          }, event.timestamp);
          break;
        case 'agent_tool_result':
          emit('agent_tool_result', {
            taskId: event.taskId,
            agentId: event.agentId,
            callId: event.callId,
            toolName: event.toolName,
            ok: event.ok,
            durationMs: event.durationMs,
            summary: event.summary,
            error: event.error,
            resultCount: event.resultCount,
          }, event.timestamp);
          break;
        case 'delegation_requested':
          emit('delegation_requested', {
            parentTaskId: event.parentTaskId,
            instruction: event.instruction,
          });
          break;
        case 'delegation_accepted':
          emit('delegation_accepted', {
            parentTaskId: event.parentTaskId,
            childTaskId: event.childTaskId,
            reason: event.reason,
          });
          break;
        case 'delegation_rejected':
          emit('delegation_rejected', {
            parentTaskId: event.parentTaskId,
            reason: event.reason,
          });
          break;
        case 'message':
          emit('agent_message', { message: event.message });
          void putAgentMessage(event.message);
          break;
        case 'blackboard':
          emit('blackboard_updated', { entry: event.entry });
          void putBlackboardEntry(event.entry);
          break;
        case 'artifact_created':
          emit('artifact_created', { artifact: event.artifact });
          break;
        case 'artifact_validated':
          emit('artifact_validated', {
            artifactId: event.artifactId,
            validationState: event.validationState,
          });
          break;
        case 'result_submitted':
          emit('result_submitted', {
            taskId: event.taskId,
            agentId: event.agentId,
            artifactId: event.artifactId,
            summary: event.summary,
          }, event.timestamp);
          break;
        case 'result_aggregated':
          emit('result_aggregated', {
            taskId: event.taskId,
            includedCount: event.includedCount,
            rejectedCount: event.rejectedCount,
          }, event.timestamp);
          break;
        case 'verification_started':
          emit('verification_started', {
            taskId: event.taskId,
            candidateId: event.candidateId,
          });
          break;
        case 'verification_completed':
          emit('verification_completed', { taskId: event.taskId, verdict: event.verdict });
          break;
        case 'replan_started':
          emit('replan_started', { reason: event.reason });
          break;
        case 'replan_completed':
          emit('replan_completed', { addedTasksCount: event.addedTasksCount });
          break;
        case 'synthesis_started':
          emit('synthesis_started', {});
          break;
        case 'synthesis_completed':
          emit('synthesis_completed', {});
          break;
        case 'planning_decision':
          emit('planning_decision', {
            source: event.source,
            degraded: event.degraded,
            reason: event.reason,
          });
          break;
        case 'finalization_status':
          emit('finalization_status', { finalization: event.finalization });
          break;
        case 'subtask_result':
          emit('subtask_result', { result: event.result });
          break;
        case 'swarm_diagnostics':
          emit('swarm_diagnostics', { diagnostics: event.diagnostics });
          break;
        case 'usage':
          emit('usage', {
            ...(event.agentId ? { agentId: event.agentId } : {}),
            ...(event.taskId ? { taskId: event.taskId } : {}),
            inputTokens: event.cost.tokenCounts.input,
            outputTokens: event.cost.tokenCounts.output,
            totalCost: event.cost.costEstimate.totalCost,
            cost: event.cost,
          });
          break;
        case 'final':
          finalAnswer = event.answer;
          break;
        case 'error': {
          const formatted = formatErr(event.error);
          lastSwarmError = formatted;
          // Non-fatal caveats are emitted alongside a `final` answer; keep them
          // from discarding the completed run.
          if (event.error.kind === 'aborted') {
            fatalError = formatted;
          }
          break;
        }
        default:
          if (event.type.startsWith('oqr_')) {
            const label =
              event.type === 'oqr_oracles_compiled'
                ? 'Requirements analyzed — mapping task structure…'
                : event.type === 'oqr_exploration_started'
                  ? 'Exploring task structure…'
                  : event.type === 'oqr_exploration_completed'
                    ? 'Choosing execution strategy…'
                    : event.type === 'oqr_partition_decision'
                      ? 'Building specialist roster…'
                      : event.type === 'oqr_contract_created'
                        ? 'Defining shared handoff contracts…'
                        : null;
            if (label) {
              emit('run_progress', { status: 'oqr', message: label });
            }
          }
          break;
      }
    }

    // A completed run needs no resume point; a failed or aborted one keeps it.
    const swarmRunForCheck = orchestrator.getRun();
    if (finalAnswer && !fatalError && swarmRunForCheck.status === 'done') {
      await checkpoints.clear(checkpointId).catch(() => {});
    }

    const swarmRun = orchestrator.getRun();
    // One design outcome per browser swarm run, verified over the merged UI
    // files written by its sub-agents; no browser-rendered HTML is skipped.
    if (designOutcomeContext) {
      const artifacts = orchestrator.getDesignArtifacts();
      if (artifacts.length > 0) {
        try {
          const report = await verifyDesignArtifactsWithRender({
            constraints: designOutcomeContext.constraints,
            artifacts,
          });
          const record = createDesignOutcomeRecord({
            constraints: designOutcomeContext.constraints,
            intent: designOutcomeContext.intent,
            surface: designOutcomeContext.surface,
            report,
          });
          if (record) recordDesignOutcome(record);
          markDesignSelectionVerification(conversationId, {
            verdict: report.verdict,
            findings: report.findings.length,
            summary: report.summary,
          });
        } catch {
          // Learning is best-effort; the swarm answer is already safe to return.
        }
      }
    }
    const persistedRun: SwarmRun = {
      ...swarmRun,
      cost: cloneCostRollup(swarmRun.cost),
      id: runId as unknown as RunId,
      finishedAt: swarmRun.finishedAt ?? Date.now(),
    };
    void putRun(persistedRun);
    const finalGraph = orchestrator.getGraph()?.toJSON();
    if (finalGraph) {
      void putGraph({ ...finalGraph, runId: runId as unknown as RunId });
    }

    const completedNodes = (orchestrator.getGraph()?.getCompletedNodes?.() ?? [])
      .filter((node) => typeof node.result === 'string' && node.result.trim().length > 0);
    const partialBody = completedNodes
      .map((node) => `### ${node.title}\n\n${(node.result ?? '').trim()}`)
      .join('\n\n');
    const timedOut = swarmRun.status === 'aborted' && !controller.signal.aborted;
    const partialAnswer = partialBody
      ? `> ⚠️ The swarm stopped before its final synthesis. The results below are from tasks that had already completed.\n\n${partialBody}`
      : '';
    const answer = finalAnswer
      || swarmRun.finalAnswer
      || partialAnswer
      || (controller.signal.aborted
        ? '(Swarm cancelled before any task produced a result)'
        : '(Swarm completed with no final output)');
    const cost = {
      totalCost: swarmRun.cost?.costEstimate?.totalCost ?? 0,
      inputTokens: swarmRun.cost?.tokenCounts?.input ?? 0,
      outputTokens: swarmRun.cost?.tokenCounts?.output ?? 0,
    };

    if (controller.signal.aborted) {
      emit('run_cancelled', {});
      hooks.onFinal?.(answer, null, cost);
      return;
    }
    if (timedOut) {
      const message = (swarmRun.error ? formatErr(swarmRun.error) : null)
        || lastSwarmError
        || 'Swarm run timed out before finishing';
      emit('run_failed', { error: message });
      hooks.onFinal?.(partialAnswer || null, message, cost);
      if (!hooks.onFinal) {
        soundManager.play('agent.failed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
      }
      return;
    }
    if (fatalError || swarmRun.status === 'failed' || (!finalAnswer && !swarmRun.finalAnswer && lastSwarmError)) {
      const message = fatalError || lastSwarmError || (swarmRun.error ? formatErr(swarmRun.error) : null) || 'Swarm run failed';
      emit('run_failed', { error: message });
      hooks.onFinal?.(partialAnswer || null, message, cost);
      if (!hooks.onFinal) {
        soundManager.play('agent.failed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
      }
      return;
    }

    emit('text_delta', { delta: answer, finalAnswer: true });
    emit('run_completed', { output: { finalAnswer: answer } });
    set((s) => {
      s.finalAnswer = answer;
      s.cost = cloneCostRollup(swarmRun.cost);
      if (s.agentRuns) {
        s.agentRuns = applyCostToAgentRuns(s.agentRuns, s.cost);
        cacheRunArchive(s, s.agentRuns);
      }
    });
    hooks.onFinal?.(answer, null, cost);
    if (!hooks.onFinal) {
      soundManager.play('agent.completed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    emit('run_failed', { error: message });
    hooks.onFinal?.(null, message, null);
    if (!hooks.onFinal) {
      soundManager.play('agent.failed', { dedupeKey: `swarm-term:${runId}`, dedupeWindowMs: 60000, allowWhenHidden: true });
    }
  } finally {
    activeLocalAbort = null;
    if (cachedDiagModule) {
      void cachedDiagModule.then((m) => m.getBrowserDiagnosticCollector().flush()).catch(() => {});
    }
  }
}

function makeNode(
  overrides: Partial<MessageNode> & Pick<MessageNode, 'id' | 'conversationId' | 'parentId' | 'role' | 'content'>,
): MessageNode {
  return {
    branchId: overrides.id,
    childIds: [],
    activeChildIndex: 0,
    model: null,
    provider: null,
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: Date.now(),
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: 0,
    _deleted: false,
    ...overrides,
  };
}

function emitToast(get: () => SwarmSlice, title: string): void {
  const addToast = (get() as unknown as {
    addToast?: (t: { type: 'error'; title: string; dismissible: boolean; duration?: number }) => void;
  }).addToast;
  addToast?.({ type: 'error', title, dismissible: true, duration: 6000 });
}

function formatErr(e: unknown): string {
  if (e && typeof e === 'object' && 'kind' in e) {
    const k = (e as { kind: string }).kind;
    const m = (e as { message?: string }).message;
    return m ? `${k}: ${m}` : k;
  }
  return String(e);
}
