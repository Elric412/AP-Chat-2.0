/**
 * ThinkingBlock
 * 
 * Collapsible block that renders extended thinking content.
 * Shows a live streaming indicator with elapsed time during generation,
 * and final token count when complete.
 */

import { useState, useEffect, useRef } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { Brain, ChevronRight } from 'lucide-react';
import { ThinkingOrb } from '../orb';
import { formatTokenCount } from '../../lib/format';
import { EASE_OUT } from '../../lib/motion';
import styles from './ThinkingBlock.module.css';

interface ThinkingBlockProps {
  content: string;
  tokenCount: number;
  isStreaming: boolean;
  startTime?: number;
}

export function ThinkingBlock({ content, tokenCount, isStreaming, startTime }: ThinkingBlockProps): JSX.Element {
  const [elapsed, setElapsed] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();

  /* Elapsed timer while streaming thinking */
  useEffect(() => {
    if (!isStreaming || !startTime) return;
    const interval = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTime) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, [isStreaming, startTime]);

  /* Auto-scroll thinking content during streaming */
  useEffect(() => {
    if (isStreaming && isOpen && contentRef.current) {
      contentRef.current.scrollTop = contentRef.current.scrollHeight;
    }
  }, [content, isStreaming, isOpen]);

  const summaryText = isStreaming
    ? `Thinking${elapsed > 0 ? ` · ${elapsed}s` : '…'}`
    : `Thinking${tokenCount > 0 ? ` · ${formatTokenCount(tokenCount)} tokens` : ''}`;

  return (
    <motion.div
      className={styles.block}
      data-streaming={isStreaming}
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18, ease: EASE_OUT }}
    >
      <button
        className={styles.summary}
        onClick={() => setIsOpen((prev) => !prev)}
        type="button"
        aria-expanded={isOpen}
        aria-label={summaryText}
      >
        {isStreaming ? (
          <span className={styles.orb} aria-hidden="true">
            <ThinkingOrb state="solving" size={20} theme="auto" />
          </span>
        ) : (
          <Brain size={14} className={styles.icon} aria-hidden="true" />
        )}
        <span className={styles.label}>{summaryText}</span>
        <span
          className={styles.chevronWrap}
          data-open={isOpen ? 'true' : 'false'}
          aria-hidden="true"
        >
          <ChevronRight size={13} className={styles.chevron} />
        </span>
      </button>
      <div
        className="t-disclosure"
        data-open={isOpen ? 'true' : 'false'}
        {...(!isOpen ? { inert: '' } : {})}
      >
        <div className="t-disclosure-inner">
          <div className={styles.contentInner} ref={contentRef}>
            {content || 'Thinking…'}
          </div>
        </div>
      </div>
    </motion.div>
  );
}
