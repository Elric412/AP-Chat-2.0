import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { MessageNode } from "../../types/messages";
import { countMatchingMessages, searchConversation } from "../../lib/chat-search";
import { useAppStore } from "../../store";
import { getAnimSpeedProfile } from "../../lib/motion";
import styles from "./ChatSearch.module.css";

interface ChatSearchProps {
  open: boolean;
  messages: readonly MessageNode[];
  onJump: (messageId: string) => void;
  onClose: () => void;
}

const FIELD_LABEL: Record<string, string> = {
  message: "Message",
  thinking: "Reasoning",
  tool: "Tool call",
  result: "Tool result",
};

function roleLabel(role: MessageNode["role"]): string {
  if (role === "user") return "You";
  if (role === "assistant") return "Assistant";
  return "System";
}

/**
 * ChatSearch — find text, reasoning, tool arguments and tool output anywhere
 * in the conversation, then jump to the message that holds it.
 */
export function ChatSearch({ open, messages, onJump, onClose }: ChatSearchProps): JSX.Element | null {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = animSpeed === "instant";
  const noSpatial = isInstant || Boolean(reduced);
  const enterSec = isInstant ? 0.001 : noSpatial ? 0.1 : Math.max(0.14, profile.enterMs / 1000);
  const exitSec = isInstant ? 0.001 : noSpatial ? 0.07 : Math.max(0.085, profile.exitMs / 1000);

  const hits = useMemo(() => searchConversation(messages, query), [messages, query]);
  const messageCount = useMemo(() => countMatchingMessages(hits), [hits]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const jumpTo = useCallback(
    (index: number) => {
      const hit = hits[index];
      if (!hit) return;
      setActiveIndex(index);
      onJump(hit.messageId);
    },
    [hits, onJump],
  );

  const step = useCallback(
    (delta: number) => {
      if (hits.length === 0) return;
      const next = (activeIndex + delta + hits.length) % hits.length;
      jumpTo(next);
    },
    [activeIndex, hits.length, jumpTo],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, Math.max(hits.length - 1, 0)));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    }
  };

  const hasQuery = query.trim().length > 0;

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          key="chat-search-panel"
          className={styles.panel}
          role="search"
          aria-label="Search this conversation"
          initial={isInstant ? false : { opacity: 0, y: noSpatial ? 0 : -6 }}
          animate={{
            opacity: 1,
            y: 0,
            transition: isInstant ? { duration: 0.001 } : { duration: enterSec, ease: profile.easeOut },
          }}
          exit={
            isInstant
              ? { opacity: 0, transition: { duration: 0.001 } }
              : {
                  opacity: 0,
                  y: noSpatial ? 0 : -4,
                  pointerEvents: "none",
                  transition: { duration: exitSec, ease: profile.easeOut },
                }
          }
        >
          <div className={styles.bar}>
            <Search size={14} className={styles.icon} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Find in conversation"
              aria-label="Find in conversation"
              className={styles.input}
            />
            <span className={styles.count} aria-live="polite">
              {hasQuery
                ? hits.length === 0
                  ? "No results"
                  : `${activeIndex + 1} / ${hits.length} · ${messageCount} ${messageCount === 1 ? "message" : "messages"}`
                : ""}
            </span>
            <button
              type="button"
              className={`${styles.iconButton} t-tap`}
              onClick={() => step(-1)}
              disabled={hits.length === 0}
              aria-label="Previous result"
              title="Previous result (Shift+Enter)"
            >
              <ChevronUp size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`${styles.iconButton} t-tap`}
              onClick={() => step(1)}
              disabled={hits.length === 0}
              aria-label="Next result"
              title="Next result (Enter)"
            >
              <ChevronDown size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`${styles.iconButton} t-tap`}
              onClick={onClose}
              aria-label="Close search"
              title="Close (Escape)"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>

          <AnimatePresence initial={false}>
            {hasQuery && hits.length > 0 && (
              <motion.ul
                key="search-results"
                className={styles.results}
                aria-label="Search results"
                initial={isInstant ? false : { opacity: 0, y: noSpatial ? 0 : -4 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: isInstant ? { duration: 0.001 } : { duration: enterSec * 0.85, ease: profile.easeOut },
                }}
                exit={
                  isInstant
                    ? { opacity: 0, transition: { duration: 0.001 } }
                    : {
                        opacity: 0,
                        y: noSpatial ? 0 : -3,
                        transition: { duration: exitSec, ease: profile.easeOut },
                      }
                }
              >
                {hits.map((hit, index) => (
                  <li key={`${hit.messageId}:${hit.field}`}>
                    <button
                      type="button"
                      className={styles.result}
                      data-active={index === activeIndex}
                      onClick={() => jumpTo(index)}
                    >
                      <span className={styles.resultMeta}>
                        <span className={styles.resultRole}>{roleLabel(hit.role)}</span>
                        <span className={styles.resultField}>{FIELD_LABEL[hit.field] ?? hit.field}</span>
                      </span>
                      <span className={styles.snippet}>
                        {hit.snippet.slice(0, hit.matchStart)}
                        <mark className={styles.mark}>
                          {hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)}
                        </mark>
                        {hit.snippet.slice(hit.matchStart + hit.matchLength)}
                      </span>
                    </button>
                  </li>
                ))}
              </motion.ul>
            )}

            {hasQuery && hits.length === 0 && (
              <motion.p
                key="search-empty"
                className={styles.empty}
                initial={isInstant ? false : { opacity: 0, y: noSpatial ? 0 : -4 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: isInstant ? { duration: 0.001 } : { duration: enterSec * 0.85, ease: profile.easeOut },
                }}
                exit={
                  isInstant
                    ? { opacity: 0, transition: { duration: 0.001 } }
                    : {
                        opacity: 0,
                        y: noSpatial ? 0 : -3,
                        transition: { duration: exitSec, ease: profile.easeOut },
                      }
                }
              >
                No message, reasoning, tool call or result matches “{query.trim()}”.
              </motion.p>
            )}
          </AnimatePresence>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
