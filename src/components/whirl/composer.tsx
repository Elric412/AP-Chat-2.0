"use client";

import { useMemo, useRef, useState, type RefObject } from "react";
import { IconCloudUpload } from "@tabler/icons-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";

import {
  attachmentRejectionReason,
  directAttachmentRejection,
  getAttachmentType,
  type AttachmentUpload,
  type FileLike,
} from "@/lib/attachments";
import { useCoarsePointer } from "@/lib/coarse-pointer";
import { useDeploymentFeatures } from "@/lib/deployment-features";
import {
  effectiveGates,
  useSearchPref,
  useThinkingPref,
  type ComposerGates,
} from "@/lib/composer-gates";
import {
  useMentionableIntegrations,
  type MentionTarget,
} from "@/lib/integrations";
import {
  findMentionedTargets,
  mentionRanges,
  splitMentionSegments,
} from "@/lib/mentions";
import { useModelAccess } from "@/lib/model-access";
import {
  defaultLockedModel,
  lockedSendRejection,
  useLockedModels,
} from "@/lib/locked/locked-models";
import { useComposerModels } from "@/lib/model-catalog";
import { MASK_TEXT } from "@/lib/replay-guard";
import { cn } from "@/lib/utils";
import { useModelFavorites } from "@/lib/model-favorites";
import type { SetModelPref } from "@/lib/model-pref";
import { EASE_OUT, pinRasterPath } from "@/lib/motion";
import {
  serializeAnswers,
  type ComposerQuestion,
  type QuestionAnswer,
} from "@/lib/questions";
import { useMentionableSkills } from "@/lib/skills-data";
import { useAttachments } from "@/lib/use-attachments";
import { useAppStore } from "@/store";
import { ModeSelector } from "@/components/execution/ModeSelector";
import { useVoiceInput, useVoiceInputSupported, isVoiceActive, isVoiceFaceVisible } from "@/lib/use-voice-input";
import { useView } from "@/lib/view";

import { AttachMenu } from "./attach-menu";
import { MorphHeight } from "./morph-height";
import { QuestionForm } from "./question-form";
import { ComposerAttachments } from "./composer-attachments";
import {
  useComposerCommandMenu,
  type CommandMenuContext,
} from "./composer-command-menu";
import { MentionHighlight } from "./composer-mentions";
import { ComposerQueue, type QueuedTurn } from "./composer-queue";
import { PasteChoiceDialog } from "./paste-choice-dialog";
import { SendButton } from "./send-button";
import { VoiceFace } from "./voice-face";

import {
  FACE_SWAP,
  MODE_BASE_HEIGHT,
  MODE_PLACEHOLDERS,
  MORPH_SPRING,
  NO_QUEUED,
  PASTE_AS_FILE_THRESHOLD,
} from "./composer-constants";
import { useComposerLayout } from "./use-composer-layout";
import { useComposerMentionsCaret } from "./use-composer-mentions-caret";
import { useComposerPaste, useWindowDrop } from "./use-composer-drag-paste";
import {
  deriveComposerFace,
  deriveComposerLifecycleState,
  deriveSendButtonState,
} from "./composer-state-machine";

export { MODE_BASE_HEIGHT };
export type { ComposerGates };

export type ComposerMentions = {
  integrations: { serverId: string; name: string }[];
  skills: { installId: string; name: string }[];
};

export function Composer({
  value,
  onValueChange,
  onSubmit,
  model,
  onModelChange,
  textareaRef,
  floating = false,
  isGenerating = false,
  onStop,
  onQueue,
  queued = NO_QUEUED,
  onDequeue,
  onEditQueued,
  onMoveQueued,
  compactionStatus = "idle",
  onCompact,
  onLock,
  isLocked = false,
  onRelock,
  placeholder = "Ask anything…",
  question = null,
  onQuestionAnswered,
}: {
  value: string;
  onValueChange: (value: string) => void;
  model: string;
  onModelChange: SetModelPref;
  onSubmit: (
    text: string,
    model: string,
    attachments: AttachmentUpload[],
    gates: ComposerGates,
    mentions: ComposerMentions,
  ) => void | Promise<void>;
  textareaRef?: RefObject<HTMLTextAreaElement>;
  floating?: boolean;
  isGenerating?: boolean;
  onStop?: () => void;
  onQueue?: (
    text: string,
    model: string,
    attachments: AttachmentUpload[],
    gates: ComposerGates,
    mentions: ComposerMentions,
  ) => void | Promise<void>;
  queued?: QueuedTurn[];
  onDequeue?: (item: QueuedTurn) => void;
  onEditQueued?: (item: QueuedTurn, content: string) => void;
  onMoveQueued?: (item: QueuedTurn, direction: -1 | 1) => void;
  compactionStatus?: "idle" | "compacting" | "error";
  onCompact?: () => void;
  onLock?: () => void;
  isLocked?: boolean;
  onRelock?: () => void;
  placeholder?: string;
  question?: ComposerQuestion | null;
  onQuestionAnswered?: (answers: QuestionAnswer[]) => void;
}) {
  const interactionMode = useAppStore((state) => state.interactionMode);
  const setInteractionMode = useAppStore((state) => state.setInteractionMode);
  const researchDepth = useAppStore((state) => state.researchDepth);
  const setResearchDepth = useAppStore((state) => state.setResearchDepth);

  const fallbackRef = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? fallbackRef;

  const [searchPref, setSearchOn] = useSearchPref();

  // Prompt history: recall previous submissions with ArrowUp/ArrowDown.
  const [promptHistory, setPromptHistory] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('byok-prompt-history');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      return [];
    }
  });
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [historyDraft, setHistoryDraft] = useState('');
  const { search: searchAvailable } = useDeploymentFeatures();
  const searchLocked = interactionMode === "research";
  const searchOn = searchLocked ? true : searchAvailable && searchPref;
  const [thinking, setThinking] = useThinkingPref();
  const coarsePointer = useCoarsePointer();
  const reduced = Boolean(useReducedMotion());

  const hasBreak = value.includes("\n");

  const [dismissedQuestionKey, setDismissedQuestionKey] = useState<string | null>(null);
  const activeQuestion =
    question && question.key !== dismissedQuestionKey && !isGenerating
      ? question
      : null;
  const questionActive = activeQuestion !== null;

  const isAuthenticated = true;
  const recorderReady = useVoiceInputSupported();
  const voice = useVoiceInput({
    onTranscript: (text) => {
      const spoken = text.trim();
      if (!spoken) return;
      const next =
        value.length > 0 && !/\s$/.test(value)
          ? `${value} ${spoken}`
          : `${value}${spoken}`;
      onValueChange(next);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
      });
    },
  });

  const voiceOffered = isAuthenticated && recorderReady;
  const voiceActive = isVoiceActive(voice.status);
  const voiceFaceVisible = isVoiceFaceVisible(voice.status);
  const startVoice = voiceOffered ? voice.start : undefined;
  const activeFace = deriveComposerFace(voiceFaceVisible, activeQuestion);
  const messageBarActive = activeFace === "composer";

  const {
    contentRef,
    textBoxRef,
    plusRef,
    rightRef,
    expanded,
    textHeight,
  } = useComposerLayout({
    value,
    hasBreak,
    model,
    messageBarActive,
    textareaRef: ref,
  });

  const attachments = useAttachments({ direct: isLocked });
  const questionAttachments = useAttachments({ direct: isLocked });
  const { isPaid, locked } = useModelAccess();
  const allModels = useComposerModels();
  const { policy: lockedPolicy, allowed: models } = useLockedModels(
    isLocked,
    allModels,
  );

  const sendModel =
    isLocked && !models.some((entry) => entry.key === model)
      ? defaultLockedModel(lockedPolicy)
      : model;
  const lockedRejection =
    isLocked && sendModel !== null
      ? lockedSendRejection(sendModel, lockedPolicy)
      : isLocked
        ? lockedSendRejection(model, lockedPolicy)
        : null;
  const currentModel =
    models.find((entry) => entry.key === sendModel) ??
    models[0] ??
    allModels[0];

  const rejectionFor = (file: FileLike) =>
    (isLocked
      ? directAttachmentRejection(getAttachmentType(file), file.name)
      : null) ?? attachmentRejectionReason(file, currentModel, isPaid === false);

  const hasInvalidFiles = attachments.drafts.some(
    (draft) => draft.status === "error" || rejectionFor(draft) !== null,
  );

  const [sending, setSending] = useState(false);
  const composerEmpty = value.length === 0 && attachments.drafts.length === 0;
  const canSend =
    (value.trim().length > 0 || attachments.drafts.length > 0) &&
    !hasInvalidFiles &&
    !sending &&
    lockedRejection === null &&
    compactionStatus !== "compacting";

  const dispatch = async (handler: typeof onSubmit) => {
    if (!canSend) return;
    const trimmedPrompt = value.trim();
    if (trimmedPrompt) {
      setPromptHistory((prev) => {
        const next = [trimmedPrompt, ...prev.filter((entry) => entry !== trimmedPrompt)].slice(0, 100);
        try {
          localStorage.setItem('byok-prompt-history', JSON.stringify(next));
        } catch {
          // Ignore storage failures.
        }
        return next;
      });
    }
    setSending(true);
    try {
      const files =
        attachments.drafts.length > 0 ? await attachments.resolve() : [];
      const mentions: ComposerMentions = {
        integrations: findMentionedTargets(value, integrations).map(
          ({ serverId, name }) => ({ serverId, name }),
        ),
        skills: findMentionedTargets(value, mentionableSkills).map(
          ({ serverId, name }) => ({ installId: serverId, name }),
        ),
      };
      if (sendModel === null) return;
      const gates = effectiveGates(
        currentModel,
        { search: searchOn, thinking },
        isPaid,
      );
      await handler(
        value.trim(),
        sendModel,
        files,
        searchLocked ? { ...gates, search: true } : gates,
        mentions,
      );
      attachments.clear();
      onValueChange("");
    } catch {
      // Retain draft and attachments on submission error
    } finally {
      setSending(false);
    }
  };

  const submit = async () => {
    if (isGenerating) return;
    await dispatch(onSubmit);
  };

  const canQueue = isGenerating && onQueue !== undefined;
  const queue = async () => {
    if (!canQueue) return;
    await dispatch(onQueue);
  };

  const submitAnswers = async (answers: QuestionAnswer[]) => {
    if (!activeQuestion) return;
    const files = await questionAttachments.resolve();
    if (sendModel === null) return;
    const gates = effectiveGates(
      currentModel,
      { search: searchOn, thinking },
      isPaid,
    );
    await onSubmit(
      serializeAnswers(activeQuestion.questions, answers),
      sendModel,
      files,
      searchLocked ? { ...gates, search: true } : gates,
      { integrations: [], skills: [] },
    );
    onQuestionAnswered?.(answers);
    questionAttachments.clear();
  };

  const {
    askBeforeBigPaste,
    pendingPaste,
    setPendingPaste,
    resolvePaste,
  } = useComposerPaste({
    value,
    textareaRef: ref,
    onValueChange,
    onAddFiles: attachments.addFiles,
  });

  const questionWantsFiles = Boolean(
    activeQuestion?.questions.some((entry) => entry.type === "attachment"),
  );

  const { dragging } = useWindowDrop({
    voiceActive,
    questionActive,
    questionWantsFiles,
    onFiles: attachments.addFiles,
    onQuestionFiles: questionAttachments.addFiles,
  });

  const { openPricing } = useView();
  const integrations = useMentionableIntegrations();
  const mentionableSkills = useMentionableSkills();
  const { favorites } = useModelFavorites();
  const imageTags = useMemo(
    () =>
      attachments.drafts
        .filter((draft) => draft.type.startsWith("image/"))
        .map(({ id, name, previewUrl }) => ({ id, name, previewUrl })),
    [attachments.drafts],
  );

  const commandContext = useMemo<CommandMenuContext>(
    () => ({
      model: sendModel ?? model,
      setModel: onModelChange,
      searchAvailable,
      searchOn,
      setSearchOn,
      thinking,
      setThinking,
      models,
      favorites,
      isPaid,
      locked,
      integrations,
      skills: mentionableSkills,
      images: imageTags,
      openBilling: openPricing,
      compactionStatus,
      onCompact,
      onLock,
      isLocked,
      onRelock,
    }),
    [
      model,
      sendModel,
      onModelChange,
      searchAvailable,
      searchOn,
      setSearchOn,
      thinking,
      setThinking,
      models,
      favorites,
      isPaid,
      locked,
      integrations,
      mentionableSkills,
      imageTags,
      openPricing,
      compactionStatus,
      onCompact,
      onLock,
      isLocked,
      onRelock,
    ],
  );

  const mentionTargets = useMemo<MentionTarget[]>(
    () => [
      ...integrations,
      ...mentionableSkills,
      ...imageTags.map((tag) => ({
        serverId: `image-tag:${tag.id}`,
        name: tag.name,
        logoUrl: tag.previewUrl ?? null,
      })),
    ],
    [integrations, mentionableSkills, imageTags],
  );

  const mentionSegments = useMemo(
    () => splitMentionSegments(value, mentionTargets),
    [value, mentionTargets],
  );
  const ranges = useMemo(() => mentionRanges(mentionSegments), [mentionSegments]);

  const {
    highlightRef,
    hasInlineMentions,
    handleMentionKeys,
    snapSelection,
  } = useComposerMentionsCaret({
    value,
    textHeight,
    ranges,
    textareaRef: ref,
    onValueChange,
  });

  const commandMenu = useComposerCommandMenu({
    value,
    onValueChange,
    textareaRef: ref,
    context: commandContext,
    mentionSpans: ranges,
  });

  const lifecycleState = deriveComposerLifecycleState({
    dragging,
    hasPendingPaste: pendingPaste !== null,
    voiceActive: voiceFaceVisible,
    activeQuestion,
    sending,
    isGenerating,
    compactionStatus,
  });

  return (
    <div
      data-mode={interactionMode}
      data-composer-state={lifecycleState}
      className={cn(
        "composer-pill relative border transition-[border-radius,background-color,border-color,box-shadow] duration-200 ease-out",
        expanded
          ? "rounded-[var(--chat-composer-radius-expanded)]"
          : "rounded-[var(--chat-composer-radius)]",
        floating ? "backdrop-blur-xl" : "",
      )}
    >
      <MorphHeight selfSizing={activeFace === "composer"}>
        <AnimatePresence mode="popLayout" initial={false}>
          {activeFace === "voice" ? (
            <motion.div
              key="voice"
              {...FACE_SWAP}
              transformTemplate={pinRasterPath}
            >
              <VoiceFace voice={voice} />
            </motion.div>
          ) : activeFace === "question" && activeQuestion ? (
            <motion.div
              key={`question-${activeQuestion.key}`}
              {...FACE_SWAP}
              transformTemplate={pinRasterPath}
            >
              <QuestionForm
                question={activeQuestion}
                attachments={questionAttachments}
                rejectionFor={rejectionFor}
                onDismiss={() => {
                  setDismissedQuestionKey(activeQuestion.key);
                  questionAttachments.clear();
                }}
                onSubmit={submitAnswers}
              />
            </motion.div>
          ) : (
            <motion.div
              key="composer"
              {...FACE_SWAP}
              transformTemplate={pinRasterPath}
            >
              <div
                ref={contentRef}
                className="relative p-[var(--density-composer-capsule-pad)]"
              >
                {queued.length > 0 && (
                  <ComposerQueue
                    items={queued}
                    onRemove={onDequeue}
                    {...(onEditQueued ? { onEdit: onEditQueued } : {})}
                    {...(onMoveQueued ? { onMove: onMoveQueued } : {})}
                  />
                )}
                <AnimatePresence initial={false}>
                  {attachments.drafts.length > 0 && (
                    <motion.div
                      key="attachments"
                      initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
                      animate={{
                        height: "auto",
                        opacity: 1,
                        transition: reduced
                          ? { duration: 0.1, ease: EASE_OUT }
                          : {
                              height: MORPH_SPRING,
                              opacity: { duration: 0.15, ease: EASE_OUT },
                            },
                      }}
                      exit={
                        reduced
                          ? { opacity: 0, transition: { duration: 0.07, ease: EASE_OUT } }
                          : {
                              height: 0,
                              opacity: 0,
                              transition: {
                                height: MORPH_SPRING,
                                opacity: { duration: 0.09, ease: EASE_OUT },
                              },
                            }
                      }
                      className="overflow-hidden"
                    >
                      <ComposerAttachments
                        drafts={attachments.drafts}
                        rejectionFor={rejectionFor}
                        onRemove={attachments.remove}
                      />
                    </motion.div>
                  )}
                </AnimatePresence>
                {/* Separated two-row composition: full-width input above bottom controls. */}
                <div className="relative flex flex-col gap-1">
                <motion.div
                  ref={textBoxRef}
                  initial={false}
                  animate={{ height: textHeight }}
                  transition={reduced ? { duration: 0.01 } : MORPH_SPRING}
                  className={cn("relative w-full min-w-0 flex items-start", MASK_TEXT)}
                >
                  {hasInlineMentions && (
                    <MentionHighlight
                      segments={mentionSegments}
                      value={value}
                      expanded={expanded}
                      highlightRef={highlightRef}
                    />
                  )}
                  <textarea
                    ref={ref}
                    value={value}
                    rows={1}
                    data-composer-textarea="true"
                    onChange={(event) => {
                      setHistoryIndex(-1);
                      onValueChange(event.target.value);
                    }}
                    onSelect={snapSelection}
                    onScroll={(event) => {
                      const highlight = highlightRef.current;
                      if (highlight) {
                        highlight.scrollTop = event.currentTarget.scrollTop;
                        highlight.scrollLeft = event.currentTarget.scrollLeft;
                      }
                    }}
                    onKeyDown={(event) => {
                      if (commandMenu.onKeyDown(event)) return;
                      if (handleMentionKeys(event)) return;
                      if (event.key === 'ArrowUp') {
                        const el = event.currentTarget;
                        const caret = el.selectionStart ?? 0;
                        if ((caret === 0 || value === '') && promptHistory.length > 0) {
                          event.preventDefault();
                          if (historyIndex === -1) setHistoryDraft(value);
                          const nextIndex = Math.min(historyIndex + 1, promptHistory.length - 1);
                          setHistoryIndex(nextIndex);
                          const nextValue = promptHistory[nextIndex];
                          onValueChange(nextValue);
                          requestAnimationFrame(() => {
                            const t = ref.current;
                            if (t) t.setSelectionRange(nextValue.length, nextValue.length);
                          });
                          return;
                        }
                      }
                      if (event.key === 'ArrowDown' && historyIndex >= 0) {
                        event.preventDefault();
                        const nextIndex = historyIndex - 1;
                        setHistoryIndex(nextIndex);
                        const nextValue = nextIndex >= 0 ? promptHistory[nextIndex] : historyDraft;
                        onValueChange(nextValue);
                        requestAnimationFrame(() => {
                          const t = ref.current;
                          if (t) t.setSelectionRange(nextValue.length, nextValue.length);
                        });
                        return;
                      }
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !coarsePointer
                      ) {
                        // IME composition confirms candidates with Enter; never send mid-composition.
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        event.preventDefault();
                        void (canQueue ? queue() : submit());
                      }
                    }}
                    onPaste={(event) => {
                      const files = event.clipboardData?.files;
                      if (files && files.length > 0) {
                        event.preventDefault();
                        attachments.addFiles(files);
                        return;
                      }
                      const text = event.clipboardData?.getData("text") ?? "";
                      if (
                        text.length > PASTE_AS_FILE_THRESHOLD &&
                        askBeforeBigPaste
                      ) {
                        event.preventDefault();
                        const el = event.currentTarget;
                        setPendingPaste({
                          text,
                          start: el.selectionStart ?? value.length,
                          end:
                            el.selectionEnd ??
                            el.selectionStart ??
                            value.length,
                        });
                      }
                    }}
                    placeholder={
                      placeholder ||
                      MODE_PLACEHOLDERS[interactionMode] ||
                      "Ask anything…"
                    }
                    aria-label={
                      placeholder ||
                      MODE_PLACEHOLDERS[interactionMode] ||
                      "Ask anything…"
                    }
                    className={`composer-textarea relative block h-full w-full resize-none bg-transparent px-2 py-[2px] text-[15px] leading-[23px] font-sans font-normal tracking-normal text-foreground caret-foreground border-none outline-none shadow-none focus:outline-none focus:ring-0 focus:border-none focus-visible:outline-none focus-visible:ring-0 focus-visible:border-none placeholder:truncate whitespace-pre-wrap break-words overflow-y-auto ${
                      !value && !hasInlineMentions
                        ? "placeholder:text-transparent"
                        : "placeholder:text-muted-foreground"
                    } ${
                      hasInlineMentions ? "text-transparent" : ""
                    }`}
                  />
                  {!value && !hasInlineMentions && (
                    <div
                      className="pointer-events-none absolute inset-0 flex items-start px-2 py-[2px] overflow-hidden"
                      aria-hidden="true"
                    >
                      <AnimatePresence mode="popLayout" initial={false}>
                        <motion.span
                          key={interactionMode}
                          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
                          transition={{
                            duration: reduced ? 0.1 : 0.16,
                            ease: [0.23, 1, 0.32, 1],
                          }}
                          className="truncate text-[15px] leading-[23px] font-sans text-muted-foreground/85 select-none"
                        >
                          {placeholder ||
                            MODE_PLACEHOLDERS[interactionMode] ||
                            "Ask anything…"}
                        </motion.span>
                      </AnimatePresence>
                    </div>
                  )}
                </motion.div>
                <div className="flex items-center justify-between gap-2">
                <div
                  ref={plusRef}
                  className="flex shrink-0 items-center"
                >
                  <AttachMenu
                    onFiles={attachments.addFiles}
                    onVoice={startVoice}
                  />
                </div>
                <div
                  ref={rightRef}
                  className="flex shrink-0 items-center gap-1.5"
                >
                  <ModeSelector
                    value={interactionMode}
                    onChange={setInteractionMode}
                    researchDepth={researchDepth}
                    onResearchDepthChange={setResearchDepth}
                    disabled={sending || compactionStatus === "compacting"}
                    busy={isGenerating}
                    searchAvailable={searchAvailable}
                    searchOn={searchOn}
                    onSearchOnChange={setSearchOn}
                    searchLocked={searchLocked}
                    thinking={thinking}
                    thinkingLevels={currentModel?.thinkingLevels}
                    onThinkingChange={setThinking}
                    gatesLocked={false}
                  />
                  <SendButton
                    state={deriveSendButtonState({
                      isGenerating,
                      hasStopHandler: Boolean(onStop),
                      canQueue,
                      composerEmpty,
                      compactionStatus,
                      sending,
                      voiceOffered,
                    })}
                    canSend={canSend}
                    onSend={() => void submit()}
                    onStop={onStop}
                    onQueue={() => void queue()}
                    onVoice={startVoice}
                  />
                </div>
                </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </MorphHeight>
      {commandMenu.element}
      <PasteChoiceDialog
        open={pendingPaste !== null}
        charCount={pendingPaste?.text.length ?? 0}
        onChoose={resolvePaste}
        onOpenChange={(next) => {
          if (!next) setPendingPaste(null);
        }}
      />
      <AnimatePresence>
        {dragging && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: { duration: 0.15, ease: EASE_OUT } }}
            exit={{ opacity: 0, transition: { duration: 0.09, ease: EASE_OUT } }}
            className="pointer-events-none fixed inset-3 z-50 flex items-center justify-center rounded-3xl border-2 border-dashed border-foreground/25 bg-background/70 backdrop-blur-sm"
          >
            <div className="flex flex-col items-center gap-2 text-muted-foreground">
              <IconCloudUpload size={28} stroke={1.8} />
              <span className="text-sm font-medium">Drop files to attach</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
