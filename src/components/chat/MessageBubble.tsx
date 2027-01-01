import { useState, useCallback, useEffect, useMemo, memo, lazy, Suspense, type CSSProperties } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import { getAnimSpeedProfile } from '../../lib/motion';

import type { MessageNode } from '../../types/messages';
import { useAppStore } from '../../store';
import { useMediaQuery } from '../../hooks/use-media-query';
import { BranchNavigator } from './BranchNavigator';
import { AttachmentChips } from './AttachmentChips';
import { MessageContent } from './MessageContent';
import { StreamTimeline } from './StreamTimeline';
import { AssistantStatus } from './AssistantStatus';
import { ArtifactDelivery } from './ArtifactDelivery';
import { SourcesSection } from './SourcesSection';
import { WebSearchStatus } from './WebSearchStatus';
import { MessageCapabilityAttribution } from '../skills/SkillRoutingIndicator';
import { ThinkingOrb, inferLLMOrbState } from '../orb';

const ResearchRunPanel = lazy(() => import('../research/ResearchRunPanel').then((m) => ({ default: m.ResearchRunPanel })));
const ExecutionTimeline = lazy(() => import('../execution/ExecutionTimeline').then((m) => ({ default: m.ExecutionTimeline })));
const SwarmTrace = lazy(() => import('../swarm/SwarmTrace').then((m) => ({ default: m.SwarmTrace })));
import { copyCodeText } from './CodeBlock';
import { formatTime } from '../../lib/format';
import { extractMessageSources } from '../../lib/citations';
import { sanitizeErrorMessage } from '../../engine/input-sanitizer';
import { findModel } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import { deriveAssistantActivity, deriveSearchActivity } from '../../lib/assistant-activity';
import {
  Pin, Copy, Check, ThumbsUp, ThumbsDown, RotateCcw, AlertTriangle, Settings,
  Volume2, VolumeX, Edit3, X, Square, Undo2, MoreHorizontal, Info,
} from 'lucide-react';
import { putMessage } from '../../db/messages-repo';
import { soundManager } from '../../lib/sound';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import styles from './MessageBubble.module.css';

interface MessageBubbleProps {
  message: MessageNode;
  onApproveToolCall?: (messageId: string, toolCallId: string) => void;
  onDenyToolCall?: (messageId: string, toolCallId: string) => void;
  onRegenerate?: (messageId: string) => void;
  onStop?: () => void;
  style?: CSSProperties;
  index?: number;
  highlighted?: boolean;
  animateOnMount?: boolean;
}

function MessageBubbleImpl({
  message,
  onApproveToolCall,
  onDenyToolCall,
  onRegenerate,
  onStop,
  style,
  highlighted = false,
  animateOnMount = true,
}: MessageBubbleProps): JSX.Element {
  const navigate = useNavigate();
  const reduced = useReducedMotion();
  const isNarrow = useMediaQuery('(max-width: 520px)');
  const animSpeed = useAppStore((s) => s.animSpeed);
  const motionProfile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const bubbleVariants = useMemo(() => ({
    hidden: {
      opacity: 0,
      y: isInstant ? 0 : Math.min(10, motionProfile.travelPx),
    },
    visible: {
      opacity: 1,
      y: 0,
      transition: {
        duration: isInstant ? 0.001 : motionProfile.enterMs / 1000,
        ease: motionProfile.easeOut,
      },
    },
  }), [isInstant, motionProfile]);
  const siblingCount = useAppStore((s) =>
    message.parentId ? (s.messageMap.get(message.parentId)?.childIds.length ?? 1) : 1,
  );
  const siblingIndex = useAppStore((s) =>
    message.parentId ? (s.messageMap.get(message.parentId)?.childIds.indexOf(message.id) ?? 0) : 0,
  );
  const [copied, setCopied] = useState(false);
  const [rating, setRating] = useState<'up' | 'down' | null>(message.metadata?.feedback ?? null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState('');
  const [rewindPending, setRewindPending] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);

  const textContent = useMemo(
    () =>
      (message.content || [])
        .filter((p) => p && p.type === 'text')
        .map((p) => (p as { type: 'text'; text: string }).text)
        .join('\n'),
    [message.content],
  );

  const { timeStr, isoTimestamp } = useMemo(() => {
    const dt = new Date(message.timestamp);
    return {
      timeStr: formatTime(dt),
      isoTimestamp: dt.toISOString(),
    };
  }, [message.timestamp]);

  const isAssistant = message.role === 'assistant';
  const isUser = message.role === 'user';
  const isStreaming = message.status === 'streaming';
  const hasCopyableText = textContent.trim().length > 0;

  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!isStreaming) {
      setElapsed(0);
      return;
    }
    const startedAt = Date.now();
    const id = setInterval(() => {
      setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [isStreaming]);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const handleToggleSpeech = useCallback(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      useAppStore.getState().addToast({
        type: 'warning',
        title: 'Speech synthesis not supported in this browser',
        duration: 2000,
        dismissible: true,
      });
      return;
    }

    if (isSpeaking) {
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
      return;
    }

    if (!hasCopyableText) return;

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(textContent);
    utterance.rate = 1.05;
    utterance.onend = () => setIsSpeaking(false);
    utterance.onerror = () => setIsSpeaking(false);
    setIsSpeaking(true);
    window.speechSynthesis.speak(utterance);
  }, [isSpeaking, hasCopyableText, textContent]);

  const hasSiblings = Boolean(message.parentId) && siblingCount > 1;

  const hasExecutionEvents = (message.executionEvents?.length ?? 0) > 0;
  const hasToolCalls = message.toolCalls && message.toolCalls.length > 0;
  const hasThinking =
    Boolean(message.thinkingContent && message.thinkingContent.trim().length > 0) ||
    Boolean(message.blocks?.some((b) => b.type === 'think' && b.content.trim().length > 0));
  const isPinned = Boolean(message.metadata?.pinned);
  const swarmRunId = message.metadata?.swarmRunId;
  const hasResearchPanel = Boolean(message.toolResults?.some((r) => Boolean(r.research)));

  const sources = useMemo(
    () => (isAssistant ? extractMessageSources(message) : []),
    [isAssistant, message],
  );

  const swarmMode = useAppStore((s) => s.swarmMode);
  const comparisonMode = useAppStore((s) => s.comparisonMode);

  const orbInfo = inferLLMOrbState(message, isStreaming, { swarmMode, comparisonMode });

  const searchActivity = useMemo(
    () => (isAssistant ? deriveSearchActivity(message, isStreaming) : null),
    [isAssistant, message, isStreaming],
  );
  const searchSearching = searchActivity?.searching ?? false;
  const activity = useMemo(() => {
    if (!isAssistant) return null;
    if (hasExecutionEvents) return null;
    const next = deriveAssistantActivity(message, isStreaming);
    return next && searchSearching ? null : next;
  }, [isAssistant, hasExecutionEvents, message, isStreaming, searchSearching]);

  const handleTogglePin = useCallback(() => {
    soundManager.play('ui.select');
    useAppStore.setState((state) => {
      const node = state.messageMap.get(message.id);
      if (node) {
        node.metadata.pinned = !node.metadata.pinned;
        node._clock += 1;
      }
    });
    const updated = useAppStore.getState().messageMap.get(message.id);
    if (updated) void putMessage(updated);
  }, [message.id]);

  const handleCopy = useCallback(async () => {
    if (!hasCopyableText) return;
    const ok = await copyCodeText(textContent);
    if (ok) {
      soundManager.play('action.success');
      setCopied(true);
      useAppStore.getState().addToast({
        type: 'info',
        title: 'Copied message to clipboard',
        duration: 1800,
        dismissible: true,
      });
      setTimeout(() => setCopied(false), 1800);
    } else {
      soundManager.play('action.error');
    }
  }, [hasCopyableText, textContent]);

  const handleRate = useCallback((type: 'up' | 'down') => {
    soundManager.play('ui.select');
    const nextRating = rating === type ? undefined : type;
    setRating(nextRating ?? null);
    useAppStore.setState((state) => {
      const node = state.messageMap.get(message.id);
      if (node) {
        node.metadata.feedback = nextRating;
        node._clock += 1;
      }
    });
    const updated = useAppStore.getState().messageMap.get(message.id);
    if (updated) void putMessage(updated);
    useAppStore.getState().addToast({
      type: 'info',
      title: type === 'up' ? 'Feedback recorded: Helpful' : 'Feedback recorded',
      duration: 1800,
      dismissible: true,
    });
  }, [message.id, rating]);

  const handleStartEdit = () => {
    setEditText(textContent);
    setIsEditing(true);
  };

  const handleSaveEdit = () => {
    if (!editText.trim() || editText === textContent) {
      setIsEditing(false);
      return;
    }
    useAppStore.setState((state) => {
      const node = state.messageMap.get(message.id);
      if (node) {
        node.content = [{ type: 'text', text: editText.trim() }];
        node._clock += 1;
      }
    });
    const updated = useAppStore.getState().messageMap.get(message.id);
    if (updated) void putMessage(updated);
    setIsEditing(false);
    if (message.childIds.length > 0 && onRegenerate) {
      onRegenerate(message.childIds[0]);
    }
  };

  const { modelDisplayName, providerDisplayName, modelTooltip } = useMemo(() => {
    const entry = isAssistant && message.model ? findModel(message.model) : undefined;
    const displayName = isAssistant
      ? (entry?.displayName ?? message.model ?? 'Assistant')
      : 'You';
    const providerName = entry?.providerId
      ? (PROVIDER_META[entry.providerId]?.displayName ?? entry.providerId)
      : (message.provider ? (PROVIDER_META[message.provider]?.displayName ?? message.provider) : null);
    const tooltip = [
      providerName && displayName ? `${providerName} · ${displayName}` : displayName,
      message.latency ? `${(message.latency / 1000).toFixed(1)}s` : null,
      message.tokenCounts?.output ? `${message.tokenCounts.output} tokens` : null,
    ].filter(Boolean).join(' · ');
    return { modelDisplayName: displayName, providerDisplayName: providerName, modelTooltip: tooltip };
  }, [isAssistant, message.model, message.provider, message.latency, message.tokenCounts?.output]);

  const infoRows = useMemo<Array<{ label: string; value: string; mono?: boolean }>>(() => {
    if (!isAssistant) return [];
    const rows: Array<{ label: string; value: string; mono?: boolean }> = [];
    if (message.model) rows.push({ label: 'Model', value: modelDisplayName });
    if (providerDisplayName) rows.push({ label: 'Provider', value: providerDisplayName });
    rows.push({ label: 'Status', value: message.status });
    if (typeof message.metadata?.agentStep === 'number') {
      rows.push({ label: 'Agent step', value: `#${message.metadata.agentStep}`, mono: true });
    }
    if (swarmRunId) {
      rows.push({ label: 'Execution', value: 'Swarm' });
    }
    if (message.latency && message.latency > 0) {
      rows.push({ label: 'Latency', value: `${(message.latency / 1000).toFixed(2)}s`, mono: true });
    }
    const tc = message.tokenCounts;
    if (tc?.input > 0) rows.push({ label: 'Input tokens', value: tc.input.toLocaleString(), mono: true });
    if (tc?.output > 0) rows.push({ label: 'Output tokens', value: tc.output.toLocaleString(), mono: true });
    if (tc?.thinking > 0) rows.push({ label: 'Thinking tokens', value: tc.thinking.toLocaleString(), mono: true });
    if (tc?.cached > 0) rows.push({ label: 'Cached tokens', value: tc.cached.toLocaleString(), mono: true });
    if (message.metadata?.cache && message.metadata.cache.cachedTokens > 0) {
      const pct = Math.round(message.metadata.cache.hitRatio * 100);
      rows.push({ label: 'Cache hit', value: `${pct}%`, mono: true });
    }
    if (message.costEstimate?.totalCost > 0) {
      rows.push({
        label: 'Est. cost',
        value: `$${message.costEstimate.totalCost < 0.01 ? message.costEstimate.totalCost.toFixed(5) : message.costEstimate.totalCost.toFixed(4)}`,
        mono: true,
      });
    }
    if (sources.length > 0) {
      rows.push({ label: 'Sources', value: String(sources.length), mono: true });
    }
    return rows;
  }, [isAssistant, message, modelDisplayName, providerDisplayName, swarmRunId, sources.length]);

  return (
    <motion.div
      className={styles.bubble}
      id={`message-${message.id}`}
      data-message-id={message.id}
      data-role={message.role}
      data-status={message.status}
      data-pinned={isPinned}
      data-search-match={highlighted ? 'true' : undefined}
      style={style}
      variants={bubbleVariants}
      initial={!reduced && animateOnMount ? 'hidden' : false}
      animate="visible"
    >
      {isUser && message.attachmentIds.length > 0 && (
        <AttachmentChips attachmentIds={message.attachmentIds} content={message.content} />
      )}

      {isAssistant && isStreaming && (
        <AnimatePresence initial={false}>
          {!activity && !searchSearching && !hasExecutionEvents && !swarmRunId && (
            <motion.div
              className={styles.streamingPresence}
              initial={isInstant ? { opacity: 0 } : { opacity: 0, y: Math.min(8, motionProfile.travelPx) }}
              animate={{ opacity: 1, y: 0, transition: { duration: isInstant ? 0.001 : motionProfile.enterMs / 1000, ease: motionProfile.easeOut } }}
              exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, y: -4, transition: { duration: motionProfile.exitMs / 1000, ease: motionProfile.easeOut } }}
            >
              <div className={styles.presenceOrbWrap} aria-hidden="true">
                <ThinkingOrb state={orbInfo.state} size={40} theme="auto" />
              </div>
              <div className={styles.presenceInfo}>
                <div className={styles.presenceTitle}>
                  <span className={styles.presenceModel}>{modelDisplayName}</span>
                  <span className={styles.presenceVerb}>{orbInfo.verb}…</span>
                  {elapsed > 0 && <span className={styles.presenceElapsed}>{elapsed}s</span>}
                </div>
                {orbInfo.detail && (
                  <span className={styles.presenceDetail}>{orbInfo.detail}</span>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      )}

      {!hasExecutionEvents && !swarmRunId && (activity || (isAssistant && searchActivity)) && (
        <div className={styles.statusPart}>
          {activity && (
            <div className={styles.activityRow} data-state={activity.state}>
              <AssistantStatus activity={activity} />
            </div>
          )}

          {isAssistant && searchActivity && (
            <div className={styles.searchActivity}>
              <WebSearchStatus message={message} isStreaming={isStreaming} embedded />
            </div>
          )}
        </div>
      )}

      {isAssistant && swarmRunId && (
        <Suspense fallback={null}>
          <SwarmTrace runId={swarmRunId} />
        </Suspense>
      )}

      <div className={styles.content}>
        {message.status === 'error' || (textContent && (textContent.startsWith('Error:') || textContent.startsWith('Execution failed:'))) ? (
          <div className={styles.errorCard}>
            <div className={styles.errorHeader}>
              <AlertTriangle size={16} aria-hidden="true" />
              <span>Generation Error</span>
            </div>
            <div className={styles.errorBody}>
              {sanitizeErrorMessage(textContent || 'An unexpected error occurred while generating the response.')}
            </div>
            <div className={styles.errorActions}>
              {onRegenerate && (
                <button
                  type="button"
                  className={`${styles.errorActionBtn} ${styles.errorActionBtnPrimary}`}
                  onClick={() => onRegenerate(message.id)}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>Retry</span>
                </button>
              )}
              <button
                type="button"
                className={styles.errorActionBtn}
                onClick={() => {
                  useAppStore.getState().setSelectedModelId('gemini-3.1-flash-lite');
                  onRegenerate?.(message.id);
                }}
              >
                <span>Switch to Gemini 3.1 Flash Lite</span>
              </button>
              <button
                type="button"
                className={styles.errorActionBtn}
                onClick={() => navigate('/settings?tab=api-keys')}
              >
                <Settings size={13} aria-hidden="true" />
                <span>API Settings</span>
              </button>
            </div>
          </div>
        ) : isEditing ? (
          <div className={styles.editModeWrapper}>
            <textarea
              className={styles.editTextarea}
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              rows={3}
              autoFocus
            />
            <div className={styles.editModeActions}>
              <button
                type="button"
                className={styles.editCancelBtn}
                onClick={() => setIsEditing(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.editSaveBtn}
                onClick={handleSaveEdit}
              >
                Save & Resubmit
              </button>
            </div>
          </div>
        ) : isAssistant ? (
          !isStreaming && !textContent.trim() && !hasToolCalls && !hasThinking && !hasExecutionEvents && !searchActivity && !swarmRunId ? (
            <div className={styles.errorCard}>
              <div className={styles.errorHeader}>
                <AlertTriangle size={16} aria-hidden="true" />
                <span>No Response Generated</span>
              </div>
              <div className={styles.errorBody}>
                The model took too long or did not return text. Tap Retry to send your message again, or switch to Gemini 3.1 Flash Lite.
              </div>
              <div className={styles.errorActions}>
                {onRegenerate && (
                  <button
                    type="button"
                    className={`${styles.errorActionBtn} ${styles.errorActionBtnPrimary}`}
                    onClick={() => onRegenerate(message.id)}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                )}
                <button
                  type="button"
                  className={styles.errorActionBtn}
                  onClick={() => {
                    useAppStore.getState().setSelectedModelId('gemini-3.1-flash-lite');
                    onRegenerate?.(message.id);
                  }}
                >
                  <span>Switch to Gemini 3.1 Flash Lite</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              {!swarmRunId && hasExecutionEvents && (
                <Suspense fallback={null}>
                  <ExecutionTimeline
                    message={message}
                    isStreaming={isStreaming}
                    defaultCollapsed={!isStreaming}
                  />
                </Suspense>
              )}
              <StreamTimeline
                message={message}
                isStreaming={isStreaming}
                suppressToolBlocks={hasExecutionEvents}
                suppressThinkBlocks={hasExecutionEvents}
                onApproveToolCall={(tcId) => onApproveToolCall?.(message.id, tcId)}
                onDenyToolCall={(tcId) => onDenyToolCall?.(message.id, tcId)}
                onRegenerate={onRegenerate}
                sources={sources}
              />
              {hasResearchPanel && (
                <Suspense fallback={null}>
                  <ResearchRunPanel message={message} />
                </Suspense>
              )}
              {!isStreaming && sources.length > 0 && !hasResearchPanel && (
                <SourcesSection sources={sources} />
              )}
            </>
          )
        ) : textContent ? (
          <MessageContent
            text={textContent}
            messageId={message.id}
            conversationId={message.conversationId}
            isStreaming={isStreaming}
          />
        ) : null}
      </div>

      {isAssistant && <ArtifactDelivery message={message} />}

      {/* Renders only when real execution evidence exists (tools, skills or
          execution events). Loaded-without-evidence skills stay absent. */}
      {isAssistant && !isStreaming && (
        <MessageCapabilityAttribution message={message} />
      )}

      <div className={styles.messageFooterBar}>
        <div className={styles.footerLeft}>
          <time className={styles.footerTimestamp} dateTime={isoTimestamp}>
            {timeStr}
          </time>
            {isAssistant && message.model && (
              <>
                <span className={styles.footerSep} aria-hidden="true">·</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className={styles.modelTag}>{modelDisplayName}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top">{modelTooltip}</TooltipContent>
                </Tooltip>
              </>
            )}
          </div>

          <div className={styles.footerActions}>
            {isAssistant && isStreaming && onStop && (
              <button
                type="button"
                className={styles.streamStopBtn}
                onClick={onStop}
                aria-label="Stop generating"
              >
                <Square size={9} fill="currentColor" aria-hidden="true" />
                <span>Stop</span>
              </button>
            )}

            {isUser && !isEditing && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={styles.footerBtn}
                    onClick={handleStartEdit}
                    aria-label="Edit message"
                  >
                    <Edit3 size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Edit message</TooltipContent>
              </Tooltip>
            )}

            {isUser && (
              rewindPending ? (
                <span className={styles.rewindConfirm}>
                  <span className={styles.rewindConfirmLabel}>Discard later turns?</span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={styles.footerBtn}
                        onClick={() => {
                          useAppStore.getState().setActiveLeaf(message.id);
                          setRewindPending(false);
                        }}
                        aria-label="Confirm rewind"
                      >
                        <Check size={14} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">Confirm rewind</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={styles.footerBtn}
                        onClick={() => setRewindPending(false)}
                        aria-label="Cancel rewind"
                      >
                        <X size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">Cancel</TooltipContent>
                  </Tooltip>
                </span>
              ) : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={styles.footerBtn}
                      onClick={() => {
                        const branch = useAppStore.getState().getActiveBranchMessages();
                        const idx = branch.findIndex((m) => m.id === message.id);
                        const laterCount = idx >= 0 ? branch.length - idx - 1 : 0;
                        if (laterCount > 0) {
                          setRewindPending(true);
                        } else {
                          useAppStore.getState().setActiveLeaf(message.id);
                        }
                      }}
                      aria-label="Rewind to here"
                    >
                      <Undo2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Rewind to here</TooltipContent>
                </Tooltip>
              )
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={`${styles.footerBtn} t-tap`}
                  data-copied={copied ? 'true' : undefined}
                  disabled={!hasCopyableText}
                  onClick={handleCopy}
                  aria-label={copied ? 'Copied' : 'Copy message text'}
                >
                  <span className="t-swap" aria-hidden="true">
                    <span data-on={!copied ? 'true' : undefined}>
                      <Copy size={14} strokeWidth={1.75} />
                    </span>
                    <span data-on={copied ? 'true' : undefined}>
                      <Check size={14} strokeWidth={2} className={`${styles.successIcon} t-draw`} />
                    </span>
                  </span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{copied ? 'Copied' : 'Copy message'}</TooltipContent>
            </Tooltip>

            {isAssistant && onRegenerate && !isStreaming && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={styles.footerBtn}
                    onClick={() => onRegenerate(message.id)}
                    aria-label="Regenerate response"
                  >
                    <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Regenerate response</TooltipContent>
              </Tooltip>
            )}

            {isAssistant && !isStreaming && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={`${styles.footerBtn} ${rating === 'up' ? styles.ratedUp : ''}`}
                    aria-pressed={rating === 'up'}
                    onClick={() => handleRate('up')}
                    aria-label="Helpful"
                  >
                    <ThumbsUp size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{rating === 'up' ? 'Marked helpful' : 'Helpful'}</TooltipContent>
              </Tooltip>
            )}

            {!isNarrow && isAssistant && !isStreaming && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={`${styles.footerBtn} ${rating === 'down' ? styles.ratedDown : ''}`}
                      aria-pressed={rating === 'down'}
                      onClick={() => handleRate('down')}
                      aria-label="Unhelpful"
                    >
                      <ThumbsDown size={14} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{rating === 'down' ? 'Marked unhelpful' : 'Unhelpful'}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={`${styles.footerBtn} ${isSpeaking ? styles.activeSpeakingBtn : ''}`}
                      aria-pressed={isSpeaking}
                      disabled={!hasCopyableText && !isSpeaking}
                      onClick={handleToggleSpeech}
                      aria-label={isSpeaking ? 'Stop speech' : 'Read aloud'}
                    >
                      {isSpeaking
                        ? <VolumeX size={14} strokeWidth={1.75} aria-hidden="true" />
                        : <Volume2 size={14} strokeWidth={1.75} aria-hidden="true" />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{isSpeaking ? 'Stop speech' : 'Read aloud'}</TooltipContent>
                </Tooltip>
              </>
            )}

            {(!isNarrow || isUser) && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={`${styles.footerBtn} ${isPinned ? styles.pinnedActive : ''}`}
                    aria-pressed={isPinned}
                    onClick={handleTogglePin}
                    aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                  >
                    <Pin size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{isPinned ? 'Unpin message' : 'Pin message'}</TooltipContent>
              </Tooltip>
            )}

            {isAssistant && !isStreaming && infoRows.length > 0 && (
              <Popover open={infoOpen} onOpenChange={setInfoOpen}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className={styles.footerBtn}
                        aria-label="Message info"
                        aria-expanded={infoOpen}
                      >
                        <Info size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </PopoverTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="top">Message info</TooltipContent>
                </Tooltip>
                <PopoverContent
                  side="top"
                  align="end"
                  sideOffset={6}
                  collisionPadding={12}
                  unstyled
                  className={styles.infoPopover}
                >
                  <p className={styles.infoTitle}>Message details</p>
                  <dl className={styles.infoGrid}>
                    {infoRows.map((row) => (
                      <div key={row.label} className={styles.infoRow}>
                        <dt className={styles.infoLabel}>{row.label}</dt>
                        <dd className={`${styles.infoValue}${row.mono ? ` ${styles.infoValueMono}` : ''}`}>
                          {row.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </PopoverContent>
              </Popover>
            )}

            {isNarrow && isAssistant && !isStreaming && (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={`${styles.footerBtn} ${isPinned || isSpeaking || rating === 'down' ? styles.overflowItemActive : ''}`}
                        aria-label="More message actions"
                      >
                        <MoreHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="top">More actions</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end" side="top">
                  <DropdownMenuItem
                    disabled={!hasCopyableText && !isSpeaking}
                    onSelect={handleToggleSpeech}
                  >
                    {isSpeaking
                      ? <VolumeX size={14} className="mr-2" aria-hidden="true" />
                      : <Volume2 size={14} className="mr-2" aria-hidden="true" />}
                    <span>{isSpeaking ? 'Stop reading' : 'Read aloud'}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={handleTogglePin}>
                    <Pin size={14} className="mr-2" aria-hidden="true" />
                    <span>{isPinned ? 'Unpin message' : 'Pin message'}</span>
                  </DropdownMenuItem>
                  {infoRows.length > 0 && (
                    <DropdownMenuItem onSelect={() => setInfoOpen(true)}>
                      <Info size={14} className="mr-2" aria-hidden="true" />
                      <span>Message info</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => handleRate('down')}>
                    <ThumbsDown size={14} className="mr-2" aria-hidden="true" />
                    <span>{rating === 'down' ? 'Remove unhelpful mark' : 'Mark unhelpful'}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
        </div>
      </div>

      {hasSiblings && message.parentId && (
        <div className={styles.branchNav}>
          <BranchNavigator
            parentId={message.parentId}
            currentIndex={siblingIndex}
            totalSiblings={siblingCount}
          />
        </div>
      )}
    </motion.div>
  );
}

export const MessageBubble = memo(MessageBubbleImpl, (prev, next) => {
  return (
    prev.message.id === next.message.id &&
    prev.message._clock === next.message._clock &&
    prev.message.status === next.message.status &&
    prev.highlighted === next.highlighted &&
    prev.index === next.index &&
    prev.style === next.style &&
    prev.onApproveToolCall === next.onApproveToolCall &&
    prev.onDenyToolCall === next.onDenyToolCall &&
    prev.onRegenerate === next.onRegenerate &&
    prev.onStop === next.onStop
  );
});
