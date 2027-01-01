import React, { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Bug, Check, Copy, Trash2, X } from 'lucide-react';
import {
  clearErrorLog,
  dismissErrorEntry,
  exportErrorLog,
  getErrorLogSnapshot,
  subscribeErrorLog,
  type ErrorLogEntry,
  type ErrorSeverity,
} from '../../lib/error-log';
import {
  copyTextToClipboard,
  formatErrorLogEntryReport,
} from '../../diagnostics/format-report';
import settingsStyles from '../SettingsPage.module.css';
import styles from './ErrorLogTab.module.css';

const SEVERITY_LABEL: Record<ErrorSeverity, string> = {
  warning: 'Warning',
  error: 'Error',
  fatal: 'Fatal',
};

function relativeTime(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function when(at: number): string {
  try {
    return new Date(at).toLocaleString();
  } catch {
    return new Date(at).toISOString();
  }
}

export interface ErrorLogSectionProps {
  compactEmpty?: boolean;
}

/**
 * Browser error log section integrated inside Diagnostics.
 * Reads the persisted local error-log store directly with credentials redacted.
 */
export function ErrorLogSection({ compactEmpty = false }: ErrorLogSectionProps): JSX.Element {
  const snapshot = useSyncExternalStore(
    subscribeErrorLog,
    getErrorLogSnapshot,
    getErrorLogSnapshot,
  );
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const markCopied = useCallback((id: string) => {
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
  }, []);

  const handleCopyAll = useCallback(async () => {
    const ok = await copyTextToClipboard(exportErrorLog());
    if (ok) {
      markCopied('all');
      setConfirmClear(false);
    }
  }, [markCopied]);

  const handleCopyEntry = useCallback(
    async (text: string, id: string) => {
      const ok = await copyTextToClipboard(text);
      if (ok) markCopied(id);
    },
    [markCopied],
  );

  const handleClear = useCallback(() => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    clearErrorLog();
    setConfirmClear(false);
    setExpanded(null);
  }, [confirmClear]);

  const summary = useMemo(() => {
    if (snapshot.unique === 0) return 'No failures recorded in this browser.';
    const plural = snapshot.unique === 1 ? 'failure' : 'failures';
    const occurrences = snapshot.total === 1 ? 'occurrence' : 'occurrences';
    return `${snapshot.unique} distinct ${plural} · ${snapshot.total} ${occurrences} · latest ${relativeTime(snapshot.latest?.lastSeenAt ?? Date.now())}`;
  }, [snapshot]);

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.summary}>
          <Bug size={15} aria-hidden="true" />
          <span>{summary}</span>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={settingsStyles.actionBtn}
            onClick={() => void handleCopyAll()}
            disabled={snapshot.unique === 0}
          >
            {copiedId === 'all' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copiedId === 'all' ? 'Copied' : 'Copy report'}
          </button>
          <button
            type="button"
            className={settingsStyles.dangerBtn}
            onClick={handleClear}
            disabled={snapshot.unique === 0}
            onBlur={() => setConfirmClear(false)}
          >
            <Trash2 size={14} aria-hidden="true" />
            {confirmClear ? 'Click again to clear' : 'Clear log'}
          </button>
        </div>
      </div>

      {(!compactEmpty || snapshot.unique > 0) && (
        <p className={styles.note}>
          Recorded locally in this browser — nothing is uploaded. Provider keys and
          bearer tokens are redacted before storage, duplicate failures are grouped,
          and entries expire after 7 days.
        </p>
      )}

      {snapshot.unique === 0 ? (
        compactEmpty ? (
          <div className={styles.emptyCompact}>
            <Bug size={15} aria-hidden="true" />
            <span>No browser failures recorded (render crashes, unhandled rejections and failed API calls appear here).</span>
          </div>
        ) : (
          <div className={styles.empty}>
            <Bug size={20} aria-hidden="true" />
            <div>
              <div className={styles.emptyTitle}>Nothing has failed</div>
              <div className={styles.emptyBody}>
                Render errors, unhandled rejections and failed API calls land here.
              </div>
            </div>
          </div>
        )
      ) : (
        <ul className={settingsStyles.memoryCardList}>
          {snapshot.entries.map((entry) => (
            <ErrorEntry
              key={entry.id}
              entry={entry}
              expanded={expanded === entry.id}
              copiedId={copiedId}
              onToggle={() => setExpanded((current) => (current === entry.id ? null : entry.id))}
              onCopy={(text, id) => void handleCopyEntry(text, id)}
              onDismiss={() => dismissErrorEntry(entry.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export const ErrorLogTab = ErrorLogSection;

function ErrorEntry({
  entry,
  expanded,
  copiedId,
  onToggle,
  onCopy,
  onDismiss,
}: {
  entry: ErrorLogEntry;
  expanded: boolean;
  copiedId: string | null;
  onToggle: () => void;
  onCopy: (text: string, id: string) => void;
  onDismiss: () => void;
}) {
  const entryCopyKey = `entry:${entry.id}`;
  const stackCopyKey = `stack:${entry.id}`;
  const contextCopyKey = `ctx:${entry.id}`;
  const contextJson = entry.context ? JSON.stringify(entry.context, null, 2) : null;

  return (
    <li className={settingsStyles.memoryCard}>
      <div className={styles.entryHead}>
        <span className={styles.severity} data-severity={entry.severity}>
          {SEVERITY_LABEL[entry.severity]}
        </span>
        <button type="button" className={styles.entryMessage} onClick={onToggle} aria-expanded={expanded}>
          {entry.message}
        </button>
        <span className={styles.count} title={`Seen ${entry.count} times`}>
          ×{entry.count}
        </span>
        <button
          type="button"
          className={styles.entryCopyBtn}
          onClick={() => onCopy(formatErrorLogEntryReport(entry), entryCopyKey)}
          aria-label={`Copy error: ${entry.message}`}
        >
          {copiedId === entryCopyKey ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {copiedId === entryCopyKey ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          className={styles.dismiss}
          onClick={onDismiss}
          aria-label={`Dismiss: ${entry.message}`}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className={styles.meta}>
        <span>{entry.source}</span>
        <span aria-hidden="true">·</span>
        <span>{entry.name}</span>
        <span aria-hidden="true">·</span>
        <span title={when(entry.lastSeenAt)}>{relativeTime(entry.lastSeenAt)}</span>
        {entry.count > 1 && (
          <>
            <span aria-hidden="true">·</span>
            <span title={when(entry.firstSeenAt)}>first seen {relativeTime(entry.firstSeenAt)}</span>
          </>
        )}
      </div>

      {expanded && (
        <div className={styles.details}>
          {entry.stack && (
            <div className={styles.detailBlock}>
              <div className={styles.detailHeader}>
                <span>Stack trace</span>
                <button
                  type="button"
                  className={styles.entryCopyBtn}
                  onClick={() => onCopy(entry.stack!, stackCopyKey)}
                >
                  {copiedId === stackCopyKey ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                  {copiedId === stackCopyKey ? 'Copied' : 'Copy stack'}
                </button>
              </div>
              <pre className={styles.pre} aria-label="Stack trace">
                {entry.stack}
              </pre>
            </div>
          )}
          {contextJson && (
            <div className={styles.detailBlock}>
              <div className={styles.detailHeader}>
                <span>Context</span>
                <button
                  type="button"
                  className={styles.entryCopyBtn}
                  onClick={() => onCopy(contextJson, contextCopyKey)}
                >
                  {copiedId === contextCopyKey ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                  {copiedId === contextCopyKey ? 'Copied' : 'Copy context'}
                </button>
              </div>
              <pre className={styles.pre} aria-label="Context">
                {contextJson}
              </pre>
            </div>
          )}
          {!entry.stack && !contextJson && (
            <div className={styles.emptyBody}>No stack or context was captured.</div>
          )}
        </div>
      )}
    </li>
  );
}
