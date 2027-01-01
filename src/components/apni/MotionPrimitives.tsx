import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { ChevronDown } from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import styles from './ApniObservatory.module.css';

interface TapButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: 'default' | 'primary' | 'danger' | 'ghost';
  readonly children: ReactNode;
}

export function TapButton({
  variant = 'default',
  className = '',
  onPointerDown,
  onPointerLeave,
  onPointerEnter,
  onPointerUp,
  onPointerCancel,
  onKeyDown,
  onKeyUp,
  onBlur,
  children,
  ...rest
}: TapButtonProps): JSX.Element {
  const [pressed, setPressed] = useState(false);

  const variantClass =
    variant === 'primary'
      ? styles.btnPrimary
      : variant === 'danger'
        ? styles.btnDanger
        : variant === 'ghost'
          ? styles.btnGhost
          : '';

  return (
    <button
      {...rest}
      data-pressed={pressed ? 'true' : undefined}
      className={`${styles.btn} ${styles.tTap} ${variantClass} ${className}`.trim()}
      onPointerDown={(event) => {
        if (!rest.disabled && (event.pointerType !== 'mouse' || event.button === 0)) {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId);
          } catch {
            // Pointer capture may not be active on synthetic events.
          }
          setPressed(true);
        }
        onPointerDown?.(event);
      }}
      onPointerEnter={(event) => {
        if (!rest.disabled && (event.buttons & 1) !== 0) {
          setPressed(true);
        }
        onPointerEnter?.(event);
      }}
      onPointerLeave={(event) => {
        setPressed(false);
        onPointerLeave?.(event);
      }}
      onPointerUp={(event) => {
        setPressed(false);
        onPointerUp?.(event);
      }}
      onPointerCancel={(event) => {
        setPressed(false);
        onPointerCancel?.(event);
      }}
      onKeyDown={(event) => {
        if (!rest.disabled && (event.key === ' ' || event.key === 'Enter')) {
          setPressed(true);
        }
        onKeyDown?.(event);
      }}
      onKeyUp={(event) => {
        setPressed(false);
        onKeyUp?.(event);
      }}
      onBlur={(event) => {
        setPressed(false);
        onBlur?.(event);
      }}
    >
      {children}
    </button>
  );
}

/** Measures the active item inside a container and positions a sliding indicator cleanly without load flash. */
export function useSlidingIndicator(
  containerRef: React.RefObject<HTMLElement | null>,
  activeKey: string,
  selector: string,
): { readonly indicatorRef: React.RefObject<HTMLSpanElement> } {
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const mountedRef = useRef(false);
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';

  const place = useCallback(
    (animate: boolean) => {
      const container = containerRef.current;
      const indicator = indicatorRef.current;
      if (!container || !indicator) return;
      const active = container.querySelector<HTMLElement>(selector);
      if (!active) {
        indicator.style.width = '0px';
        return;
      }
      const x = active.offsetLeft;
      const w = active.offsetWidth;
      if (!animate) {
        const prevTransition = indicator.style.transition;
        indicator.style.transition = 'none';
        indicator.style.transform = `translate3d(${x}px, 0, 0)`;
        indicator.style.width = `${w}px`;
        void indicator.offsetWidth;
        indicator.style.transition = prevTransition;
      } else {
        indicator.style.transform = `translate3d(${x}px, 0, 0)`;
        indicator.style.width = `${w}px`;
      }
    },
    [containerRef, selector],
  );

  useLayoutEffect(() => {
    place(mountedRef.current && !isInstant);
    mountedRef.current = true;
    const container = containerRef.current;
    const active = container?.querySelector<HTMLElement>(selector);
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeKey, containerRef, isInstant, place, selector]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place(false)) : null;
    if (ro) {
      ro.observe(container);
      const active = container.querySelector<HTMLElement>(selector);
      if (active) ro.observe(active);
    }
    const onResize = () => place(false);
    window.addEventListener('resize', onResize);
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!disposed) place(false);
      });
    }
    return () => {
      disposed = true;
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [activeKey, containerRef, place, selector]);

  return { indicatorRef };
}

export function GridDisclosure({
  open,
  id,
  children,
}: {
  readonly open: boolean;
  readonly id?: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div id={id} className={styles.disclosure} data-open={open ? 'true' : 'false'}>
      <div
        className={styles.disclosureInner}
        aria-hidden={!open}
        {...(!open ? ({ inert: '' } as Record<string, string>) : {})}
      >
        {children}
      </div>
    </div>
  );
}

export function DisclosureChevron({ open }: { readonly open: boolean }): JSX.Element {
  return (
    <ChevronDown
      size={14}
      aria-hidden="true"
      className={styles.chevron}
      data-open={open ? 'true' : 'false'}
    />
  );
}

export function SpringSwitch({
  checked,
  label,
  onToggle,
}: {
  readonly checked: boolean;
  readonly label: string;
  readonly onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={styles.springSwitch}
      onClick={onToggle}
    >
      <span className={styles.springThumb} aria-hidden="true" />
    </button>
  );
}

export function SwapActionButton({
  idleLabel,
  doneLabel,
  idleIcon,
  onAction,
  disabled,
  variant = 'default',
  resetMs = 1800,
}: {
  readonly idleLabel: string;
  readonly doneLabel: string;
  readonly idleIcon?: ReactNode;
  readonly onAction: () => void;
  readonly disabled?: boolean;
  readonly variant?: 'default' | 'primary';
  readonly resetMs?: number;
}): JSX.Element {
  const [done, setDone] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <TapButton
      type="button"
      variant={variant}
      disabled={disabled}
      aria-live="polite"
      onClick={() => {
        onAction();
        setDone(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setDone(false), resetMs);
      }}
    >
      <span className={styles.swapStack}>
        <span
          className={styles.swapLayer}
          data-active={!done ? 'true' : 'false'}
          aria-hidden={done}
        >
          {idleIcon}
          <span>{idleLabel}</span>
        </span>
        <span
          className={styles.swapLayer}
          data-active={done ? 'true' : 'false'}
          aria-hidden={!done}
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path className={styles.strokeDraw} d="M5 12.5l4.5 4.5L19 7" />
          </svg>
          <span>{doneLabel}</span>
        </span>
      </span>
    </TapButton>
  );
}

export function RollingCount({
  value,
  suffix = '',
}: {
  readonly value: number;
  readonly suffix?: string;
}): JSX.Element {
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const prevRef = useRef(value);
  const hasChangedRef = useRef(false);
  if (value !== prevRef.current) {
    hasChangedRef.current = true;
  }
  const direction = value >= prevRef.current ? 1 : -1;

  useEffect(() => {
    prevRef.current = value;
  }, [value]);

  const formatted = `${value}${suffix}`;
  if (isInstant) {
    return <span className={styles.rollWrap}>{formatted}</span>;
  }

  const shouldAnimate = hasChangedRef.current;
  const travel = Math.min(8, Math.max(4, Math.round(profile.travelPx * 0.9)));
  const duration = Math.max(0.14, profile.enterMs / 1000);

  return (
    <span className={styles.rollWrap} aria-label={formatted}>
      {formatted.split('').map((char, idx) => (
        <span key={`${idx}:${char}`} className={styles.rollDigitCell}>
          <motion.span
            className={styles.rollDigit}
            initial={shouldAnimate ? { y: direction * travel, opacity: 0 } : false}
            animate={{ y: 0, opacity: 1 }}
            transition={{ duration, ease: profile.easeOut }}
          >
            {char}
          </motion.span>
        </span>
      ))}
    </span>
  );
}

export function ObservatoryReveal({
  index = 0,
  children,
  className = '',
}: {
  readonly index?: number;
  readonly children: ReactNode;
  readonly className?: string;
}): JSX.Element {
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';

  if (isInstant) {
    return <div className={className}>{children}</div>;
  }

  const delay = Math.min(0.06, index * 0.016 * profile.durationScale);
  const duration = Math.max(0.13, (profile.enterMs / 1000) * 0.92);
  const travel = Math.min(5, Math.round(profile.travelPx * 0.7));

  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: travel }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration, delay, ease: profile.easeOut }}
    >
      {children}
    </motion.div>
  );
}
