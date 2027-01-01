import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { AlertCircle, ArrowUpRight, Check, ChevronDown, Palette, Pin, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import {
  getDesignRouteState,
  getProjectDesignSelection,
  getTaskDesignExclusions,
  rememberDesignRouteState,
  rememberDesignSelection,
  setTaskDesignExclusions,
  type StoredDesignRouteState,
  type StoredDesignSelection,
} from '../../design-systems/session-repo';
import { loadDesignSystemSettings, saveDesignSystemSettings } from '../../design-systems/settings-repo';
import type { MessageNode } from '../../types/messages';
import styles from './RoutingStatus.module.css';

const INTENT_LABEL: Record<string, string> = {
  explicit_exact: 'Exact',
  explicit_inspired: 'Inspired',
  explicit_reference: 'Reference',
  project_continuation: 'Continuing',
  generic_design_task: 'Default',
  anti_target: 'Avoided',
  none: 'None',
};

const REASON_LABEL: Record<string, string> = {
  explicit_brand_exact: 'Explicit match',
  explicit_brand_inspired: 'Inspired match',
  explicit_multi: 'Combined system',
  partial_axis: 'Specific axis',
  fuzzy_alias_match: 'Typo recovered',
  surface_match: 'Surface-scoped',
  project_continuation: 'Project continuation',
  user_selected: 'Selected by you',
  user_pinned: 'Pinned default',
  project_default: 'Project default',
  learned_outcome: 'Learned default',
  anti_target: 'Avoided by prompt',
  reference_only: 'Reference mention',
  incidental_brand_mention: 'Incidental mention',
  disabled_by_user: 'Disabled',
  excluded_for_task: 'Excluded for task',
  ambiguous_brand_mention: 'Ambiguous mention',
  stale_project_design: 'Document changed',
};

function formatReason(reason: string): string {
  return REASON_LABEL[reason] ?? reason.replace(/_/g, ' ');
}

function formatSurface(surface: string | null | undefined): string {
  return surface ? surface.replace(/_/g, ' ') : '';
}

function formatTokens(value: number | undefined): string {
  if (!value || !Number.isFinite(value)) return '';
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k tok` : `${value} tok`;
}

export function DesignSystemIndicator({
  conversationId,
  activeMessage = null,
}: {
  conversationId: string | null;
  isStreaming?: boolean;
  activeMessage?: MessageNode | null;
}): JSX.Element | null {
  const [selection, setSelection] = useState<StoredDesignSelection | null>(() =>
    conversationId ? getProjectDesignSelection(conversationId) : null,
  );
  const [routeState, setRouteState] = useState<StoredDesignRouteState | null>(() =>
    conversationId ? getDesignRouteState(conversationId) : null,
  );
  const [open, setOpen] = useState(false);
  const [pinnedFeedback, setPinnedFeedback] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const reduced = useReducedMotion();
  const navigate = useNavigate();

  useEffect(() => {
    setSelection(conversationId ? getProjectDesignSelection(conversationId) : null);
    setRouteState(conversationId ? getDesignRouteState(conversationId) : null);
    setOpen(false);
    setPinnedFeedback(null);
    if (typeof window === 'undefined') return;
    const handleSelection = (event: Event) => {
      const detail = (event as CustomEvent<StoredDesignSelection | null>).detail;
      setSelection(detail ?? null);
    };
    const handleRouteState = (event: Event) => {
      const detail = (event as CustomEvent<{ conversationId: string; state: StoredDesignRouteState | null }>).detail;
      if (!conversationId || !detail || detail.conversationId === conversationId) {
        setRouteState(detail?.state ?? null);
      }
    };
    window.addEventListener('ap-chat:design-resolved', handleSelection);
    window.addEventListener('ap-chat:design-route-updated', handleRouteState);
    return () => {
      window.removeEventListener('ap-chat:design-resolved', handleSelection);
      window.removeEventListener('ap-chat:design-route-updated', handleRouteState);
    };
  }, [conversationId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const hasVisibleSelection = Boolean(selection);
  const hasVisibleRouteState = Boolean(
    !selection
      && routeState
      && (routeState.recommendations?.length
        || routeState.antiTargets?.length
        || routeState.excluded?.length
        || routeState.needsClarification),
  );

  if (!hasVisibleSelection && !hasVisibleRouteState) return null;

  const secondary = selection?.secondarySystems ?? [];
  const primaryName = selection?.name ?? selection?.id ?? '';
  const combinedLabel = selection
    ? [primaryName, ...secondary.map((entry) => entry.name)].join(' + ')
    : routeState?.recommendations?.length
      ? `${routeState.recommendations.length} design suggestion${routeState.recommendations.length === 1 ? '' : 's'}`
      : routeState?.antiTargets?.length
        ? `Avoided ${routeState.antiTargets.join(', ')}`
        : 'Design routing note';

  const intentLabel = INTENT_LABEL[selection?.intent ?? routeState?.intent ?? ''] ?? 'Auto';
  const confidencePct = typeof selection?.confidence === 'number'
    ? `${Math.round(selection.confidence * 100)}%`
    : '';
  const swatches = (selection?.palette ?? []).slice(0, 4);
  const verification = selection?.verification ?? null;
  const totalOmitted = Object.values(selection?.omittedSections ?? {}).reduce((sum, list) => sum + list.length, 0);

  const handlePinRecommendation = (id: string, name: string) => {
    const current = loadDesignSystemSettings();
    const res = saveDesignSystemSettings({ ...current, pinnedId: id, mode: 'auto' });
    if (res.ok) {
      setPinnedFeedback(`Pinned ${name} as default`);
      setTimeout(() => setPinnedFeedback(null), 2200);
    }
  };

  const handleExcludeForTask = () => {
    if (!conversationId || !selection) return;
    const current = getTaskDesignExclusions(conversationId);
    const ids = [selection.id, ...secondary.map((entry) => entry.id)];
    setTaskDesignExclusions(conversationId, [...current, ...ids]);
    rememberDesignSelection(conversationId, null);
    rememberDesignRouteState(conversationId, {
      intent: 'none',
      explanation: `Excluded ${combinedLabel} for this task.`,
      excluded: ids.map((designSystemId) => ({ designSystemId, reason: 'excluded_for_task' })),
    });
    setOpen(false);
  };

  const popoverMotion = reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0 } }
    : {
        initial: { opacity: 0, y: 6, scale: 0.98 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: 4, scale: 0.98 },
        transition: { duration: 0.16, ease: [0.16, 1, 0.3, 1] as const },
      };

  const allExcluded = selection?.excluded ?? routeState?.excluded ?? [];
  const allAntiTargets = selection?.antiTargets ?? routeState?.antiTargets ?? [];

  const isVerifyingDesign = Boolean(
    activeMessage?.executionEvents?.some(
      (event) => event.status === 'running' && event.kind === 'verification_started',
    ),
  );

  return (
    <div ref={containerRef} className={styles.anchor}>
      <button
        type="button"
        className={styles.trigger}
        data-active={hasVisibleSelection && isVerifyingDesign ? 'true' : undefined}
        data-subtle={!hasVisibleSelection ? 'true' : undefined}
        data-open={open ? 'true' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          selection
            ? `Design system selected: ${combinedLabel} (${intentLabel}${confidencePct ? `, ${confidencePct}` : ''}). View details.`
            : `${combinedLabel}. View routing details.`
        }
        onClick={() => setOpen((prev) => !prev)}
      >
        {swatches.length > 0 ? (
          <span className={styles.swatches} aria-hidden="true">
            {swatches.map((color, index) => (
              <span
                key={`${color}-${index}`}
                className={styles.swatch}
                style={{ backgroundColor: color }}
              />
            ))}
          </span>
        ) : (
          <Palette size={12} aria-hidden="true" className={styles.icon} />
        )}
        <span className={styles.categoryPrefix}>Design</span>
        <span className={styles.label}>{combinedLabel}</span>
        {selection && (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.meta}>
              {intentLabel}
              {confidencePct ? ` ${confidencePct}` : ''}
            </span>
          </>
        )}
        {isVerifyingDesign && selection ? (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.stateApplying}>
              <span className={styles.liveDot} aria-hidden="true" />
              Checking
            </span>
          </>
        ) : verification && verification.verdict !== 'skipped' ? (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={verification.verdict === 'pass' ? styles.statePass : styles.stateWarn}>
              {verification.verdict === 'pass'
                ? <Check size={11} aria-hidden="true" />
                : <AlertCircle size={11} aria-hidden="true" />}
              {verification.verdict === 'pass'
                ? 'Checked'
                : `${verification.findings} issue${verification.findings === 1 ? '' : 's'}`}
            </span>
          </>
        ) : selection?.needsClarification ? (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.stateWarn}>
              <AlertCircle size={11} aria-hidden="true" />
              Clarify
            </span>
          </>
        ) : selection?.fuzzyMatch ? (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.metaMuted}>Matched typo</span>
          </>
        ) : selection ? (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.stateNeutral}>Selected</span>
          </>
        ) : null}
        <ChevronDown size={12} aria-hidden="true" className={styles.chevron} />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label="Design system routing details"
            className={styles.popover}
            {...popoverMotion}
          >
            <div className={styles.popoverHeader}>
              <div className={styles.popoverTitleGroup}>
                <span className={styles.popoverTitle}>
                  {selection ? combinedLabel : 'Design.md routing'}
                </span>
                <span className={styles.popoverSubtitle}>
                  {[
                    intentLabel,
                    selection?.loadScope ? `${selection.loadScope} scope` : '',
                    formatSurface(selection?.surface ?? routeState?.surface),
                    selection?.tokenEstimate ? formatTokens(selection.tokenEstimate) : '',
                  ].filter(Boolean).join(' · ')}
                </span>
              </div>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setOpen(false)}
                aria-label="Close design routing details"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <div className={styles.popoverBody}>
              {(selection?.explanation || routeState?.explanation) && (
                <p className={styles.explanation}>
                  {selection?.explanation || routeState?.explanation}
                </p>
              )}

              {selection && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Active documents</span>
                  <ul className={styles.list}>
                    <li className={styles.row}>
                      <div className={styles.rowTop}>
                        <span className={styles.rowTitle}>
                          {primaryName}
                          {secondary.length > 0 ? ' (primary)' : ''}
                        </span>
                        <span className={styles.rowMetric}>
                          {confidencePct || '—'} · {selection.sections?.length ?? 0} sec
                        </span>
                      </div>
                      <div className={styles.rowMeta}>
                        {(selection.reasonCodes ?? []).map(formatReason).join(' · ') || 'Active'}
                      </div>
                      {(selection.matchedAlias || selection.matchedAxes?.length || selection.fuzzyMatch || totalOmitted > 0) && (
                        <div className={styles.rowNote}>
                          {[
                            selection.matchedAlias ? `Matched "${selection.matchedAlias}"${selection.fuzzyMatch ? ' (typo corrected)' : ''}` : '',
                            selection.matchedAxes?.length ? `Axes: ${selection.matchedAxes.map((a) => a.replace(/_/g, ' ')).join(', ')}` : '',
                            totalOmitted > 0 ? `${totalOmitted} section${totalOmitted === 1 ? '' : 's'} omitted by budget` : '',
                          ].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </li>
                    {secondary.map((entry) => (
                      <li key={entry.id} className={styles.row}>
                        <div className={styles.rowTop}>
                          <span className={styles.rowTitle}>{entry.name} (accent)</span>
                          <span className={styles.rowMetric}>
                            {typeof entry.confidence === 'number' ? `${Math.round(entry.confidence * 100)}%` : '—'}
                            {entry.sections ? ` · ${entry.sections.length} sec` : ''}
                          </span>
                        </div>
                        {entry.matchedAxes?.length ? (
                          <div className={styles.rowNote}>
                            Axes: {entry.matchedAxes.map((a) => a.replace(/_/g, ' ')).join(', ')}
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {selection?.palette && selection.palette.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Extracted palette</span>
                  <div className={styles.paletteRow}>
                    {selection.palette.map((hex) => (
                      <span key={hex} className={styles.paletteItem} title={hex}>
                        <span className={styles.paletteSquare} style={{ backgroundColor: hex }} aria-hidden="true" />
                        {hex}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {verification && verification.verdict !== 'skipped' && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Last design check</span>
                  <span className={styles.rowMeta}>
                    {verification.verdict === 'pass' ? 'Passed' : `${verification.findings} issue${verification.findings === 1 ? '' : 's'} found`}
                    {verification.summary ? ` · ${verification.summary}` : ''}
                  </span>
                </div>
              )}

              {!selection && routeState?.recommendations && routeState.recommendations.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>
                    Suggested matches {pinnedFeedback ? `· ${pinnedFeedback}` : '(not loaded)'}
                  </span>
                  <ul className={styles.list}>
                    {routeState.recommendations.map((rec) => (
                      <li key={rec.id} className={styles.row}>
                        <div className={styles.rowTop}>
                          <span className={styles.rowTitle}>
                            {rec.name}
                            {rec.category ? ` · ${rec.category}` : ''}
                          </span>
                          <button
                            type="button"
                            className={styles.inlineAction}
                            onClick={() => handlePinRecommendation(rec.id, rec.name)}
                          >
                            <Pin size={11} aria-hidden="true" />
                            Pin default
                          </button>
                        </div>
                        <span className={styles.rowNote}>
                          Matched: {rec.matchedTerms.join(', ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(allAntiTargets.length > 0 || allExcluded.length > 0) && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Excluded & avoided</span>
                  <ul className={styles.list}>
                    {allExcluded.map((item, idx) => (
                      <li key={`${item.designSystemId}-${item.reason}-${idx}`} className={styles.row}>
                        <div className={styles.rowTop}>
                          <span className={styles.rowTitle}>{item.designSystemId}</span>
                          <span className={styles.rowMetric}>{formatReason(item.reason)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className={styles.popoverFooter}>
              <div className={styles.footerActions}>
                {selection && conversationId && (
                  <button
                    type="button"
                    className={styles.inlineAction}
                    onClick={handleExcludeForTask}
                  >
                    Exclude for task
                  </button>
                )}
              </div>
              <button
                type="button"
                className={styles.inlineAction}
                onClick={() => {
                  setOpen(false);
                  navigate('/extensions/design');
                }}
              >
                Manage
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
