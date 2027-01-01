/**
 * ComparisonPane — One model's output in the parallel view.
 *
 * The header stays put while the answer scrolls: identity, status and copy are
 * the things a reader needs while comparing, so they never leave the viewport.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ComparisonPane as PaneData } from '../../store/comparison-slice';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import { formatTokenCount, formatCost } from '../../lib/format';
import { useAppStore } from '../../store';
import { ThinkingOrbStatus } from '../orb';
import styles from './ComparisonPane.module.css';

const STATUS_LABEL: Record<PaneData['status'], string> = {
  idle: 'Queued',
  streaming: 'Streaming',
  complete: 'Done',
  error: 'Failed',
  aborted: 'Stopped',
};

export function CopyButton({
  text,
  label = 'Copy',
  className,
  showLabel = false,
}: {
  text: string;
  label?: string;
  className?: string;
  showLabel?: boolean;
}): JSX.Element {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      useAppStore.getState().addToast({
        type: 'error',
        title: 'Could not copy to clipboard',
        duration: 2500,
        dismissible: true,
      });
    }
  }, [text]);

  return (
    <button
      type="button"
      className={[styles.copyBtn, className].filter(Boolean).join(' ')}
      onClick={() => void handleCopy()}
      data-copied={copied}
      data-show-label={showLabel}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
    >
      {copied ? <Check size={13} strokeWidth={2.5} /> : <Copy size={13} />}
      <span className={styles.copyLabel}>{copied ? 'Copied' : label}</span>
    </button>
  );
}

interface ComparisonPaneProps {
  pane: PaneData;
}

export function ComparisonPaneView({ pane }: ComparisonPaneProps): JSX.Element {
  const model = MODEL_REGISTRY.find((m) => m.id === pane.modelId);
  const provider = model ? PROVIDER_META[model.providerId] : null;
  const providerColor = provider ? `var(${provider.colorVar})` : 'var(--color-text-3)';

  const isStreaming = pane.status === 'streaming';
  const hasOutput = pane.text.length > 0;

  return (
    <article className={styles.pane} data-status={pane.status} aria-label={`${model?.displayName ?? pane.modelId} response`}>
      <header className={styles.paneHeader}>
        <span className={styles.providerDot} style={{ background: providerColor }} aria-hidden="true" />

        <div className={styles.identity}>
          <span className={styles.modelName}>{model?.displayName ?? pane.modelId}</span>
          <span className={styles.providerName}>{provider?.displayName ?? 'Unknown provider'}</span>
        </div>

        <span className={styles.statusBadge} data-status={pane.status}>
          <span className={styles.statusDot} aria-hidden="true" />
          {STATUS_LABEL[pane.status] ?? pane.status}
        </span>

        {hasOutput && <CopyButton text={pane.text} label="Copy" />}
      </header>

      <div className={styles.paneBody}>
        {pane.error ? (
          <div className={styles.errorBox} role="alert">
            <span className={styles.errorTitle}>This model failed</span>
            <span className={styles.errorText}>{pane.error}</span>
          </div>
        ) : hasOutput ? (
          <>
            {pane.text}
            {isStreaming && <span className={styles.cursor} aria-hidden="true" />}
          </>
        ) : (
          <div className={styles.emptyBody}>
            {isStreaming || pane.status === 'idle' ? (
              <>
                <ThinkingOrbStatus
                  phase={isStreaming ? 'composing' : 'breathing'}
                  size={20}
                  className={styles.emptyStatus}
                />
                <span className={styles.emptyText}>
                  {isStreaming ? 'Waiting for the first tokens…' : 'Queued — starts with the others.'}
                </span>
              </>
            ) : (
              <span className={styles.emptyText}>No output.</span>
            )}
          </div>
        )}
      </div>

      {(pane.status === 'complete' || pane.status === 'aborted') && (
        <footer className={styles.paneFooter}>
          <span className={styles.metrics}>
            {pane.outputTokens > 0 && (
              <span className={styles.metric}>
                <span className={styles.metricLabel}>Tokens</span>
                <span className={styles.metricValue}>{formatTokenCount(pane.outputTokens)}</span>
              </span>
            )}
            {pane.costTotal > 0 && (
              <span className={styles.metric} data-type="cost">
                <span className={styles.metricLabel}>Cost</span>
                <span className={styles.metricValue}>{formatCost(pane.costTotal)}</span>
              </span>
            )}
            {pane.latencyMs !== null && (
              <span className={styles.metric} data-type="latency">
                <span className={styles.metricLabel}>Time</span>
                <span className={styles.metricValue}>{(pane.latencyMs / 1000).toFixed(1)}s</span>
              </span>
            )}
          </span>
        </footer>
      )}
    </article>
  );
}
