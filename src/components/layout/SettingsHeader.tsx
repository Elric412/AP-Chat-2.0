import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Menu } from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { useAppStore } from '../../store';
import { useMediaQuery } from '../../hooks/use-media-query';
import { canHover, getAnimSpeedProfile, tapSubtle } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import styles from './SettingsHeader.module.css';

export function SettingsHeader(): JSX.Element {
  const navigate = useNavigate();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const isMobile = useMediaQuery('(max-width: 768px)');
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const enterSec = isInstant ? 0.001 : Math.min(0.2, profile.enterMs / 1000);
  const exitSec = isInstant ? 0.001 : Math.min(0.13, profile.exitMs / 1000);
  const hoverCapable = canHover();
  const hoverLift = hoverCapable && !isInstant
    ? { y: -1, transition: { duration: 0.14, ease: profile.easeOut } }
    : undefined;

  const handleBack = useCallback(() => {
    soundManager.play('ui.click');
    const activeId = useAppStore.getState().activeConversationId;
    if (activeId) {
      navigate(`/chat/${activeId}`);
    } else {
      navigate('/');
    }
  }, [navigate]);

  return (
    <header className={styles.header} data-glass-surface>
      <AnimatePresence initial={false}>
        {isMobile && !sidebarOpen && (
          <motion.button
            className={`${styles.menuBtn} t-tap`}
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="Open sidebar"
            initial={isInstant ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1, transition: { duration: enterSec, ease: profile.easeOut } }}
            exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, scale: 0.94, transition: { duration: exitSec, ease: profile.easeOut } }}
            whileTap={isInstant ? undefined : tapSubtle}
          >
            <Menu size={18} aria-hidden="true" />
          </motion.button>
        )}
      </AnimatePresence>

      <motion.button
        className={`${styles.backBtn} t-tap`}
        onClick={handleBack}
        type="button"
        aria-label="Return to chat"
        whileHover={hoverLift}
        whileTap={isInstant ? undefined : tapSubtle}
      >
        <ArrowLeft size={14} aria-hidden="true" />
        <span>Back</span>
      </motion.button>

      <div className={styles.divider} aria-hidden="true" />

      <div className={styles.titleBlock}>
        <span className={styles.eyebrow}>Preferences</span>
        <h1 className={styles.title}>Settings</h1>
      </div>

      <div className={styles.spacer} aria-hidden="true" />

      <div className={styles.hintWrap} aria-hidden="true">
        <span className={styles.escBadge}>
          <kbd>Esc</kbd>
          <span>to return</span>
        </span>
      </div>
    </header>
  );
}
