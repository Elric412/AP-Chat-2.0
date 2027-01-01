import React, { useRef, useState, useCallback } from "react";
import { cn } from "@/lib/utils";

export function useScrollFades() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [fades, setFades] = useState({ top: false, bottom: true });

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop > 4;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 4;
    setFades((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  return { scrollRef, onScroll, fades };
}

export function ScrollFade({
  side,
  visible,
  from = "from-popover",
  className = "",
}: {
  side: "top" | "bottom";
  visible: boolean;
  from?: string;
  className?: string;
}) {
  if (!visible) return null;
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-x-0 z-10 h-6 transition-opacity duration-150",
        side === "top"
          ? `top-0 bg-gradient-to-b ${from} to-transparent`
          : `bottom-0 bg-gradient-to-t ${from} to-transparent`,
        className
      )}
    />
  );
}
