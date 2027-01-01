import { useEffect, useRef, useState } from 'react';
import { ChevronDown, CornerDownLeft, GitCommitHorizontal, X } from 'lucide-react';
import {
  cancelSteering,
  enqueueSteering,
  steeringSnapshot,
  steerQueueFor,
  subscribeSteering,
} from '../../session/steering-store';
import type { QueueItem, QueueKind } from '../../session/steering';
import styles from './SteeringBar.module.css';

interface SteeringBarProps {
  conversationId: string | null;
  isStreaming: boolean;
}

const DELIVERY_HINT: Record<QueueKind, string> = {
  steer: 'Sent at the next safe turn boundary',
  'follow-up': 'Queued after the current objective settles',
  aside: 'Read-only status question without changing the objective',
};

export function SteeringBar({ conversationId, isStreaming }: SteeringBarProps): JSX.Element | null {
  const [items, setItems] = useState<readonly QueueItem[]>([]);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<QueueKind>('steer');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!conversationId) {
      setItems([]);
      setExpanded(false);
      return;
    }
    let active = true;
    const sync = () => {
      if (active) setItems(steeringSnapshot(conversationId));
    };
    const unsubscribe = subscribeSteering(conversationId, sync);
    void steerQueueFor(conversationId).then(sync).catch(() => setItems([]));
    return () => {
      active = false;
      unsubscribe();
    };
  }, [conversationId]);

  useEffect(() => {
    if (expanded) {
      inputRef.current?.focus();
    }
  }, [expanded]);

  // Collapse back to the compact trigger when streaming ends and the draft is empty.
  useEffect(() => {
    if (!isStreaming && text.trim().length === 0) {
      setExpanded(false);
    }
  }, [isStreaming, text]);

  if (!conversationId) return null;
  const pending = items.filter((item) => item.status === 'queued' || item.status === 'deferred');
  if (!isStreaming && pending.length === 0) return null;

  const showControls = expanded || text.trim().length > 0;

  const submit = async (): Promise<void> => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      await enqueueSteering(conversationId, { kind, text: value });
      setText('');
      setExpanded(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={styles.bar}
      data-streaming={isStreaming || undefined}
      data-expanded={showControls || undefined}
    >
      {pending.length > 0 && (
        <ul className={styles.chips} aria-label="Queued steering">
          {pending.map((item) => (
            <li key={item.id} className={styles.chip} data-kind={item.kind}>
              <span className={styles.chipKind}>{item.kind === 'steer' ? 'steer' : 'later'}</span>
              <span className={styles.chipText}>{item.text}</span>
              <button
                type="button"
                className={styles.chipCancel}
                onClick={() => void cancelSteering(conversationId, item.id)}
                aria-label={`Cancel queued message: ${item.text}`}
              >
                <X size={10} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {isStreaming && !showControls && (
        <button
          type="button"
          className={styles.compactTrigger}
          onClick={() => setExpanded(true)}
          aria-expanded={false}
        >
          <GitCommitHorizontal size={13} aria-hidden="true" className={styles.triggerIcon} />
          <span className={styles.triggerLabel}>Guide current run</span>
          <span className={styles.triggerMeta}>Steer or queue</span>
          <ChevronDown size={12} aria-hidden="true" className={styles.triggerChevron} />
        </button>
      )}

      {showControls && (
        <div className={styles.controlsWrap}>
          <div className={styles.controlsMeta}>
            <div className={styles.kinds} role="group" aria-label="Delivery">
              <button
                type="button"
                className={styles.kind}
                data-active={kind === 'steer' || undefined}
                onClick={() => setKind('steer')}
                title="Change direction at the next safe turn boundary"
              >
                Steer
              </button>
              <button
                type="button"
                className={styles.kind}
                data-active={kind === 'follow-up' || undefined}
                onClick={() => setKind('follow-up')}
                title="Run after the current objective settles"
              >
                Later
              </button>
            </div>
            <span className={styles.hint}>{DELIVERY_HINT[kind]}</span>
            <button
              type="button"
              className={styles.collapseBtn}
              onClick={() => setExpanded(false)}
              aria-label="Collapse run guidance"
              title="Collapse"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          <div className={styles.row}>
            <input
              ref={inputRef}
              className={styles.input}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  void submit();
                } else if (event.key === 'Escape' && text.trim().length === 0) {
                  setExpanded(false);
                }
              }}
              placeholder={kind === 'steer' ? 'Guide the next turn…' : 'Queue a follow-up…'}
              aria-label="Steering message"
            />
            <button
              type="button"
              className={styles.send}
              onClick={() => void submit()}
              disabled={busy || text.trim().length === 0}
              aria-label="Queue steering message"
            >
              <CornerDownLeft size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
