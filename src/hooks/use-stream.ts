/**
 * useStream — Manages server-owned durable streaming execution lifecycle
 *
 * Execution is completely owned by the backend RunManager & Worker pool.
 * The browser client creates a durable run via POST /api/runs, subscribes to
 * the SSE stream, projects events to the UI, and can disconnect/reconnect/refresh
 * without losing or interrupting execution.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import type { ProcessedAttachment } from '../engine/attachment-processor';
import { attachmentToContentPart } from '../engine/attachment-processor';
import { useAppStore } from '../store';
import { apiClient } from '../lib/api-client';
import { loadDesignSystemSettings } from '../design-systems/settings-repo';
import { getProjectDesignSelection, getTaskDesignExclusions } from '../design-systems/session-repo';
import { resolveParameters } from '../engine/parameter-resolver';
import { resolveEffectiveInferenceParams } from '../lib/thinking-pref';
import { MODEL_REGISTRY, findModel, resolveModelId } from '../constants/model-registry';
import { uuidv7 } from '../lib/uuid';
import { putMessages, putMessage } from '../db/messages-repo';
import { sanitizeMessageText } from '../engine/input-sanitizer';
import type { MessageNode, ContentPart, ToolCall, ToolResult, WebSearchResult, StreamBlock } from '../types/messages';
import {
  canTransitionMessage,
  transitionMessageNode,
  transitionToolCall,
  transitionToolCallBlock,
} from '../lib/message-lifecycle';
import { summarizeThought, WEB_CITATION_LABEL_PREFIX } from '../engine/timeline-builder';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { getDecryptedKey } from '../vault/vault-manager';
import { getIntelligenceSettings } from '../intelligence/settings';
import { captureBrowserMemoryPolicySnapshot, memoryPreferencesFromSnapshot } from '../memory/policy';
import { getServerCapabilities, isServerApiAvailable } from '../adapters/provider-fetch';
import { chooseExecutionRoute } from '../engine/execution-route';
import { publishResearchEvent, type LiveResearchEvent } from '../research/event-bus';
import type { PlanStep } from '../types/plan';
import { stripFallbackBlocks } from '../agent/fallback';
import { toolProtocolFor } from '../agent/tool-protocol';
import {
  markDesignSelectionVerification,
  rememberDesignRouteState,
  rememberDesignSelection,
} from '../design-systems/session-repo';
import { rememberSkillSelection, type StoredSkillEntry } from '../engine/skill-session-repo';
import {
  interactionModeMeta,
  compileTurnCapabilities,
  type InteractionMode,
} from '../lib/interaction-modes';
import {
  intelligenceEvents,
  makeExecutionEvent,
  mergeExecutionEvent,
  sourceDiscoveredEvents,
  taskFinishedEvent,
  taskProgressEvent,
  taskStartedEvent,
  toolAssemblingEvent,
  toolResultEvent,
  toolStartedEvent,
  verificationEvent,
  waitingEvent,
  webEventToExecutionEvents,
} from '../lib/execution-events';
import { isPreviewableArtifact, syncArtifactsFromText } from '../lib/artifact-sync';
import type { ArtifactType } from '../types/artifacts';
import {
  attachArtifactRefs,
  hydrateArtifactRefs,
  markArtifactsIncomplete,
  mergeCompletedArtifactRefs,
  registerArtifact,
} from '../lib/artifact-delivery';

/** Shape of an artifact as it arrives from the run stream. */
interface ArtifactPayload {
  id?: string;
  conversationId?: string;
  path?: string;
  title?: string;
  content?: string;
  type?: string;
  language?: string;
  mimeType?: string;
  size?: number;
  encoding?: string;
}
import {
  canTransitionStreamPhase,
  type StreamExecutionPhase,
} from '../engine/stream-state-machine';
import { soundManager } from '../lib/sound';
import { builtinProfile } from '../profiles/builtin';
import { loadProfileForRun } from '../profiles/session';
import type { AdaptiveDecision } from '../profiles/adaptive';
import type { AgentProfile } from '../profiles/types';
import { liveInspectorBus } from '../inspector/live';
import { SessionRecorder } from '../session/recorder';

type RunHandlers = Parameters<typeof apiClient.subscribeRun>[1];

function createMessageNode(
  overrides: Partial<MessageNode> & Pick<MessageNode, 'id' | 'conversationId' | 'parentId' | 'role' | 'content'>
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

function showToast(type: 'info' | 'success' | 'warning' | 'error', title: string): void {
  useAppStore.getState().addToast({ type, title, dismissible: true, duration: 5000 });
}

interface UseStreamReturn {
  sendWithStream: (
    conversationId: string,
    text: string,
    parentId: string | null,
    rootNodeId: string,
    attachments?: ProcessedAttachment[],
    overrideModelId?: string,
    mode?: InteractionMode
  ) => Promise<void>;
  abort: () => void;
  isStreaming: boolean;
  phase: StreamExecutionPhase;
  approveToolCall: (messageId: string, toolCallId: string) => void;
  denyToolCall: (messageId: string, toolCallId: string) => void;
}

export function useStream(): UseStreamReturn {
  const activeRunIdRef = useRef<string | null>(null);
  /** A stop request is in flight; a second click is a no-op, not a second stop. */
  const cancellingRef = useRef(false);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const streamingRef = useRef(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [phase, setPhase] = useState<StreamExecutionPhase>('idle');
  const activeAssistantIdRef = useRef<string | null>(null);
  const localApprovalResolversRef = useRef<Map<string, (approved: boolean) => void>>(new Map());

  const transitionPhase = useCallback((next: StreamExecutionPhase) => {
    setPhase((prev) => (canTransitionStreamPhase(prev, next) ? next : prev));
  }, []);

  // Recovery effect: clean up any dangling streaming state if no active stream is running
  useEffect(() => {
    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  }, []);

  const abort = useCallback(() => {
    // Cancellation is idempotent. A repeated click while the first request is
    // in flight must not reset state again, and it must not mask a failure to
    // deliver the stop.
    if (cancellingRef.current) return;
    const runId = activeRunIdRef.current;
    if (runId) {
      cancellingRef.current = true;
      void apiClient.cancelRun(runId)
        .then((delivered) => {
          if (!delivered) {
            showToast('warning', 'Stop was sent but the run server did not confirm it. The run may still be finishing.');
          }
        })
        .catch((error) => {
          console.warn('[useStream] cancelRun failed:', error);
          showToast('warning', 'Stop could not reach the run server. The run may still be executing.');
        })
        .finally(() => {
          cancellingRef.current = false;
          if (activeRunIdRef.current === runId) activeRunIdRef.current = null;
        });
    }
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
    for (const resolveApproval of localApprovalResolversRef.current.values()) {
      resolveApproval(false);
    }
    localApprovalResolversRef.current.clear();
    streamingRef.current = false;
    setIsStreaming(false);
    transitionPhase('cancelled');
    if (!runId) activeRunIdRef.current = null;

    if (activeAssistantIdRef.current) {
      const assistantId = activeAssistantIdRef.current;
      useAppStore.setState((state) => {
        const node = state.messageMap.get(assistantId);
        if (node) {
          transitionMessageNode(node, 'cancelled');
        }
      });
      const node = useAppStore.getState().messageMap.get(assistantId);
      if (node) void putMessage(node);
      activeAssistantIdRef.current = null;
    }
  }, [transitionPhase]);

  const resolveToolApprovalDecision = useCallback(
    (messageId: string, toolCallId: string, approved: boolean) => {
      let targetRunId = activeRunIdRef.current;
      useAppStore.setState((state) => {
        const node = state.messageMap.get(messageId);
        if (!node) return;
        if (!targetRunId && node.metadata?.activeRunId) {
          targetRunId = node.metadata.activeRunId;
        }
        const tc = node.toolCalls.find((t) => t.id === toolCallId);
        if (tc && transitionToolCall(tc, approved ? 'approved' : 'denied')) {
          node._clock += 1;
        }
        const block = node.blocks?.find(
          (b) => b.type === 'tool_call' && b.id === toolCallId,
        );
        if (block && block.type === 'tool_call') {
          transitionToolCallBlock(block, approved ? 'approved' : 'denied');
        }
      });

      const localResolver = localApprovalResolversRef.current.get(toolCallId);
      if (localResolver) {
        localApprovalResolversRef.current.delete(toolCallId);
        localResolver(approved);
      }

      transitionPhase(approved ? 'executing_tools' : 'thinking');
      if (targetRunId) {
        apiClient.resolveApproval(targetRunId, toolCallId, approved).catch((err) => {
          console.warn('[useStream] resolveApproval failed:', err);
          showToast('warning', 'Could not deliver approval decision to the active run.');
        });
      }
    },
    [transitionPhase],
  );

  const approveToolCall = useCallback(
    (messageId: string, toolCallId: string) => {
      resolveToolApprovalDecision(messageId, toolCallId, true);
    },
    [resolveToolApprovalDecision],
  );

  const denyToolCall = useCallback(
    (messageId: string, toolCallId: string) => {
      resolveToolApprovalDecision(messageId, toolCallId, false);
    },
    [resolveToolApprovalDecision],
  );

  const sendWithStream = useCallback(async (
    conversationId: string,
    text: string,
    parentId: string | null,
    rootNodeId: string,
    attachments?: ProcessedAttachment[],
    overrideModelId?: string,
    mode?: InteractionMode
  ): Promise<void> => {
    transitionPhase('preparing');
    const validation = sanitizeMessageText(text);
    if (!validation.valid) {
      soundManager.play('action.error');
      showToast('error', validation.error ?? 'Invalid message');
      transitionPhase('idle');
      return;
    }
    const sanitizedText = validation.sanitized;

    const store = useAppStore.getState();
    const effectiveModelId = overrideModelId || store.selectedModelId;
    const model = findModel(effectiveModelId) || findModel('gemini-3.1-flash-lite') || MODEL_REGISTRY[0];

    if (!model) {
      soundManager.play('action.error');
      showToast('error', 'No model available');
      transitionPhase('error');
      return;
    }

    const userNodeId = uuidv7();
    const actualParentId = parentId ?? rootNodeId;
    const now = Date.now();

    // Build user content with attachments
    const userContent: ContentPart[] = [{ type: 'text', text: sanitizedText }];
    const attachmentIds: string[] = [];
    if (attachments?.length) {
      for (const pa of attachments) {
        userContent.push(attachmentToContentPart(pa));
        attachmentIds.push(pa.attachment.id);
      }
    }

    const userNode = createMessageNode({
      id: userNodeId,
      conversationId,
      parentId: actualParentId,
      role: 'user',
      content: userContent,
      attachmentIds,
      timestamp: now,
    });

    const effectiveInferenceParams = resolveEffectiveInferenceParams(store.inferenceParams);
    const params = resolveParameters(effectiveInferenceParams, model);

    // The mode decides what this turn is; the model's capabilities decide how
    // much of that it can actually do. Unsupported combinations degrade — they
    // never send a request the model cannot serve.
    const activeMode = mode ?? store.interactionMode;
    // Compiled once: the request, the tool catalog and the notices all read the
    // same object, so they cannot disagree about what this turn may do.
    // The model, not just its provider, decides whether tools are possible.
    // A model that cannot call tools makes Agent mode degrade (and say so)
    // rather than run a loop it will never finish.
    const toolProtocol = toolProtocolFor({
      providerId: model.providerId,
      capabilities: model.capabilities,
    });
    const capabilities = compileTurnCapabilities({
      mode: activeMode,
      supportsWebSearch: model.capabilities.supportsWebSearch,
      supportsToolUse: toolProtocol !== 'none',
      imageOutput: model.modalities.output.includes('image'),
      legacyAgentMode: store.agentModeEnabled === true,
      legacyWebSearch: store.webSearchEnabled === true,
      legacySandbox: store.sandboxEnabled === true,
      researchDepth: store.researchDepth,
    });
    const policy = capabilities.policy;
    const webSearchEnabled = capabilities.grants.search;
    // Agent mode is a tool loop, and its tools run in the sandbox. Selecting the
    // mode is consent for that loop, so it is not silently downgraded to chat
    // just because the separate sandbox switch happens to be off. Chat keeps
    // honouring the switch (its legacy agent toggle is a different thing).
    const sandboxEnabled = capabilities.grants.sandbox;
    const effectiveSystemPrompt = [
      store.getEffectiveSystemPrompt(conversationId) || '',
      policy.directive,
    ]
      .filter(Boolean)
      .join('\n\n');
    for (const notice of capabilities.notices) {
      showToast('warning', notice.message);
    }

    // Initial assistant placeholder
    const placeholderAssistantId = uuidv7();
    const assistantNode = createMessageNode({
      id: placeholderAssistantId,
      conversationId,
      parentId: userNodeId,
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      model: model.id,
      provider: model.providerId,
      parameters: params,
      status: 'streaming',
      timestamp: now,
      executionEvents: [
        taskStartedEvent(
          placeholderAssistantId,
          `${interactionModeMeta(activeMode).activeLabel}…`,
          now,
        ),
      ],
    });

    activeAssistantIdRef.current = placeholderAssistantId;

    // Snapshot the conversation history BEFORE the new user turn and the empty
    // assistant placeholder enter the store. The server appends the current
    // prompt itself, so capturing after the insert would send it twice (plus an
    // empty assistant turn).
    const branchMessages = store.getActiveBranchMessages();

    // Wire into client message map immediately for instant feedback
    useAppStore.setState((state) => {
      let parent = state.messageMap.get(actualParentId);
      if (!parent) {
        // Find existing root node if available
        const root = Array.from(state.messageMap.values()).find((n) => n.parentId === null);
        if (root) {
          parent = root;
        } else {
          parent = createMessageNode({
            id: actualParentId,
            conversationId,
            parentId: null,
            role: 'system',
            content: [],
          });
          state.messageMap.set(actualParentId, parent);
        }
      }
      parent.childIds.push(userNodeId);
      parent.activeChildIndex = parent.childIds.length - 1;
      parent._clock += 1;
      state.messageMap.set(userNodeId, { ...userNode, childIds: [placeholderAssistantId], activeChildIndex: 0 });
      state.messageMap.set(placeholderAssistantId, assistantNode);
      state.messageMap.set(parent.id, parent);
      // A breadcrumb jump made the previous node the branch end only so the
      // user could send from it; the new turn is now the live end.
      state.activeBranchFocus = null;
    });

    soundManager.play('message.send', { dedupeKey: `send:${userNodeId}`, dedupeWindowMs: 2000 });

    // Run IndexedDB persistence, server capability probes, and key decryption concurrently
    const [, serverAvailable, serverCapsRaw, userApiKey, tavilyKey, serperKey, braveKey, googleSearchKey] = await Promise.all([
      putMessages([userNode, assistantNode]),
      isServerApiAvailable(),
      (async () => {
        try {
          return typeof getServerCapabilities === 'function' ? await getServerCapabilities() : null;
        } catch {
          return null;
        }
      })(),
      getDecryptedKey(model.providerId).catch(() => null),
      getDecryptedKey('tavily').catch(() => null),
      getDecryptedKey('serper').catch(() => null),
      getDecryptedKey('brave').catch(() => null),
      model.providerId === 'google' ? Promise.resolve(null) : getDecryptedKey('google').catch(() => null),
    ]);
    const serverCaps = {
      api: serverCapsRaw?.api ?? serverAvailable,
      geminiProxy: serverCapsRaw?.geminiProxy === true,
      geminiConfigured: serverCapsRaw?.geminiConfigured === true,
      durableRuns: serverCapsRaw?.durableRuns ?? serverAvailable,
    };
    const mergedCredentials: Record<string, string> = {};
    if (userApiKey) mergedCredentials[model.providerId] = userApiKey;
    if (tavilyKey) mergedCredentials.tavily = tavilyKey;
    if (serperKey) mergedCredentials.serper = serperKey;
    if (braveKey) mergedCredentials.brave = braveKey;
    if (googleSearchKey && !mergedCredentials.google) mergedCredentials.google = googleSearchKey;
    if (serverAvailable) {
      void apiClient
        .saveMessages([userNode, assistantNode])
        .catch((e) => console.warn('[useStream] saveMessages failed', e));
    }

    // Create server-owned durable run and await complete stream finish
    return new Promise<void>((resolve) => {
      let resolved = false;
      let serverRecorder: SessionRecorder | null = null;
      let serverRecorderClosed = false;
      const seenServerEventKeys = new Set<string>();
      const closeServerRecorder = (
        status: 'complete' | 'error' | 'aborted',
        runStatus: 'completed' | 'failed' | 'cancelled' | 'paused',
        errorText?: string,
      ) => {
        if (!serverRecorder || serverRecorderClosed) return;
        serverRecorderClosed = true;
        serverRecorder.record({
          type: 'run/status',
          status: runStatus,
          ...(errorText ? { error: errorText } : {}),
        });
        serverRecorder.finish(status);
        void serverRecorder.flush();
      };

      const finishExecution = () => {
        if (resolved) return;
        resolved = true;
        if (serverRecorder && !serverRecorderClosed) {
          serverRecorderClosed = true;
          serverRecorder.finish('complete');
          void serverRecorder.flush();
        }
        for (const resolveApproval of localApprovalResolversRef.current.values()) {
          resolveApproval(false);
        }
        localApprovalResolversRef.current.clear();
        streamingRef.current = false;
        setIsStreaming(false);
        activeRunIdRef.current = null;
        if (unsubscribeRef.current) {
          unsubscribeRef.current();
          unsubscribeRef.current = null;
        }
        resolve();
      };

      const execute = async () => {
        let terminalCuePlayed = false;
        try {
          streamingRef.current = true;
          setIsStreaming(true);
          transitionPhase('connecting');

          const usingSharedGeminiProxy =
            !userApiKey
            && model.providerId === 'google'
            && serverCaps.geminiProxy
            && serverCaps.geminiConfigured;
          const browserKeyAvailable =
            model.providerId === 'ollama'
            || Boolean(userApiKey)
            || usingSharedGeminiProxy;
          const chosenRoute = usingSharedGeminiProxy && activeMode !== 'research'
            ? 'browser'
            : chooseExecutionRoute({
                serverAvailable,
                durableRunsAvailable: serverCaps.durableRuns,
                sandboxEnabled,
                browserKeyAvailable,
              });
          const route = activeMode === 'research'
            ? (serverAvailable && serverCaps.durableRuns && !usingSharedGeminiProxy ? 'server' : 'browser')
            : chosenRoute;
          const profileMode = store.profileMode ?? 'adaptive';
          const taskOverrideProfileId = store.taskProfileOverrides?.[conversationId] ?? null;
          const requestedManualProfileId =
            taskOverrideProfileId || (profileMode === 'manual' ? store.selectedProfileId : null);
          const previousAdaptiveDecision = liveInspectorBus.getLatestAdaptiveDecision(conversationId);
          let customProfileSnapshot: AgentProfile | undefined;
          if (requestedManualProfileId && !builtinProfile(requestedManualProfileId)) {
            const loaded = await loadProfileForRun(requestedManualProfileId).catch(() => null);
            if (loaded && loaded.id === requestedManualProfileId && loaded.origin !== 'builtin') {
              customProfileSnapshot = loaded;
            }
          }

          let runId: string | null = null;
          if (route === 'server') {
            try {
              const created = await apiClient.createRun({
                conversationId,
                type: policy.runType,
                config: {
                  modelId: model.id,
                  providerId: model.providerId,
                  // Send only the user's explicit overrides. The server resolves
                  // them against this model's declared defaults, so a client
                  // snapshot can never shadow the registry.
                  parameters: effectiveInferenceParams,
                  design: loadDesignSystemSettings(),
                  designProject: (() => { const sel = getProjectDesignSelection(conversationId); return sel ? { id: sel.id, contentHash: sel.contentHash } : null; })(),
                  designExcludeIds: getTaskDesignExclusions(conversationId),
                  sandboxEnabled,
                  agentMode: policy.agentMode,
                  webSearchEnabled: activeMode === 'research' ? true : webSearchEnabled,
                  ...(() => {
                    const memoryPolicySnapshot = captureBrowserMemoryPolicySnapshot(store);
                    return {
                      memoryEnabled: memoryPolicySnapshot.enabled,
                      memoryMaxChars: store.memoryMaxChars,
                      memoryPolicySnapshot,
                      memoryPreferences: memoryPreferencesFromSnapshot(memoryPolicySnapshot),
                    };
                  })(),
                  skillLoadingMode: store.skillLoadingMode ?? 'progressive',
                  profileId: requestedManualProfileId || store.selectedProfileId,
                  profileMode,
                  ...(taskOverrideProfileId ? { taskOverrideProfileId } : {}),
                  ...(customProfileSnapshot ? { profileSnapshot: customProfileSnapshot } : {}),
                  ...(previousAdaptiveDecision ? { previousAdaptiveDecision } : {}),
                  ...(policy.researchProfile ? { researchProfile: policy.researchProfile } : {}),
                  systemPrompt: effectiveSystemPrompt,
                  // The user's adaptive-intelligence switches are saved per
                  // device; send them with the run so a durable turn learns and
                  // improves under the same policy as a local one.
                  intelligence: getIntelligenceSettings(),
                  apiKey: userApiKey || undefined,
                  credentials: Object.keys(mergedCredentials).length > 0 ? mergedCredentials : undefined,
                },
                input: {
                  text: sanitizedText,
                  parentId: userNodeId,
                  rootNodeId,
                  placeholderMessageId: placeholderAssistantId,
                  attachments,
                  history: branchMessages,
                },
              });
              runId = created.runId;
              activeRunIdRef.current = runId;
              serverRecorder = new SessionRecorder(conversationId, {
                runId,
                turnId: placeholderAssistantId,
              });
              serverRecorder.start(sanitizedText);
              serverRecorder.record({ type: 'run/status', status: 'running' });
              useAppStore.setState((state) => {
                const node = state.messageMap.get(placeholderAssistantId);
                if (node) {
                  node.metadata = { ...node.metadata, activeRunId: runId ?? undefined };
                }
              });
            } catch (createErr) {
              const isEndpointFallback =
                createErr instanceof TypeError
                || Boolean(
                  createErr
                  && typeof createErr === 'object'
                  && (createErr as { isEndpointUnavailable?: unknown }).isEndpointUnavailable === true,
                )
                || (createErr instanceof Error
                  && /HTML error page \((?:200|403|404|405|501|502|503|504)\)|DURABLE_RUNS_UNAVAILABLE/i.test(createErr.message));
              const canFallbackToBrowser =
                isEndpointFallback
                && (activeMode === 'research'
                  ? browserKeyAvailable
                  : (browserKeyAvailable || model.providerId === 'google'));
              if (!canFallbackToBrowser) {
                throw createErr;
              }
              console.warn('[useStream] Falling back to browser execution after createRun error:', createErr);
              runId = null;
              activeRunIdRef.current = null;
            }
          }

          let currentAssistantId = placeholderAssistantId;
          const toolStartTimes = new Map<string, number>();
          let receivedCuePlayed = false;
          let awaitingApprovalNotified = false;
          const isAgentCue = () =>
            activeMode === 'agent' || awaitingApprovalNotified || toolStartTimes.size > 0;

          const maybePlayReceivedCue = () => {
            if (receivedCuePlayed) return;
            receivedCuePlayed = true;
            const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            if (hidden || Date.now() - now >= 1200) {
              soundManager.play('message.received', {
                dedupeKey: `recv:${placeholderAssistantId}`,
                dedupeWindowMs: 60000,
                allowWhenHidden: true,
              });
            }
          };

          // Subscribe to Server-Sent Events stream with high-performance 60fps micro-batching
          let pendingText = '';
          let pendingThinking = '';
          let lastSummarizedThinking = '';
          let cachedThinkingSummary = '';
          let rafId: number | null = null;
          let hasPendingUpdate = false;

          const getThinkingSummary = () => {
            if (pendingThinking !== lastSummarizedThinking) {
              lastSummarizedThinking = pendingThinking;
              cachedThinkingSummary = summarizeThought(pendingThinking);
            }
            return cachedThinkingSummary;
          };

          const applyStreamingUpdate = () => {
            const summary = pendingThinking ? getThinkingSummary() : '';
            useAppStore.setState((state) => {
              const node = state.messageMap.get(currentAssistantId);
              if (node) {
                node.content = [{ type: 'text', text: pendingText }];
                if (pendingThinking) node.thinkingContent = pendingThinking;
                if (!node.blocks) node.blocks = [];
                const textBlock = node.blocks.find((block) => block.type === 'text');
                if (textBlock && textBlock.type === 'text') textBlock.text = pendingText;
                else if (pendingText) node.blocks.push({ type: 'text', id: uuidv7(), text: pendingText });
                const thinkingBlock = node.blocks.find((block) => block.type === 'think');
                if (thinkingBlock && thinkingBlock.type === 'think' && pendingThinking) {
                  thinkingBlock.content = pendingThinking;
                  thinkingBlock.summary = summary;
                } else if (pendingThinking) {
                  node.blocks.unshift({ type: 'think', id: uuidv7(), content: pendingThinking, summary, status: 'running' });
                }
                if (canTransitionMessage(node.status, 'streaming')) {
                  transitionMessageNode(node, 'streaming');
                }
                node._clock += 1;
              }
            });
          };

          const flushUpdate = () => {
            rafId = null;
            if (!hasPendingUpdate) return;
            hasPendingUpdate = false;
            applyStreamingUpdate();
          };

          const scheduleFlush = () => {
            hasPendingUpdate = true;
            if (rafId === null) {
              rafId = requestAnimationFrame(flushUpdate);
            }
          };

          const flushImmediate = () => {
            if (rafId !== null) {
              cancelAnimationFrame(rafId);
              rafId = null;
            }
            hasPendingUpdate = false;
            applyStreamingUpdate();
          };

          const handlers: RunHandlers = {
            onEvent: (event) => {
              const serverSeqKey =
                serverRecorder && runId
                  ? (event.sequence != null
                      ? `${runId}:${event.sequence}`
                      : event.id
                        ? `${runId}:${event.id}`
                        : null)
                  : null;
              const isFreshServerEvent = !serverSeqKey || !seenServerEventKeys.has(serverSeqKey);
              if (serverSeqKey) seenServerEventKeys.add(serverSeqKey);

              if (event.type === 'message_start') {
                const serverMsgId = event.payload.messageId as string;
                if (serverMsgId && serverMsgId !== currentAssistantId) {
                  // Remap to server-authoritative message ID
                  useAppStore.setState((state) => {
                    const old = state.messageMap.get(currentAssistantId);
                    if (old) {
                      state.messageMap.delete(currentAssistantId);
                      old.id = serverMsgId;
                      old.branchId = serverMsgId;
                      state.messageMap.set(serverMsgId, old);
                      const parent = state.messageMap.get(userNodeId);
                      if (parent) {
                        parent.childIds = [serverMsgId];
                        parent.activeChildIndex = 0;
                        parent._clock += 1;
                      }
                    }
                  });

                  currentAssistantId = serverMsgId;
                  activeAssistantIdRef.current = serverMsgId;
                }
              } else if (event.type === 'text_delta') {
                const delta = (event.payload.delta as string) || '';
                const full = event.payload.fullText as string;
                pendingText = full !== undefined ? full : pendingText + delta;
                if (delta || full) {
                  maybePlayReceivedCue();
                }
                transitionPhase('streaming_text');
                scheduleFlush();
              } else if (event.type === 'thinking_delta') {
                const delta = (event.payload.delta as string) || '';
                const full = event.payload.fullThinking as string;
                pendingThinking = full !== undefined ? full : pendingThinking + delta;
                transitionPhase('thinking');
                scheduleFlush();
              } else if (event.type === 'plan_updated') {
                // The run's one plan: the model's `update_plan` steps when it
                // published a plan, otherwise the task runtime's fallback steps.
                // Both arrive as this event so the panel never mixes two plans.
                const steps = event.payload.steps as PlanStep[] | undefined;
                const planId = typeof event.payload.planId === 'string' ? event.payload.planId : undefined;
                const revision = typeof event.payload.revision === 'number' ? event.payload.revision : undefined;
                if (Array.isArray(steps) && steps.length > 0) {
                  useAppStore.getState().setPlan(steps, conversationId, {
                    ...(planId ? { planId } : {}),
                    ...(revision !== undefined ? { revision } : {}),
                  });
                }
              } else if (event.type === 'skills_selected') {
                const mode = event.payload.mode === 'inline' ? 'inline' : 'progressive';
                const rawSelected = Array.isArray(event.payload.selected)
                  ? (event.payload.selected as Array<{ id: string; name: string; hash: string }>)
                  : [];
                const comp = event.payload.composition as {
                  phases?: Array<{
                    id: string;
                    name: string;
                    phase: string;
                    score: number;
                    confidence?: number;
                    matchKind?: string;
                    matchedCues?: string[];
                    reasons?: string[];
                    explicit?: boolean;
                    tokens?: number;
                  }>;
                  conflicts?: Array<{ skillIds: [string, string]; topic: string; resolution: string; keptBoth: boolean }>;
                  omitted?: Array<{ id: string; name: string; reason: string; score: number }>;
                  sharedResources?: string[];
                  tokenEstimate?: number;
                  tokenBudget?: number;
                } | null | undefined;
                const phaseMap = new Map((comp?.phases ?? []).map((p) => [p.id, p]));
                const selected: StoredSkillEntry[] = rawSelected.map((s) => {
                  const meta = phaseMap.get(s.id);
                  return {
                    id: s.id,
                    name: s.name,
                    hash: s.hash,
                    phase: meta?.phase ?? 'implementation',
                    score: meta?.score ?? 0,
                    ...(typeof meta?.confidence === 'number' ? { confidence: meta.confidence } : {}),
                    ...(typeof meta?.matchKind === 'string' ? { matchKind: meta.matchKind } : {}),
                    ...(Array.isArray(meta?.matchedCues) ? { matchedCues: meta.matchedCues } : {}),
                    ...(Array.isArray(meta?.reasons) ? { reasons: meta.reasons } : {}),
                    ...(typeof meta?.explicit === 'boolean' ? { explicit: meta.explicit } : {}),
                    ...(typeof meta?.tokens === 'number' ? { tokens: meta.tokens } : {}),
                  };
                });
                rememberSkillSelection(conversationId, {
                  mode,
                  selected,
                  ...(Array.isArray(comp?.conflicts) ? { conflicts: comp.conflicts } : {}),
                  ...(Array.isArray(comp?.omitted) ? { omitted: comp.omitted } : {}),
                  ...(Array.isArray(event.payload.rejected)
                    ? { rejected: event.payload.rejected as Array<{ id: string; reason: string }> }
                    : {}),
                  ...(Array.isArray(comp?.sharedResources) ? { sharedResources: comp.sharedResources } : {}),
                  ...(typeof comp?.tokenEstimate === 'number' ? { tokenEstimate: comp.tokenEstimate } : {}),
                  ...(typeof comp?.tokenBudget === 'number' ? { tokenBudget: comp.tokenBudget } : {}),
                  ...(typeof event.payload.reasoning === 'string' ? { reasoning: event.payload.reasoning } : {}),
                  updatedAt: Date.now(),
                });
              } else if (event.type === 'design_systems_selected') {
                const selected = event.payload.selected as
                  | Array<{
                      id: string;
                      name: string;
                      hash: string;
                      sections: string[];
                      confidence?: number;
                      loadScope?: string;
                      reasonCodes?: string[];
                      matchedAlias?: string;
                      matchedAxes?: string[];
                      fuzzyMatch?: boolean;
                    }>
                  | undefined;
                const first = selected?.[0];
                const secondarySystems = (selected ?? []).slice(1).map((entry) => ({
                  id: entry.id,
                  name: entry.name,
                  contentHash: entry.hash,
                  sections: entry.sections,
                  ...(typeof entry.confidence === 'number' ? { confidence: entry.confidence } : {}),
                  ...(typeof entry.loadScope === 'string' ? { loadScope: entry.loadScope } : {}),
                  ...(Array.isArray(entry.matchedAxes) ? { matchedAxes: entry.matchedAxes } : {}),
                }));
                const antiTargets = Array.isArray(event.payload.antiTargets)
                  ? (event.payload.antiTargets as string[]).filter((e): e is string => typeof e === 'string')
                  : [];
                const excluded = Array.isArray(event.payload.excluded)
                  ? (event.payload.excluded as Array<{ designSystemId: string; reason: string }>)
                  : [];
                const recommendations = Array.isArray(event.payload.recommendations)
                  ? (event.payload.recommendations as Array<{
                      id: string;
                      name: string;
                      category?: string;
                      score: number;
                      matchedTerms: string[];
                    }>)
                  : [];
                const needsClarification = Boolean(event.payload.needsClarification);
                rememberDesignSelection(
                  conversationId,
                  first
                    ? {
                        id: first.id,
                        contentHash: first.hash,
                        name: first.name,
                        intent: event.payload.intent as string,
                        sections: first.sections,
                        tokenEstimate: event.payload.tokenEstimate as number,
                        explanation: event.payload.explanation as string,
                        ...(secondarySystems.length > 0 ? { secondarySystems } : {}),
                        ...(typeof first.confidence === 'number' ? { confidence: first.confidence } : {}),
                        ...(typeof first.loadScope === 'string' ? { loadScope: first.loadScope } : {}),
                        ...(Array.isArray(first.reasonCodes) ? { reasonCodes: first.reasonCodes } : {}),
                        ...(typeof first.matchedAlias === 'string' ? { matchedAlias: first.matchedAlias } : {}),
                        ...(Array.isArray(first.matchedAxes) ? { matchedAxes: first.matchedAxes } : {}),
                        ...(first.fuzzyMatch ? { fuzzyMatch: true } : {}),
                        ...(event.payload.surface !== undefined ? { surface: event.payload.surface as string | null } : {}),
                        ...(Array.isArray(event.payload.secondarySurfaces)
                          ? { secondarySurfaces: event.payload.secondarySurfaces as string[] }
                          : {}),
                        ...(needsClarification ? { needsClarification: true } : {}),
                        ...(antiTargets.length > 0 ? { antiTargets } : {}),
                        ...(excluded.length > 0 ? { excluded } : {}),
                        ...(event.payload.omittedSections && typeof event.payload.omittedSections === 'object'
                          ? { omittedSections: event.payload.omittedSections as Record<string, string[]> }
                          : {}),
                        ...(Array.isArray(event.payload.palette)
                          ? { palette: event.payload.palette.filter((entry): entry is string => typeof entry === 'string') }
                          : {}),
                        ...(typeof event.payload.constraintSummary === 'string'
                          ? { constraintSummary: event.payload.constraintSummary }
                          : {}),
                      }
                    : null,
                );
                if (!first) {
                  const hasSignals = recommendations.length > 0 || antiTargets.length > 0 || excluded.length > 0 || needsClarification;
                  rememberDesignRouteState(
                    conversationId,
                    hasSignals
                      ? {
                          intent: String(event.payload.intent ?? 'none'),
                          surface: (event.payload.surface as string | null | undefined) ?? null,
                          explanation: typeof event.payload.explanation === 'string' ? event.payload.explanation : undefined,
                          ...(antiTargets.length > 0 ? { antiTargets } : {}),
                          ...(excluded.length > 0 ? { excluded } : {}),
                          ...(recommendations.length > 0 ? { recommendations } : {}),
                          ...(needsClarification ? { needsClarification: true } : {}),
                        }
                      : null,
                  );
                }
              } else if (event.type === 'design_systems_verified') {
                const verdict = event.payload.verdict === 'pass' || event.payload.verdict === 'needs_changes' || event.payload.verdict === 'skipped'
                  ? event.payload.verdict
                  : 'skipped';
                markDesignSelectionVerification(conversationId, {
                  verdict,
                  findings: typeof event.payload.findings === 'number' && Number.isFinite(event.payload.findings)
                    ? event.payload.findings
                    : 0,
                  summary: typeof event.payload.summary === 'string' ? event.payload.summary : '',
                });
              } else if (event.type === 'tool_call_start') {
                const tc = event.payload.toolCall as ToolCall;
                if (tc) {
                  if (serverRecorder && isFreshServerEvent) {
                    serverRecorder.handle({ type: 'tool_call', call: tc });
                  }
                  if (!toolStartTimes.has(tc.id)) toolStartTimes.set(tc.id, Date.now());
                  transitionPhase(
                    tc.status === 'pending_approval' ? 'awaiting_approval' : 'executing_tools',
                  );
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      const existingIdx = node.toolCalls.findIndex((t) => t.id === tc.id);
                      if (existingIdx >= 0) node.toolCalls[existingIdx] = tc;
                      else node.toolCalls.push(tc);

                      if (!node.blocks) node.blocks = [];
                      const existingBlock = node.blocks.find((b) => b.type === 'tool_call' && b.id === tc.id);
                      if (!existingBlock) {
                        node.blocks.push({
                          type: 'tool_call',
                          id: tc.id,
                          toolName: tc.toolName,
                          title: tc.toolName,
                          arguments: tc.arguments,
                          status: tc.status === 'pending_approval' ? 'pending_approval' : 'executing',
                        });
                      }
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        toolStartedEvent(
                          tc,
                          currentAssistantId,
                          toolStartTimes.get(tc.id) ?? Date.now(),
                        ),
                      );
                      node._clock += 1;
                    }
                  });
                }
              } else if (event.type === 'tool_approval_required') {
                const toolCallId = String(event.payload.toolCallId ?? '');
                const toolName = String(event.payload.toolName ?? 'tool');
                const reason = String(event.payload.reason ?? `Waiting for approval to run ${toolName}`);
                if (toolCallId) {
                  awaitingApprovalNotified = true;
                  soundManager.play('agent.approval', {
                    dedupeKey: `approval:${toolCallId}`,
                    dedupeWindowMs: 30000,
                    allowWhenHidden: true,
                  });
                  transitionPhase('awaiting_approval');
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (!node) return;
                    const existingTc = node.toolCalls.find((t) => t.id === toolCallId);
                    if (existingTc) {
                      transitionToolCall(existingTc, 'pending_approval');
                    } else {
                      node.toolCalls.push({
                        id: toolCallId,
                        toolName,
                        arguments: {},
                        status: 'pending_approval',
                      });
                    }
                    if (!node.blocks) node.blocks = [];
                    const block = node.blocks.find((b) => b.type === 'tool_call' && b.id === toolCallId);
                    if (block && block.type === 'tool_call') {
                      transitionToolCallBlock(block, 'pending_approval');
                    } else {
                      node.blocks.push({
                        type: 'tool_call',
                        id: toolCallId,
                        toolName,
                        title: toolName,
                        arguments: existingTc?.arguments ?? {},
                        status: 'pending_approval',
                      });
                    }
                    node.executionEvents = mergeExecutionEvent(
                      node.executionEvents ?? [],
                      waitingEvent(currentAssistantId, reason, Date.now()),
                    );
                    node._clock += 1;
                  });
                }
              } else if (event.type === 'tool_approval_resolved') {
                const toolCallId = String(event.payload.toolCallId ?? '');
                const approved = event.payload.approved === true;
                awaitingApprovalNotified = false;
                transitionPhase(approved ? 'executing_tools' : 'thinking');
                if (toolCallId) {
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (!node) return;
                    const tc = node.toolCalls.find((t) => t.id === toolCallId);
                    if (tc) {
                      transitionToolCall(tc, approved ? 'approved' : 'denied');
                    }
                    const block = node.blocks?.find((b) => b.type === 'tool_call' && b.id === toolCallId);
                    if (block && block.type === 'tool_call') {
                      if (approved) {
                        if (block.status === 'pending_approval') transitionToolCallBlock(block, 'approved');
                        transitionToolCallBlock(block, 'executing');
                      } else {
                        transitionToolCallBlock(block, 'denied');
                      }
                    }
                    node._clock += 1;
                  });
                }
              } else if (event.type === 'tool_call_result') {
                const res = event.payload.result as ToolResult;
                if (res) {
                  if (serverRecorder && isFreshServerEvent) {
                    serverRecorder.handle({ type: 'tool_result', callId: res.toolCallId, result: res });
                  }
                  const art = res.artifact as ArtifactPayload | undefined;
                  if (art && art.content && (art.title || art.path)) {
                    const artifactId = registerArtifact({
                      conversationId: art.conversationId || conversationId,
                      messageNodeId: currentAssistantId,
                      path: art.path || art.title || '',
                      content: art.content,
                      type: art.type as ArtifactType | undefined,
                      language: art.language,
                      mimeType: art.mimeType,
                      size: art.size,
                      encoding: art.encoding === 'base64' ? 'base64' : 'utf8',
                      externalId: art.id,
                      activate: true,
                    });
                    attachArtifactRefs(currentAssistantId, [artifactId]);
                    if (art.type && isPreviewableArtifact(art.type as ArtifactType)) {
                      useAppStore.getState().setCanvasOpen(true);
                    }
                  }

                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      const tc = node.toolCalls.find((t) => t.id === res.toolCallId);
                      if (tc) transitionToolCall(tc, res.isError ? 'failed' : 'completed');
                      node.toolResults.push(res);
                      const finishedAt = Date.now();
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        toolResultEvent(
                          tc,
                          res,
                          currentAssistantId,
                          finishedAt,
                          toolStartTimes.get(res.toolCallId),
                        ),
                      );
                      for (const source of sourceDiscoveredEvents(
                        res,
                        currentAssistantId,
                        finishedAt,
                      )) {
                        node.executionEvents = mergeExecutionEvent(
                          node.executionEvents,
                          source,
                        );
                      }

                      if (node.blocks) {
                        const targetBlock = node.blocks.find((b) => b.type === 'tool_call' && b.id === res.toolCallId);
                        if (targetBlock && targetBlock.type === 'tool_call') {
                          transitionToolCallBlock(targetBlock, res.isError ? 'failed' : 'completed');
                          targetBlock.output = typeof res.output === 'object' ? JSON.stringify(res.output, null, 2) : String(res.output);
                        }
                      }
                      node._clock += 1;
                    }
                  });
                }
              } else if (event.type === 'run_progress') {
                // The server reports progress in several shapes. Only live
                // research events were rendered, so an Agent Mode run looked
                // frozen while its plan steps advanced, and a task that failed
                // verification finished without a word.
                const payload = event.payload as {
                  research?: LiveResearchEvent;
                  web?: import('../web/types').WebEvent;
                  stepId?: unknown;
                  stepTitle?: unknown;
                  status?: unknown;
                  message?: unknown;
                  issues?: unknown;
                  toolCallId?: unknown;
                  toolName?: unknown;
                  argumentsChars?: unknown;
                };
                if (payload.research?.runId) {
                  publishResearchEvent(payload.research, conversationId);
                } else if (payload.web) {
                  const mapped = webEventToExecutionEvents(payload.web, currentAssistantId, Date.now());
                  if (mapped.length > 0) {
                    useAppStore.setState((state) => {
                      const node = state.messageMap.get(currentAssistantId);
                      if (!node) return;
                      for (const item of mapped) {
                        node.executionEvents = mergeExecutionEvent(node.executionEvents ?? [], item);
                      }
                      node._clock += 1;
                    });
                  }
                } else if (typeof payload.stepId === 'string' && payload.stepId) {
                  const stepId = payload.stepId;
                  const title = String(payload.stepTitle ?? payload.message ?? stepId);
                  const status = String(payload.status ?? 'running');
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        taskProgressEvent(currentAssistantId, stepId, status, title),
                      );
                      node._clock += 1;
                    }
                  });
                } else if (Array.isArray(payload.issues)) {
                  // The Agent task verdict: `issues` is empty only when the run's
                  // own reward gate certified the output.
                  const issues = payload.issues.map((issue) => String(issue));
                  const detail = issues.join('; ') || String(payload.message ?? '');
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        verificationEvent(
                          currentAssistantId,
                          issues.length === 0 ? 'success' : 'failed',
                          detail || undefined,
                        ),
                      );
                      node._clock += 1;
                    }
                  });
                } else if (payload.status === 'provider_retry' || payload.status === 'llm_stalled') {
                  // The run is waiting on the provider, not frozen. Without this
                  // the UI looked stuck on the active step with no explanation.
                  const detail = String(payload.message ?? 'The provider is not responding; retrying.');
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        waitingEvent(currentAssistantId, detail, Date.now()),
                      );
                      node._clock += 1;
                    }
                  });
                } else if (payload.status === 'p1_profile' && serverRecorder && isFreshServerEvent) {
                  const p = event.payload as Record<string, unknown>;
                  serverRecorder.record({
                    type: 'profile/selected',
                    profileId: String(p.profileId ?? 'general'),
                    profileVersion: Number(p.profileVersion ?? 1),
                    fingerprint: String(p.profileFingerprint ?? ''),
                    effective: String(p.effective ?? ''),
                  });
                } else if (payload.status === 'adaptive_decision' && serverRecorder && isFreshServerEvent) {
                  const p = event.payload as { decision?: AdaptiveDecision };
                  if (p.decision) {
                    serverRecorder.record({ type: 'profile/adaptive_decision', decision: p.decision });
                  }
                } else if (payload.status === 'p1_route' && serverRecorder && isFreshServerEvent) {
                  const p = event.payload as Record<string, unknown>;
                  serverRecorder.record({
                    type: 'model/route',
                    requested: String(p.requested ?? 'auto'),
                    physical: String(p.physical ?? ''),
                    providerId: String(p.providerId ?? ''),
                    modelId: String(p.modelId ?? ''),
                    reason: String(p.reason ?? ''),
                  });
                } else if (payload.status === 'p1_context' && serverRecorder && isFreshServerEvent) {
                  const p = event.payload as Record<string, unknown>;
                  serverRecorder.record({
                    type: 'context/snapshot',
                    branchId: String(p.branchId ?? 'main'),
                    leafId: String(p.leafId ?? currentAssistantId),
                    epoch: Number(p.epoch ?? 0),
                    modelKey: String(p.modelKey ?? ''),
                    usableWindow: Number(p.usableWindow ?? 0),
                    totalTokens: Number(p.totalTokens ?? 0),
                    method: p.method === 'exact' || p.method === 'reported' ? 'exact' : p.method === 'unknown' ? 'unknown' : 'estimated',
                    pressure: Number(p.pressure ?? 0),
                    byKind: (p.byKind as Record<string, number>) ?? {},
                    warnings: Array.isArray(p.warnings) ? p.warnings.map(String) : [],
                  });
                } else if (payload.status === 'p1_usage' && serverRecorder && isFreshServerEvent) {
                  const p = event.payload as Record<string, unknown>;
                  serverRecorder.record({
                    type: 'usage/request',
                    requestId: String(p.requestId ?? `${runId}:usage`),
                    modelKey: String(p.modelKey ?? ''),
                    inputTokens: Number(p.inputTokens ?? 0),
                    outputTokens: Number(p.outputTokens ?? 0),
                    ...(typeof p.cacheReadTokens === 'number' ? { cacheReadTokens: p.cacheReadTokens } : {}),
                    durationMs: Number(p.durationMs ?? 0),
                    retries: Number(p.retries ?? 0),
                  });
                } else if (payload.status === 'p1_verification' && serverRecorder && isFreshServerEvent) {
                  const p = event.payload as Record<string, unknown>;
                  const vs = p.verificationStatus;
                  if (vs === 'passed' || vs === 'failed' || vs === 'skipped' || vs === 'started') {
                    serverRecorder.record({
                      type: 'verification/status',
                      status: vs,
                      issues: Array.isArray(p.issues) ? p.issues.map(String) : [],
                      ...(typeof p.summary === 'string' ? { summary: p.summary } : {}),
                    });
                  }
                } else if (payload.status === 'tool_assembling') {
                  const toolCallId = String(payload.toolCallId ?? '');
                  const toolName = String(payload.toolName ?? 'tool');
                  if (toolCallId) {
                    useAppStore.setState((state) => {
                      const node = state.messageMap.get(currentAssistantId);
                      if (node) {
                        node.executionEvents = mergeExecutionEvent(
                          node.executionEvents ?? [],
                          toolAssemblingEvent(currentAssistantId, toolCallId, toolName, Date.now()),
                        );
                        node._clock += 1;
                      }
                    });
                  }
                } else if (payload.status === 'waiting_for_approval') {
                  if (!awaitingApprovalNotified) {
                    awaitingApprovalNotified = true;
                    soundManager.play('agent.approval', {
                      dedupeKey: `approval:${placeholderAssistantId}:progress`,
                      dedupeWindowMs: 15000,
                      allowWhenHidden: true,
                    });
                  }
                  transitionPhase('awaiting_approval');
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        waitingEvent(
                          currentAssistantId,
                          String(payload.message ?? 'Waiting for approval'),
                          Date.now(),
                        ),
                      );
                      node._clock += 1;
                    }
                  });
                }
              } else if (event.type === 'intelligence') {
                // Durable runs persist the same activity; render it identically.
                const mapped = intelligenceEvents(
                  event.payload.intelligence as import('../intelligence/types').IntelligenceEvent,
                  currentAssistantId,
                );
                if (mapped.length > 0) {
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (!node) return;
                    for (const item of mapped) {
                      node.executionEvents = mergeExecutionEvent(node.executionEvents ?? [], item);
                    }
                    node._clock += 1;
                  });
                }
              } else if (event.type === 'artifact') {
                const art = event.payload.artifact as ArtifactPayload | undefined;
                if (art && art.content && (art.title || art.path)) {
                  const artifactId = registerArtifact({
                    conversationId: art.conversationId || conversationId,
                    messageNodeId: currentAssistantId,
                    path: art.path || art.title || '',
                    content: art.content,
                    type: art.type as ArtifactType | undefined,
                    language: art.language,
                    mimeType: art.mimeType,
                    size: art.size,
                    encoding: art.encoding === 'base64' ? 'base64' : 'utf8',
                    externalId: art.id,
                    activate: true,
                  });
                  attachArtifactRefs(currentAssistantId, [artifactId]);
                  if (art.type && isPreviewableArtifact(art.type as ArtifactType)) {
                    useAppStore.getState().setCanvasOpen(true);
                  }
                }
              } else if (event.type === 'citation') {
                const citation = event.payload.citation as WebSearchResult;
                if (citation) {
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      node.webSearchResults.push(citation);
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        makeExecutionEvent({
                          id: `source:${currentAssistantId}:citation:${citation.url || node.webSearchResults.length}`,
                          kind: 'source_discovered',
                          executionId: currentAssistantId,
                          label: 'Source',
                          detail: citation.title || citation.url,
                          at: Date.now(),
                          status: 'info',
                          metadata: { url: citation.url, source: citation.source },
                        }),
                      );
                      if (!node.blocks) node.blocks = [];
                      node.blocks.push({
                        type: 'context',
                        id: uuidv7(),
                        label: `${WEB_CITATION_LABEL_PREFIX} ${citation.title || citation.url}`,
                        source: citation.url,
                      });
                      node._clock += 1;
                    }
                  });
                }
              } else if (event.type === 'task_progress') {
                const stepId = String(event.payload.stepId ?? '');
                const title = String(event.payload.title ?? stepId);
                const status = String(event.payload.status ?? 'running');
                if (stepId) {
                  useAppStore.setState((state) => {
                    const node = state.messageMap.get(currentAssistantId);
                    if (node) {
                      node.executionEvents = mergeExecutionEvent(
                        node.executionEvents ?? [],
                        taskProgressEvent(currentAssistantId, stepId, status, title),
                      );
                      node._clock += 1;
                    }
                  });
                }
              } else if ((event.type as unknown as string) === 'watchdog_handoff') {
                useAppStore.setState((state) => {
                  const node = state.messageMap.get(currentAssistantId);
                  if (node) {
                    node.executionEvents = mergeExecutionEvent(
                      node.executionEvents ?? [],
                      waitingEvent(
                        currentAssistantId,
                        'Switching to a fallback model',
                        Date.now(),
                      ),
                    );
                    node._clock += 1;
                  }
                });
              } else if (event.type === 'message_complete') {
                transitionPhase('finalizing');
                const finalMsg = event.payload.message as MessageNode;
                if (finalMsg) {
                  // A call rendered as text can be paused on screen while the
                  // run finishes; never adopt the scaffolding as the answer.
                  pendingText = stripFallbackBlocks(pendingText);
                  const finalTxt = (finalMsg.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text;
                  /*
                   * The streamed answer is already on screen. A final message
                   * whose closing turn produced no prose arrives with empty
                   * text; adopting it would wipe the answer and make a finished
                   * run look like a provider failure.
                   */
                  if (finalTxt !== undefined && (finalTxt.trim().length > 0 || !pendingText.trim())) {
                    pendingText = finalTxt;
                  } else if (finalTxt !== undefined && pendingText.trim()) {
                    finalMsg.content = [{ type: 'text', text: pendingText }];
                  }
                  if (pendingText.trim().length > 0) {
                    maybePlayReceivedCue();
                  }
                  if (finalMsg.thinkingContent) pendingThinking = finalMsg.thinkingContent;
                  flushImmediate();
                  useAppStore.setState((state) => {
                    const existing =
                      state.messageMap.get(finalMsg.id) ??
                      state.messageMap.get(currentAssistantId);
                    if (existing?.executionEvents?.length) {
                      finalMsg.executionEvents = existing.executionEvents;
                    }
                    /*
                     * The authoritative message carries the server's artifact
                     * ids; the placeholder carries the local ids registered
                     * while the run streamed. Keeping only one list is how
                     * delivered files disappeared at completion, so both are
                     * kept, mapped to local ids, without duplicates.
                     */
                    finalMsg.artifactRefs = mergeCompletedArtifactRefs(
                      existing?.artifactRefs ?? [],
                      finalMsg.artifactRefs ?? [],
                    );
                    finalMsg._clock = Math.max(finalMsg._clock ?? 0, (existing?._clock ?? 0) + 1);
                    state.messageMap.set(finalMsg.id, finalMsg);
                  });
                  void putMessages([finalMsg]);
                  // A reopened conversation can hold refs whose content this
                  // client never streamed; fetch those from the durable store.
                  void hydrateArtifactRefs(finalMsg.artifactRefs);
                  if (finalMsg.metadata?.truncated) {
                    showToast('warning', 'The reply hit the model\'s output limit and was cut off. Raise Max Tokens or continue the answer.');
                  }
                  syncArtifactsFromText({
                    conversationId,
                    messageNodeId: finalMsg.id,
                    text:
                      (finalMsg.content.find((c) => c.type === 'text') as
                        | { text: string }
                        | undefined)?.text ?? '',
                  });
                }
              } else if (
                event.type === 'run_completed' ||
                event.type === 'run_failed' ||
                event.type === 'run_cancelled' ||
                event.type === 'run_paused'
              ) {
                const runStatus =
                  event.type === 'run_failed'
                    ? 'failed'
                    : event.type === 'run_completed'
                      ? 'completed'
                      : event.type === 'run_paused'
                        ? 'paused'
                        : 'cancelled';
                const errText = typeof (event.payload as { error?: unknown })?.error === 'string'
                  ? (event.payload as { error: string }).error
                  : undefined;
                closeServerRecorder(
                  event.type === 'run_failed' ? 'error' : event.type === 'run_completed' ? 'complete' : 'aborted',
                  runStatus,
                  errText,
                );
                transitionPhase(
                  event.type === 'run_failed'
                    ? 'error'
                    : event.type === 'run_completed'
                      ? 'completed'
                      : 'cancelled',
                );
                flushImmediate();
                // The browser run has no `message_complete` event, so a call
                // rendered as text can still be sitting in the streamed answer
                // when the run ends. Scaffolding is never part of the reply.
                pendingText = stripFallbackBlocks(pendingText);
                useAppStore.setState((state) => {
                  const node = state.messageMap.get(currentAssistantId);
                  if (node) {
                    node.content = [{ type: 'text', text: pendingText }];
                    if (pendingThinking) node.thinkingContent = pendingThinking;
                    if (event.type === 'run_failed') {
                      transitionMessageNode(node, 'error');
                      const errorPayload = (event.payload as { error?: string })?.error;
                      const currentText = (node.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text || '';
                      if (!currentText) {
                        node.content = [{
                          type: 'text',
                          text: `Error: ${errorPayload || 'The provider run failed before producing a response.'}`,
                        }];
                      }
                      if (errorPayload) {
                        showToast('error', errorPayload);
                      }
                    } else if (event.type === 'run_cancelled' || event.type === 'run_paused') {
                      transitionMessageNode(node, 'cancelled');
                    } else if (
                      !pendingText.trim() &&
                      !pendingThinking.trim() &&
                      node.toolCalls.length === 0
                    ) {
                      // A completed run with nothing in it is a failure the user
                      // cannot see: an empty bubble looks like the app did
                      // nothing at all. Say so instead of pretending.
                      transitionMessageNode(node, 'error');
                      const runError = typeof (event.payload as { error?: unknown })?.error === 'string'
                        ? (event.payload as { error: string }).error
                        : '';
                      node.content = [
                        {
                          type: 'text',
                          text: runError
                            ? `The run finished without producing a reply: ${runError}`
                            : 'The run finished without producing a reply. This is a provider or run error rather than an empty answer — try again, and if it repeats check the model and its API key.',
                        },
                      ];
                      showToast('error', runError || 'The run finished without a reply.');
                    } else {
                      if (
                        !pendingText.trim() &&
                        pendingThinking.trim() &&
                        node.toolCalls.length === 0 &&
                        (node.artifactRefs?.length ?? 0) === 0 &&
                        (node.webSearchResults?.length ?? 0) === 0
                      ) {
                        node.content = [
                          {
                            type: 'text',
                            text: 'The model finished its reasoning without writing a final answer. Try again or raise Max Output Tokens.',
                          },
                        ];
                      }
                      if (
                        node.status !== 'partial' &&
                        !(event.payload as { verificationFailed?: boolean })?.verificationFailed
                      ) {
                        transitionMessageNode(node, 'complete');
                      }
                    }
                    const outcome =
                      event.type === 'run_failed'
                        ? 'failed'
                        : event.type === 'run_cancelled' || event.type === 'run_paused'
                          ? 'cancelled'
                          : 'success';
                    const errorDetail =
                      typeof (event.payload as { error?: unknown }).error === 'string'
                        ? (event.payload as { error: string }).error
                        : undefined;
                    node.executionEvents = mergeExecutionEvent(
                      node.executionEvents ?? [],
                      taskFinishedEvent(currentAssistantId, outcome, Date.now(), errorDetail),
                    );
                    node.latency = Date.now() - now;
                    node._clock += 1;
                  }
                });
                const node = useAppStore.getState().messageMap.get(currentAssistantId);
                if (node) {
                  void putMessage(node);
                  syncArtifactsFromText({
                    conversationId,
                    messageNodeId: node.id,
                    text: pendingText,
                  });
                  // Files written before a failure are real, but the task that
                  // produced them did not finish and the cards must say so.
                  if (event.type === 'run_failed') markArtifactsIncomplete(node.id);
                }
                if (!terminalCuePlayed) {
                  terminalCuePlayed = true;
                  if (event.type === 'run_cancelled' || event.type === 'run_paused') {
                    // User-initiated stop or pause remains silent.
                  } else if (
                    event.type === 'run_failed' ||
                    node?.status === 'error' ||
                    node?.status === 'partial' ||
                    Boolean((event.payload as { verificationFailed?: boolean })?.verificationFailed)
                  ) {
                    soundManager.play(isAgentCue() ? 'agent.failed' : 'action.error', {
                      dedupeKey: `term:${placeholderAssistantId}`,
                      dedupeWindowMs: 60000,
                      allowWhenHidden: true,
                    });
                  } else {
                    soundManager.play(isAgentCue() ? 'agent.completed' : 'response.complete', {
                      dedupeKey: `term:${placeholderAssistantId}`,
                      dedupeWindowMs: 60000,
                      allowWhenHidden: true,
                    });
                  }
                }
                finishExecution();
              }
            },
            onError: (err) => {
              if (resolved) return;
              transitionPhase('error');
              if (!terminalCuePlayed) {
                terminalCuePlayed = true;
                soundManager.play(isAgentCue() ? 'agent.failed' : 'action.error', {
                  dedupeKey: `term:${placeholderAssistantId}`,
                  dedupeWindowMs: 60000,
                  allowWhenHidden: true,
                });
              }
              // The stream died for good. Never let the half-written answer look
              // like a completed one — mark the node and surface the failure.
              console.warn('[useStream] EventSource connection lost:', err);
              const reason = err instanceof Error && err.message
                ? err.message
                : 'Lost connection to the run stream';
              closeServerRecorder('error', 'failed', reason);
              showToast('error', `Stream disconnected: ${reason}`);
              flushImmediate();
              useAppStore.setState((state) => {
                const node = state.messageMap.get(currentAssistantId);
                if (node) {
                  transitionMessageNode(node, 'error');
                  const currentText = (node.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text || '';
                  if (!currentText) {
                    node.content = [{ type: 'text', text: `Error: ${reason}` }];
                  }
                  node.executionEvents = mergeExecutionEvent(
                    node.executionEvents ?? [],
                    taskFinishedEvent(currentAssistantId, 'failed', Date.now(), reason),
                  );
                  node._clock += 1;
                }
              });
              const node = useAppStore.getState().messageMap.get(currentAssistantId);
              if (node) {
                void putMessage(node);
                syncArtifactsFromText({
                  conversationId,
                  messageNodeId: node.id,
                  text: pendingText,
                });
                markArtifactsIncomplete(node.id);
              }
              finishExecution();
            },
            onComplete: () => {
              if (resolved) return;
              closeServerRecorder('complete', 'completed');
              transitionPhase('completed');
              flushImmediate();
              useAppStore.setState((state) => {
                const node = state.messageMap.get(currentAssistantId);
                if (node && canTransitionMessage(node.status, 'complete')) {
                  node.content = [{ type: 'text', text: pendingText }];
                  if (pendingThinking) node.thinkingContent = pendingThinking;
                  if (
                    !pendingText.trim() &&
                    !pendingThinking.trim() &&
                    node.toolCalls.length === 0
                  ) {
                    transitionMessageNode(node, 'error');
                    node.content = [
                      {
                        type: 'text',
                        text: 'The run finished without producing a reply. This is a provider or run error rather than an empty answer — try again, and if it repeats check the model and its API key.',
                      },
                    ];
                    node.executionEvents = mergeExecutionEvent(
                      node.executionEvents ?? [],
                      taskFinishedEvent(currentAssistantId, 'failed', Date.now()),
                    );
                  } else {
                    transitionMessageNode(node, 'complete');
                    node.executionEvents = mergeExecutionEvent(
                      node.executionEvents ?? [],
                      taskFinishedEvent(currentAssistantId, 'success', Date.now()),
                    );
                  }
                  node.latency = Date.now() - now;
                  node._clock += 1;
                }
              });
              const node = useAppStore.getState().messageMap.get(currentAssistantId);
              if (node) {
                void putMessage(node);
                syncArtifactsFromText({
                  conversationId,
                  messageNodeId: node.id,
                  text: pendingText,
                });
              }
              if (!terminalCuePlayed) {
                terminalCuePlayed = true;
                if (node?.status === 'error' || node?.status === 'partial') {
                  soundManager.play(isAgentCue() ? 'agent.failed' : 'action.error', {
                    dedupeKey: `term:${placeholderAssistantId}`,
                    dedupeWindowMs: 60000,
                    allowWhenHidden: true,
                  });
                } else if (node?.status !== 'cancelled') {
                  soundManager.play(isAgentCue() ? 'agent.completed' : 'response.complete', {
                    dedupeKey: `term:${placeholderAssistantId}`,
                    dedupeWindowMs: 60000,
                    allowWhenHidden: true,
                  });
                }
              }
              finishExecution();
            },
          };

          if (runId) {
            unsubscribeRef.current = apiClient.subscribeRun(runId, handlers);
            return;
          }

          // No run server (static hosting): run the turn in the browser.
          const controller = new AbortController();
          unsubscribeRef.current = () => controller.abort();
          const emit = (type: string, payload: Record<string, unknown> = {}) =>
            handlers.onEvent({ type, payload } as unknown as Parameters<RunHandlers['onEvent']>[0]);
          try {
            if (activeMode === 'research') {
              const { runLocalResearch } = await import('./local-research-runner');
              await runLocalResearch({
                conversationId,
                assistantMessageId: placeholderAssistantId,
                providerId: model.providerId,
                modelId: model.id,
                parameters: params,
                userText: sanitizedText,
                profile: policy.researchProfile ?? store.researchDepth,
                profileId: requestedManualProfileId || store.selectedProfileId,
                hasBrowserKey: browserKeyAvailable,
                // Research never enters the chat loop, so its advisor has to
                // receive the same personalization the chat prompt would.
                userPersonalization: effectiveSystemPrompt,
                memoryEnabled: capabilities.grants.memory,
                signal: controller.signal,
                onEvent: (e) => {
                  if (e.type === 'text_delta') emit('text_delta', { delta: e.text });
                  else if (e.type === 'tool_call') emit('tool_call_start', { toolCall: e.call });
                  else if (e.type === 'tool_result') emit('tool_call_result', { result: e.result });
                },
              });
              if (!resolved) emit('run_completed');
              return;
            }

            const { runLocalChat } = await import('./local-chat-runner');
            const result = await runLocalChat({
              conversationId,
              assistantMessageId: placeholderAssistantId,
              providerId: model.providerId,
              modelId: model.id,
              parameters: params,
              userText: sanitizedText,
              userSystemPrompt: effectiveSystemPrompt,
              history: branchMessages.filter((m) => m.id !== placeholderAssistantId),
              attachments,
              skills: store.skills ?? [],
              profileId: requestedManualProfileId || store.selectedProfileId,
              profileMode,
              taskOverrideProfileId,
              previousAdaptiveDecision,
              agentMode: policy.agentMode,
              sandboxEnabled,
              webSearchEnabled,
              // The mode's budget, from the one table that defines it.
              maxToolCalls: capabilities.budgets.maxToolCalls,
              maxTotalTokens: capabilities.budgets.maxTotalTokens,
              memoryEnabled: capabilities.grants.memory,
              memoryMaxChars: store.memoryMaxChars ?? 3000,
              skillLoadingMode: store.skillLoadingMode ?? 'progressive',
              signal: controller.signal,
              requestApproval: ({ call, reason, timeoutMs }) =>
                new Promise<boolean>((resolveApproval) => {
                  let settled = false;
                  const finishApproval = (decision: boolean) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    controller.signal.removeEventListener('abort', onAbort);
                    localApprovalResolversRef.current.delete(call.id);
                    emit('tool_approval_resolved', {
                      toolCallId: call.id,
                      toolName: call.toolName,
                      approved: decision,
                      reason,
                    });
                    resolveApproval(decision);
                  };
                  const onAbort = () => finishApproval(false);
                  if (controller.signal.aborted) {
                    finishApproval(false);
                    return;
                  }
                  const timer = setTimeout(() => finishApproval(false), timeoutMs);
                  controller.signal.addEventListener('abort', onAbort, { once: true });
                  localApprovalResolversRef.current.set(call.id, finishApproval);
                }),
              onEvent: (e) => {
                if (e.type === 'text_delta') emit('text_delta', { delta: e.text });
                else if (e.type === 'thinking_delta') emit('thinking_delta', { delta: e.text });
                else if (e.type === 'tool_call') emit('tool_call_start', { toolCall: e.call });
                else if (e.type === 'tool_call_assembling') {
                  emit('run_progress', {
                    status: 'tool_assembling',
                    toolCallId: e.callId,
                    toolName: e.toolName,
                    argumentsChars: e.argumentsChars,
                  });
                }
                else if (e.type === 'web_event') {
                  emit('run_progress', { web: e.event, status: 'web' });
                }
                else if (e.type === 'tool_approval_required') {
                  emit('tool_approval_required', {
                    toolCallId: e.call.id,
                    toolName: e.call.toolName,
                    reason: e.reason,
                  });
                }
                else if (e.type === 'plan_updated') {
                  emit('plan_updated', {
                    steps: e.steps,
                    ...(e.planId ? { planId: e.planId } : {}),
                    ...(e.revision !== undefined ? { revision: e.revision } : {}),
                  });
                }
                else if (e.type === 'tool_result') emit('tool_call_result', { result: { ...e.result, toolCallId: e.result.toolCallId || e.callId } });
                else if (e.type === 'citation') emit('citation', { citation: e.citation });
                else if (e.type === 'task_progress') emit('task_progress', { stepId: e.stepId, status: e.status, title: e.title });
                else if (e.type === 'watchdog_handoff') emit('watchdog_handoff', { handoff: e.handoff });
                else if (e.type === 'intelligence') {
                  // Memory/recursive/improvement activity becomes timeline pills.
                  const mapped = intelligenceEvents(e.event, currentAssistantId);
                  if (mapped.length > 0) {
                    useAppStore.setState((state) => {
                      const node = state.messageMap.get(currentAssistantId);
                      if (!node) return;
                      for (const item of mapped) {
                        node.executionEvents = mergeExecutionEvent(node.executionEvents ?? [], item);
                      }
                      node._clock += 1;
                    });
                  }
                }
              },
            });
            if (!resolved) {
              if (result?.finishReason === 'length') {
                showToast('warning', 'The reply hit the model\'s output limit and was cut off. Raise Max Tokens or continue the answer.');
              }
              const verification = result?.verification;
              const verificationFailed = Boolean(verification?.required && !verification.passed);
              // Transition to 'partial' before run_completed because 'complete' is terminal and rejects later updates.
              if (verification) {
                useAppStore.setState((state) => {
                  const node = state.messageMap.get(currentAssistantId);
                  if (node) {
                    node.executionEvents = mergeExecutionEvent(
                      node.executionEvents ?? [],
                      verificationEvent(
                        currentAssistantId,
                        verification.passed ? 'success' : 'failed',
                        verification.issues?.join('; '),
                      ),
                    );
                    if (verificationFailed) {
                      transitionMessageNode(node, 'partial');
                      node.metadata = { ...node.metadata, agentTaskIssues: verification.issues };
                    }
                    node._clock += 1;
                  }
                });
              }
              emit('run_completed', verificationFailed ? { verificationFailed: true } : {});
            }
          } catch (localErr) {
            if (resolved) return;
            if (controller.signal.aborted) emit('run_cancelled');
            else emit('run_failed', { error: localErr instanceof Error ? localErr.message : String(localErr) });
          }
        } catch (err: unknown) {
          transitionPhase('error');
          if (!terminalCuePlayed) {
            terminalCuePlayed = true;
            soundManager.play(activeMode === 'agent' ? 'agent.failed' : 'action.error', {
              dedupeKey: `term:${placeholderAssistantId}`,
              dedupeWindowMs: 60000,
              allowWhenHidden: true,
            });
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          showToast('error', `Run creation failed: ${errMsg}`);
          useAppStore.setState((state) => {
            const node = state.messageMap.get(placeholderAssistantId);
            if (node) {
              transitionMessageNode(node, 'error');
              node.content = [{ type: 'text', text: `Execution failed: ${errMsg}` }];
              node._clock += 1;
            }
          });
          const node = useAppStore.getState().messageMap.get(placeholderAssistantId);
          if (node) void putMessage(node);
          finishExecution();
        }
      };

      void execute();
    });
  }, [transitionPhase]);

  return {
    sendWithStream,
    abort,
    isStreaming,
    phase,
    approveToolCall,
    denyToolCall,
  };
}
