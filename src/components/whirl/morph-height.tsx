"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";

const HEIGHT_SPRING = { type: "spring", stiffness: 320, damping: 32 } as const;

type Morph = { from: number | null; to: number | null; spring: boolean };

const REST: Morph = { from: null, to: null, spring: false };

export function MorphHeight({
  children,
  selfSizing = false,
}: {
  children: React.ReactNode;
  selfSizing?: boolean;
}) {
  const reduced = Boolean(useReducedMotion());
  const [morph, setMorph] = useState<Morph>(REST);

  const measured = useRef(0);
  const selfSizingRef = useRef(selfSizing);
  const swapping = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    selfSizingRef.current = selfSizing;
    swapping.current = true;
  }, [selfSizing]);

  const sync = useCallback((swap: boolean) => {
    const node = contentRef.current;
    if (!node) return;
    const to = node.offsetHeight;
    const previous = measured.current;
    measured.current = to;

    setMorph((current) => {
      if (current.to === to) return current;

      const settling = current.to !== null;
      if (selfSizingRef.current && !swap) {
        if (!settling) return current;
        if (to > (current.to ?? 0)) return { from: null, to, spring: false };
        return { from: null, to, spring: true };
      }

      if (settling) return { from: null, to, spring: true };
      if (!(previous > 0)) return current;
      if (containerRef.current) {
        containerRef.current.style.height = `${previous}px`;
      }
      return { from: previous, to, spring: true };
    });
  }, []);

  useLayoutEffect(() => {
    const swap = swapping.current;
    swapping.current = false;
    if (selfSizingRef.current && !swap && morph.to === null) return;
    sync(swap);
  });

  const observerRef = useRef<ResizeObserver | null>(null);
  const measureRef = useCallback(
    (node: HTMLDivElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      contentRef.current = node;
      if (!node) return;
      const observer = new ResizeObserver(() => sync(false));
      observer.observe(node);
      observerRef.current = observer;
    },
    [sync],
  );

  return (
    <motion.div
      ref={containerRef}
      initial={false}
      animate={{
        height:
          morph.to === null
            ? "auto"
            : morph.from === null
              ? morph.to
              : [morph.from, morph.to],
      }}
      transition={morph.spring && !reduced ? HEIGHT_SPRING : { duration: 0 }}
      onAnimationComplete={() => {
        if (selfSizing && morph.to !== null) setMorph(REST);
      }}
      className="overflow-hidden"
    >
      <div ref={measureRef} className="relative">
        {children}
      </div>
    </motion.div>
  );
}
