import { useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Brain } from 'lucide-react';
import { useAppStore } from '../../store';
import { backdropTransition, drawerRightMotion } from '../../lib/motion';
import { MemoryPanelContent } from './MemoryPanelContent';
import styles from './MemoryQuickDrawer.module.css';

/**
 * Compact memory browser for chat. It reads the same profile the model sees,
 * so "what the assistant knows" and "what this panel shows" cannot diverge.
 */
export function MemoryQuickDrawer(): JSX.Element | null {
  const open = useAppStore((s) => s.memoryDrawerOpen);
  const setOpen = useAppStore((s) => s.setMemoryDrawerOpen);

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
            aria-label="Chat Memory Manager"
            initial={drawerRightMotion.initial}
            animate={drawerRightMotion.animate}
            exit={drawerRightMotion.exit}
          >
            <div className={styles.header}>
              <div className={styles.headerLeft}>
                <Brain size={18} className="text-primary" />
                <span className={styles.title}>Memory</span>
              </div>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setOpen(false)}
                aria-label="Close memory drawer"
              >
                <X size={16} />
              </button>
            </div>
            <MemoryPanelContent active={open} showEnabledToggle={false} />
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
