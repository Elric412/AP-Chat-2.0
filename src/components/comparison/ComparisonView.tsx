/**
 * ComparisonView — Multi-model parallel inference display.
 *
 * The header carries the prompt, view switch and completion progress. Three
 * views share the same data: side-by-side answers, a word diff of the first
 * two, and a consensus of what most models agree on.
 */

import { useCallback, useEffect, useMemo } from 'react';
import { X, GitCompareArrows, Merge, LayoutGrid } from 'lucide-react';
import { useAppStore } from '../../store';
import { ComparisonPaneView, CopyButton } from './ComparisonPane';
import { computeDiff, generateConsensus } from '../../engine/diff-engine';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import type { ComparisonViewMode } from '../../store/comparison-slice';
import { ThinkingOrbStatus } from '../orb';
import styles from './ComparisonView.module.css';

const VIEW_MODES: { id: ComparisonViewMode; label: string; icon: typeof LayoutGrid }[] = [
  { id: 'side_by_side', label: 'Side by side', icon: LayoutGrid },
  { id: 'diff', label: 'Diff', icon: GitCompareArrows },
  { id: 'consensus', label: 'Consensus', icon: Merge },
];

export function ComparisonView(): JSX.Element | null {
  const session = useAppStore((s) => s.activeComparison);
  const setViewMode = useAppStore((s) => s.setComparisonViewMode);
  const setConsensusText = useAppStore((s) => s.setConsensusText);
  const clearComparison = useAppStore((s) => s.clearComparison);
  const setComparisonMode = useAppStore((s) => s.setComparisonMode);

  const handleClose = useCallback(() => {
    clearComparison();
    setComparisonMode(false);
  }, [clearComparison, setComparisonMode]);

  const viewMode = session?.viewMode ?? 'side_by_side';
  const paneCount = session?.panes.length ?? 0;
  const completeCount = useMemo(
    () => session?.panes.filter((pane) => pane.status === 'complete' || pane.status === 'aborted').length ?? 0,
    [session?.panes],
  );

  const handleViewChange = useCallback((mode: ComparisonViewMode) => {
    setViewMode(mode);
  }, [setViewMode]);

  // Keep consensus fresh as models finish while that view is open. Running it
  // on completion count — not on every token — keeps it cheap.
  useEffect(() => {
    const current = useAppStore.getState().activeComparison;
    if (!current || current.viewMode !== 'consensus') return;
    const texts = current.panes
      .filter((pane) => pane.status === 'complete' && pane.text.trim().length > 0)
      .map((pane) => pane.text);
    if (texts.length >= 2) setConsensusText(generateConsensus(texts));
  }, [completeCount, viewMode, setConsensusText]);

  const diffSegments = useMemo(() => {
    if (!session || session.viewMode !== 'diff') return [];
    const completed = session.panes.filter((pane) => pane.text.length > 0);
    if (completed.length < 2) return [];
    return computeDiff(completed[0].text, completed[1].text);
  }, [session]);

  if (!session) return null;

  return (
    <div className={styles.comparisonView}>
      <header className={styles.toolbar}>
        <div className={styles.promptBlock}>
          <span className={styles.promptEyebrow}>
            {paneCount} models
            <span className={styles.eyebrowDivider} aria-hidden="true">·</span>
            <span className={styles.progressText} aria-live="polite">
              {completeCount} of {paneCount} finished
            </span>
          </span>
          <p className={styles.promptPreview} title={session.prompt}>{session.prompt}</p>
        </div>

        <div className={styles.toolbarControls}>
          <div className={styles.segmented} role="group" aria-label="Comparison view">
            {VIEW_MODES.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                className={styles.viewTab}
                data-active={viewMode === id}
                onClick={() => handleViewChange(id)}
                type="button"
                aria-pressed={viewMode === id}
                disabled={id === 'diff' && paneCount < 2}
              >
                <Icon size={13} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          <button
            className={styles.closeBtn}
            onClick={handleClose}
            type="button"
            aria-label="Close comparison"
            title="Close comparison"
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {viewMode === 'side_by_side' && (
        <div className={styles.paneGrid} data-count={paneCount}>
          {session.panes.map((pane) => (
            <ComparisonPaneView key={pane.id} pane={pane} />
          ))}
        </div>
      )}

      {viewMode === 'diff' && (
        <div className={styles.scrollArea}>
          <div className={styles.diffCard}>
            <div className={styles.cardHeader}>
              <div>
                <h3 className={styles.cardTitle}>Word-level differences</h3>
                <p className={styles.cardSubtitle}>
                  Comparing the first two finished answers. Additions are green, removals are struck through.
                </p>
              </div>
              {diffSegments.length > 0 && (
                <CopyButton
                  text={diffSegments.map((segment) => segment.text).join('')}
                  label="Copy merged text"
                  showLabel
                />
              )}
            </div>

            <DiffHeader panes={session.panes} />

            {diffSegments.length === 0 ? (
              <div className={styles.emptyState}>
                <ThinkingOrbStatus phase={completeCount > 0 ? 'composing' : 'breathing'} size={22} />
                <p className={styles.emptyTitle}>
                  {completeCount < 2 ? 'Waiting for two answers' : 'No text to compare yet'}
                </p>
                <p className={styles.emptyText}>
                  {completeCount < 2
                    ? `${completeCount} of ${paneCount} models finished. The diff appears once two answers have text.`
                    : 'Both answers are empty, so there is nothing to diff.'}
                </p>
              </div>
            ) : (
              <div className={styles.diffContent}>
                {diffSegments.map((segment, index) => (
                  <span key={index} className={styles.diffSegment} data-type={segment.type}>
                    {segment.text}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {viewMode === 'consensus' && (
        <div className={styles.scrollArea}>
          <div className={styles.consensusCard}>
            <div className={styles.cardHeader}>
              <div>
                <h3 className={styles.cardTitle}>
                  <Merge size={16} className={styles.cardTitleIcon} aria-hidden="true" />
                  Consensus answer
                </h3>
                <p className={styles.cardSubtitle}>
                  Sentences that at least half of the finished answers agree on, in the order of the longest answer.
                </p>
              </div>
              {session.consensusText && (
                <CopyButton text={session.consensusText} label="Copy consensus" showLabel />
              )}
            </div>

            {session.consensusText ? (
              <div className={styles.consensusBody}>{session.consensusText}</div>
            ) : (
              <div className={styles.emptyState}>
                <ThinkingOrbStatus phase="composing" size={22} />
                <p className={styles.emptyTitle}>Building consensus</p>
                <p className={styles.emptyText}>
                  Consensus needs at least two finished answers. {completeCount} of {paneCount} done.
                </p>
              </div>
            )}

            <footer className={styles.consensusSourceRow}>
              <span className={styles.consensusSourceLabel}>Based on</span>
              {session.panes.map((pane) => {
                const model = MODEL_REGISTRY.find((m) => m.id === pane.modelId);
                const color = model
                  ? `var(${PROVIDER_META[model.providerId].colorVar})`
                  : 'var(--color-text-3)';
                return (
                  <span key={pane.id} className={styles.consensusSource} data-done={pane.status === 'complete'}>
                    <span className={styles.sourceDot} style={{ background: color }} aria-hidden="true" />
                    {model?.displayName ?? pane.modelId}
                  </span>
                );
              })}
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}

/** Shows which two models the diff is between. */
function DiffHeader({ panes }: { panes: { modelId: string; text: string }[] }): JSX.Element | null {
  const compared = panes.filter((pane) => pane.text.length > 0).slice(0, 2);
  if (compared.length < 2) return null;

  return (
    <div className={styles.diffHeader}>
      {compared.map((pane, index) => {
        const model = MODEL_REGISTRY.find((m) => m.id === pane.modelId);
        const color = model
          ? `var(${PROVIDER_META[model.providerId].colorVar})`
          : 'var(--color-text-3)';
        return (
          <div key={index} className={styles.diffLabel}>
            <span className={styles.diffDot} style={{ background: color }} aria-hidden="true" />
            <span className={styles.diffLabelRole}>{index === 0 ? 'Removed from' : 'Added in'}</span>
            {model?.displayName ?? pane.modelId}
          </div>
        );
      })}
    </div>
  );
}
