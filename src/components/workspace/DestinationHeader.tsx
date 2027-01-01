import type { ReactNode } from 'react';
import { SegmentedTabs, type SegmentedTabItem } from './SegmentedTabs';
import styles from './DestinationHeader.module.css';

interface DestinationHeaderProps<T extends string> {
  eyebrow: string;
  title: string;
  description: string;
  tabs: ReadonlyArray<SegmentedTabItem<T>>;
  activeTab: T;
  onTabChange: (tab: T) => void;
  tabLayoutId: string;
  actions?: ReactNode;
  contextSlot?: ReactNode;
}

export function DestinationHeader<T extends string>({
  eyebrow,
  title,
  description,
  tabs,
  activeTab,
  onTabChange,
  tabLayoutId,
  actions,
  contextSlot,
}: DestinationHeaderProps<T>): JSX.Element {
  return (
    <header className={styles.header}>
      <div className={styles.topRow}>
        <div className={styles.titleBlock}>
          <span className={styles.eyebrow}>{eyebrow}</span>
          <h1 className={styles.title}>{title}</h1>
          <p className={styles.description}>{description}</p>
        </div>

        {(actions || contextSlot) && (
          <div className={styles.controls}>
            {contextSlot}
            {actions}
          </div>
        )}
      </div>

      <div className={styles.navRow}>
        <SegmentedTabs
          tabs={tabs}
          value={activeTab}
          onChange={onTabChange}
          layoutId={tabLayoutId}
          ariaLabel={`${title} sections`}
        />
      </div>
    </header>
  );
}
