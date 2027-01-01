import type { ComposerQuestion } from "@/lib/questions";

export type ComposerFaceMode = "voice" | "question" | "composer";

export type SendButtonActionState =
  | "stop"
  | "queue"
  | "compacting"
  | "sending"
  | "voice"
  | "send";

export interface SendButtonStateOptions {
  isGenerating: boolean;
  hasStopHandler: boolean;
  canQueue: boolean;
  composerEmpty: boolean;
  compactionStatus: "idle" | "compacting" | "error";
  sending: boolean;
  voiceOffered: boolean;
}

/**
 * Pure state machine derivation for SendButton.
 * Eliminates nested ternary branching with explicit priority rules.
 */
export function deriveSendButtonState({
  isGenerating,
  hasStopHandler,
  canQueue,
  composerEmpty,
  compactionStatus,
  sending,
  voiceOffered,
}: SendButtonStateOptions): SendButtonActionState {
  if (isGenerating && hasStopHandler) {
    if (canQueue && !composerEmpty) {
      return "queue";
    }
    return "stop";
  }

  if (compactionStatus === "compacting") {
    return "compacting";
  }

  if (sending) {
    return "sending";
  }

  if (voiceOffered && composerEmpty) {
    return "voice";
  }

  return "send";
}

/**
 * Pure state machine derivation for composer face presentation.
 * Dictation outranks questions; questions outrank standard composer.
 */
export function deriveComposerFace(
  voiceActive: boolean,
  activeQuestion: ComposerQuestion | null,
): ComposerFaceMode {
  if (voiceActive) {
    return "voice";
  }
  if (activeQuestion) {
    return "question";
  }
  return "composer";
}

export type ComposerLifecycleState =
  | "ready"
  | "dragging_files"
  | "paste_dialog"
  | "voice"
  | "question"
  | "sending"
  | "generating"
  | "compacting";

export interface ComposerLifecycleOptions {
  dragging: boolean;
  hasPendingPaste: boolean;
  voiceActive: boolean;
  activeQuestion: ComposerQuestion | null;
  sending: boolean;
  isGenerating: boolean;
  compactionStatus: "idle" | "compacting" | "error";
}

export function deriveComposerLifecycleState({
  dragging,
  hasPendingPaste,
  voiceActive,
  activeQuestion,
  sending,
  isGenerating,
  compactionStatus,
}: ComposerLifecycleOptions): ComposerLifecycleState {
  if (dragging) return "dragging_files";
  if (hasPendingPaste) return "paste_dialog";
  if (voiceActive) return "voice";
  if (activeQuestion) return "question";
  if (compactionStatus === "compacting") return "compacting";
  if (sending) return "sending";
  if (isGenerating) return "generating";
  return "ready";
}
