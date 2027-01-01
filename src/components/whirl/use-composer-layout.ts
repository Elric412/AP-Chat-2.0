import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  CONTROL_GAP_PX,
  MAX_TEXTAREA_HEIGHT_PX,
  MAX_TEXTAREA_VIEWPORT_RATIO,
  MIN_TEXTAREA_HEIGHT_PX,
} from "./composer-constants";

function getMaxTextareaHeight(): number {
  if (typeof window === "undefined") return MAX_TEXTAREA_HEIGHT_PX;
  const viewportHeight =
    window.visualViewport?.height || window.innerHeight || 0;
  if (viewportHeight <= 0) return MAX_TEXTAREA_HEIGHT_PX;
  return Math.min(
    MAX_TEXTAREA_HEIGHT_PX,
    Math.max(88, Math.round(viewportHeight * MAX_TEXTAREA_VIEWPORT_RATIO)),
  );
}

interface UseComposerLayoutOptions {
  value: string;
  hasBreak: boolean;
  model: string;
  messageBarActive: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export function useComposerLayout({
  value,
  model,
  messageBarActive,
  textareaRef,
}: UseComposerLayoutOptions) {
  const contentRef = useRef<HTMLDivElement>(null);
  const textBoxRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLSpanElement>(null);
  const plusRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);

  const [textHeight, setTextHeight] = useState(MIN_TEXTAREA_HEIGHT_PX);
  const [insets, setInsets] = useState({ left: 38, right: 128 });
  const [contentWidth, setContentWidth] = useState(0);
  const [maxTextareaHeight, setMaxTextareaHeight] = useState(
    getMaxTextareaHeight,
  );

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !messageBarActive) return;
    const observer = new ResizeObserver(([entry]) => {
      const nextWidth = Math.round(entry.contentRect.width * 100) / 100;
      setContentWidth((current) =>
        Math.abs(current - nextWidth) < 0.01 ? current : nextWidth,
      );
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [messageBarActive]);

  useLayoutEffect(() => {
    if (!messageBarActive || typeof window === "undefined") return;
    const handleViewportResize = () => {
      const next = getMaxTextareaHeight();
      setMaxTextareaHeight((current) => (current === next ? current : next));
    };
    handleViewportResize();
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener("resize", handleViewportResize);
    }
    window.addEventListener("resize", handleViewportResize);
    return () => {
      if (vv) {
        vv.removeEventListener("resize", handleViewportResize);
      }
      window.removeEventListener("resize", handleViewportResize);
    };
  }, [messageBarActive]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    const plus = plusRef.current;
    const right = rightRef.current;
    if (!messageBarActive) return;
    if (!el) return;

    if (plus && right) {
      const left = plus.offsetWidth + CONTROL_GAP_PX;
      const rightZone = right.offsetWidth + CONTROL_GAP_PX;
      setInsets((current) =>
        current.left === left && current.right === rightZone
          ? current
          : { left, right: rightZone },
      );
    }

    // Measure scrollHeight under wrapped single-column width before React commits.
    const prevWhiteSpace = el.style.whiteSpace;
    const prevHeight = el.style.height;
    el.style.whiteSpace = "pre-wrap";
    el.style.height = "0px";
    const nextTextHeight =
      value.length === 0
        ? MIN_TEXTAREA_HEIGHT_PX
        : Math.max(
            MIN_TEXTAREA_HEIGHT_PX,
            Math.min(el.scrollHeight, maxTextareaHeight),
          );
    setTextHeight((current) =>
      current === nextTextHeight ? current : nextTextHeight,
    );
    el.style.whiteSpace = prevWhiteSpace;
    el.style.height = prevHeight;
  }, [value, model, contentWidth, maxTextareaHeight, messageBarActive, textareaRef]);

  return {
    contentRef,
    textBoxRef,
    mirrorRef,
    plusRef,
    rightRef,
    expanded: true,
    textHeight,
    maxTextareaHeight,
    insets,
    contentWidth,
  };
}
