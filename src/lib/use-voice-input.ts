import { useState, useCallback, useRef, useEffect } from "react";

export type VoiceInputStatus =
  | "idle"
  | "requesting"
  | "listening"
  | "processing"
  | "error"
  | "unsupported";

export const VALID_VOICE_TRANSITIONS: Record<
  VoiceInputStatus,
  readonly VoiceInputStatus[]
> = {
  unsupported: [],
  idle: ["requesting", "listening", "error", "unsupported"],
  requesting: ["listening", "idle", "error"],
  listening: ["processing", "idle", "error"],
  processing: ["idle", "listening", "error"],
  error: ["idle", "requesting", "listening"],
};

export function canTransitionVoice(
  from: VoiceInputStatus,
  to: VoiceInputStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_VOICE_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function isVoiceActive(status: VoiceInputStatus): boolean {
  return status === "listening" || status === "processing" || status === "requesting";
}

export function isVoiceFaceVisible(status: VoiceInputStatus): boolean {
  return isVoiceActive(status) || status === "error";
}

interface SpeechRecognitionErrorEvent {
  error: string;
  message?: string;
}

interface SpeechRecognitionEvent {
  results?: Array<Array<{ transcript?: string }>>;
}

interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export function useVoiceInputSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window)
  );
}

export function useVoiceInput({
  onTranscript,
}: {
  onTranscript: (text: string) => void;
}) {
  const supported = useVoiceInputSupported();
  const [status, setStatus] = useState<VoiceInputStatus>(() =>
    supported ? "idle" : "unsupported",
  );
  const [error, setError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);

  const cleanup = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onstart = null;
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // Ignored on cleanup
      }
      recognitionRef.current = null;
    }
  }, []);

  useEffect(() => {
    return cleanup;
  }, [cleanup]);

  const transitionTo = useCallback((next: VoiceInputStatus) => {
    setStatus((prev) => (canTransitionVoice(prev, next) ? next : prev));
  }, []);

  const start = useCallback(() => {
    if (typeof window === "undefined" || !supported) {
      transitionTo("unsupported");
      return;
    }

    const windowWithSpeech = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const SpeechRecognition =
      windowWithSpeech.SpeechRecognition ||
      windowWithSpeech.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      transitionTo("unsupported");
      return;
    }

    cleanup();
    setError(null);
    transitionTo("requesting");

    try {
      const recognition = new SpeechRecognition();
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.lang = "en-US";

      recognition.onstart = () => {
        transitionTo("listening");
      };

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        transitionTo("processing");
        const transcript = event.results?.[0]?.[0]?.transcript;
        if (transcript) {
          onTranscript(transcript);
        }
      };

      recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        cleanup();
        const reason = event?.error || "Audio capture error";
        setError(reason);
        transitionTo("error");
      };

      recognition.onend = () => {
        cleanup();
        setStatus((prev) => (prev === "error" ? "error" : "idle"));
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      cleanup();
      setError(err instanceof Error ? err.message : "Failed to start recognition");
      transitionTo("error");
    }
  }, [cleanup, onTranscript, supported, transitionTo]);

  const stop = useCallback(() => {
    cleanup();
    transitionTo("idle");
  }, [cleanup, transitionTo]);

  const reset = useCallback(() => {
    cleanup();
    setError(null);
    transitionTo("idle");
  }, [cleanup, transitionTo]);

  return { status, error, start, stop, reset };
}
