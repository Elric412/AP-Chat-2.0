"use client";

import {
  IconArrowUp,
  IconLoader2,
  IconMicrophoneFilled,
  IconPlayerStopFilled,
  IconPlaylistAdd,
} from "@tabler/icons-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";

import { EASE_OUT, pinRasterPath } from "@/lib/motion";
import { SquishButton } from "./squish-button";

export type SendButtonState =
  | "voice"
  | "send"
  | "sending"
  | "compacting"
  | "stop"
  | "queue";

const LABELS: Record<SendButtonState, string> = {
  voice: "Start voice input",
  send: "Send message",
  sending: "Sending message",
  compacting: "Compacting context",
  stop: "Stop generating",
  queue: "Queue message",
};

const getIconSwap = (reduced: boolean) =>
  reduced
    ? {
        initial: { opacity: 0 },
        animate: { opacity: 1, transition: { duration: 0.11, ease: EASE_OUT } },
        exit: { opacity: 0, transition: { duration: 0.07, ease: EASE_OUT } },
      }
    : {
        initial: { opacity: 0, scale: 0.92, filter: "blur(2px)" },
        animate: {
          opacity: 1,
          scale: 1,
          filter: "blur(0px)",
          transition: { duration: 0.15, ease: EASE_OUT },
        },
        exit: {
          opacity: 0,
          scale: 0.92,
          filter: "blur(2px)",
          transition: { duration: 0.095, ease: EASE_OUT },
        },
      };

export function SendButton({
  state,
  canSend,
  onSend,
  onStop,
  onQueue,
  onVoice,
}: {
  state: SendButtonState;
  canSend: boolean;
  onSend: () => void;
  onStop?: () => void;
  onQueue?: () => void;
  onVoice?: () => void;
}) {
  const reduced = Boolean(useReducedMotion());
  const iconSwap = getIconSwap(reduced);
  return (
    <SquishButton
      sound={state === "send" ? false : "ui.click"}
      aria-label={LABELS[state]}
      title={state === "queue" ? "Sends when the reply finishes" : undefined}
      disabled={
        state === "sending" ||
        state === "compacting" ||
        ((state === "send" || state === "queue") && !canSend)
      }
      onClick={
        state === "stop"
          ? onStop
          : state === "queue"
            ? onQueue
            : state === "voice"
              ? onVoice
              : onSend
      }
      className={`relative size-8 shrink-0 justify-center rounded-full p-0 [@media(pointer:coarse)]:size-9 ${
        canSend || state === "stop" || state === "voice"
          ? "bg-foreground text-background [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/90 cursor-pointer shadow-sm"
          : "bg-foreground/10 text-foreground/35 cursor-not-allowed"
      }`}
    >
      <AnimatePresence initial={false}>
        <motion.span
          key={state}
          {...iconSwap}
          transformTemplate={pinRasterPath}
          className="absolute inset-0 flex items-center justify-center"
        >
          {state === "stop" ? (
            <IconPlayerStopFilled size={14} />
          ) : state === "queue" ? (
            <IconPlaylistAdd size={16} stroke={2.25} />
          ) : state === "sending" || state === "compacting" ? (
            <IconLoader2 size={16} className="animate-spin motion-reduce:animate-none" />
          ) : state === "voice" ? (
            <IconMicrophoneFilled size={15} />
          ) : (
            <IconArrowUp size={16} stroke={2.5} />
          )}
        </motion.span>
      </AnimatePresence>
    </SquishButton>
  );
}
