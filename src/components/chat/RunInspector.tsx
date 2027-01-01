/**
 * RunInspector — the execution/context inspector for the active conversation.
 *
 * The compact trigger shows the profile, route and context pressure of the last
 * turn. The drawer folds the append-only session log through the same view
 * builder a live run uses, so the numbers on screen are the recorded facts and
 * never a second telemetry path.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Activity, X } from 'lucide-react';
import { listSessionEvents } from '../../session/log';
import { buildInspectorViewFromEvents } from '../../inspector/view';
import type { InspectorView } from '../../inspector/view';
import { backdropTransition, drawerRightMotion } from '../../lib/motion';
import { OperationalInspectorSections, type OperationalTab } from '../execution/OperationalSections';
import styles from './RunInspector.module.css';

interface RunInspectorProps {
  conversationId: string | null;
  /** Bumping this value re-reads the log after a run settles. */
  refreshKey?: number;
}

export function RunInspector({ conversationId, refreshKey = 0 }: RunInspectorProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<InspectorView | null>(null);
  const [panelTab, setPanelTab] = useState<OperationalTab>('overview');

  const load = useCallback(async () => {
    if (!conversationId) {
      setView(null);
      return;
    }
    try {
      const events = await listSessionEvents(conversationId);
      setView(buildInspectorViewFromEvents(events));
    } catch {
      setView(null);
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const contextPercent = useMemo(
    () => (view ? Math.round(view.advanced.context.pressure * 100) : null),
    [view],
  );

  if (!conversationId) return null;

  const advanced = view?.advanced;
  const byKind = advanced
    ? Object.entries(advanced.context.byKind)
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
    : [];

  return (
    <>
      <button
        type="button"
        className={styles.trigger}
        onClick={() => setOpen(true)}
        aria-label="Open execution inspector"
        title="Execution and context inspector"
      >
        <Activity size={12} aria-hidden="true" />
        <span className={styles.triggerText}>Inspect</span>
        {contextPercent !== null && (
          <span className={styles.percent} data-high={contextPercent >= 80 || undefined}>
            {contextPercent}%
          </span>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <>
            <motion.div
              className={styles.backdrop}
              onClick={() => setOpen(false)}
              aria-hidden="true"
              initial={backdropTransition.initial}
              animate={backdropTransition.animate}
              exit={backdropTransition.exit}
            />
            <motion.div
              className={styles.drawer}
              role="dialog"
              aria-modal="true"
              aria-label="Execution inspector"
              initial={drawerRightMotion.initial}
              animate={drawerRightMotion.animate}
              exit={drawerRightMotion.exit}
            >
              <header className={styles.header}>
                <div className={styles.headerMain}>
                  <Activity size={16} aria-hidden="true" />
                  <div>
                    <h2 className={styles.title}>{view?.compact.title ?? 'No run recorded yet'}</h2>
                    <p className={styles.subtitle}>{view?.compact.subtitle ?? 'The inspector fills in after the first turn.'}</p>
                  </div>
                </div>
                <button
                  type="button"
                  className={styles.close}
                  onClick={() => setOpen(false)}
                  aria-label="Close inspector"
                >
                  <X size={15} />
                </button>
              </header>

              <div className={styles.body}>
                <div className={styles.tabRow} role="tablist" aria-label="Inspector sections">
                  {(
                    [
                      { id: 'overview', label: 'Overview' },
                      { id: 'context', label: 'Context' },
                      { id: 'changes', label: 'Changes' },
                      { id: 'evidence', label: 'Evidence' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={panelTab === tab.id}
                      className={styles.tabBtn}
                      data-active={panelTab === tab.id || undefined}
                      onClick={() => setPanelTab(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                {panelTab === 'overview' && (
                  <>
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>Route</h3>
                  <dl className={styles.facts}>
                    <div><dt>Requested</dt><dd>{advanced?.route.requested ?? '—'}</dd></div>
                    <div><dt>Physical</dt><dd>{advanced?.route.physical ?? '—'}</dd></div>
                    <div><dt>Reason</dt><dd>{advanced?.route.reason ?? '—'}</dd></div>
                  </dl>
                </section>

                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>Profile</h3>
                  <dl className={styles.facts}>
                    <div><dt>Name</dt><dd>{advanced?.profile.name ?? '—'}</dd></div>
                    <div><dt>Authority</dt><dd>{advanced?.profile.authority ?? '—'}</dd></div>
                  </dl>
                  {advanced && advanced.profile.explanation.length > 0 && (
                    <ul className={styles.notes}>
                      {advanced.profile.explanation.map((line) => <li key={line}>{line}</li>)}
                    </ul>
                  )}
                </section>

                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>
                    Context
                    <span className={styles.method}>{advanced?.context.method ?? 'unknown'}</span>
                  </h3>
                  <div className={styles.meter} role="img" aria-label={view?.compact.contextLine ?? 'Context usage'}>
                    <span
                      className={styles.meterFill}
                      style={{ width: `${Math.min(100, Math.round((advanced?.context.pressure ?? 0) * 100))}%` }}
                      data-high={(advanced?.context.pressure ?? 0) >= 0.8 || undefined}
                    />
                  </div>
                  <p className={styles.contextLine}>
                    {advanced
                      ? `${advanced.context.totalTokens.toLocaleString('en-US')} of ${advanced.context.usableWindow.toLocaleString('en-US')} tokens`
                      : 'No context snapshot yet.'}
                  </p>
                  <ul className={styles.notes}>
                    {byKind.map(([kind, tokens]) => (
                      <li key={kind}>
                        <span>{kind}</span>
                        <span className={styles.num}>{tokens.toLocaleString('en-US')}</span>
                      </li>
                    ))}
                  </ul>
                  {advanced?.context.warnings.map((warning) => (
                    <p key={warning} className={styles.warning}>{warning}</p>
                  ))}
                </section>

                {advanced && (
                  <section className={styles.section}>
                    <h3 className={styles.sectionTitle}>Usage</h3>
                    <dl className={styles.facts}>
                      <div><dt>Requests</dt><dd className={styles.num}>{advanced.usage.requests}</dd></div>
                      <div><dt>Input</dt><dd className={styles.num}>{advanced.usage.inputTokens.toLocaleString('en-US')}</dd></div>
                      <div><dt>Output</dt><dd className={styles.num}>{advanced.usage.outputTokens.toLocaleString('en-US')}</dd></div>
                      <div><dt>Cache reads</dt><dd className={styles.num}>{advanced.usage.cacheReadTokens.toLocaleString('en-US')}</dd></div>
                    </dl>
                  </section>
                )}

                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>Timeline</h3>
                  {view && view.timeline.length > 0 ? (
                    <ol className={styles.timeline}>
                      {[...view.timeline].slice(-40).reverse().map((event) => (
                        <li key={event.id} className={styles.timelineItem} data-kind={event.kind}>
                          <span className={styles.timelineKind}>{event.kind}</span>
                          <span className={styles.timelineSummary}>{event.summary}</span>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className={styles.empty}>No run metadata recorded yet.</p>
                  )}
                </section>
                  </>
                )}
                {panelTab !== 'overview' && (
                  <OperationalInspectorSections
                    conversationId={conversationId}
                    tab={panelTab}
                    timeline={view?.timeline ?? []}
                  />
                )}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
}
