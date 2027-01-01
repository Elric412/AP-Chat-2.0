/**
 * NetworkBanner
 * 
 * Non-intrusive banner that appears when connection is degraded or lost.
 * Shows reconnection attempts and quality indicators.
 */

import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { WifiOff, Wifi, AlertTriangle, RefreshCw } from 'lucide-react';
import { useNetworkStatus, type ConnectionQuality } from '../../hooks/use-network-status';
import { EASE_OUT, EASE_SILK } from '../../lib/motion';
import styles from './NetworkBanner.module.css';

const QUALITY_CONFIG: Record<ConnectionQuality, { icon: typeof Wifi; label: string; show: boolean }> = {
  excellent: { icon: Wifi, label: 'Connected', show: false },
  good: { icon: Wifi, label: 'Connected', show: false },
  poor: { icon: AlertTriangle, label: 'Slow connection', show: true },
  offline: { icon: WifiOff, label: 'Offline', show: true },
};

export function NetworkBanner(): JSX.Element {
  const { online, quality, reconnecting } = useNetworkStatus();
  const reduced = useReducedMotion();
  const config = QUALITY_CONFIG[quality];
  const Icon = config.icon;

  return (
    <AnimatePresence initial={false}>
      {config.show && (
        <motion.div
          className={styles.banner}
          data-quality={quality}
          initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={
            reduced
              ? { opacity: 1, transition: { duration: 0.12 } }
              : {
                  height: 'auto',
                  opacity: 1,
                  transition: {
                    height: { duration: 0.26, ease: EASE_SILK },
                    opacity: { duration: 0.18, ease: EASE_OUT },
                  },
                }
          }
          exit={
            reduced
              ? { opacity: 0, transition: { duration: 0.08 } }
              : {
                  height: 0,
                  opacity: 0,
                  transition: {
                    height: { duration: 0.17, ease: EASE_OUT },
                    opacity: { duration: 0.11, ease: EASE_OUT },
                  },
                }
          }
          role="alert"
          aria-live="assertive"
        >
          <div className={styles.inner}>
            <Icon size={14} aria-hidden="true" />
            <span className={styles.label}>{config.label}</span>
            {reconnecting && (
              <motion.span
                className={styles.reconnecting}
                animate={reduced ? undefined : { rotate: 360 }}
                transition={reduced ? { duration: 0 } : { duration: 1.5, repeat: Infinity, ease: 'linear' }}
              >
                <RefreshCw size={12} aria-hidden="true" />
              </motion.span>
            )}
            {!online && (
              <span className={styles.hint}>Changes saved locally</span>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
