import { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, ScrollText } from 'lucide-react';
import { useAppStore } from '../../store';
import { backdropTransition, drawerRightMotion } from '../../lib/motion';
import { SessionLogPanelContent } from './SessionLogPanelContent';
import styles from './SessionLogDrawer.module.css';

export function SessionLogDrawer(): JSX.Element | null {
  const open = useAppStore((s) => s.sessionLogOpen);
  const setOpen = useAppStore((s) => s.setSessionLogOpen);
  const [eventCount, setEventCount] = useState(0);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className={styles.backdrop}
            onClick={() => setOpen(false)}
            aria-hidden="true"
            initial={backdropTransition.initial}
            animate={backdropTransition.animate}
            exit={backdropTransition.exit}
          />
          <motion.div
            className={styles.drawer}
            role="dialog"
            aria-modal="true"
            aria-label="Session Event Log"
            initial={drawerRightMotion.initial}
            animate={drawerRightMotion.animate}
            exit={drawerRightMotion.exit}
          >
            <div className={styles.header}>
              <div className={styles.headerLeft}>
                <ScrollText size={18} className="text-primary" />
                <span className={styles.title}>Session Event Log</span>
                <span className={styles.countBadge}>{eventCount} events</span>
              </div>
              <button
                type="button"
                className={styles.iconBtn}
                onClick={() => setOpen(false)}
                aria-label="Close session log"
              >
                <X size={16} />
              </button>
            </div>
            <SessionLogPanelContent active={open} onEventCountChange={setEventCount} />
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
