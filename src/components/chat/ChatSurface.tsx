import type { ReactNode, RefObject } from 'react';
import styles from './ChatSurface.module.css';

interface ChatSurfaceProps {
  children: ReactNode;
  /** Composer row pinned beneath the transcript. */
  composer?: ReactNode;
  /** Docked directly above the composer (the agent plan panel). */
  plan?: ReactNode;
  /** Optional strip above the transcript (context bar, toolbar). */
  header?: ReactNode;
  /** Floating layer (scroll FAB) anchored to the surface. */
  overlay?: ReactNode;
  scrollRef?: RefObject<HTMLDivElement>;
  scrollRole?: 'log' | 'region';
  scrollLabel?: string;
  ariaLive?: 'off' | 'polite';
  ariaLabel?: string;
  /** Render children directly in the column instead of a transcript scroller. */
  flush?: boolean;
  /** Skip layout/paint for off-screen transcript items. */
  virtualize?: boolean;
}

/**
 * ChatSurface — the single layout owner for every chat state.
 *
 * The empty state, a live conversation and the comparison workspace all render
 * through this component, so transcript width, composer padding and the
 * surface shell are defined once instead of being borrowed across stylesheets.
 */
export function ChatSurface({
  children,
  composer,
  plan,
  header,
  overlay,
  scrollRef,
  scrollRole,
  scrollLabel,
  ariaLive,
  ariaLabel,
  flush = false,
  virtualize = false,
}: ChatSurfaceProps): JSX.Element {
  return (
    <div className={styles.surface} role="region" aria-label={ariaLabel ?? 'Chat'}>
      {/* The bar is grouped so desktop can draw one hairline under breadcrumb
          and context controls together instead of two stacked rules. */}
      {header && <div className={styles.headerWrap}>{header}</div>}

      {flush ? (
        <div className={styles.flush}>{children}</div>
      ) : (
        <div
          className={styles.scroller}
          ref={scrollRef}
          role={scrollRole}
          aria-label={scrollLabel}
          aria-live={scrollRole === 'log' ? ariaLive : undefined}
          aria-relevant={scrollRole === 'log' ? 'additions' : undefined}
        >
          <div className={virtualize ? `${styles.scrollerInner} ${styles.virtualized}` : styles.scrollerInner}>
            {children}
          </div>
        </div>
      )}

      {composer ? (
        <div className={styles.composerSlot}>
          {overlay}
          <div className={styles.composerInner}>
            {/* The plan grows inside the composer slot, so the transcript
                scroller above it shrinks instead of hiding the last message. */}
            {plan}
            {composer}
            {/* The two shortcuts that are not discoverable from the pill:
                a newline without sending, and the slash command menu. */}
            <p className={styles.composerHint}>
              <span className={styles.hintKeys}>
                <kbd className={styles.kbd}>↵</kbd> send
                <span className={styles.hintDot} aria-hidden="true">·</span>
                <kbd className={styles.kbd}>⇧↵</kbd> new line
                <span className={styles.hintDot} aria-hidden="true">·</span>
              </span>
              <span>
                <kbd className={styles.kbd}>/</kbd> commands
              </span>
            </p>
          </div>
        </div>
      ) : overlay}
    </div>
  );
}
