import { AnimatePresence } from 'framer-motion';
import { useAppStore } from '../../store';
import { setToastStackHovered } from '../../store/toast-slice';
import { Toast } from './Toast';
import styles from './ToastStack.module.css';

export function ToastStack(): JSX.Element {
  const toasts = useAppStore((s) => s.toasts);
  const removeToast = useAppStore((s) => s.removeToast);

  return (
    <div
      className={styles.stack}
      aria-live="polite"
      aria-label="Notifications"
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') setToastStackHovered(true);
      }}
      onPointerLeave={() => setToastStackHovered(false)}
    >
      <AnimatePresence mode="popLayout">
        {toasts.map((toast) => (
          <Toast key={toast.id} toast={toast} onDismiss={removeToast} />
        ))}
      </AnimatePresence>
    </div>
  );
}
