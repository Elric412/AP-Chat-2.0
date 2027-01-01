import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useCallback, useState, useMemo, type ReactNode } from 'react';
import { motion, AnimatePresence, useIsPresent, useReducedMotion, type Variants } from 'framer-motion';
import { useAppStore } from '../../store';
import { EmptyState } from './EmptyState';
import { StreamingSkeleton } from './StreamingSkeleton';
import { inferLLMOrbState } from '../orb';
import { ContextMeter } from '../tokens/ContextMeter';
import { ArrowDown, Search } from 'lucide-react';
import { resolveModelId, findModel } from '../../constants/model-registry';
import { classifyMime, type ProcessedAttachment } from '../../engine/attachment-processor';
import { deriveStreamExecutionPhase } from '../../engine/stream-state-machine';
import { ChatComposer } from '../whirl/chat-composer';
import { AwaySummaryBanner } from './AwaySummaryBanner';
import { ChatSurface } from './ChatSurface';
import { ChatBreadcrumb } from './ChatBreadcrumb';
import { ChatSearch } from './ChatSearch';
import { agentPlanPanelLoader, messageBubbleLoader, preloadChatTranscript } from '../../lib/route-preload';

const MessageBubble = lazy(messageBubbleLoader.load);
const AgentPlanPanel = lazy(agentPlanPanelLoader.load);
import { DesignSystemIndicator } from '../extensions/DesignSystemIndicator';
import { HarnessIndicator } from '../extensions/HarnessIndicator';
import { SkillRoutingIndicator } from '../skills/SkillRoutingIndicator';
import routingStyles from '../extensions/RoutingStatus.module.css';
import { SteeringBar } from './SteeringBar';
import type { AttachmentUpload } from '../../lib/attachments';
import { thinkingLevelToInference, type ComposerGates } from '../../lib/composer-gates';
import { EASE_OUT, canHover, getConversationTransitionMotion, tapSubtle } from '../../lib/motion';
import styles from './ChatView.module.css';

interface ChatViewProps {
  conversationId: string | null;
  rootNodeId: string | null;
  onSend: (text: string, attachments?: ProcessedAttachment[]) => void;
  isStreaming?: boolean;
  onAbort?: () => void;
  onStop?: () => void;
  onApproveToolCall?: (messageId: string, toolCallId: string) => void;
  onDenyToolCall?: (messageId: string, toolCallId: string) => void;
  queued?: { id: string; content: string; attachments?: { id: string; name: string }[] }[];
  onQueue?: (
    text: string,
    model: string,
    attachments: AttachmentUpload[],
    gates?: ComposerGates,
  ) => void;
  onDequeue?: (item: { id: string }) => void;
  onEditQueued?: (item: { id: string }, content: string) => void;
  onMoveQueued?: (item: { id: string }, direction: -1 | 1) => void;
}

const NEW_CHAT_KEY = '__new_chat__';

interface ConversationFrameProps {
  direction: 1 | -1;
  variants: Variants;
  children: (isPresent: boolean) => ReactNode;
}

function ConversationFrame({ direction, variants, children }: ConversationFrameProps): JSX.Element {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};

  return (
    <motion.div
      custom={direction}
      variants={variants}
      initial="initial"
      animate="animate"
      exit="exit"
      className={styles.transcriptFrame}
      aria-hidden={!isPresent || undefined}
      style={{
        pointerEvents: isPresent ? 'auto' : 'none',
        zIndex: isPresent ? 1 : 0,
      }}
      {...inertAttr}
    >
      {children(isPresent)}
    </motion.div>
  );
}

function TranscriptSkeleton({ delaySec }: { delaySec: number }): JSX.Element {
  return (
    <motion.div
      className={styles.loadingSkeleton}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { delay: delaySec, duration: 0.16, ease: EASE_OUT } }}
      exit={{ opacity: 0, transition: { duration: 0.09, ease: EASE_OUT } }}
      role="status"
      aria-label="Loading conversation"
    >
      <div className={styles.skeletonTurn} data-align="end">
        <div className={styles.skeletonLine} />
        <div className={styles.skeletonLine} />
      </div>
      <div className={styles.skeletonTurn}>
        <div className={styles.skeletonLine} style={{ width: '76%' }} />
        <div className={styles.skeletonLine} style={{ width: '64%' }} />
        <div className={styles.skeletonLine} style={{ width: '48%' }} />
      </div>
    </motion.div>
  );
}

export function ChatView({
  conversationId,
  rootNodeId: _rootNodeId,
  onSend,
  isStreaming,
  onAbort,
  onStop,
  onApproveToolCall,
  onDenyToolCall,
  queued,
  onQueue,
  onDequeue,
  onEditQueued,
  onMoveQueued,
}: ChatViewProps): JSX.Element {
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const conversations = useAppStore((s) => s.conversations);
  const loadMessages = useAppStore((s) => s.loadMessages);
  const loadArtifacts = useAppStore((s) => s.loadArtifacts);
  const messagesLoading = useAppStore((s) => s.messagesLoading);

  // Subscribe directly to immutable messageMap / focus references so unrelated
  // store updates never allocate or traverse the transcript.
  const messageMap = useAppStore((s) => s.messageMap);
  const activeBranchFocus = useAppStore((s) => s.activeBranchFocus);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const swarmMode = useAppStore((s) => s.swarmMode);
  const comparisonMode = useAppStore((s) => s.comparisonMode);
  const inferenceParams = useAppStore((s) => s.inferenceParams);

  const modelEntry = useMemo(
    () => findModel(selectedModelId),
    [selectedModelId]
  );
  const activeModelName = modelEntry?.displayName ?? selectedModelId;

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTargetId, setSearchTargetId] = useState<string | null>(null);

  const convMotion = useMemo(
    () => getConversationTransitionMotion(animSpeed, Boolean(reduced)),
    [animSpeed, reduced],
  );

  const convStageKey = conversationId ?? NEW_CHAT_KEY;
  const convNavRef = useRef<{ key: string; dir: 1 | -1 }>({ key: convStageKey, dir: 1 });
  if (convNavRef.current.key !== convStageKey) {
    const prevKey = convNavRef.current.key;
    let dir: 1 | -1 = 1;
    if (prevKey === NEW_CHAT_KEY) {
      dir = 1;
    } else if (convStageKey === NEW_CHAT_KEY) {
      dir = -1;
    } else {
      const prevIdx = conversations.findIndex((c) => c.id === prevKey);
      const nextIdx = conversations.findIndex((c) => c.id === convStageKey);
      if (prevIdx >= 0 && nextIdx >= 0 && nextIdx !== prevIdx) {
        dir = nextIdx > prevIdx ? 1 : -1;
      }
    }
    convNavRef.current = { key: convStageKey, dir };
  }
  const convDir = convNavRef.current.dir;

  const visibleMessages = useMemo(() => {
    if (!conversationId || messageMap.size === 0) return [];
    const branch = useAppStore.getState().getActiveBranchMessages();
    return branch.filter((m) => m.role !== 'system' && m.conversationId === conversationId);
    // activeBranchFocus triggers recomputation when switching branch focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, messageMap, activeBranchFocus]);

  const isLoadingTranscript = Boolean(conversationId && messagesLoading && visibleMessages.length === 0);
  const frameContentKey = isLoadingTranscript
    ? 'loading'
    : visibleMessages.length === 0
      ? 'empty'
      : 'messages';

  // Existing history messages ride in on ConversationFrame; only newly sent/streamed
  // messages after the initial conversation hydration animate individually.
  const batchAnimRef = useRef<{ convId: string | null; sealed: boolean }>({
    convId: conversationId,
    sealed: false,
  });
  if (batchAnimRef.current.convId !== conversationId) {
    batchAnimRef.current = { convId: conversationId, sealed: false };
  }
  const animateBubblesOnMount = batchAnimRef.current.sealed;

  useEffect(() => {
    if (!conversationId) {
      batchAnimRef.current.sealed = true;
      return;
    }
    if (!messagesLoading || visibleMessages.length > 0) {
      batchAnimRef.current.sealed = true;
    }
  }, [conversationId, messagesLoading, visibleMessages.length]);

  /**
   * Every message this client holds for the conversation, branch or not.
   * Built only while the find bar is open, so streaming tokens never pay for
   * a full transcript scan.
   */
  const searchableMessages = useMemo(() => {
    if (!conversationId || !searchOpen || messageMap.size === 0) return [];
    return Array.from(messageMap.values()).filter(
      (m) => m.conversationId === conversationId && m.role !== 'system',
    );
  }, [conversationId, messageMap, searchOpen]);

  const { hasStreamingMessage, activeStreamingMessage } = useMemo(() => {
    let found = null;
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (visibleMessages[i]?.status === 'streaming') {
        found = visibleMessages[i]!;
        break;
      }
    }
    return {
      hasStreamingMessage: Boolean(found),
      activeStreamingMessage: found ?? (isStreaming ? visibleMessages[visibleMessages.length - 1] ?? null : null),
    };
  }, [visibleMessages, isStreaming]);

  const effectiveIsStreaming = isStreaming || hasStreamingMessage;

  const activeAssistantMessage = useMemo(() => {
    if (activeStreamingMessage && activeStreamingMessage.role === 'assistant') {
      return activeStreamingMessage;
    }
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (visibleMessages[i]?.role === 'assistant') {
        return visibleMessages[i]!;
      }
    }
    return null;
  }, [activeStreamingMessage, visibleMessages]);

  const streamPhase = useMemo(
    () =>
      deriveStreamExecutionPhase({
        message: activeStreamingMessage,
        isStreaming: effectiveIsStreaming,
      }),
    [activeStreamingMessage, effectiveIsStreaming],
  );

  const orbInfo = inferLLMOrbState(activeStreamingMessage, effectiveIsStreaming, {
    swarmMode,
    comparisonMode,
    streamPhase,
  });

  const handleRegenerate = useCallback((messageId: string) => {
    const node = useAppStore.getState().messageMap.get(messageId);
    if (!node || !node.parentId) return;
    const parent = useAppStore.getState().messageMap.get(node.parentId);
    if (parent && parent.role === 'user') {
      const text = parent.content.filter((c) => c.type === 'text').map((c) => (c as { type: 'text'; text: string }).text).join('\n');
      if (text) onSend(text);
    }
  }, [onSend]);

  useEffect(() => {
    if (!conversationId) return;
    const currentMap = useAppStore.getState().messageMap;
    const hasMessagesForConv = Array.from(currentMap.values()).some((m) => m.conversationId === conversationId);
    if (!hasMessagesForConv) {
      void loadMessages(conversationId);
    }
    // Delivered files are stored per conversation, not per message render:
    // reopening a chat rehydrates them so its cards still resolve.
    void loadArtifacts(conversationId);
  }, [conversationId, loadMessages, loadArtifacts]);

  useLayoutEffect(() => {
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setSearchOpen(false);
    setSearchTargetId(null);
  }, [conversationId]);

  // Snap to bottom synchronously on branch load/update without triggering smooth CSS scroll across old threads.
  // While streaming, skip synchronous layout reads here and let the rAF-throttled ResizeObserver pin smoothly.
  // The empty-state landing reads top-down, so pinning there would hide its
  // headline and setup actions on short viewports.
  useLayoutEffect(() => {
    if (effectiveIsStreaming) return;
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current || frameContentKey === 'empty') return;
    const prevBehavior = el.style.scrollBehavior;
    el.style.scrollBehavior = 'auto';
    el.scrollTop = el.scrollHeight;
    el.style.scrollBehavior = prevBehavior;
  }, [activeBranchFocus, conversationId, frameContentKey, effectiveIsStreaming]);

  // While streaming, keep pinned to bottom only when content height changes.
  useEffect(() => {
    if (!effectiveIsStreaming) return;
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const pin = () => {
      raf = 0;
      if (!stickToBottomRef.current) return;
      const target = el.scrollHeight - el.clientHeight;
      if (Math.abs(el.scrollTop - target) > 1) {
        el.scrollTop = target;
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(pin);
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    // Observe the transcript inner wrapper so messages that appear after
    // streaming starts (and every token that grows them) still drive the pin.
    const inner = el.firstElementChild;
    if (inner) ro.observe(inner);
    return () => {
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [effectiveIsStreaming]);

  // Track scroll position: pause auto-scroll if the user scrolls up.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handler = () => {
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      stickToBottomRef.current = distFromBottom < 40;
      setShowScrollBtn(distFromBottom > 200);
    };
    el.addEventListener('scroll', handler, { passive: true });
    return () => el.removeEventListener('scroll', handler);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    const instant = Boolean(reduced) || animSpeed === 'instant';
    el.scrollTo({ top: el.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
  }, [reduced, animSpeed]);

  // The shortcut and the command palette open the same find bar.
  useEffect(() => {
    const handler = () => {
      if (conversationId) setSearchOpen((open) => !open);
    };
    window.addEventListener('byok:search-conversation', handler);
    return () => window.removeEventListener('byok:search-conversation', handler);
  }, [conversationId]);

  /**
   * A hit may live on another branch. Switching the active leaf is the only
   * honest way to show it: the transcript then really contains that message.
   */
  const jumpToSearchHit = useCallback((messageId: string) => {
    const state = useAppStore.getState();
    const inBranch = state.getActiveBranchMessages().some((m) => m.id === messageId);
    if (!inBranch) state.setActiveLeaf(messageId);
    setSearchTargetId(messageId);
  }, []);

  useEffect(() => {
    if (!searchTargetId) return;
    const el = scrollRef.current?.querySelector(`[data-message-id="${searchTargetId}"]`);
    if (el instanceof HTMLElement) {
      stickToBottomRef.current = false;
      const instant = Boolean(reduced) || animSpeed === 'instant';
      el.scrollIntoView({ block: 'center', behavior: instant ? 'auto' : 'smooth' });
    }
    const timer = window.setTimeout(() => setSearchTargetId(null), 2200);
    return () => window.clearTimeout(timer);
  }, [searchTargetId, messageMap, activeBranchFocus, reduced, animSpeed]);

  // Announce streaming status to screen readers
  useEffect(() => {
    const statusEl = document.getElementById('stream-status');
    if (!statusEl) return;
    statusEl.textContent = isStreaming ? 'Model is generating a response…' : '';
  }, [isStreaming]);

  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);

  const [whirlModel, setWhirlModel] = useState<string>(() => {
    try {
      return localStorage.getItem('whirl:model') || localStorage.getItem('composer-model') || 'Auto';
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
    const targetModel = findModel(resolveModelId(key))?.id ?? resolveModelId(key);
    setSelectedModelId(targetModel);
  }, [setSelectedModelId]);

  const handleSend = useCallback((text: string, attachments?: ProcessedAttachment[]) => {
    onSend(text, attachments);
    stickToBottomRef.current = true;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [onSend]);

  const handleComposerSubmit = useCallback(
    (
      text: string,
      modelKey: string,
      attachments?: AttachmentUpload[],
      gates?: ComposerGates
    ) => {
      const activeKey = modelKey || whirlModel;
      handleModelChange(activeKey);
      if (gates?.thinking) {
        const st = useAppStore.getState();
        st.setInferenceParams({
          ...st.inferenceParams,
          ...thinkingLevelToInference(gates.thinking),
        });
      }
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
      const processed: ProcessedAttachment[] | undefined =
        attachments && attachments.length > 0
          ? attachments.map((a) => {
              const dataUrl = a.dataUrl || a.previewUrl || '';
              const mimeType = a.type || 'application/octet-stream';
              return {
                dataUrl,
                attachment: {
                  id: crypto.randomUUID(),
                  conversationId: conversationId ?? crypto.randomUUID(),
                  type: classifyMime(mimeType),
                  fileName: a.name,
                  mimeType,
                  size: a.size,
                  data: toBuffer(dataUrl),
                  metadata: {},
                  createdAt: Date.now(),
                },
              };
            })
          : undefined;
      handleSend(text, processed);
    },
    [handleSend, conversationId, whirlModel, handleModelChange]
  );

  // Unused directly in render now, keep inferenceParams reactive only for thinking check if needed later
  void inferenceParams;

  const scrollFab = (
    <div className={styles.scrollFabSlot}>
      <AnimatePresence>
        {showScrollBtn && conversationId && (
          <motion.button
            className={styles.scrollFab}
            onClick={scrollToBottom}
            type="button"
            aria-label="Jump to latest message"
            title="Jump to latest"
            initial={convMotion.isInstant ? false : { opacity: 0, scale: convMotion.noSpatial ? 1 : 0.94, y: convMotion.noSpatial ? 0 : 6 }}
            animate={{
              opacity: 1,
              scale: 1,
              y: 0,
              transition: { duration: convMotion.isInstant ? 0.001 : convMotion.enterSec, ease: EASE_OUT },
            }}
            exit={
              convMotion.isInstant
                ? { opacity: 0, transition: { duration: 0.001 } }
                : {
                    opacity: 0,
                    scale: convMotion.noSpatial ? 1 : 0.95,
                    y: convMotion.noSpatial ? 0 : 4,
                    transition: { duration: convMotion.exitSec, ease: EASE_OUT },
                  }
            }
            whileHover={!convMotion.noSpatial && canHover() ? { scale: 1.04, y: -1, transition: { duration: 0.14, ease: EASE_OUT } } : undefined}
            whileTap={convMotion.noSpatial ? undefined : tapSubtle}
          >
            <ArrowDown size={16} />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );

  return (
    <ChatSurface
      ariaLabel={conversationId ? 'Chat conversation' : 'Chat'}
      header={
        conversationId ? (
          <>
            <ChatBreadcrumb
              conversationId={conversationId}
              trailing={
                <div className={styles.trailingActions}>
                  <ContextMeter />
                  <button
                    type="button"
                    className={`${styles.searchTrigger} t-tap`}
                    onClick={() => setSearchOpen((open) => !open)}
                    aria-label="Find in conversation"
                    aria-pressed={searchOpen}
                    title="Find in conversation"
                  >
                    <Search size={14} aria-hidden="true" />
                  </button>
                </div>
              }
            />
            <ChatSearch
              open={searchOpen}
              messages={searchableMessages}
              onJump={jumpToSearchHit}
              onClose={() => setSearchOpen(false)}
            />
          </>
        ) : undefined
      }
      scrollRef={scrollRef}
      scrollRole={conversationId ? 'log' : 'region'}
      scrollLabel={conversationId ? 'Messages' : 'Chat workspace'}
      ariaLive={conversationId ? (effectiveIsStreaming ? 'off' : 'polite') : undefined}
      overlay={scrollFab}
      plan={
        conversationId ? (
          <Suspense fallback={null}>
            <AgentPlanPanel
              conversationId={conversationId}
              onApproveToolCall={onApproveToolCall}
              onDenyToolCall={onDenyToolCall}
              onRetry={handleRegenerate}
            />
          </Suspense>
        ) : undefined
      }
      composer={
        <>
          <div
            className={routingStyles.strip}
            role="region"
            aria-label="Active capabilities"
          >
            <SkillRoutingIndicator
              conversationId={conversationId}
              isStreaming={effectiveIsStreaming}
              activeMessage={activeAssistantMessage}
            />
            <DesignSystemIndicator
              conversationId={conversationId}
              isStreaming={effectiveIsStreaming}
              activeMessage={activeAssistantMessage}
            />
            <HarnessIndicator activeMessage={activeAssistantMessage} />
          </div>
          <AwaySummaryBanner />
          <SteeringBar conversationId={conversationId} isStreaming={effectiveIsStreaming} />
          <div onPointerEnter={preloadChatTranscript} onFocusCapture={preloadChatTranscript}>
            <ChatComposer
              draftKey={conversationId ?? 'new'}
              onSubmit={handleComposerSubmit}
              isGenerating={effectiveIsStreaming}
              onStop={onAbort}
              model={whirlModel}
              onModelChange={handleModelChange}
              placeholder="Ask anything…"
              {...(onQueue ? { onQueue } : {})}
              {...(queued ? { queued } : {})}
              {...(onDequeue ? { onDequeue } : {})}
              {...(onEditQueued ? { onEditQueued } : {})}
              {...(onMoveQueued ? { onMoveQueued } : {})}
            />
          </div>
        </>
      }
    >
      <div className={styles.transcriptStage}>
        <AnimatePresence mode="sync" initial={false} custom={convDir}>
          <ConversationFrame
            key={convStageKey}
            direction={convDir}
            variants={convMotion.variants}
          >
            {(isPresent) => (
              <div className={styles.frameBodyGrid}>
                <AnimatePresence mode="sync" initial={false}>
                  {frameContentKey === 'loading' ? (
                    <TranscriptSkeleton key="skeleton" delaySec={convMotion.isInstant ? 0 : 0.11} />
                  ) : frameContentKey === 'empty' ? (
                    <motion.div
                      key="empty"
                      className={styles.emptyFrame}
                      initial={convMotion.isInstant ? false : { opacity: 0 }}
                      animate={{
                        opacity: 1,
                        transition: { duration: convMotion.enterSec * 0.85, ease: EASE_OUT },
                      }}
                      exit={{
                        opacity: 0,
                        transition: { duration: convMotion.exitSec, ease: EASE_OUT },
                      }}
                    >
                      <EmptyState onSend={handleSend} />
                    </motion.div>
                  ) : (
                    <motion.div
                      key="messages"
                      className={styles.transcriptList}
                      data-virtualize={isPresent ? 'true' : undefined}
                      initial={convMotion.isInstant ? false : { opacity: 0 }}
                      animate={{
                        opacity: 1,
                        transition: { duration: convMotion.enterSec * 0.85, ease: EASE_OUT },
                      }}
                      exit={{
                        opacity: 0,
                        transition: { duration: convMotion.exitSec, ease: EASE_OUT },
                      }}
                    >
                      <Suspense fallback={<TranscriptSkeleton delaySec={convMotion.isInstant ? 0 : 0.11} />}>
                        {visibleMessages.map((msg, i) => (
                          <MessageBubble
                            key={msg.id}
                            message={msg}
                            index={i}
                            highlighted={searchTargetId === msg.id}
                            animateOnMount={animateBubblesOnMount}
                            onApproveToolCall={onApproveToolCall}
                            onDenyToolCall={onDenyToolCall}
                            onRegenerate={handleRegenerate}
                            onStop={onStop}
                          />
                        ))}
                      </Suspense>
                      {isStreaming && visibleMessages.length > 0 && visibleMessages[visibleMessages.length - 1]?.role === 'user' && (
                        <StreamingSkeleton modelName={activeModelName} phase={orbInfo.phase} />
                      )}
                      <div className={styles.scrollAnchor} />
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            )}
          </ConversationFrame>
        </AnimatePresence>
      </div>
    </ChatSurface>
  );
}
