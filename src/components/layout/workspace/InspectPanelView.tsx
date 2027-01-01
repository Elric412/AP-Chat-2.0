import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { AlertTriangle } from 'lucide-react';
import { useAppStore } from '../../../store';
import { liveInspectorBus } from '../../../inspector/live';
import {
  buildInspectorViewFromEvents,
  filterTimeline,
  listInspectorRunsFromEvents,
  type TimelineEvent,
} from '../../../inspector/view';
import { listSessionEvents } from '../../../session/log';
import type { SessionEvent } from '../../../session/types';
import type { getWorkspaceMotion } from '../../../lib/motion';
import { OperationalInspectorSections, type OperationalTab } from '../../execution/OperationalSections';
import styles from './InspectPanelView.module.css';

interface InspectPanelViewProps {
  conversationId: string | null;
  isStreaming?: boolean;
  motionConfig: ReturnType<typeof getWorkspaceMotion>;
}

type TimelineFilter = 'all' | 'tools' | 'errors' | 'policy';

const FILTER_KINDS: Record<TimelineFilter, readonly TimelineEvent['kind'][] | undefined> = {
  all: undefined,
  tools: ['tool', 'model-request'],
  errors: ['error', 'retry', 'fallback'],
  policy: ['profile', 'approval', 'verification', 'compaction'],
};

function mergeSessionEvents(
  persisted: readonly SessionEvent[],
  live: readonly SessionEvent[],
): SessionEvent[] {
  if (persisted.length === 0) return [...live];
  if (live.length === 0) return [...persisted];
  const merged: SessionEvent[] = [...persisted];
  const seenKeys = new Set(
    persisted.map((evt) => `${evt.runId ?? ''}:${evt.type}:${evt.at}:${evt.seq}`),
  );
  const seenIds = new Set(persisted.map((evt) => evt.id));
  for (const evt of live) {
    const key = `${evt.runId ?? ''}:${evt.type}:${evt.at}:${evt.seq}`;
    if (seenIds.has(evt.id) || seenKeys.has(key)) continue;
    merged.push(evt);
    seenIds.add(evt.id);
    seenKeys.add(key);
  }
  return merged.sort((a, b) => a.at - b.at || a.seq - b.seq);
}

export function InspectPanelView({
  conversationId,
  isStreaming = false,
  motionConfig,
}: InspectPanelViewProps): JSX.Element {
  const selectedInspectRunId = useAppStore((s) => s.selectedInspectRunId);
  const setSelectedInspectRunId = useAppStore((s) => s.setSelectedInspectRunId);

  const [persistedEvents, setPersistedEvents] = useState<readonly SessionEvent[]>([]);
  const [liveEvents, setLiveEvents] = useState<readonly SessionEvent[]>(() =>
    liveInspectorBus.getLiveEvents(conversationId),
  );
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all');
  const [panelTab, setPanelTab] = useState<OperationalTab>('overview');
  const seenTimelineIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    seenTimelineIdsRef.current.clear();
    setLiveEvents(liveInspectorBus.getLiveEvents(conversationId));
    setPersistedEvents([]);
    if (!conversationId) return undefined;

    let cancelled = false;
    void listSessionEvents(conversationId)
      .then((events) => {
        if (!cancelled) setPersistedEvents(events);
      })
      .catch(() => {
        if (!cancelled) setPersistedEvents([]);
      });

    const unsubscribe = liveInspectorBus.subscribe(conversationId, (update) => {
      if (!cancelled) setLiveEvents(update.events);
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [conversationId]);

  const allEvents = useMemo(
    () => mergeSessionEvents(persistedEvents, liveEvents),
    [persistedEvents, liveEvents],
  );

  const runs = useMemo(() => listInspectorRunsFromEvents(allEvents), [allEvents]);

  const effectiveRunId = useMemo(() => {
    if (selectedInspectRunId && runs.some((r) => r.runId === selectedInspectRunId)) {
      return selectedInspectRunId;
    }
    return runs[0]?.runId ?? null;
  }, [selectedInspectRunId, runs]);

  const view = useMemo(
    () =>
      allEvents.length > 0
        ? buildInspectorViewFromEvents(allEvents, { runId: effectiveRunId })
        : null,
    [allEvents, effectiveRunId],
  );

  const filteredTimeline = useMemo(() => {
    if (!view) return [];
    const kinds = FILTER_KINDS[timelineFilter];
    return filterTimeline(view.timeline, { ...(kinds ? { kinds } : {}), limit: 40 }).reverse();
  }, [view, timelineFilter]);

  useEffect(() => {
    for (const item of filteredTimeline) {
      seenTimelineIdsRef.current.add(item.id);
    }
  }, [filteredTimeline]);

  if (!conversationId) {
    return (
      <div className={styles.root}>
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No active conversation</p>
          <p className={styles.emptyCopy}>
            Open or start a conversation to inspect profile routing, context pressure, usage, and tool execution.
          </p>
        </div>
      </div>
    );
  }

  if (!view) {
    return (
      <div className={styles.root}>
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No run recorded yet</p>
          <p className={styles.emptyCopy}>
            Context: — · Not recorded. Execution telemetry appears here once a turn starts.
          </p>
        </div>
      </div>
    );
  }

  const adv = view.advanced;
  const runIsActive =
    adv.run.status === 'running'
    || (isStreaming && (!selectedInspectRunId || selectedInspectRunId === runs[0]?.runId));
  const displayStatus = runIsActive ? 'running' : adv.run.status;
  const pressurePct = adv.context.pressurePct;
  const meterTone =
    pressurePct !== null && pressurePct >= 90
      ? 'critical'
      : pressurePct !== null && pressurePct >= 75
        ? 'warn'
        : 'normal';

  const topContextKinds = Object.entries(adv.context.byKind)
    .filter(([, tokens]) => tokens > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  return (
    <div className={styles.root}>
      {runs.length > 1 && (
        <div className={styles.runControls}>
          <select
            className={styles.runSelect}
            aria-label="Select recorded run"
            value={effectiveRunId ?? ''}
            onChange={(e) => setSelectedInspectRunId(e.target.value || null)}
          >
            {runs.map((run) => (
              <option key={run.runId} value={run.runId}>
                {run.label} · {run.status}
                {run.contextPct !== null ? ` · ${run.contextPct}%` : ' · —'}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className={styles.statusCard}>
        <div className={styles.statusLead}>
          <span
            className={styles.statusDot}
            data-status={displayStatus}
            aria-hidden="true"
          />
          <div className={styles.statusCopy}>
            <span className={styles.statusTitle}>{view.compact.title}</span>
            <span className={styles.statusSub}>
              {adv.run.runId ? `Run ${adv.run.runId.slice(0, 12)}` : view.compact.subtitle}
            </span>
          </div>
        </div>
        <span className={styles.statusTag} data-status={displayStatus}>
          {displayStatus}
        </span>
      </div>

      {adv.run.error && (
        <div className={styles.alertBox} role="alert">
          <AlertTriangle size={14} className={styles.alertIcon} aria-hidden="true" />
          <span>{adv.run.error}</span>
        </div>
      )}

      {adv.context.warnings.map((warning) => (
        <div key={warning} className={styles.warningBox}>
          <AlertTriangle size={13} className={styles.alertIcon} aria-hidden="true" />
          <span>{warning}</span>
        </div>
      ))}

      {adv.verification.issues.map((issue) => (
        <div key={issue} className={styles.warningBox}>
          <AlertTriangle size={13} className={styles.alertIcon} aria-hidden="true" />
          <span>{issue}</span>
        </div>
      ))}

      <div className={styles.filterRow} role="tablist" aria-label="Inspector sections">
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
            data-active={panelTab === tab.id}
            className={styles.filterBtn}
            onClick={() => setPanelTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {panelTab === 'overview' && (
        <>
      <section className={styles.section} aria-label="Context pressure">
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Context</span>
          <span className={styles.sectionMeta}>
            {adv.context.available ? adv.context.method : 'Not recorded'}
          </span>
        </div>

        {adv.context.available && pressurePct !== null ? (
          <>
            <div
              className={styles.meterTrack}
              role="img"
              aria-label={`Context ${pressurePct}% of usable window`}
            >
              <motion.div
                className={styles.meterFill}
                data-tone={meterTone}
                initial={false}
                animate={{ scaleX: Math.max(0.02, Math.min(1, adv.context.pressure)) }}
                transition={
                  motionConfig.isInstant
                    ? { duration: 0.001 }
                    : { duration: 0.28, ease: [0.22, 1, 0.36, 1] }
                }
              />
            </div>
            <div className={styles.contextReadout}>
              <span className={styles.num}>{pressurePct}%</span>
              <span className={styles.num}>
                {adv.context.totalTokens.toLocaleString('en-US')} /{' '}
                {adv.context.usableWindow.toLocaleString('en-US')} tok
              </span>
            </div>
            {topContextKinds.length > 0 && (
              <div className={styles.kindList}>
                {topContextKinds.map(([kind, tokens]) => (
                  <div key={kind} className={styles.kindRow}>
                    <span>{kind}</span>
                    <span className={styles.num}>{tokens.toLocaleString('en-US')}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className={styles.contextUnavailable}>
            <span>Not recorded</span>
            <span className={styles.num}>—</span>
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="Profile and model route">
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Execution route</span>
          <span className={styles.sectionMeta}>
            {adv.adaptive ? adv.adaptive.mode : adv.profile.mode ?? 'manual'}
          </span>
        </div>
        <dl className={styles.facts}>
          <div className={styles.factRow}>
            <dt>Profile</dt>
            <dd>
              {adv.profile.name} · {adv.profile.authority}
            </dd>
          </div>
          {adv.adaptive && (
            <div className={styles.factRow}>
              <dt>Adaptive</dt>
              <dd className={styles.num}>
                {adv.adaptive.category} · {adv.adaptive.stage} ({Math.round(adv.adaptive.confidence * 100)}%)
              </dd>
            </div>
          )}
          <div className={styles.factRow}>
            <dt>Requested</dt>
            <dd>{adv.route.requested}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>Physical</dt>
            <dd>{adv.route.physical}</dd>
          </div>
          <div className={styles.factRow}>
            <dt>Reason</dt>
            <dd>{adv.route.reason}</dd>
          </div>
          {adv.verification.status !== 'not-run' && (
            <div className={styles.factRow}>
              <dt>Verify</dt>
              <dd>
                {adv.verification.status}
                {adv.verification.summary ? ` · ${adv.verification.summary}` : ''}
              </dd>
            </div>
          )}
        </dl>
      </section>

      <section className={styles.section} aria-label="Token usage and cost">
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Usage</span>
          <span className={styles.sectionMeta}>
            {adv.usage.available
              ? `${adv.usage.costExact ? 'exact' : 'estimated'} · ${adv.priceCatalogVersion}`
              : 'Not recorded'}
          </span>
        </div>
        {adv.usage.available ? (
          <div className={styles.statsGrid}>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Requests</span>
              <span className={styles.statValue}>{adv.usage.requests}</span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Input</span>
              <span className={styles.statValue}>
                {adv.usage.inputTokens.toLocaleString('en-US')}
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Output</span>
              <span className={styles.statValue}>
                {adv.usage.outputTokens.toLocaleString('en-US')}
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Cached</span>
              <span className={styles.statValue}>
                {adv.usage.cacheReadTokens.toLocaleString('en-US')}
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Retries</span>
              <span className={styles.statValue}>{adv.usage.retries}</span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Cost</span>
              <span className={styles.statValue}>
                {adv.usage.costUsd > 0 ? `$${adv.usage.costUsd.toFixed(4)}` : '—'}
              </span>
            </div>
          </div>
        ) : (
          <p className={styles.mutedNote}>Usage metrics have not been recorded for this run yet.</p>
        )}
      </section>

      {adv.tools.length > 0 && (
        <section className={styles.section} aria-label="Tool calls">
          <div className={styles.sectionHead}>
            <span className={styles.sectionTitle}>Tools</span>
            <span className={styles.sectionMeta}>{adv.tools.length}</span>
          </div>
          <div className={styles.toolList}>
            {adv.tools.map((tool) => {
              const outcomeLabel = tool.isBlocked ? 'blocked' : tool.outcome;
              return (
                <div key={tool.callId} className={styles.toolRow}>
                  <div className={styles.toolTop}>
                    <span className={styles.toolName}>{tool.toolName}</span>
                    <span className={styles.toolOutcome} data-outcome={outcomeLabel}>
                      {outcomeLabel}
                    </span>
                  </div>
                  {tool.argsPreview && <span className={styles.toolArgs}>{tool.argsPreview}</span>}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className={styles.section} aria-label="Execution timeline">
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>Timeline</span>
          <span className={styles.sectionMeta}>{filteredTimeline.length}</span>
        </div>

        <div className={styles.filterRow} role="tablist" aria-label="Filter timeline events">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'tools', label: 'Tools' },
              { id: 'errors', label: 'Errors' },
              { id: 'policy', label: 'Policy' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={timelineFilter === tab.id}
              data-active={timelineFilter === tab.id}
              className={styles.filterBtn}
              onClick={() => setTimelineFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {filteredTimeline.length > 0 ? (
          <ol className={styles.timeline}>
            {filteredTimeline.map((event) => {
              const isNew = !seenTimelineIdsRef.current.has(event.id);
              return (
                <motion.li
                  key={event.id}
                  className={styles.timelineItem}
                  data-kind={event.kind}
                  initial={
                    isNew && !motionConfig.isInstant
                      ? { opacity: 0, y: 4 }
                      : false
                  }
                  animate={{ opacity: 1, y: 0 }}
                  transition={motionConfig.isInstant ? { duration: 0.001 } : { duration: 0.16 }}
                >
                  <span className={styles.timelineKind}>{event.kind}</span>
                  <span className={styles.timelineSummary}>{event.summary}</span>
                </motion.li>
              );
            })}
          </ol>
        ) : (
          <p className={styles.mutedNote}>No matching events for this filter.</p>
        )}
      </section>
        </>
      )}

      {panelTab !== 'overview' && (
        <OperationalInspectorSections
          conversationId={conversationId}
          tab={panelTab}
          timeline={view.timeline}
        />
      )}
    </div>
  );
}
