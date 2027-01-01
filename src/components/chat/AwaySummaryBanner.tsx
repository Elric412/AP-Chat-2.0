import { useAwaySummary } from '../../hooks/use-away-summary';
import styles from './AwaySummaryBanner.module.css';

export function AwaySummaryBanner(): JSX.Element | null {
  const { summary, dismiss } = useAwaySummary();
  if (!summary) return null;
  return (
    <div className={styles.root} role="status">
      <span className={styles.text}>{summary}</span>
      <button type="button" className={styles.close} onClick={dismiss} aria-label="Dismiss">
        ×
      </button>
    </div>
  );
}