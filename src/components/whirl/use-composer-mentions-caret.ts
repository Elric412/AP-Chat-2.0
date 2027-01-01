import { useLayoutEffect, useRef, type RefObject } from "react";
import type { MentionRange } from "@/lib/mentions";

interface UseComposerMentionsCaretOptions {
  value: string;
  textHeight: number;
  ranges: MentionRange[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onValueChange: (value: string) => void;
}

export function useComposerMentionsCaret({
  value,
  textHeight,
  ranges,
  textareaRef,
  onValueChange,
}: UseComposerMentionsCaretOptions) {
  const highlightRef = useRef<HTMLDivElement>(null);
  const hasInlineMentions = ranges.length > 0;

  useLayoutEffect(() => {
    const sync = () => {
      const el = textareaRef.current;
      const highlight = highlightRef.current;
      if (!el || !highlight) return;
      highlight.scrollTop = el.scrollTop;
      highlight.scrollLeft = el.scrollLeft;
      const scrollbarWidth = Math.max(0, el.offsetWidth - el.clientWidth);
      const basePadRight = parseFloat(getComputedStyle(el).paddingRight);
      highlight.style.paddingRight =
        scrollbarWidth > 0 && Number.isFinite(basePadRight)
          ? `${basePadRight + scrollbarWidth}px`
          : "";
    };
    sync();
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [value, textHeight, hasInlineMentions, textareaRef]);

  const handleMentionKeys = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ): boolean => {
    if (ranges.length === 0 || event.nativeEvent.isComposing) return false;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
      return false;
    }
    const el = event.currentTarget;
    const start = el.selectionStart ?? 0;
    if (start !== (el.selectionEnd ?? start)) return false;

    const removeChip = (chipStart: number, chipEnd: number) => {
      event.preventDefault();
      onValueChange(value.slice(0, chipStart) + value.slice(chipEnd));
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(chipStart, chipStart);
      });
      return true;
    };

    if (event.key === "Backspace") {
      const range = ranges.find((r) => start > r.start && start <= r.end);
      if (range) return removeChip(range.start, range.end);
    } else if (event.key === "Delete") {
      const range = ranges.find((r) => start >= r.start && start < r.end);
      if (range) return removeChip(range.start, range.end);
    } else if (event.key === "ArrowLeft") {
      const range = ranges.find((r) => start === r.end);
      if (range) {
        event.preventDefault();
        el.setSelectionRange(range.start, range.start);
        return true;
      }
    } else if (event.key === "ArrowRight") {
      const range = ranges.find((r) => start === r.start);
      if (range) {
        event.preventDefault();
        el.setSelectionRange(range.end, range.end);
        return true;
      }
    }
    return false;
  };

  const snapSelection = (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
    if (ranges.length === 0) return;
    const el = event.currentTarget;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (start === null || end === null) return;
    let nextStart = start;
    let nextEnd = end;
    if (start === end) {
      const range = ranges.find((r) => start > r.start && start < r.end);
      if (range) {
        nextStart = nextEnd =
          start - range.start <= range.end - start ? range.start : range.end;
      }
    } else {
      const startRange = ranges.find((r) => start > r.start && start < r.end);
      if (startRange) nextStart = startRange.start;
      const endRange = ranges.find((r) => end > r.start && end < r.end);
      if (endRange) nextEnd = endRange.end;
    }
    if (nextStart !== start || nextEnd !== end) {
      el.setSelectionRange(
        nextStart,
        nextEnd,
        el.selectionDirection === "backward" ? "backward" : "forward",
      );
    }
  };

  return {
    highlightRef,
    hasInlineMentions,
    handleMentionKeys,
    snapSelection,
  };
}
