import React from "react";
import { IconAlertCircle, IconMicrophone, IconPlayerStopFilled, IconRefresh, IconX } from "@tabler/icons-react";
import type { VoiceInputStatus } from "@/lib/use-voice-input";

export function VoiceFace({
  voice,
}: {
  voice: {
    status: VoiceInputStatus;
    error?: string | null;
    stop: () => void;
    start: () => void;
    reset?: () => void;
  };
}) {
  if (voice.status === "error") {
    return (
      <div className="flex h-12 items-center justify-between px-4 py-2 gap-3" data-voice-status="error">
        <div className="flex items-center gap-2 min-w-0 text-destructive">
          <IconAlertCircle size={16} className="shrink-0" />
          <span className="truncate text-sm font-medium">
            Voice input failed{voice.error ? `: ${voice.error}` : ""}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={voice.start}
            aria-label="Retry voice input"
            className="flex size-8 cursor-pointer items-center justify-center rounded-full bg-muted hover:bg-muted/80 text-foreground"
          >
            <IconRefresh size={14} />
          </button>
          <button
            type="button"
            onClick={voice.reset ?? voice.stop}
            aria-label="Dismiss voice error"
            className="flex size-8 cursor-pointer items-center justify-center rounded-full bg-muted hover:bg-muted/80 text-foreground"
          >
            <IconX size={14} />
          </button>
        </div>
      </div>
    );
  }

  const label =
    voice.status === "requesting"
      ? "Starting mic…"
      : voice.status === "processing"
        ? "Transcribing…"
        : "Listening…";

  return (
    <div className="flex h-12 items-center justify-between px-4 py-2" data-voice-status={voice.status}>
      <div className="flex items-center gap-2">
        {voice.status === "listening" ? (
          <span className="relative flex size-3">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-red-400 opacity-75" />
            <span className="relative inline-flex size-3 rounded-full bg-red-500" />
          </span>
        ) : (
          <IconMicrophone size={15} className="text-muted-foreground animate-pulse" />
        )}
        <span className="text-sm font-medium text-foreground">{label}</span>
      </div>
      <button
        type="button"
        onClick={voice.stop}
        aria-label="Stop listening"
        className="flex size-8 cursor-pointer items-center justify-center rounded-full bg-muted hover:bg-muted/80 text-foreground"
      >
        <IconPlayerStopFilled size={14} />
      </button>
    </div>
  );
}
