/**
 * ToolCallCard
 * 
 * Renders a tool call with its arguments and an approval UI.
 * Shows approve/deny buttons for pending calls, status badges otherwise.
 */

import { useState } from 'react';
import {
  Wrench,
  Check,
  X,
  Loader2,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Code,
  FileCode,
  Terminal,
  Globe,
  Brain,
  Sparkles,
  Package,
  Eye,
} from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import type { ToolCall } from '../../types/messages';
import { ThinkingOrb, toolToOrbState } from '../orb';
import { presentTool, type ToolCardKind } from '../../tools/presenters';
import { useAppStore } from '../../store';
import { EASE_OUT, canHover, tapSubtle } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import styles from './ToolCallCard.module.css';

interface ToolCallCardProps {
  toolCall: ToolCall;
  onApprove: (id: string) => void;
  onDeny: (id: string) => void;
}

const cardVariants = {
  hidden: { opacity: 0, y: 8, scale: 0.985 },
  visible: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.22, ease: EASE_OUT },
  },
};

const badgeVariants = {
  initial: { opacity: 0, scale: 0.94, filter: 'blur(2px)' },
  animate: {
    opacity: 1,
    scale: 1,
    filter: 'blur(0px)',
    transition: { duration: 0.18, ease: EASE_OUT },
  },
  exit: {
    opacity: 0,
    scale: 0.94,
    filter: 'blur(2px)',
    transition: { duration: 0.11, ease: EASE_OUT },
  },
};

function renderKindIcon(kind: ToolCardKind) {
  switch (kind) {
    case 'file': return <FileCode size={14} className={styles.icon} aria-hidden="true" />;
    case 'shell': return <Terminal size={14} className={styles.icon} aria-hidden="true" />;
    case 'search': return <Globe size={14} className={styles.icon} aria-hidden="true" />;
    case 'memory': return <Brain size={14} className={styles.icon} aria-hidden="true" />;
    case 'skill': return <Sparkles size={14} className={styles.icon} aria-hidden="true" />;
    default: return <Wrench size={14} className={styles.icon} aria-hidden="true" />;
  }
}

export function ToolCallCard({ toolCall, onApprove, onDeny }: ToolCallCardProps): JSX.Element {
  const [expanded, setExpanded] = useState(true);
  const [showRawJson, setShowRawJson] = useState(false);
  const [copied, setCopied] = useState(false);
  const setSpillModalTarget = useAppStore((s) => s.setSpillModalTarget);
  const reduced = useReducedMotion();

  const card = presentTool(toolCall.toolName, toolCall.arguments);

  const isPending = toolCall.status === 'pending_approval';
  const isExecuting = toolCall.status === 'executing' || (toolCall.status as string) === 'running';
  const isCompleted = toolCall.status === 'completed' || (toolCall.status as string) === 'complete';
  const isFailed = toolCall.status === 'failed' || (toolCall.status as string) === 'error';
  const isDenied = toolCall.status === 'denied';
  const orbInfo = toolToOrbState(toolCall.toolName);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    const payload = JSON.stringify(toolCall.arguments, null, 2);
    void navigator.clipboard.writeText(payload).then(() => {
      soundManager.play('action.success');
    }).catch(() => {
      soundManager.play('action.error');
    });
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const hasArgs = Object.keys(toolCall.arguments).length > 0;

  return (
    <motion.div
      className={styles.card}
      data-status={toolCall.status}
      variants={cardVariants}
      initial={reduced ? false : 'hidden'}
      animate="visible"
      layout={!reduced}
    >
      <div className={styles.header} onClick={() => setExpanded(!expanded)} role="button" tabIndex={0}>
        <div className={styles.nameRow}>
          <button
            type="button"
            className={styles.chevronBtn}
            onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
            aria-label={expanded ? 'Collapse tool call' : 'Expand tool call'}
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>

          {/* While the tool runs, a live orb narrates the work; idle shows kind icon. */}
          {isExecuting ? (
            <span className={styles.orb} aria-hidden="true" title={orbInfo.label}>
              <ThinkingOrb state={orbInfo.state} size={18} theme="auto" />
            </span>
          ) : (
            renderKindIcon(card.kind)
          )}
          <span className={styles.toolName}>{card.title}</span>
          {card.subtitle && (
            <span style={{ fontSize: '0.75rem', color: 'var(--color-text-3)', marginLeft: '0.375rem' }}>
              · {card.subtitle}
            </span>
          )}
        </div>

        <div className={styles.headerRight}>
          <div className={styles.toolActions}>
            {card.spilled && (
              <button
                type="button"
                className={styles.iconAction}
                onClick={(e) => {
                  e.stopPropagation();
                  setSpillModalTarget({ id: card.spilled!.id, chars: card.spilled!.chars, toolName: toolCall.toolName });
                }}
                title={`View spilled output (${card.spilled.chars.toLocaleString()} chars)`}
                style={{ color: 'hsl(210, 100%, 75%)' }}
              >
                <Package size={13} />
              </button>
            )}
            <button
              type="button"
              className={`${styles.iconAction} ${showRawJson ? styles.iconActionActive : ''}`}
              onClick={(e) => { e.stopPropagation(); setShowRawJson(!showRawJson); }}
              title="Toggle raw JSON view"
            >
              <Code size={12} />
            </button>
            <button
              type="button"
              className={`${styles.iconAction} t-tap`}
              onClick={handleCopy}
              title={copied ? 'Copied payload' : 'Copy payload JSON'}
              aria-label={copied ? 'Copied payload' : 'Copy payload JSON'}
            >
              <span className="t-swap" aria-hidden="true">
                <span data-on={!copied ? 'true' : undefined}>
                  <Copy size={12} />
                </span>
                <span data-on={copied ? 'true' : undefined}>
                  <Check size={12} className={`${styles.copiedIcon} t-draw`} />
                </span>
              </span>
            </button>
          </div>

          <div className={styles.statusArea}>
            <AnimatePresence mode="wait">
              {isExecuting && (
                <motion.span key="executing" className={styles.badge} data-variant="executing" variants={badgeVariants} initial="initial" animate="animate" exit="exit">
                  <Loader2 size={12} className={styles.spinner} aria-hidden="true" />
                  Running
                </motion.span>
              )}
              {isCompleted && (
                <motion.span key="completed" className={styles.badge} data-variant="completed" variants={badgeVariants} initial="initial" animate="animate" exit="exit">
                  <Check size={12} aria-hidden="true" />
                  Done
                </motion.span>
              )}
              {isFailed && (
                <motion.span key="failed" className={styles.badge} data-variant="failed" variants={badgeVariants} initial="initial" animate="animate" exit="exit">
                  <AlertTriangle size={12} aria-hidden="true" />
                  Failed
                </motion.span>
              )}
              {isDenied && (
                <motion.span key="denied" className={styles.badge} data-variant="denied" variants={badgeVariants} initial="initial" animate="animate" exit="exit">
                  <X size={12} aria-hidden="true" />
                  Denied
                </motion.span>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Arguments display (R7 CSS Grid disclosure) */}
      {hasArgs && (
        <div
          className="t-disclosure"
          data-open={expanded ? 'true' : 'false'}
          {...(!expanded ? { inert: '' } : {})}
        >
          <div className="t-disclosure-inner">
            <div className={styles.arguments}>
              {showRawJson ? (
                <pre className={styles.rawJsonPre}>
                  <code>{JSON.stringify(toolCall.arguments, null, 2)}</code>
                </pre>
              ) : (
                Object.entries(toolCall.arguments).map(([key, value]) => (
                  <div key={key} className={styles.argRow}>
                    <span className={styles.argKey}>{key}</span>
                    <span className={styles.argValue}>
                      {typeof value === 'string' ? value : JSON.stringify(value)}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Approval buttons (R7 CSS Grid disclosure) */}
      <div
        className="t-disclosure"
        data-open={isPending ? 'true' : 'false'}
        {...(!isPending ? { inert: '' } : {})}
      >
        <div className="t-disclosure-inner">
          <div className={styles.actions}>
            <motion.button
              className={`${styles.approveButton} t-tap`}
              onClick={() => {
                soundManager.play('ui.select');
                onApprove(toolCall.id);
              }}
              type="button"
              aria-label={`Approve ${toolCall.toolName}`}
              whileHover={canHover() ? { y: -1 } : undefined}
              whileTap={tapSubtle}
            >
              <Check size={14} aria-hidden="true" />
              Approve
            </motion.button>
            <motion.button
              className={`${styles.denyButton} t-tap`}
              onClick={() => {
                soundManager.play('ui.select');
                onDeny(toolCall.id);
              }}
              type="button"
              aria-label={`Deny ${toolCall.toolName}`}
              whileHover={canHover() ? { y: -1 } : undefined}
              whileTap={tapSubtle}
            >
              <X size={14} aria-hidden="true" />
              Deny
            </motion.button>
          </div>
        </div>
      </div>
    </motion.div>
  );
}
