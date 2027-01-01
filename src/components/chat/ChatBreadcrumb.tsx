import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import { useAppStore } from '../../store';
import { useMediaQuery } from '../../hooks/use-media-query';
import type { MessageNode } from '../../types/messages';
import { getAnimSpeedProfile } from '../../lib/motion';
import { interactionModeMeta } from '../../lib/interaction-modes';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './ChatBreadcrumb.module.css';

interface ChatBreadcrumbProps {
  conversationId: string | null;
  trailing?: ReactNode;
}

const MAX_VISIBLE_CRUMBS = 3;

function textOf(message: MessageNode): string {
  return (message.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => (part as { type: 'text'; text: string }).text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeForCompare(value: string): string {
  return value.replace(/…$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function matchesConversationTitle(turnText: string, title: string): boolean {
  const normTurn = normalizeForCompare(turnText);
  const normTitle = normalizeForCompare(title);
  if (!normTurn || !normTitle || normTitle === 'conversation' || normTitle === 'new chat') {
    return false;
  }
  return normTurn === normTitle || normTurn.startsWith(normTitle) || normTitle.startsWith(normTurn);
}

interface Crumb {
  id: string;
  label: string;
  fullLabel: string;
  current: boolean;
}

export function ChatBreadcrumb({ conversationId, trailing }: ChatBreadcrumbProps): JSX.Element | null {
  const reduced = useReducedMotion();
  const isMobile = useMediaQuery('(max-width: 768px)');
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = animSpeed === 'instant';
  const noSpatial = isInstant || Boolean(reduced);

  const conversation = useAppStore((state) =>
    conversationId
      ? state.conversations.find((c) => c.id === conversationId) ?? null
      : null,
  );

  const title = conversation?.title || 'Conversation';
  const rootNodeId = conversation?.rootNodeId ?? null;
  const setActiveLeaf = useAppStore((state) => state.setActiveLeaf);
  const interactionMode = useAppStore((state) => state.interactionMode);
  const showModeLabel = interactionMode !== 'chat';
  const modeLabel = showModeLabel ? interactionModeMeta(interactionMode).label : null;

  const activeBranchKey = useAppStore((state) => {
    if (!conversationId) return '';
    const branch = state.getActiveBranchMessages();
    let key = `${conversationId}:${branch.length}:`;
    for (let i = 0; i < branch.length; i++) {
      const message = branch[i];
      if (message) key += `${message.id}-${message._clock ?? 0};`;
    }
    return key;
  });

  const { crumbs, firstTurnFullText, rootTargetId } = useMemo(() => {
    if (!conversationId || !activeBranchKey) {
      return { crumbs: [] as Crumb[], firstTurnFullText: '', rootTargetId: rootNodeId };
    }
    const branch = useAppStore.getState().getActiveBranchMessages();
    const turns = branch.filter((message) => message.role === 'user');
    if (turns.length === 0) {
      return { crumbs: [] as Crumb[], firstTurnFullText: '', rootTargetId: rootNodeId };
    }

    const firstTurnText = textOf(turns[0]);
    const skipFirstTurn = matchesConversationTitle(firstTurnText, title);
    const tailTurns = skipFirstTurn ? turns.slice(1) : turns;
    const leaf = branch[branch.length - 1];

    const items: Crumb[] = tailTurns.map((turn) => {
      const full = textOf(turn) || 'Message';
      return {
        id: turn.id,
        label: full,
        fullLabel: full,
        current: leaf?.id === turn.id,
      };
    });

    if (leaf && leaf.role !== 'user' && leaf.role !== 'system') {
      const leafFull = textOf(leaf);
      const leafSummary = leafFull ? leafFull.slice(0, 80) : 'Assistant reply';
      items.push({
        id: leaf.id,
        label: leafFull ? leafSummary : 'Current reply',
        fullLabel: leafFull ? `Current reply: ${leafSummary}${leafFull.length > 80 ? '…' : ''}` : 'Current reply',
        current: true,
      });
    }

    const target = rootNodeId ?? turns[0]?.id ?? null;
    return {
      crumbs: items,
      firstTurnFullText: firstTurnText,
      rootTargetId: target,
    };
  }, [conversationId, activeBranchKey, title, rootNodeId]);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [conversationId]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (mobileMenuRef.current && !mobileMenuRef.current.contains(event.target as Node)) {
        setMobileMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileMenuOpen]);

  const jumpTo = useCallback((nodeId: string) => {
    setActiveLeaf(nodeId);
    setMobileMenuOpen(false);
  }, [setActiveLeaf]);

  const resetToRoot = useCallback(() => {
    if (rootTargetId) setActiveLeaf(rootTargetId);
    setMobileMenuOpen(false);
  }, [rootTargetId, setActiveLeaf]);

  const hasBranch = Boolean(conversationId && (crumbs.length > 0 || activeBranchKey.includes(':')));
  const truncated = crumbs.length > MAX_VISIBLE_CRUMBS;
  const visible: Array<Crumb | 'ellipsis'> = truncated
    ? ['ellipsis', ...crumbs.slice(-(MAX_VISIBLE_CRUMBS - 1))]
    : crumbs;

  const enterSec = isInstant ? 0.001 : noSpatial ? 0.1 : Math.max(0.14, profile.enterMs / 1000);
  const exitSec = isInstant ? 0.001 : noSpatial ? 0.07 : Math.max(0.09, profile.exitMs / 1000);
  const rootTooltip = firstTurnFullText && normalizeForCompare(firstTurnFullText) !== normalizeForCompare(title)
    ? `${title} — ${firstTurnFullText}`
    : firstTurnFullText || title;

  return (
    <AnimatePresence initial={false}>
      {hasBranch && (
        <motion.nav
          key="chat-breadcrumb"
          className={styles.breadcrumb}
          aria-label="Conversation hierarchy"
          initial={isInstant ? false : { opacity: 0, height: 0 }}
          animate={{
            opacity: 1,
            height: 'auto',
            transition: isInstant
              ? { duration: 0.001 }
              : {
                  height: { duration: enterSec, ease: profile.easeSilk },
                  opacity: { duration: enterSec * 0.85, ease: profile.easeOut },
                },
          }}
          exit={isInstant
            ? { opacity: 0, transition: { duration: 0.001 } }
            : {
                opacity: 0,
                height: 0,
                transition: {
                  height: { duration: exitSec, ease: profile.easeSilk },
                  opacity: { duration: exitSec * 0.8, ease: profile.easeOut },
                },
              }}
        >
          <div className={styles.barGrid}>
              <AnimatePresence mode="sync" initial={false}>
                <motion.div
                  key={conversationId}
                  className={styles.bar}
                  initial={isInstant ? false : { opacity: 0, y: noSpatial ? 0 : 4 }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: isInstant ? { duration: 0.001 } : { duration: enterSec * 0.85, ease: profile.easeOut },
                  }}
                  exit={isInstant
                    ? { opacity: 0, transition: { duration: 0.001 } }
                    : {
                        opacity: 0,
                        y: noSpatial ? 0 : -3,
                        transition: { duration: exitSec, ease: profile.easeOut },
                        pointerEvents: 'none',
                      }}
                >
                  {!isMobile ? (
                    <ol className={styles.list}>
                      <li className={`${styles.item} ${styles.rootItem}`}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              className={styles.crumb}
                              onClick={resetToRoot}
                              aria-label={`Conversation start: ${rootTooltip}`}
                            >
                              <GitBranch size={12} className={styles.branchIcon} aria-hidden="true" />
                              <span className={styles.label}>{title}</span>
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="bottom" className="max-w-xs break-words">
                            {rootTooltip}
                          </TooltipContent>
                        </Tooltip>
                      </li>

                      {visible.map((crumb, index) =>
                        crumb === 'ellipsis' ? (
                          <li key={`ellipsis-${index}`} className={styles.item} aria-hidden="true">
                            <ChevronRight size={12} className={styles.separator} />
                            <span className={styles.ellipsis}>…</span>
                          </li>
                        ) : (
                          <li
                            key={crumb.id}
                            className={`${styles.item} ${crumb.current ? styles.currentItem : ''}`}
                          >
                            <ChevronRight size={12} className={styles.separator} aria-hidden="true" />
                            <Tooltip>
                              <TooltipTrigger asChild>
                                {crumb.current ? (
                                  <span
                                    className={`${styles.crumb} ${styles.current}`}
                                    aria-current="page"
                                  >
                                    <span className={styles.label}>{crumb.label}</span>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    className={styles.crumb}
                                    onClick={() => jumpTo(crumb.id)}
                                    aria-label={`Jump to turn: ${crumb.fullLabel}`}
                                  >
                                    <span className={styles.label}>{crumb.label}</span>
                                  </button>
                                )}
                              </TooltipTrigger>
                              <TooltipContent side="bottom" className="max-w-xs break-words">
                                {crumb.fullLabel}
                              </TooltipContent>
                            </Tooltip>
                          </li>
                        ),
                      )}
                    </ol>
                  ) : (
                    <div className={styles.mobileBar} ref={mobileMenuRef}>
                    <button
                      type="button"
                      className={styles.mobileTitleBtn}
                      onClick={() => {
                        if (crumbs.length > 0) setMobileMenuOpen((prev) => !prev);
                        else resetToRoot();
                      }}
                      aria-expanded={crumbs.length > 0 ? mobileMenuOpen : undefined}
                      aria-haspopup={crumbs.length > 0 ? 'menu' : undefined}
                      aria-label={crumbs.length > 0 ? `${title}. Open turn navigation.` : `Conversation start: ${rootTooltip}`}
                      title={title}
                    >
                      <GitBranch size={12} className={styles.branchIcon} aria-hidden="true" />
                      <span className={styles.mobileTitle}>{title}</span>
                      {crumbs.length > 0 && (
                        <span className={styles.mobileTurnMeta}>
                          {crumbs.length} {crumbs.length === 1 ? 'turn' : 'turns'}
                          <ChevronDown size={11} aria-hidden="true" className={styles.mobileChevron} data-open={mobileMenuOpen || undefined} />
                        </span>
                      )}
                    </button>

                    {mobileMenuOpen && crumbs.length > 0 && (
                      <div className={styles.mobileMenu} role="menu" aria-label="Jump to conversation turn">
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.mobileMenuItem}
                          onClick={resetToRoot}
                        >
                          <GitBranch size={12} aria-hidden="true" />
                          <span>{title} (start)</span>
                        </button>
                        {crumbs.map((crumb) => (
                          <button
                            key={crumb.id}
                            type="button"
                            role="menuitem"
                            className={styles.mobileMenuItem}
                            data-current={crumb.current || undefined}
                            onClick={() => jumpTo(crumb.id)}
                          >
                            <span className={styles.mobileMenuText}>{crumb.label}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    </div>
                  )}
                  {modeLabel && (
                    <span className={styles.modeIndicator} data-mode={interactionMode} aria-label={`Mode: ${modeLabel}`}>
                      <span className={styles.modeDot} aria-hidden="true" />
                      <span>{modeLabel}</span>
                    </span>
                  )}
                  {trailing && <div className={styles.trailing}>{trailing}</div>}
                </motion.div>
              </AnimatePresence>
          </div>
        </motion.nav>
      )}
    </AnimatePresence>
  );
}
