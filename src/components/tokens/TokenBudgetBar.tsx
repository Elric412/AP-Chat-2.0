/**
 * TokenBudgetBar
 * 
 * Visual indicator of token usage relative to model context window.
 */

import { useMemo } from 'react';
import { formatTokenCount } from '../../lib/format';
import styles from './TokenBudgetBar.module.css';

interface TokenBudgetBarProps {
  used: number;
  max: number;
}

export function TokenBudgetBar({ used, max }: TokenBudgetBarProps): JSX.Element {
  const pct = useMemo(() => (max > 0 ? Math.min((used / max) * 100, 100) : 0), [used, max]);
  const isWarning = pct > 75;
  const isDanger = pct > 90;

  return (
    <div
      className={styles.bar}
      aria-label={`Token usage: ${used} of ${max} (${pct.toFixed(1)}%)`}
      title={`Context window: ${used.toLocaleString()} of ${max.toLocaleString()} tokens used (${pct.toFixed(1)}%)`}
    >
      <div className={styles.barTrack}>
        <div
          className={styles.barFill}
          style={{ width: `${pct}%` }}
          data-warning={isWarning && !isDanger ? true : undefined}
          data-danger={isDanger ? true : undefined}
        />
      </div>
      <span className={styles.barLabel}>
        {formatTokenCount(used)} / {formatTokenCount(max)}
      </span>
    </div>
  );
}
