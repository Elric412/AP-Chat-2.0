import type { ComponentType } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import styles from './SegmentedTabs.module.css';

export interface SegmentedTabItem<T extends string = string> {
  id: T;
  label: string;
  icon?: ComponentType<{ size?: string | number; className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  count?: number;
}

interface SegmentedTabsProps<T extends string> {
  tabs: ReadonlyArray<SegmentedTabItem<T>>;
  value: T;
  onChange: (next: T) => void;
  layoutId: string;
  ariaLabel: string;
  size?: 'default' | 'compact';
  className?: string;
}

export function SegmentedTabs<T extends string>({
  tabs,
  value,
  onChange,
  layoutId,
  ariaLabel,
  size = 'default',
  className,
}: SegmentedTabsProps<T>): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';

  return (
    <div
      className={`${styles.track} ${className ?? ''}`}
      data-size={size}
      role="tablist"
      aria-label={ariaLabel}
    >
      {tabs.map((tab) => {
        const active = tab.id === value;
        const Icon = tab.icon;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={styles.tab}
            data-active={active}
            onClick={() => {
              if (!active) {
                soundManager.play('ui.select');
                onChange(tab.id);
              }
            }}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                className={styles.indicator}
                aria-hidden="true"
                transition={isInstant ? { duration: 0.001 } : profile.spring}
              />
            )}
            <span className={styles.tabInner}>
              {Icon && <Icon size={size === 'compact' ? 13 : 14} aria-hidden={true} />}
              <span className={styles.tabLabel}>{tab.label}</span>
              {typeof tab.count === 'number' && (
                <span className={styles.count}>{tab.count}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
