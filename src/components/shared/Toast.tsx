import React from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { X, CheckCircle2, AlertTriangle, AlertCircle, Info } from 'lucide-react';
import type { Toast as ToastType } from '../../types/ui';
import { EASE_OUT } from '../../lib/motion';
import styles from './Toast.module.css';

interface ToastProps {
  toast: ToastType;
  onDismiss: (id: string) => void;
}

const ICONS = {
  success: CheckCircle2,
  warning: AlertTriangle,
  error: AlertCircle,
  info: Info,
} as const;

export const Toast = React.forwardRef<HTMLDivElement, ToastProps>(function Toast(
  { toast, onDismiss },
  ref,
): JSX.Element {
  const Icon = ICONS[toast.type];
  const reduced = useReducedMotion();

  return (
    <motion.div
      ref={ref}
      layout={!reduced}
      className={styles.toast}
      data-type={toast.type}
      role="alert"
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.97, filter: 'blur(2px)' }}
      animate={{
        opacity: 1,
        y: 0,
        scale: 1,
        filter: 'blur(0px)',
        transition: reduced ? { duration: 0.12 } : { duration: 0.28, ease: EASE_OUT },
      }}
      exit={
        reduced
          ? { opacity: 0, transition: { duration: 0.1 } }
          : { opacity: 0, y: 6, scale: 0.97, filter: 'blur(2px)', transition: { duration: 0.15, ease: EASE_OUT } }
      }
    >
      <span className={styles.iconWrapper} data-type={toast.type}>
        <Icon size={16} aria-hidden="true" />
      </span>
      <div className={styles.content}>
        <div className={styles.title}>{toast.title}</div>
        {toast.description && (
          <div className={styles.description}>{toast.description}</div>
        )}
      </div>
      {toast.action && (
        <button
          type="button"
          className={styles.actionButton}
          onClick={toast.action.onClick}
        >
          {toast.action.label}
        </button>
      )}
      {toast.dismissible && (
        <button
          className={styles.closeButton}
          onClick={() => onDismiss(toast.id)}
          aria-label="Dismiss notification"
          type="button"
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </motion.div>
  );
});

Toast.displayName = 'Toast';

