import { useEffect, useState, type RefObject } from "react";
import { useAskBeforeBigPastePref } from "@/lib/chat-prefs";
import type { PasteChoice } from "./paste-choice-dialog";

interface UseWindowDropOptions {
  voiceActive: boolean;
  questionActive: boolean;
  questionWantsFiles: boolean;
  onFiles: (files: FileList | File[]) => void;
  onQuestionFiles: (files: FileList | File[]) => void;
}

export function useWindowDrop({
  voiceActive,
  questionActive,
  questionWantsFiles,
  onFiles,
  onQuestionFiles,
}: UseWindowDropOptions) {
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const accepting = !voiceActive && (!questionActive || questionWantsFiles);
    let depth = 0;
    const hasFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (event: DragEvent) => {
      if (!hasFiles(event) || !accepting) return;
      depth += 1;
      setDragging(true);
    };

    const onDragOver = (event: DragEvent) => {
      if (hasFiles(event) && accepting) event.preventDefault();
    };

    const onDragLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };

    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event) || !accepting) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      if (event.dataTransfer?.files.length) {
        (questionActive ? onQuestionFiles : onFiles)(event.dataTransfer.files);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [onFiles, onQuestionFiles, questionActive, questionWantsFiles, voiceActive]);

  return { dragging };
}

interface UseComposerPasteOptions {
  value: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onValueChange: (value: string) => void;
  onAddFiles: (files: File[]) => void;
}

export function useComposerPaste({
  value,
  textareaRef,
  onValueChange,
  onAddFiles,
}: UseComposerPasteOptions) {
  const [askBeforeBigPaste, setAskBeforeBigPaste] = useAskBeforeBigPastePref();
  const [pendingPaste, setPendingPaste] = useState<{
    text: string;
    start: number;
    end: number;
  } | null>(null);

  const resolvePaste = (choice: PasteChoice, dontAskAgain: boolean) => {
    if (dontAskAgain) setAskBeforeBigPaste(false);
    const pending = pendingPaste;
    setPendingPaste(null);
    if (!pending) return;

    if (choice === "attachment") {
      onAddFiles([
        new File([pending.text], "pasted-text.md", { type: "text/markdown" }),
      ]);
      return;
    }

    onValueChange(
      value.slice(0, pending.start) + pending.text + value.slice(pending.end),
    );
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const caret = pending.start + pending.text.length;
      el.setSelectionRange(caret, caret);
    });
  };

  return {
    askBeforeBigPaste,
    pendingPaste,
    setPendingPaste,
    resolvePaste,
  };
}
