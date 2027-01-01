/**
 * ParameterDrawer
 * 
 * Slide-out drawer for adjusting inference parameters.
 * Respects model capabilities — disables unsupported params.
 */

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useAppStore } from '../../store';
import { useMediaQuery } from '../../hooks/use-media-query';
import {
  SPRINGS,
  Spring,
  backdropTransition,
  createVelocityTracker,
  project,
  rubber,
} from '../../lib/motion';
import { ParametersPanelContent } from './ParametersPanelContent';
import styles from './ParameterDrawer.module.css';

export function ParameterDrawer(): JSX.Element {
  const open = useAppStore((s) => s.paramDrawerOpen);
  const setOpen = useAppStore((s) => s.setParamDrawerOpen);
  const isMobile = useMediaQuery('(max-width: 768px)');
  const drawerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  // Mobile bottom-sheet R12 swipe-to-dismiss with catch, rubber-band, projection & velocity
  useEffect(() => {
    const drawerEl = drawerRef.current;
    if (!open || !isMobile || !drawerEl) {
      if (drawerEl) drawerEl.style.transform = '';
      return;
    }
    const headerEl = handleRef.current;
    if (!headerEl) return;

    const ySpring = new Spring(0, {
      ...SPRINGS.smooth,
      precision: 0.05,
      onUpdate: (v) => {
        drawerEl.style.transform = `translate3d(0, ${v}px, 0)`;
      },
    });
    const vt = createVelocityTracker();
    let dragging = false;
    let pointerId = -1;
    let startY = 0;
    let grabY = 0;

    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      if ((e.target as HTMLElement)?.closest('button')) return;
      dragging = true;
      pointerId = e.pointerId;
      headerEl.setPointerCapture?.(e.pointerId);
      ySpring.stop();
      startY = e.clientY;
      grabY = ySpring.value;
      vt.reset();
      vt.add(e.clientX, e.clientY);
    };

    const onMove = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      vt.add(e.clientX, e.clientY);
      const raw = grabY + (e.clientY - startY);
      ySpring.set(raw < 0 ? rubber(raw, window.innerHeight || 800) : raw);
    };

    const onRelease = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      try {
        if (headerEl.hasPointerCapture?.(e.pointerId)) headerEl.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const vy = vt.get().y;
      const flick = Math.abs(vy) > 500;
      const h = drawerEl.offsetHeight || 400;
      const lands = ySpring.value + project(vy);
      if (lands > h * 0.45) {
        drawerEl.style.transform = '';
        setOpen(false);
      } else {
        ySpring.to(0, { velocity: vy, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
      }
    };

    headerEl.addEventListener('pointerdown', onDown);
    headerEl.addEventListener('pointermove', onMove);
    headerEl.addEventListener('pointerup', onRelease);
    headerEl.addEventListener('pointercancel', onRelease);
    return () => {
      ySpring.dispose();
      headerEl.removeEventListener('pointerdown', onDown);
      headerEl.removeEventListener('pointermove', onMove);
      headerEl.removeEventListener('pointerup', onRelease);
      headerEl.removeEventListener('pointercancel', onRelease);
      drawerEl.style.transform = '';
    };
  }, [open, isMobile, setOpen]);

  const inertProps: Record<string, string> = !open ? { inert: '' } : {};

  return (
    <>
      <AnimatePresence>
        {open && (
          <motion.div
            className={styles.backdrop}
            onClick={() => setOpen(false)}
            aria-hidden="true"
            initial={backdropTransition.initial}
            animate={backdropTransition.animate}
            exit={backdropTransition.exit}
          />
        )}
      </AnimatePresence>
      <div
        ref={drawerRef}
        className={styles.drawer}
        data-glass-surface
        data-open={open}
        aria-label="Parameters"
        aria-hidden={!open}
        {...inertProps}
      >
        <div ref={handleRef} className={styles.drawerHeader}>
          <div className={styles.mobileDragHandle} aria-hidden="true" />
          <div className={styles.drawerHeaderRow}>
            <span className={styles.drawerTitle}>Parameters</span>
            <button
              className={`${styles.closeButton} t-tap`}
              onClick={() => setOpen(false)}
              type="button"
              aria-label="Close parameters"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <ParametersPanelContent className={styles.drawerBody} />
      </div>
    </>
  );
}
