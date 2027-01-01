/**
 * DynamicIsland — Morphing status pill (Transition Craft R15).
 * Width, height, and border-radius share one closed-form JS Spring
 * so retargets mid-transition carry current velocity, while stacked
 * state labels cross-fade with subtle blur after the container begins moving.
 */

import { useEffect, useRef } from 'react';
import { useAppStore } from '../../store';
import { Spring } from '../../lib/motion';
import styles from './Header.module.css';

const ISLAND_STATES = [
  { key: 'saving', label: 'Syncing…' },
  { key: 'saved', label: 'Saved' },
  { key: 'error', label: 'Sync error' },
] as const;

const ISLAND_SPRING = { response: 0.44, damping: 0.84, precision: 0.05 };

export function DynamicIsland(): JSX.Element {
  const autoSaveStatus = useAppStore((s) => s.autoSaveStatus);
  const isExpanded = autoSaveStatus !== 'idle';

  const rootRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const springsRef = useRef<{ w: Spring; h: Spring; r: Spring } | null>(null);

  if (!springsRef.current) {
    const paint = () => {
      const el = rootRef.current;
      const springs = springsRef.current;
      if (!el || !springs) return;
      const width = Math.max(0, springs.w.value);
      const height = Math.max(0, springs.h.value);
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
      el.style.borderRadius = `${Math.max(0, springs.r.value)}px`;
    };
    springsRef.current = {
      w: new Spring(0, { ...ISLAND_SPRING, onUpdate: paint }),
      h: new Spring(28, { ...ISLAND_SPRING, onUpdate: paint }),
      r: new Spring(14, { ...ISLAND_SPRING, onUpdate: paint }),
    };
  }

  useEffect(() => {
    const springs = springsRef.current;
    return () => {
      springs?.w.dispose();
      springs?.h.dispose();
      springs?.r.dispose();
    };
  }, []);

  useEffect(() => {
    const springs = springsRef.current;
    if (!springs) return;
    if (!isExpanded) {
      springs.w.to(0);
      springs.h.to(28);
      springs.r.to(14);
      return;
    }
    const measuredW = measureRef.current?.offsetWidth ?? 0;
    const measuredH = measureRef.current?.offsetHeight ?? 28;
    const targetW = measuredW > 0 ? measuredW : 76;
    const targetH = measuredH > 0 ? measuredH : 28;
    springs.w.to(targetW);
    springs.h.to(targetH);
    springs.r.to(Math.min(targetH / 2, 16));
  }, [isExpanded, autoSaveStatus]);

  const activeEntry = ISLAND_STATES.find((s) => s.key === autoSaveStatus);

  return (
    <div
      ref={rootRef}
      className={styles.dynamicIsland}
      data-expanded={isExpanded}
      aria-hidden={!isExpanded}
    >
      {/* Off-flow sizer measures natural width of dot + active status label */}
      <div ref={measureRef} className={styles.islandMeasure} aria-hidden="true">
        <span className={styles.islandDot} />
        {activeEntry && <span className={styles.islandLabel}>{activeEntry.label}</span>}
      </div>

      <div className={styles.islandInner}>
        <span
          className={`${styles.islandDot}${autoSaveStatus === 'saving' ? ' t-loop' : ''}`}
          data-status={autoSaveStatus}
        />
        <span className={styles.islandLabelStack} aria-live="polite">
          {ISLAND_STATES.map(({ key, label }) => (
            <span
              key={key}
              className={styles.islandLabelLayer}
              data-active={autoSaveStatus === key}
            >
              {label}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}

