"use client";

import { useState } from "react";
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconPencil,
  IconX,
} from "@tabler/icons-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";

import type { MessageAttachment } from "@/lib/messages";
import { EASE_OUT } from "@/lib/motion";
import { MASK_TEXT } from "@/lib/replay-guard";

export type QueuedTurn = {
  id: string;
  content: string;
  attachments?: MessageAttachment[];
};

const ROW_SPRING = {
  type: "spring",
  stiffness: 1100,
  damping: 60,
  mass: 0.45,
} as const;

const ROW = {
  initial: { height: 0, opacity: 0 },
  animate: {
    height: "auto",
    opacity: 1,
    transition: {
      height: ROW_SPRING,
      opacity: { duration: 0.15, ease: EASE_OUT },
    },
  },
  exit: {
    height: 0,
    opacity: 0,
    transition: {
      height: ROW_SPRING,
      opacity: { duration: 0.09, ease: EASE_OUT },
    },
  },
} as const;

const ROW_REDUCED = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: 0.1, ease: EASE_OUT } },
  exit: { opacity: 0, transition: { duration: 0.065, ease: EASE_OUT } },
} as const;

const ROW_BUTTON =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-[background-color,color,transform] duration-[150ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.05] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.06] active:scale-[0.94] active:duration-[90ms] motion-reduce:transform-none disabled:cursor-default disabled:opacity-30";

function rowLabel(item: QueuedTurn) {
  if (item.content.length > 0) return item.content;
  const files = item.attachments ?? [];
  if (files.length === 1) return files[0].name;
  return `${files.length} files`;
}

export function ComposerQueue({
  items,
  onRemove,
  onEdit,
  onMove,
}: {
  items: QueuedTurn[];
  onRemove?: (item: QueuedTurn) => void;
  /** Save an edited queued message. The queue keeps its position. */
  onEdit?: (item: QueuedTurn, content: string) => void;
  /** Move a queued message one place earlier (-1) or later (1). */
  onMove?: (item: QueuedTurn, direction: -1 | 1) => void;
}) {
  const reduced = Boolean(useReducedMotion());
  const rowMotion = reduced ? ROW_REDUCED : ROW;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");

  const startEdit = (item: QueuedTurn) => {
    if (!onEdit) return;
    setEditingId(item.id);
    setEditText(item.content);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditText("");
  };

  const commitEdit = (item: QueuedTurn) => {
    const next = editText.trim();
    // An empty message would silently vanish from the queue; keep editing.
    if (next.length === 0 && (item.attachments?.length ?? 0) === 0) return;
    onEdit?.(item, next);
    cancelEdit();
  };

  return (
    <div className={`flex flex-col px-1 pt-1 ${MASK_TEXT}`}>
      <AnimatePresence initial={false}>
        {items.map((item, index) => (
          <motion.div key={item.id} {...rowMotion} className="overflow-hidden">
            {editingId === item.id ? (
              <div className="flex h-8 items-center gap-2 rounded-xl pr-1 pl-2">
                <input
                  value={editText}
                  autoFocus
                  aria-label="Edit queued message"
                  onChange={(event) => setEditText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      event.preventDefault();
                      commitEdit(item);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelEdit();
                    }
                  }}
                  className="min-w-0 flex-1 bg-transparent text-[13.5px]/4 text-foreground outline-none"
                />
                <button
                  type="button"
                  aria-label="Save queued message"
                  title="Save"
                  onClick={() => commitEdit(item)}
                  className={ROW_BUTTON}
                >
                  <IconCheck size={14} />
                </button>
                <button
                  type="button"
                  aria-label="Cancel editing queued message"
                  title="Cancel"
                  onClick={cancelEdit}
                  className={ROW_BUTTON}
                >
                  <IconX size={14} />
                </button>
              </div>
            ) : (
              <div className="flex h-8 items-center gap-2 rounded-xl pr-1 pl-2 text-[13.5px]/4 text-muted-foreground">
                <span
                  aria-label={`Queued, ${index + 1} of ${items.length}`}
                  className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-black/[0.06] text-[10.5px]/none font-semibold tabular-nums dark:bg-white/[0.09]"
                >
                  {index + 1}
                </span>
                <button
                  type="button"
                  onClick={() => startEdit(item)}
                  disabled={!onEdit}
                  title={onEdit ? "Edit queued message" : undefined}
                  className="min-w-0 flex-1 truncate text-left disabled:cursor-default"
                >
                  {rowLabel(item)}
                </button>
                {onMove && (
                  <>
                    <button
                      type="button"
                      aria-label="Move queued message up"
                      title="Move up"
                      onClick={() => onMove(item, -1)}
                      disabled={index === 0}
                      className={ROW_BUTTON}
                    >
                      <IconArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      aria-label="Move queued message down"
                      title="Move down"
                      onClick={() => onMove(item, 1)}
                      disabled={index === items.length - 1}
                      className={ROW_BUTTON}
                    >
                      <IconArrowDown size={14} />
                    </button>
                  </>
                )}
                {onEdit && (
                  <button
                    type="button"
                    aria-label="Edit queued message"
                    title="Edit"
                    onClick={() => startEdit(item)}
                    className={ROW_BUTTON}
                  >
                    <IconPencil size={14} />
                  </button>
                )}
                {onRemove && (
                  <button
                    type="button"
                    aria-label="Remove from queue"
                    title="Remove from queue"
                    onClick={() => onRemove(item)}
                    className={ROW_BUTTON}
                  >
                    <IconX size={14} />
                  </button>
                )}
              </div>
            )}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
