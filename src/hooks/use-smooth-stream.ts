/**
 * useSmoothStream
 *
 * Frame-rate-independent reveal loop that absorbs bursty provider chunks
 * into a steady, word-aware cadence without restarting rAF on each token.
 */

import { useEffect, useRef, useState } from 'react';

const BASE_CHARS_PER_60HZ = 3;
const CATCH_UP_RATE = 0.2;
const MAX_CHARS_PER_60HZ = 180;
const WORD_SNAP_LIMIT = 14;

function safeCut(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const previous = text.charCodeAt(index - 1);
  return previous >= 0xd800 && previous <= 0xdbff ? index - 1 : index;
}

function isInsideOpenCodeFence(text: string, index: number): boolean {
  let fences = 0;
  let pos = 0;
  while (pos < index) {
    const found = text.indexOf('```', pos);
    if (found === -1 || found >= index) break;
    fences += 1;
    pos = found + 3;
  }
  return fences % 2 === 1;
}

function snapToReadableBoundary(text: string, from: number, rawNext: number): number {
  if (rawNext >= text.length) return text.length;
  if (rawNext - from >= 24 || isInsideOpenCodeFence(text, from)) return safeCut(text, rawNext);

  const ch = text.charAt(rawNext);
  if (/\s/.test(ch)) return safeCut(text, rawNext);

  const lookAheadEnd = Math.min(text.length, rawNext + WORD_SNAP_LIMIT);
  for (let i = rawNext; i < lookAheadEnd; i += 1) {
    const c = text.charAt(i);
    if (c === ' ' || c === '\n' || c === '\t') {
      return safeCut(text, i + 1);
    }
    if (c === '.' || c === ',' || c === ';' || c === ':' || c === '!' || c === '?') {
      return safeCut(text, i + 1);
    }
  }
  return safeCut(text, rawNext);
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface SmoothStreamOptions {
  enabled?: boolean;
}

export function useSmoothStream(
  text: string,
  isStreaming: boolean,
  { enabled = true }: SmoothStreamOptions = {},
): string {
  const [revealed, setRevealed] = useState(text);
  const revealedRef = useRef(text);
  const targetRef = useRef(text);
  const rafRef = useRef(0);
  const lastTimeRef = useRef(0);

  targetRef.current = text;

  useEffect(() => {
    const current = revealedRef.current;
    const shouldReset =
      !isStreaming ||
      !enabled ||
      text.length <= current.length ||
      !text.startsWith(current.slice(0, Math.min(current.length, 64)));

    if (shouldReset) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      lastTimeRef.current = 0;
      if (current !== text) {
        revealedRef.current = text;
        setRevealed(text);
      }
      return;
    }

    if (prefersReducedMotion() || document.hidden) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      revealedRef.current = text;
      setRevealed(text);
      return;
    }

    // Reuse the active rAF loop when new chunks arrive mid-animation.
    if (rafRef.current) return;

    const tick = (now: number) => {
      const target = targetRef.current;
      const shownLen = revealedRef.current.length;
      const backlog = target.length - shownLen;

      if (backlog <= 0) {
        rafRef.current = 0;
        lastTimeRef.current = 0;
        return;
      }

      const prevTime = lastTimeRef.current || now - 16.67;
      lastTimeRef.current = now;
      const dtMs = Math.min(64, Math.max(8, now - prevTime));
      const frameScale = dtMs / 16.67;

      const pacePer60 = Math.min(
        MAX_CHARS_PER_60HZ,
        Math.max(BASE_CHARS_PER_60HZ, Math.ceil(backlog * CATCH_UP_RATE)),
      );
      const stepChars = Math.max(1, Math.round(pacePer60 * frameScale));
      const nextIdx = snapToReadableBoundary(target, shownLen, Math.min(target.length, shownLen + stepChars));

      if (nextIdx > shownLen) {
        const nextText = target.slice(0, nextIdx);
        revealedRef.current = nextText;
        setRevealed(nextText);
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [text, isStreaming, enabled]);

  useEffect(() => () => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, []);

  if (!isStreaming || !enabled) return text;
  return revealed.length < text.length ? text.slice(0, revealed.length) : text;
}
