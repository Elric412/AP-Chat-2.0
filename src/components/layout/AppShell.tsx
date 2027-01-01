import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useCallback,
  useRef,
  useState,
  lazy,
  Suspense,
} from 'react';
import { useLocation } from 'react-router-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { useAppStore } from '../../store';
import { useMediaQuery } from '../../hooks/use-media-query';
import {
  SPRINGS,
  Spring,
  createVelocityTracker,
  getAnimSpeedProfile,
  project,
  rubber,
} from '../../lib/motion';
const CanvasPanel = lazy(() => import('../canvas/CanvasPanel').then((m) => ({ default: m.CanvasPanel })));
import { NetworkBanner } from '../shared/NetworkBanner';
import { SettingsHeader } from './SettingsHeader';
import styles from './AppShell.module.css';

interface AppShellProps {
  sidebar: ReactNode;
  header: ReactNode;
  children: ReactNode;
}

export function AppShell({ sidebar, header, children }: AppShellProps): JSX.Element {
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const focusMode = useAppStore((s) => s.focusMode);
  const canvasOpen = useAppStore((s) => s.canvasOpen);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const reduced = Boolean(useReducedMotion());
  const motionProfile = getAnimSpeedProfile(animSpeed);
  const isInstant = animSpeed === 'instant';
  const noSpatial = isInstant || reduced;
  const headerEnterSec = isInstant ? 0.001 : noSpatial ? 0.1 : Math.min(0.28, (motionProfile.enterMs / 1000) * 0.85);
  const headerExitSec = isInstant ? 0.001 : noSpatial ? 0.07 : Math.min(0.18, (motionProfile.exitMs / 1000) * 0.8);
  const canvasEnterSec = isInstant ? 0.001 : noSpatial ? 0.12 : Math.min(0.45, (motionProfile.enterMs / 1000) * 1.35);
  const canvasExitSec = isInstant ? 0.001 : noSpatial ? 0.08 : Math.min(0.28, (motionProfile.exitMs / 1000) * 1.25);

  const isMobile = useMediaQuery('(max-width: 768px)');
  const mobileAsideRef = useRef<HTMLElement>(null);
  const mobileBackdropRef = useRef<HTMLDivElement>(null);
  const sidebarSpringRef = useRef<Spring | null>(null);
  const sidebarDraggingRef = useRef(false);

  const [canvasWidth, setCanvasWidth] = useState<number>(() => {
    try {
      const stored = Number(localStorage.getItem('byok:canvas-width'));
      return Number.isFinite(stored) && stored >= 320 && stored <= 720 ? stored : 420;
    } catch {
      return 420;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('byok:canvas-width', String(canvasWidth));
    } catch {
      /* a width preference is not worth failing a render over */
    }
  }, [canvasWidth]);

  const handleCanvasResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (isMobile) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = canvasWidth;
      const onMove = (moveEvent: PointerEvent) => {
        setCanvasWidth(
          Math.min(720, Math.max(320, startWidth + (startX - moveEvent.clientX))),
        );
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [canvasWidth, isMobile],
  );

  const handleCanvasResizeKey = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setCanvasWidth((width) => Math.min(720, width + 24));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setCanvasWidth((width) => Math.max(320, width - 24));
      } else if (event.key === 'Home') {
        event.preventDefault();
        setCanvasWidth(420);
      }
    },
    [],
  );

  const isTablet = useMediaQuery('(max-width: 1023px)');
  const location = useLocation();
  const isSettings = location.pathname.startsWith('/settings');
  const isWorkspaceRoute = [
    '/studio',
    '/work',
    '/extensions',
    '/projects',
    '/research',
    '/jobs',
    '/commitments',
    '/plugins',
    '/intelligence',
    '/apni',
  ].some((prefix) => location.pathname.startsWith(prefix));

  /* Auto-collapse sidebar at tablet, hide at mobile */
  useEffect(() => {
    if (isMobile) {
      setSidebarOpen(false);
    } else {
      setSidebarOpen(true);
    }
    setSidebarCollapsed(isTablet && !isMobile);
  }, [isMobile, isTablet, setSidebarOpen, setSidebarCollapsed]);

  const handleOverlayClick = useCallback(() => {
    if (isMobile && sidebarOpen) {
      setSidebarOpen(false);
    }
  }, [isMobile, sidebarOpen, setSidebarOpen]);

  const sidebarHidden = !sidebarOpen || focusMode;
  /* Width/visibility handle painting; `inert` is what actually removes the
     collapsed rail (and the closing mobile drawer) from hit-testing, the tab
     order and the accessibility tree (LAY-001). */
  const inertWhenHidden: Record<string, string> = sidebarHidden ? { inert: '' } : {};

  // Mobile sidebar R12 Spring engine + velocity-preserving horizontal swipe
  const getDrawerWidth = () => {
    const w = mobileAsideRef.current?.offsetWidth ?? 0;
    return w > 0 ? w : 300;
  };

  if (!sidebarSpringRef.current) {
    sidebarSpringRef.current = new Spring(-300, {
      ...SPRINGS.smooth,
      precision: 0.05,
      onUpdate: (v) => {
        const aside = mobileAsideRef.current;
        const backdrop = mobileBackdropRef.current;
        const width = aside?.offsetWidth || 300;
        if (aside) {
          aside.style.transform = `translate3d(${v}px, 0, 0)`;
          aside.style.visibility = v <= -width + 0.5 ? 'hidden' : 'visible';
        }
        if (backdrop) {
          const progress = Math.max(0, Math.min(1, 1 + v / width));
          backdrop.style.opacity = String(progress);
          backdrop.style.visibility = progress <= 0.01 ? 'hidden' : 'visible';
          backdrop.style.pointerEvents = progress <= 0.01 ? 'none' : 'auto';
        }
      },
    });
  }

  useEffect(() => {
    return () => {
      sidebarSpringRef.current?.dispose();
    };
  }, []);

  useEffect(() => {
    if (!isMobile) {
      if (mobileAsideRef.current) {
        mobileAsideRef.current.style.transform = '';
        mobileAsideRef.current.style.visibility = '';
      }
      return;
    }
    const spring = sidebarSpringRef.current;
    if (!spring) return;
    const width = getDrawerWidth();
    if (!sidebarDraggingRef.current) {
      spring.to(sidebarHidden ? -width : 0, { config: SPRINGS.smooth });
    }
  }, [isMobile, sidebarHidden]);

  useEffect(() => {
    if (!isMobile) return;
    const aside = mobileAsideRef.current;
    const spring = sidebarSpringRef.current;
    if (!aside || !spring) return;

    const vt = createVelocityTracker();
    let pointerActive = false;
    let lockedHorizontal = false;
    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    let grabX = 0;

    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary || sidebarHidden) return;
      pointerActive = true;
      lockedHorizontal = false;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      grabX = spring.value;
      vt.reset();
      vt.add(e.clientX, e.clientY);
    };

    const onMove = (e: PointerEvent) => {
      if (!pointerActive || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!lockedHorizontal) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (Math.abs(dy) > Math.abs(dx) || dx > 12) {
          // Vertical scroll or wrong direction: let native scrolling proceed
          pointerActive = false;
          return;
        }
        lockedHorizontal = true;
        sidebarDraggingRef.current = true;
        spring.stop();
        grabX = spring.value;
        try {
          aside.setPointerCapture?.(e.pointerId);
        } catch {
          /* ignore */
        }
      }
      vt.add(e.clientX, e.clientY);
      const width = getDrawerWidth();
      const raw = grabX + dx;
      const clamped = raw > 0 ? rubber(raw, width, 0.3) : Math.max(-width, raw);
      spring.set(clamped);
    };

    const finishDrag = (e: PointerEvent) => {
      if (!pointerActive || e.pointerId !== pointerId) return;
      pointerActive = false;
      if (!lockedHorizontal) return;
      lockedHorizontal = false;
      sidebarDraggingRef.current = false;
      try {
        if (aside.hasPointerCapture?.(e.pointerId)) aside.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const vx = vt.get().x;
      const flick = Math.abs(vx) > 450;
      const width = getDrawerWidth();
      const lands = spring.value + project(vx);
      const shouldClose = lands < -width * 0.45;
      const cfg = flick ? SPRINGS.snappy : SPRINGS.smooth;
      if (shouldClose) {
        setSidebarOpen(false);
        spring.to(-width, { velocity: vx, config: cfg });
      } else {
        spring.to(0, { velocity: vx, config: cfg });
      }
    };

    aside.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    return () => {
      aside.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
    };
  }, [isMobile, sidebarHidden, setSidebarOpen]);

  return (
    <div className={styles.shell} data-focus-mode={focusMode} data-canvas={canvasOpen}>
      {/* Skip navigation link for keyboard/screen reader users */}
      <a href="#main-content" className={styles.skipLink}>
        Skip to main content
      </a>

      {/* Mobile sidebar overlay (synced with Spring drawer position) */}
      {isMobile && (
        <div
          ref={mobileBackdropRef}
          className={styles.sidebarOverlay}
          onClick={handleOverlayClick}
          aria-hidden="true"
          style={{ opacity: sidebarHidden ? 0 : 1, visibility: sidebarHidden ? 'hidden' : 'visible', pointerEvents: sidebarHidden ? 'none' : 'auto' }}
        />
      )}

      {isMobile ? (
        <aside
          ref={mobileAsideRef}
          className={styles.sidebarRegion}
          data-collapsed={sidebarCollapsed}
          data-hidden={sidebarHidden}
          data-mobile={true}
          aria-label="Conversation sidebar"
          {...inertWhenHidden}
          style={{
            transform: sidebarHidden ? 'translate3d(-100%, 0, 0)' : 'translate3d(0, 0, 0)',
            visibility: sidebarHidden ? 'hidden' : 'visible',
          }}
        >
          {sidebar}
        </aside>
      ) : (
        <aside
          className={styles.sidebarRegion}
          data-collapsed={sidebarCollapsed}
          data-hidden={sidebarHidden}
          data-mobile={false}
          aria-label="Conversation sidebar"
          {...inertWhenHidden}
        >
          {sidebar}
        </aside>
      )}

      <div className={styles.mainRegion} role="main" id="main-content">
        <NetworkBanner />
        {!focusMode && (
          <div className={styles.topBarRegion}>
            <AnimatePresence initial={false} mode="sync">
              <motion.div
                key={isSettings ? 'settings-header' : isWorkspaceRoute ? 'workspace-header' : 'chat-header'}
                className={styles.topBarSlot}
                initial={isInstant ? false : { opacity: 0, y: noSpatial ? 0 : isSettings ? 4 : -4 }}
                animate={{ opacity: 1, y: 0, transition: { duration: headerEnterSec, ease: motionProfile.easeOut } }}
                exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, y: noSpatial ? 0 : isSettings ? -4 : 4, transition: { duration: headerExitSec, ease: motionProfile.easeOut } }}
              >
                {isSettings ? <SettingsHeader /> : header}
              </motion.div>
            </AnimatePresence>
          </div>
        )}
        <div className={styles.contentArea}>
          {children}
        </div>
      </div>

      <AnimatePresence>
        {canvasOpen && (
          <motion.aside
            className={styles.canvasRegion}
            aria-label="Artifact canvas"
            initial={isInstant ? false : { opacity: 0, x: noSpatial ? 0 : 40 }}
            animate={{ opacity: 1, x: 0, transition: { duration: canvasEnterSec, ease: motionProfile.easeSilk } }}
            exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, x: noSpatial ? 0 : 40, transition: { duration: canvasExitSec, ease: motionProfile.easeSilk } }}
            style={isMobile ? undefined : { width: canvasWidth }}
          >
            {!isMobile && (
              <div
                className={styles.canvasResizeHandle}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize canvas"
                aria-valuemin={320}
                aria-valuemax={720}
                aria-valuenow={canvasWidth}
                tabIndex={0}
                onPointerDown={handleCanvasResizeStart}
                onKeyDown={handleCanvasResizeKey}
              />
            )}
            <div className={styles.canvasInner}>
              <Suspense fallback={null}>
                <CanvasPanel />
              </Suspense>
            </div>
          </motion.aside>
        )}
      </AnimatePresence>

      {/* Live region for streaming status announcements */}
      <div
        className={styles.srOnly}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        id="stream-status"
      />
    </div>
  );
}
