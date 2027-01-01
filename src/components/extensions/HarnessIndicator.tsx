import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ChevronDown, SlidersHorizontal, X } from 'lucide-react';
import type { MessageNode } from '../../types/messages';
import styles from './RoutingStatus.module.css';

export function HarnessIndicator({
  activeMessage,
}: {
  activeMessage: MessageNode | null;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const reduced = useReducedMotion();

  const harnessEvents = (activeMessage?.executionEvents ?? []).filter((event) =>
    event.id.startsWith('harness:'),
  );

  useEffect(() => {
    setOpen(false);
  }, [activeMessage?.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (harnessEvents.length === 0) return null;

  const latest = harnessEvents[harnessEvents.length - 1]!;
  const items = Array.isArray(latest.metadata?.items)
    ? latest.metadata.items.map((item) => String(item))
    : [];
  const label = items.length > 0 ? `${items.length} rule${items.length === 1 ? '' : 's'}` : `${harnessEvents.length} applied`;
  const stage = typeof latest.metadata?.stage === 'string' ? latest.metadata.stage : '';
  const stateLabel = stage === 'rollback' ? 'Rolled back' : stage === 'select' ? 'Selected' : 'Applied';

  const popoverMotion = reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0 } }
    : {
        initial: { opacity: 0, y: 6, scale: 0.98 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: 4, scale: 0.98 },
        transition: { duration: 0.16, ease: [0.16, 1, 0.3, 1] as const },
      };

  return (
    <div ref={containerRef} className={styles.anchor}>
      <button
        type="button"
        className={styles.trigger}
        data-open={open ? 'true' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Harness rules ${stateLabel.toLowerCase()}: ${label}. View details.`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <SlidersHorizontal size={12} aria-hidden="true" className={styles.icon} />
        <span className={styles.categoryPrefix}>Harness</span>
        <span className={styles.label}>{label}</span>
        <span className={styles.sep} aria-hidden="true">·</span>
        <span className={styles.stateNeutral}>{stateLabel}</span>
        <ChevronDown size={12} aria-hidden="true" className={styles.chevron} />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label="Applied harness details"
            className={styles.popover}
            {...popoverMotion}
          >
            <div className={styles.popoverHeader}>
              <div className={styles.popoverTitleGroup}>
                <span className={styles.popoverTitle}>Harness rules</span>
                <span className={styles.popoverSubtitle}>
                  {harnessEvents.length} recorded event{harnessEvents.length === 1 ? '' : 's'}
                </span>
              </div>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setOpen(false)}
                aria-label="Close harness details"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <div className={styles.popoverBody}>
              <ul className={styles.list}>
                {harnessEvents.map((event) => {
                  const eventItems = Array.isArray(event.metadata?.items)
                    ? event.metadata.items.map((entry) => String(entry))
                    : [];
                  return (
                    <li key={event.id} className={styles.row}>
                      <div className={styles.rowTop}>
                        <span className={styles.rowTitle}>{event.label}</span>
                        <span className={styles.rowMetric}>{event.status}</span>
                      </div>
                      {event.detail && <div className={styles.rowMeta}>{event.detail}</div>}
                      {eventItems.length > 0 && (
                        <div className={styles.rowNote}>{eventItems.join(' · ')}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
