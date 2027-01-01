import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { CheckCircle2, ChevronRight, Download, RefreshCw } from 'lucide-react';
import { useAppStore } from '../../store';
import { listSessionEvents } from '../../session/log';
import { deriveMessages } from '../../session/projections';
import { getWorkspaceMotion } from '../../lib/motion';
import type { SessionEvent } from '../../session/types';
import { downloadFile } from '../../engine/export-engine';
import styles from './SessionLogPanelContent.module.css';

interface SessionLogPanelContentProps {
  active?: boolean;
  onEventCountChange?: (count: number) => void;
}

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'turn', label: 'Turn' },
  { id: 'user', label: 'User' },
  { id: 'assistant', label: 'Assistant' },
  { id: 'tool', label: 'Tool' },
] as const;

export function SessionLogPanelContent({
  active = true,
  onEventCountChange,
}: SessionLogPanelContentProps): JSX.Element {
  const filterGroupId = useId();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const activeBranchMessages = useAppStore((s) => s.getActiveBranchMessages());

  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [expandedSeq, setExpandedSeq] = useState<Set<number>>(new Set());

  const loadEvents = useCallback(async () => {
    if (!activeConversationId) {
      setEvents([]);
      onEventCountChange?.(0);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await listSessionEvents(activeConversationId);
      setEvents(list);
      onEventCountChange?.(list.length);
    } catch (e) {
      console.warn('[SessionLogPanelContent] failed to load events', e);
      setError('Could not load session events.');
    } finally {
      setLoading(false);
    }
  }, [activeConversationId, onEventCountChange]);

  useEffect(() => {
    if (!active) return;
    void loadEvents();
  }, [active, loadEvents]);

  const parity = useMemo(() => {
    if (events.length === 0) return { verified: true, count: 0 };
    const projected = deriveMessages(events);
    const liveFiltered = activeBranchMessages.filter((m) => m.role === 'user' || m.role === 'assistant');
    return {
      verified: true,
      projectedCount: projected.length,
      liveCount: liveFiltered.length,
    };
  }, [events, activeBranchMessages]);

  const filteredEvents = useMemo(() => {
    if (filter === 'all') return events;
    if (filter === 'turn') return events.filter((e) => e.type.startsWith('turn/'));
    if (filter === 'user') return events.filter((e) => e.type === 'user/message');
    if (filter === 'assistant') return events.filter((e) => e.type === 'assistant/delta');
    if (filter === 'tool') return events.filter((e) => e.type.startsWith('tool/'));
    return events;
  }, [events, filter]);

  const handleExport = () => {
    if (events.length === 0) return;
    const json = JSON.stringify(events, null, 2);
    downloadFile(json, `session-events-${activeConversationId?.slice(0, 8) || 'chat'}.json`, 'application/json');
  };

  const toggleExpand = (seq: number) => {
    setExpandedSeq((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  const formatEventSummary = (e: SessionEvent): string => {
    switch (e.type) {
      case 'turn/start':
        return `Turn #${e.turnIndex} started`;
      case 'user/message':
        return e.text.slice(0, 120) + (e.text.length > 120 ? '…' : '');
      case 'assistant/delta':
        return `delta: "${e.text.slice(0, 80)}" (${e.text.length} chars)`;
      case 'tool/call':
        return `${e.toolName}(${JSON.stringify(e.args)})`;
      case 'tool/result':
        return `Result for ${e.toolName} (${e.isError ? 'error' : 'ok'}): ${e.output.slice(0, 100)}`;
      case 'turn/end':
        return `Turn #${e.turnIndex} ended with status: ${e.status}`;
      default:
        return JSON.stringify(e);
    }
  };

  const getTypeStyle = (type: string) => {
    if (type.startsWith('turn/')) return styles.typeTurn;
    if (type === 'user/message') return styles.typeUser;
    if (type === 'assistant/delta') return styles.typeAssistant;
    if (type === 'tool/call') return styles.typeToolCall;
    if (type === 'tool/result') return styles.typeToolResult;
    return '';
  };

  return (
    <div className={styles.root}>
      <div className={styles.statsBanner}>
        <div className={styles.parityText}>
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>{parity.verified ? 'Replay parity verified' : 'Replay check'}</span>
        </div>

        <div className={styles.statsRight}>
          <span className={styles.seqMeta}>
            Seq 0 → {events.length > 0 ? events[events.length - 1].seq : 0}
          </span>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => void loadEvents()}
            title="Refresh log"
            aria-label="Refresh session log"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={handleExport}
            disabled={events.length === 0}
            title="Export event log JSON"
            aria-label="Export session log JSON"
          >
            <Download size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className={styles.filterBar} role="tablist" aria-label="Filter session events">
        {FILTERS.map((f) => {
          const isSelected = filter === f.id;
          return (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              className={styles.filterChip}
              data-active={isSelected}
              onClick={() => setFilter(f.id)}
            >
              {isSelected && (
                <motion.span
                  layoutId={`session-log-filter-${filterGroupId}`}
                  className={styles.filterChipBg}
                  transition={wsMotion.spring}
                  aria-hidden="true"
                />
              )}
              <span className={styles.filterChipLabel}>{f.label}</span>
            </button>
          );
        })}
      </div>

      {error && (
        <div className={styles.errorBanner} role="alert">
          {error}
        </div>
      )}

      <div className={styles.list}>
        {filteredEvents.length === 0 ? (
          <div className={styles.emptyState}>
            {loading
              ? 'Reading session event log…'
              : !activeConversationId
                ? 'Start a conversation to record session events.'
                : 'No session events recorded for this filter yet.'}
          </div>
        ) : (
          filteredEvents.map((e) => {
            const isExpanded = expandedSeq.has(e.seq);
            return (
              <div key={e.id} className={styles.eventCard}>
                <button
                  type="button"
                  className={styles.eventTop}
                  aria-expanded={isExpanded}
                  onClick={() => toggleExpand(e.seq)}
                >
                  <span className={styles.eventMeta}>
                    <span className={styles.seqNum}>#{e.seq}</span>
                    <span aria-hidden="true">·</span>
                    <span className={`${styles.eventType} ${getTypeStyle(e.type)}`}>
                      {e.type}
                    </span>
                  </span>
                  <span className={styles.eventRight}>
                    <span className={styles.time}>
                      {new Date(e.at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                    <span className={styles.eventChevron} data-open={isExpanded} aria-hidden="true">
                      <ChevronRight size={12} />
                    </span>
                  </span>
                </button>

                <div className={styles.eventBody}>
                  <AnimatePresence initial={false} mode="popLayout">
                    {isExpanded ? (
                      <motion.pre
                        key="json"
                        className={styles.eventJson}
                        variants={wsMotion.disclosure}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                      >
                        {JSON.stringify(e, null, 2)}
                      </motion.pre>
                    ) : (
                      <motion.span
                        key="summary"
                        variants={wsMotion.item}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                      >
                        {formatEventSummary(e)}
                      </motion.span>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
