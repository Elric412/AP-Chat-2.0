import { lazy, Suspense, useState } from 'react';
import { Flame } from 'lucide-react';
import { trendingNewsLoader } from '../../lib/route-preload';
import styles from './TrendingNews.module.css';

const TrendingNews = lazy(trendingNewsLoader.load);

export function TrendingNewsTrigger(): JSX.Element {
  const [activated, setActivated] = useState(false);

  if (activated) {
    return (
      <Suspense fallback={null}>
        <TrendingNews defaultOpen />
      </Suspense>
    );
  }

  return (
    <div className={styles.container}>
      <button
        type="button"
        className={styles.triggerBtn}
        data-active="false"
        onPointerEnter={trendingNewsLoader.preload}
        onFocus={trendingNewsLoader.preload}
        onClick={() => setActivated(true)}
        aria-expanded={false}
        aria-haspopup="dialog"
        aria-label="Open Live Tech Wire"
        title="Open Live Tech Wire"
      >
        <span className={styles.triggerIcon} aria-hidden="true">
          <Flame size={13} />
        </span>
        <span className={styles.triggerLabelFull}>Live Tech Wire</span>
        <span className={styles.triggerLabelCompact} aria-hidden="true">Wire</span>
      </button>
    </div>
  );
}
