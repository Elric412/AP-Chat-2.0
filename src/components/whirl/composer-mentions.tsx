import React, { type RefObject } from "react";
import type { MentionSegment } from "@/lib/mentions";

export function MentionHighlight({
  segments,
  value,
  expanded,
  highlightRef,
}: {
  segments: MentionSegment[];
  value: string;
  expanded: boolean;
  highlightRef: RefObject<HTMLDivElement>;
}) {
  return (
    <div
      ref={highlightRef}
      aria-hidden
      className={`pointer-events-none absolute inset-0 overflow-hidden px-2 py-[2px] text-[15px] leading-[23px] font-sans font-normal tracking-normal text-foreground select-none ${
        expanded ? "whitespace-pre-wrap break-words" : "whitespace-nowrap"
      }`}
    >
      {segments.map((seg, i) => {
        if (seg.type === "mention") {
          return (
            <span key={i} className="composer-mention-pill text-primary">
              {seg.text}
            </span>
          );
        }
        return <span key={i}>{seg.text}</span>;
      })}
      {expanded && value.endsWith("\n") ? "\u200b" : null}
    </div>
  );
}
