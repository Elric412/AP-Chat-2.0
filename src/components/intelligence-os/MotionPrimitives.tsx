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
import type { SemanticTone } from './types';
import styles from './IntelligenceCommand.module.css';

interface TapButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: 'default' | 'primary' | 'danger' | 'ghost';
  readonly size?: 'default' | 'small';
  readonly children: ReactNode;
}

export function TapButton({
  variant = 'default',
  size = 'default',
  className = '',
  onPointerDown,
  onPointerEnter,
  onPointerLeave,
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
  const sizeClass = size === 'small' ? styles.btnSmall : '';

  return (
    <button
      {...rest}
      data-pressed={pressed ? 'true' : undefined}
      className={`${styles.btn} ${styles.tTap} ${variantClass} ${sizeClass} ${className}`.trim()}
      onPointerDown={(event) => {
        if (!rest.disabled && (event.pointerType !== 'mouse' || event.button === 0)) {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId);
          } catch {
            // Pointer capture may not exist in synthetic/test pointer events.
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

/** Positions a sliding pill without a load-time flash by suppressing initial transition. */
export function useSlidingIndicator(
  containerRef: React.RefObject<HTMLElement | null>,
  activeKey: string,
  selector: string,
): { readonly indicatorRef: React.RefObject<HTMLSpanElement> } {
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const mountedRef = useRef(false);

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
        const prev = indicator.style.transition;
        indicator.style.transition = 'none';
        indicator.style.transform = `translate3d(${x}px, 0, 0)`;
        indicator.style.width = `${w}px`;
        void indicator.offsetWidth;
        indicator.style.transition = prev;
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
  const inertAttr: Record<string, string> = !open ? { inert: '' } : {};
  return (
    <div id={id} className={styles.disclosure} data-open={open ? 'true' : 'false'}>
      <div className={styles.disclosureInner} aria-hidden={!open} {...inertAttr}>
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

export function BlurSwapLabel({
  activeKey,
  idle,
  active,
}: {
  readonly activeKey: boolean;
  readonly idle: ReactNode;
  readonly active: ReactNode;
}): JSX.Element {
  return (
    <span className={styles.swapStack}>
      <span
        className={styles.swapLayer}
        data-active={!activeKey ? 'true' : 'false'}
        aria-hidden={activeKey || undefined}
      >
        {idle}
      </span>
      <span
        className={styles.swapLayer}
        data-active={activeKey ? 'true' : 'false'}
        aria-hidden={!activeKey || undefined}
      >
        {active}
      </span>
    </span>
  );
}

export function RollingMetric({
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
  const direction = value >= prevRef.current ? 1 : -1;

  useEffect(() => {
    if (prevRef.current !== value) {
      hasChangedRef.current = true;
    }
    prevRef.current = value;
  }, [value]);

  const formatted = `${value}${suffix}`;
  if (isInstant) {
    return <span className={styles.rollWrap}>{formatted}</span>;
  }

  const duration = Math.max(0.12, (profile.enterMs / 1000) * 0.78);
  const travel = Math.min(8, Math.round(profile.travelPx * 0.85));

  return (
    <span className={styles.rollWrap} aria-label={formatted}>
      {formatted.split('').map((char, idx) => (
        <span key={`${idx}:${char}`} className={styles.rollDigitCell}>
          <motion.span
            className={styles.rollDigit}
            initial={hasChangedRef.current ? { y: direction * travel, opacity: 0 } : false}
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

export function RevealSection({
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

export function toneClass(tone: SemanticTone): string {
  switch (tone) {
    case 'success':
      return styles.toneSuccess;
    case 'brand':
      return styles.toneBrand;
    case 'warning':
      return styles.toneWarning;
    case 'error':
      return styles.toneError;
    case 'muted':
    default:
      return styles.toneMuted;
  }
}

export function StatusIndicatorDot({
  tone,
  pulse = false,
}: {
  readonly tone: SemanticTone;
  readonly pulse?: boolean;
}): JSX.Element {
  return (
    <span
      className={`${styles.statusDot} ${toneClass(tone)} ${pulse ? styles.statusDotPulse : ''}`.trim()}
      aria-hidden="true"
    />
  );
}
