import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { Check, ChevronDown, ChevronRight, Copy, FileDiff } from 'lucide-react';

import {
  diffRowsFromUnified,
  parseUnifiedDiff,
  type DiffRow,
} from '../../engine/unified-diff';
import styles from './UnifiedDiffViewer.module.css';

interface UnifiedDiffViewerProps {
  path: string;
  diff: string;
  additions?: number;
  deletions?: number;
  /** Applied only when the tool result says the write succeeded. */
  status?: 'applied' | 'failed' | 'proposed';
  defaultExpanded?: boolean;
}

const INITIAL_ROW_LIMIT = 400;

/**
 * Renders a unified diff that came from an actual before/after comparison.
 * Dates, durations and counts are read from the diff text, not from a prop the
 * producer could have guessed wrong.
 */
export function UnifiedDiffViewer({
  path,
  diff,
  additions,
  deletions,
  status = 'applied',
  defaultExpanded = true,
}: UnifiedDiffViewerProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showAll, setShowAll] = useState(false);
  const [copied, setCopied] = useState(false);

  const parsed = useMemo(() => parseUnifiedDiff(diff, path), [diff, path]);
  const rows = useMemo(() => diffRowsFromUnified(diff), [diff]);
  const shown: DiffRow[] = showAll ? rows : rows.slice(0, INITIAL_ROW_LIMIT);
  const addCount = additions ?? parsed.additions;
  const delCount = deletions ?? parsed.deletions;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(diff);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard blocked; the diff stays visible and selectable */
    }
  };

  return (
    <div className={styles.root} data-status={status}>
      <div className={styles.header}>
        <button
          type="button"
          className={styles.toggle}
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <FileDiff size={13} aria-hidden="true" />
          <span className={styles.path}>{parsed.path || path}</span>
          <span className={styles.stats}>
            <span className={styles.additions}>+{addCount}</span>
            <span className={styles.deletions}>−{delCount}</span>
          </span>
          <span className={styles.status} data-status={status}>
            {status === 'applied' ? 'applied' : status === 'failed' ? 'not applied' : 'proposed'}
          </span>
        </button>
        <button
          type="button"
          className={styles.copy}
          onClick={() => void copy()}
          title="Copy unified diff"
          aria-label={`Copy diff for ${parsed.path || path}`}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>

      {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            transition={{ duration: 0.16, ease: [0.25, 1, 0.5, 1] }}
            className={styles.bodyWrap}
          >
            <div className={styles.body} role="table" aria-label={`Diff for ${parsed.path || path}`}>
              {shown.map((row, index) => (
                <div
                  key={`${index}-${row.oldLine ?? 'n'}-${row.newLine ?? 'n'}`}
                  className={styles.row}
                  data-type={row.prefix === '+' ? 'added' : row.prefix === '-' ? 'removed' : 'context'}
                  role="row"
                >
                  <span className={styles.oldLine} aria-hidden="true">{row.oldLine ?? ''}</span>
                  <span className={styles.newLine} aria-hidden="true">{row.newLine ?? ''}</span>
                  <span className={styles.prefix} aria-hidden="true">{row.prefix}</span>
                  <span className={styles.code}>{row.text || ' '}</span>
                </div>
              ))}
              {rows.length === 0 && (
                <div className={styles.empty}>No line changes.</div>
              )}
            </div>
            {rows.length > INITIAL_ROW_LIMIT && !showAll && (
              <button type="button" className={styles.more} onClick={() => setShowAll(true)}>
                Show all {rows.length.toLocaleString()} lines
              </button>
            )}
          </motion.div>
      )}
    </div>
  );
}
