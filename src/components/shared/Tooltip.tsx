import { useEffect, useRef, useState, type ReactNode } from 'react';
import styles from './Tooltip.module.css';

interface TooltipProps {
  content: string;
  children: ReactNode;
}

let openTimer: ReturnType<typeof setTimeout> | undefined;
let coolTimer: ReturnType<typeof setTimeout> | undefined;

export function Tooltip({ content, children }: TooltipProps): JSX.Element {
  const enteredRef = useRef(false);
  const [suppressed, setSuppressed] = useState(false);

  useEffect(() => {
    return () => {
      if (enteredRef.current) {
        clearTimeout(openTimer);
      }
    };
  }, []);

  const handlePointerEnter = (e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.pointerType !== 'mouse' || e.buttons !== 0 || typeof document === 'undefined') {
      setSuppressed(true);
      return;
    }
    enteredRef.current = true;
    clearTimeout(coolTimer);
    clearTimeout(openTimer);
    openTimer = setTimeout(() => {
      document.documentElement.dataset.tooltipWarm = 'true';
    }, 250);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.pointerType !== 'mouse' || e.buttons !== 0) {
      setSuppressed(true);
    }
  };

  const handlePointerLeave = (e: React.PointerEvent<HTMLSpanElement>) => {
    setSuppressed(false);
    if (e.pointerType !== 'mouse' || typeof document === 'undefined') return;
    enteredRef.current = false;
    clearTimeout(openTimer);
    coolTimer = setTimeout(() => {
      delete document.documentElement.dataset.tooltipWarm;
    }, 300);
  };

  const handleDismiss = () => {
    setSuppressed(true);
    enteredRef.current = false;
    clearTimeout(openTimer);
  };

  return (
    <span
      className={styles.tooltipTrigger}
      data-suppressed={suppressed ? 'true' : undefined}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handleDismiss}
      onClick={handleDismiss}
    >
      {children}
      <span className={styles.tooltipContent} data-glass-surface role="tooltip">{content}</span>
    </span>
  );
}
