import { lazy, Suspense, useEffect, useCallback, useMemo, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAppStore } from '../store';
import { ChatView } from '../components/chat/ChatView';
import { comparisonSetupLoader, comparisonViewLoader } from '../lib/route-preload';
import { useStream } from '../hooks/use-stream';

const ComparisonView = lazy(comparisonViewLoader.load);
const ComparisonSetup = lazy(comparisonSetupLoader.load);
import { useComparisonStream } from '../hooks/use-comparison-stream';
import { useComposerQueue } from '../hooks/use-composer-queue';
import { putMessage, putMessages } from '../db/messages-repo';
import { apiClient } from '../lib/api-client';
import { getServerCapabilities, isServerApiAvailable } from '../adapters/provider-fetch';

import { putAttachments } from '../db/attachments-repo';
import type { MessageNode, ToolCall, ToolResult } from '../types/messages';
import {
  mergeExecutionEvent,
  sourceDiscoveredEvents,
  toolResultEvent,
  toolStartedEvent,
  waitingEvent,
} from '../lib/execution-events';
import { canTransitionMessage, transitionMessageNode, transitionToolCall } from '../lib/message-lifecycle';
import { classifyMime, type ProcessedAttachment } from '../engine/attachment-processor';
import { ChatComposer } from '../components/whirl/chat-composer';
import type { AttachmentUpload } from '../lib/attachments';
import { thinkingLevelToInference, type ComposerGates } from '../lib/composer-gates';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { findModel, resolveModelId } from '../lib/models';
import { ChatSurface } from '../components/chat/ChatSurface';

function createRootNode(convId: string, rootNodeId: string): MessageNode {
  return {
    id: rootNodeId,
    conversationId: convId,
    parentId: null,
    branchId: rootNodeId,
    childIds: [],
    activeChildIndex: 0,
    role: 'system',
    content: [],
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
  };
}

export function ChatPage(): JSX.Element {
  const { conversationId } = useParams<{ conversationId: string }>();
  const navigate = useNavigate();
  const conversations = useAppStore((s) => s.conversations);
  const createConversation = useAppStore((s) => s.createConversation);
  const setActiveConversation = useAppStore((s) => s.setActiveConversation);
  const updateConversation = useAppStore((s) => s.updateConversation);
  const comparisonMode = useAppStore((s) => s.comparisonMode);
  const activeComparison = useAppStore((s) => s.activeComparison);
  const comparisonModelIds = useAppStore((s) => s.comparisonModelIds);
  const swarmMode = useAppStore((s) => s.swarmMode);
  const swarmRunning = useAppStore((s) => s.running);
  const runSwarmInChat = useAppStore((s) => s.runSwarmInChat);
  const abortSwarmRun = useAppStore((s) => s.abortSwarmRun);
  const { sendWithStream, abort, isStreaming: streamActive, approveToolCall, denyToolCall } = useStream();
  const { startParallelStreams, abortAll, isAnyStreaming } = useComparisonStream();
  const [sendingTurn, setSendingTurn] = useState(false);
  const streaming = sendingTurn || streamActive || isAnyStreaming || swarmRunning;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const [setupOpen, setSetupOpen] = useState(false);

  const workspaceOpen = useAppStore((s) => s.workspaceOpen);
  const conversationsLoaded = useAppStore((s) => s.conversationsLoaded);
  const loadConversations = useAppStore((s) => s.loadConversations);
  const loadMessages = useAppStore((s) => s.loadMessages);

  const conversation = conversationId
    ? conversations.find((c) => c.id === conversationId)
    : null;

  useEffect(() => {
    if (!conversationsLoaded) {
      void loadConversations();
    }
  }, [conversationsLoaded, loadConversations]);

  useEffect(() => {
    if (!conversationId) return;
    setActiveConversation(conversationId);
    if (streamingRef.current) return;
    void loadMessages(conversationId);
  }, [conversationId, setActiveConversation, loadMessages]);

  // Show setup modal when comparison mode is activated outside the Workspace panel.
  useEffect(() => {
    if (comparisonMode && comparisonModelIds.length < 2 && !activeComparison && !workspaceOpen) {
      setSetupOpen(true);
    }
  }, [comparisonMode, comparisonModelIds.length, activeComparison, workspaceOpen]);

  const persistAttachments = useCallback(async (attachments?: ProcessedAttachment[]) => {
    if (!attachments?.length) return;
    await putAttachments(attachments.map((pa) => pa.attachment));
  }, []);

  const handleFirstMessage = useCallback(async (text: string, attachments?: ProcessedAttachment[]) => {
    const conv = createConversation();
    setSendingTurn(true);
    try {
      await persistAttachments(attachments);
      const rootNode = createRootNode(conv.id, conv.rootNodeId);
      await putMessage(rootNode);
      const store = useAppStore.getState();
      useAppStore.setState((state) => {
        state.messageMap = new Map([[rootNode.id, rootNode]]);
        state.messagesLoading = false;
        state.activeBranchFocus = null;
      });
      navigate(`/chat/${conv.id}`, { replace: true });

      /* The interaction mode, not a settings toggle, decides the runtime. Swarm
         is orchestrated separately; comparison stays a Chat-mode affordance. */
      const mode = useAppStore.getState().interactionMode;
      if (mode === 'swarm' || swarmMode) {
        await store.runSwarmInChat(conv.id, text, conv.rootNodeId, conv.rootNodeId, attachments);
      } else if (mode === 'chat' && comparisonMode && comparisonModelIds.length >= 2) {
        await startParallelStreams(conv.id, text);
      } else {
        await sendWithStream(
          conv.id,
          text,
          conv.rootNodeId,
          conv.rootNodeId,
          attachments,
          undefined,
          mode
        );
      }

      const title = text.length > 50 ? text.slice(0, 47) + '…' : text;
      store.updateConversation(conv.id, { title });
    } finally {
      setSendingTurn(false);
    }
  }, [createConversation, navigate, sendWithStream, persistAttachments, comparisonMode, comparisonModelIds, startParallelStreams, swarmMode]);

  /** Handle sending — routes to comparison or normal stream */
  const handleSend = useCallback(async (text: string, attachments?: ProcessedAttachment[]) => {
    let targetConv = conversation;
    if (!targetConv && conversationId) {
      const store = useAppStore.getState();
      targetConv = store.conversations.find((c) => c.id === conversationId) || null;
    }
    if (!targetConv) {
      await handleFirstMessage(text, attachments);
      return;
    }

    setSendingTurn(true);
    try {
      await persistAttachments(attachments);

      const mode = useAppStore.getState().interactionMode;
      if (mode === 'swarm' || swarmMode) {
        // Agent Swarm mode — decompose into agents and synthesize one inline reply.
        const store = useAppStore.getState();
        const branchMessages = store.getActiveBranchMessages();
        const lastMsg = branchMessages[branchMessages.length - 1];
        const parentId = lastMsg?.id ?? null;
        await runSwarmInChat(targetConv.id, text, parentId, targetConv.rootNodeId, attachments);
        if (branchMessages.length <= 1) {
          const title = text.length > 50 ? text.slice(0, 47) + '…' : text;
          updateConversation(targetConv.id, { title });
        }
      } else if (mode === 'chat' && comparisonMode && comparisonModelIds.length >= 2) {
        // Parallel inference mode
        await startParallelStreams(targetConv.id, text);
      } else {
        // Single-model mode with the selected mode's runtime shape
        const store = useAppStore.getState();
        const branchMessages = store.getActiveBranchMessages();
        const lastMsg = branchMessages[branchMessages.length - 1];
        const parentId = lastMsg?.id ?? null;
        await sendWithStream(
          targetConv.id,
          text,
          parentId,
          targetConv.rootNodeId,
          attachments,
          undefined,
          mode
        );

        if (branchMessages.length <= 1) {
          const title = text.length > 50 ? text.slice(0, 47) + '…' : text;
          updateConversation(targetConv.id, { title });
        }
      }
    } finally {
      setSendingTurn(false);
    }
  }, [conversation, conversationId, handleFirstMessage, sendWithStream, updateConversation, persistAttachments, comparisonMode, comparisonModelIds, startParallelStreams, swarmMode, runSwarmInChat]);

  const handleAbort = useCallback(() => {
    abort();
    abortAll();
    abortSwarmRun();
    setSendingTurn(false);
  }, [abort, abortAll, abortSwarmRun]);

  const handleComparisonStart = useCallback(() => {
    setSetupOpen(false);
  }, []);

  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const [whirlModel, setWhirlModel] = useState<string>(() => {
    try {
      const stored = localStorage.getItem('whirl:model') || localStorage.getItem('composer-model') || 'Auto';
      if (['Auto', 'Fast', 'Heavy', 'Max', 'Image'].includes(stored)) return stored;
      // A retired model must not come back as an unusable composer selection.
      return findModel(stored) ? stored : 'Auto';
    } catch {
      return 'Auto';
    }
  });

  useEffect(() => {
    if (!selectedModelId) return;
    if ((selectedModelId === 'gemini-3.8-flash' || selectedModelId === 'gemini-3.1-flash-lite') && (whirlModel === 'Fast' || whirlModel === 'Auto')) return;
    if (selectedModelId === 'gemini-3.1-pro-preview' && whirlModel === 'Heavy') return;
    if (selectedModelId === 'gemini-4-argon' && whirlModel === 'Max') return;
    if ((selectedModelId === 'gemini-nano-banana-2.1' || selectedModelId === 'imagen-3.0-generate-002') && whirlModel === 'Image') return;
    if (whirlModel !== selectedModelId) {
      setWhirlModel(selectedModelId);
    }
  }, [selectedModelId, whirlModel]);

  const handleModelChange = useCallback((key: string) => {
    setWhirlModel(key);
    try {
      localStorage.setItem('whirl:model', key);
      localStorage.setItem('composer-model', key);
    } catch {
      // Ignore
    }
    const targetModel = findModel(resolveModelId(key))?.id ?? 'gemini-3.1-flash-lite';
    setSelectedModelId(targetModel);
  }, [setSelectedModelId]);

  const toProcessedAttachments = useCallback(
    (attachments?: AttachmentUpload[]): ProcessedAttachment[] | undefined => {
      if (!attachments?.length) return undefined;
      const toBuffer = (dataUrl: string): ArrayBuffer => {
        const b64 = dataUrl.split(',')[1] ?? '';
        try {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return bytes.buffer;
        } catch {
          return new ArrayBuffer(0);
        }
      };
      return attachments.map((a) => {
        const dataUrl = a.dataUrl || a.previewUrl || '';
        const mimeType = a.type || 'application/octet-stream';
        return {
          dataUrl,
          attachment: {
            id: crypto.randomUUID(),
            conversationId: conversationId || crypto.randomUUID(),
            type: classifyMime(mimeType),
            fileName: a.name,
            mimeType,
            size: a.size,
            data: toBuffer(dataUrl),
            metadata: {},
            createdAt: Date.now(),
          },
        };
      });
    },
    [conversationId]
  );

  const applyThinkingGate = useCallback((gates?: ComposerGates) => {
    if (!gates?.thinking) return;
    const store = useAppStore.getState();
    store.setInferenceParams({
      ...store.inferenceParams,
      ...thinkingLevelToInference(gates.thinking),
    });
  }, []);

  const handleComposerSubmit = useCallback(
    (
      text: string,
      modelKey: string,
      attachments?: AttachmentUpload[],
      gates?: ComposerGates
    ) => {
      handleModelChange(modelKey || whirlModel);
      applyThinkingGate(gates);
      const processed = toProcessedAttachments(attachments);
      if (conversation) {
        return handleSend(text, processed);
      }
      return handleFirstMessage(text, processed);
    },
    [conversation, handleSend, handleFirstMessage, whirlModel, handleModelChange, applyThinkingGate, toProcessedAttachments]
  );

  /* A turn typed while a reply streams waits in the composer's queue and is
     sent when that reply settles. */
  const {
    items: queuedItems,
    enqueue: enqueueTurn,
    remove: removeTurn,
    update: updateTurn,
    move: moveTurn,
    takeNext: takeNextTurn,
  } = useComposerQueue();

  const queueComposerTurn = useCallback(
    (
      text: string,
      modelKey: string,
      attachments: AttachmentUpload[],
      gates?: ComposerGates
    ) => {
      enqueueTurn({
        content: text,
        model: modelKey || whirlModel,
        attachments,
        ...(gates ? { gates } : {}),
      });
    },
    [enqueueTurn, whirlModel]
  );

  const queuedTurns = useMemo(
    () =>
      queuedItems.map((item) => ({
        id: item.id,
        content: item.content,
        attachments: item.attachments.map((attachment) => ({
          id: attachment.id,
          name: attachment.name,
        })),
      })),
    [queuedItems]
  );

  const removeQueuedTurn = useCallback(
    (item: { id: string }) => removeTurn(item.id),
    [removeTurn]
  );

  const editQueuedTurn = useCallback(
    (item: { id: string }, content: string) => {
      updateTurn(item.id, { content });
    },
    [updateTurn]
  );

  const moveQueuedTurn = useCallback(
    (item: { id: string }, direction: -1 | 1) => moveTurn(item.id, direction),
    [moveTurn]
  );

  useEffect(() => {
    if (streaming || sendingTurn) return;
    const next = takeNextTurn();
    if (!next) return;
    handleModelChange(next.model || whirlModel);
    applyThinkingGate(next.gates);
    void handleSend(next.content, toProcessedAttachments(next.attachments));
  }, [
    streaming,
    sendingTurn,
    takeNextTurn,
    handleModelChange,
    applyThinkingGate,
    handleSend,
    toProcessedAttachments,
    whirlModel,
  ]);

  const activeChatId = conversation?.id ?? (conversationsLoaded ? null : (conversationId ?? null));
  const activeRootNodeId = conversation?.rootNodeId ?? null;

  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {activeComparison ? (
        <ChatSurface
          ariaLabel="Comparison"
          flush
          composer={
            <ChatComposer
              draftKey={conversationId ?? 'new'}
              onSubmit={handleComposerSubmit}
              isGenerating={streaming}
              onStop={handleAbort}
              model={whirlModel}
              onModelChange={handleModelChange}
              placeholder="Ask anything…"
              onQueue={queueComposerTurn}
              queued={queuedTurns}
              onDequeue={removeQueuedTurn}
              onEditQueued={editQueuedTurn}
              onMoveQueued={moveQueuedTurn}
            />
          }
        >
          <Suspense fallback={null}>
            <ComparisonView />
          </Suspense>
          {setupOpen && (
            <Suspense fallback={null}>
              <ComparisonSetup open={setupOpen} onClose={() => setSetupOpen(false)} onStart={handleComparisonStart} />
            </Suspense>
          )}
        </ChatSurface>
      ) : (
        <>
          <ChatView
            conversationId={activeChatId}
            rootNodeId={activeRootNodeId}
            onSend={handleSend}
            isStreaming={streaming}
            onAbort={handleAbort}
            onApproveToolCall={approveToolCall}
            onDenyToolCall={denyToolCall}
            onStop={handleAbort}
            onQueue={queueComposerTurn}
            queued={queuedTurns}
            onDequeue={removeQueuedTurn}
            onEditQueued={editQueuedTurn}
            onMoveQueued={moveQueuedTurn}
          />
          {conversation && (
            <ConversationSyncEffect
              conversation={conversation}
              isStreaming={streaming}
            />
          )}
          {setupOpen && (
            <Suspense fallback={null}>
              <ComparisonSetup open={setupOpen} onClose={() => setSetupOpen(false)} onStart={handleComparisonStart} />
            </Suspense>
          )}
        </>
      )}
    </div>
  );
}

/** Syncs server messages, ensures root node exists, and reconnects live server runs. */
function ConversationSyncEffect({
  conversation,
  isStreaming,
}: {
  conversation: { id: string; rootNodeId: string };
  isStreaming: boolean;
}): null {
  const loadMessages = useAppStore((s) => s.loadMessages);
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;

  useEffect(() => {
    let cancelled = false;
    let activeStreamCleanup: (() => void) | null = null;

    const ensureRootAndReconnect = async (): Promise<void> => {
      // Turns started in this tab are already streamed and persisted by useStream.
      if (isStreamingRef.current) return;

      try {
        const serverMsgs = await apiClient.getMessages(conversation.id);
        if (serverMsgs.length > 0) {
          await putMessages(serverMsgs);
        }
      } catch (err) {
        console.warn('[ChatPage] Server message sync failed:', err);
      }

      if (cancelled || isStreamingRef.current) return;
      await loadMessages(conversation.id);
      if (cancelled || isStreamingRef.current) return;

      const map = useAppStore.getState().messageMap;
      if (!map.has(conversation.rootNodeId)) {
        await putMessage(createRootNode(conversation.id, conversation.rootNodeId));
        if (cancelled || isStreamingRef.current) return;
        await loadMessages(conversation.id);
      }

      try {
        if (!(await isServerApiAvailable())) return;
        const caps = await (async () => {
          try {
            return typeof getServerCapabilities === 'function' ? await getServerCapabilities() : null;
          } catch {
            return null;
          }
        })();
        if (caps && !caps.durableRuns) return;
        if (cancelled || isStreamingRef.current) return;
        const activeRuns = await apiClient.listRuns({
          conversationId: conversation.id,
          status: 'running',
        });
        if (cancelled || isStreamingRef.current) return;
        const liveRun = activeRuns[0];
        if (liveRun) {
          useAppStore.setState((state) => {
            const nodes = Array.from(state.messageMap.values()).filter(
              (m) => m.conversationId === conversation.id && m.role === 'assistant'
            );
            const lastAssistant = nodes[nodes.length - 1];
            if (lastAssistant) {
              lastAssistant.metadata = { ...lastAssistant.metadata, activeRunId: liveRun.id };
            }
          });
          activeStreamCleanup = apiClient.subscribeRun(liveRun.id, {
            onEvent: (event) => {
              if (event.type === 'tool_call_start') {
                const tc = event.payload.toolCall as ToolCall | undefined;
                if (tc) {
                  useAppStore.setState((state) => {
                    const nodes = Array.from(state.messageMap.values()).filter(
                      (m) => m.conversationId === conversation.id && m.role === 'assistant'
                    );
                    const lastAssistant = nodes[nodes.length - 1];
                    if (lastAssistant) {
                      const existingIndex = lastAssistant.toolCalls.findIndex((call) => call.id === tc.id);
                      if (existingIndex >= 0) lastAssistant.toolCalls[existingIndex] = tc;
                      else lastAssistant.toolCalls.push(tc);
                      lastAssistant.executionEvents = mergeExecutionEvent(
                        lastAssistant.executionEvents ?? [],
                        toolStartedEvent(tc, lastAssistant.id, Date.now())
                      );
                      lastAssistant._clock += 1;
                    }
                  });
                }
              } else if (event.type === 'tool_approval_required') {
                const toolCallId = String(event.payload.toolCallId ?? '');
                const toolName = String(event.payload.toolName ?? 'tool');
                const reason = String(event.payload.reason ?? `Waiting for approval to run ${toolName}`);
                if (toolCallId) {
                  useAppStore.setState((state) => {
                    const nodes = Array.from(state.messageMap.values()).filter(
                      (m) => m.conversationId === conversation.id && m.role === 'assistant'
                    );
                    const lastAssistant = nodes[nodes.length - 1];
                    if (!lastAssistant) return;
                    lastAssistant.metadata = { ...lastAssistant.metadata, activeRunId: liveRun.id };
                    const tc = lastAssistant.toolCalls.find((c) => c.id === toolCallId);
                    if (tc) transitionToolCall(tc, 'pending_approval');
                    else lastAssistant.toolCalls.push({ id: toolCallId, toolName, arguments: {}, status: 'pending_approval' });
                    lastAssistant.executionEvents = mergeExecutionEvent(
                      lastAssistant.executionEvents ?? [],
                      waitingEvent(lastAssistant.id, reason, Date.now())
                    );
                    lastAssistant._clock += 1;
                  });
                }
              } else if (event.type === 'tool_approval_resolved') {
                const toolCallId = String(event.payload.toolCallId ?? '');
                const approved = event.payload.approved === true;
                if (toolCallId) {
                  useAppStore.setState((state) => {
                    const nodes = Array.from(state.messageMap.values()).filter(
                      (m) => m.conversationId === conversation.id && m.role === 'assistant'
                    );
                    const lastAssistant = nodes[nodes.length - 1];
                    if (!lastAssistant) return;
                    const tc = lastAssistant.toolCalls.find((c) => c.id === toolCallId);
                    if (tc) transitionToolCall(tc, approved ? 'approved' : 'denied');
                    lastAssistant._clock += 1;
                  });
                }
              } else if (event.type === 'tool_call_result') {
                const result = event.payload.result as ToolResult | undefined;
                if (result) {
                  useAppStore.setState((state) => {
                    const nodes = Array.from(state.messageMap.values()).filter(
                      (m) => m.conversationId === conversation.id && m.role === 'assistant'
                    );
                    const lastAssistant = nodes[nodes.length - 1];
                    if (lastAssistant) {
                      const call = lastAssistant.toolCalls.find(
                        (candidate) => candidate.id === result.toolCallId
                      );
                      if (call) transitionToolCall(call, result.isError ? 'failed' : 'completed');
                      if (!lastAssistant.toolResults.some((r) => r.toolCallId === result.toolCallId)) {
                        lastAssistant.toolResults.push(result);
                      }
                      const finishedAt = Date.now();
                      lastAssistant.executionEvents = mergeExecutionEvent(
                        lastAssistant.executionEvents ?? [],
                        toolResultEvent(call, result, lastAssistant.id, finishedAt)
                      );
                      for (const source of sourceDiscoveredEvents(result, lastAssistant.id, finishedAt)) {
                        lastAssistant.executionEvents = mergeExecutionEvent(
                          lastAssistant.executionEvents,
                          source
                        );
                      }
                      lastAssistant._clock += 1;
                    }
                  });
                }
              } else if (event.type === 'text_delta') {
                const delta = (event.payload.delta as string) || '';
                const full = event.payload.fullText as string;
                useAppStore.setState((state) => {
                  const nodes = Array.from(state.messageMap.values()).filter(
                    (m) => m.conversationId === conversation.id && m.role === 'assistant'
                  );
                  const lastAssistant = nodes[nodes.length - 1];
                  if (lastAssistant) {
                    const currentText = (lastAssistant.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';
                    const text = full !== undefined ? full : currentText + delta;
                    lastAssistant.content = [{ type: 'text', text }];
                    if (canTransitionMessage(lastAssistant.status, 'streaming')) {
                      transitionMessageNode(lastAssistant, 'streaming');
                    }
                    lastAssistant._clock += 1;
                  }
                });
              } else if (event.type === 'message_complete') {
                const finalMsg = event.payload.message as MessageNode;
                if (finalMsg) {
                  useAppStore.setState((state) => {
                    state.messageMap.set(finalMsg.id, finalMsg);
                  });
                  void putMessages([finalMsg]);
                }
              } else if (event.type === 'run_completed' || event.type === 'run_failed' || event.type === 'run_cancelled') {
                useAppStore.setState((state) => {
                  const nodes = Array.from(state.messageMap.values()).filter(
                    (m) => m.conversationId === conversation.id && m.role === 'assistant'
                  );
                  const lastAssistant = nodes[nodes.length - 1];
                  if (lastAssistant) {
                    const currentText = (lastAssistant.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';
                    if (event.type === 'run_failed') {
                      if (canTransitionMessage(lastAssistant.status, 'error')) {
                        transitionMessageNode(lastAssistant, 'error');
                      }
                      const errorPayload = typeof (event.payload as { error?: unknown })?.error === 'string'
                        ? (event.payload as { error: string }).error
                        : '';
                      if (!currentText.trim()) {
                        lastAssistant.content = [{
                          type: 'text',
                          text: errorPayload ? `Error: ${errorPayload}` : 'Error: The run failed before generating a response.',
                        }];
                      }
                    } else if (event.type === 'run_cancelled') {
                      if (canTransitionMessage(lastAssistant.status, 'cancelled')) {
                        transitionMessageNode(lastAssistant, 'cancelled');
                      }
                    } else if (
                      !currentText.trim() &&
                      !lastAssistant.thinkingContent?.trim() &&
                      lastAssistant.toolCalls.length === 0 &&
                      (lastAssistant.artifactRefs?.length ?? 0) === 0
                    ) {
                      if (canTransitionMessage(lastAssistant.status, 'error')) {
                        transitionMessageNode(lastAssistant, 'error');
                      }
                      lastAssistant.content = [{
                        type: 'text',
                        text: 'The run finished without producing a reply. This is a provider or run error rather than an empty answer — try again, and if it repeats check the model and its API key.',
                      }];
                    } else if (canTransitionMessage(lastAssistant.status, 'complete')) {
                      transitionMessageNode(lastAssistant, 'complete');
                    }
                  }
                });
              }
            },
            onComplete: () => {
              useAppStore.setState((state) => {
                const nodes = Array.from(state.messageMap.values()).filter(
                  (m) => m.conversationId === conversation.id && m.role === 'assistant'
                );
                const lastAssistant = nodes[nodes.length - 1];
                if (lastAssistant && canTransitionMessage(lastAssistant.status, 'complete')) {
                  const currentText = (lastAssistant.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';
                  if (
                    !currentText.trim() &&
                    !lastAssistant.thinkingContent?.trim() &&
                    lastAssistant.toolCalls.length === 0 &&
                    (lastAssistant.artifactRefs?.length ?? 0) === 0
                  ) {
                    transitionMessageNode(lastAssistant, 'error');
                    lastAssistant.content = [{
                      type: 'text',
                      text: 'The run finished without producing a reply. This is a provider or run error rather than an empty answer — try again, and if it repeats check the model and its API key.',
                    }];
                  } else {
                    transitionMessageNode(lastAssistant, 'complete');
                  }
                }
              });
            },
          });
        }
      } catch (err) {
        console.warn('[ChatPage] Active run reconnection check failed:', err);
      }
    };

    void ensureRootAndReconnect();

    return () => {
      cancelled = true;
      if (activeStreamCleanup) activeStreamCleanup();
    };
  }, [conversation.id, conversation.rootNodeId, loadMessages]);

  return null;
}
