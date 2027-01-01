import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type { FrictionTrend, PolicyHistoryEntry } from '../../apni/types';
import {
  formatDateTime,
  formatRelativeTime,
  humanizeToken,
  timelineFamily,
  type ApniObservatoryView,
} from './apni-types';
import styles from './ApniObservatory.module.css';

function familyColor(family: ReturnType<typeof timelineFamily>): string {
  switch (family) {
    case 'belief':
      return 'var(--color-brand)';
    case 'policy':
      return 'var(--color-success)';
    case 'episode':
      return 'var(--color-info)';
    case 'proposal':
      return 'var(--color-violet)';
    case 'friction':
      return 'var(--color-error)';
    case 'control':
      return 'var(--color-warning)';
  }
}

export function LearningTimelineViz({
  entries,
}: {
  readonly entries: readonly PolicyHistoryEntry[];
}): JSX.Element {
  const [familyFilter, setFamilyFilter] = useState<'all' | ReturnType<typeof timelineFamily>>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const reduced = Boolean(useReducedMotion());
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  const filtered = useMemo(() => {
    return entries.filter((entry) => familyFilter === 'all' || timelineFamily(entry.kind) === familyFilter);
  }, [entries, familyFilter]);

  const selectedEntry = filtered.find((entry) => entry.id === selectedId) ?? filtered[0] ?? null;

  // Ordered oldest -> newest along the horizontal SVG activity strip.
  const ribbonPoints = useMemo(() => {
    const ordered = [...filtered].slice(0, 64).reverse();
    if (ordered.length === 0) return [];
    return ordered.map((entry, idx) => {
      const x = ordered.length === 1 ? 384 : 76 + (idx / (ordered.length - 1)) * 616;
      const fam = timelineFamily(entry.kind);
      const laneY: Record<ReturnType<typeof timelineFamily>, number> = {
        belief: 28,
        policy: 48,
        episode: 68,
        proposal: 88,
        friction: 108,
        control: 128,
      };
      return { entry, x, y: laneY[fam], fam };
    });
  }, [filtered]);

  if (entries.length === 0) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyTitle}>No learning updates yet</p>
        <p className={styles.emptyBody}>
          Every time APNI-X updates a preference, spots a repeated friction issue, creates a suggestion, or changes a setting, it logs an entry here so you can trace what changed and why.
        </p>
      </div>
    );
  }

  return (
    <div className={styles.vizCanvasWrap}>
      <div className={styles.vizToolbar}>
        <div>
          <h3 className={styles.sectionTitle}>Learning Activity Log</h3>
          <p className={styles.sectionDesc}>
            Timeline of changes across your preferences, rules, and completed chats. Select any item to see what evidence triggered it.
          </p>
        </div>
        <div className={styles.filterGroup} role="group" aria-label="Filter timeline events">
          {(['all', 'belief', 'policy', 'episode', 'proposal', 'friction', 'control'] as const).map((fam) => (
            <button
              key={fam}
              type="button"
              aria-pressed={familyFilter === fam}
              className={styles.filterBtn}
              onClick={() => setFamilyFilter(fam)}
            >
              {fam === 'all' ? `All (${entries.length})` : fam}
            </button>
          ))}
        </div>
      </div>

      <div className={`${styles.vizDesktop} border-b border-[var(--color-border-1)] px-4 py-3`}>
        <svg
          viewBox="0 0 720 148"
          className="w-full h-auto"
          role="img"
          aria-label={`Timeline ribbon displaying ${ribbonPoints.length} recent learning events`}
        >
          {(['belief', 'policy', 'episode', 'proposal', 'friction', 'control'] as const).map((fam, idx) => {
            const y = 28 + idx * 20;
            return (
              <g key={fam}>
                <line x1="64" y1={y} x2="704" y2={y} stroke="var(--color-border-1)" strokeOpacity="0.6" />
                <text
                  x="0"
                  y={y + 3}
                  fill="var(--color-text-3)"
                  fontSize="8.5"
                  fontFamily="var(--font-mono)"
                >
                  {fam}
                </text>
              </g>
            );
          })}

          {ribbonPoints.map(({ entry, x, y, fam }) => {
            const isSelected = selectedEntry?.id === entry.id;
            return (
              <g
                key={entry.id}
                role="button"
                tabIndex={0}
                aria-label={`${entry.summary} at ${formatDateTime(entry.at)}`}
                className={styles.svgNodeGroup}
                onClick={() => setSelectedId(entry.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelectedId(entry.id);
                  }
                }}
              >
                {isSelected && (
                  <circle
                    cx={x}
                    cy={y}
                    r="8"
                    fill="none"
                    stroke={familyColor(fam)}
                    strokeWidth="1.25"
                    strokeOpacity="0.65"
                  />
                )}
                <circle
                  cx={x}
                  cy={y}
                  r={isSelected ? 4.5 : 3.2}
                  fill={familyColor(fam)}
                />
              </g>
            );
          })}
        </svg>
      </div>

      <div className={styles.graphLayout}>
        <ul className="max-h-[420px] overflow-y-auto divide-y divide-[var(--color-border-1)] px-4">
          {filtered.map((entry) => {
            const fam = timelineFamily(entry.kind);
            const selected = selectedEntry?.id === entry.id;
            return (
              <li key={entry.id}>
                <button
                  type="button"
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => setSelectedId(entry.id)}
                  className={`${styles.interactiveRow} my-1`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span
                        className={styles.statusDot}
                        style={{ color: familyColor(fam) }}
                        aria-hidden="true"
                      />
                      <span className="font-mono text-[11px] text-[var(--color-text-2)]">
                        {humanizeToken(entry.kind)}
                      </span>
                      <span className="font-medium text-[var(--color-text-1)] leading-snug">
                        {entry.summary}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-snug text-[var(--color-text-3)]">
                      {entry.detail}
                    </p>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--color-text-3)] tabular-nums">
                    {formatRelativeTime(entry.at)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        <aside className={styles.graphInspector}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={selectedEntry?.id ?? 'empty'}
              initial={isInstant ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={
                isInstant
                  ? { opacity: 0, transition: { duration: 0 } }
                  : {
                      opacity: 0,
                      y: -2,
                      transition: {
                        duration: Math.max(0.08, profile.exitMs / 1000 * 0.8),
                        ease: profile.easeOut,
                      },
                    }
              }
              transition={{
                duration: isInstant ? 0 : Math.max(0.12, profile.enterMs / 1000 * 0.85),
                ease: profile.easeOut,
              }}
            >
              {selectedEntry ? (
                <div className="flex flex-col gap-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className={styles.monoTag}>{humanizeToken(selectedEntry.kind)}</span>
                    <span className="font-mono text-[11px] text-[var(--color-text-3)]">
                      {formatDateTime(selectedEntry.at)}
                    </span>
                  </div>
                  <h4 className="text-sm font-semibold text-[var(--color-text-1)]">
                    {selectedEntry.summary}
                  </h4>
                  <p className="leading-relaxed text-[var(--color-text-2)]">{selectedEntry.detail}</p>
                  {selectedEntry.policyId && (
                    <p className="font-mono text-[11px] text-[var(--color-text-3)] break-all">
                      Rule snapshot: {selectedEntry.policyId}
                    </p>
                  )}
                  <div className="border-t border-[var(--color-border-1)] pt-2">
                    <span className="text-[10px] font-mono uppercase tracking-[0.06em] text-[var(--color-text-3)]">
                      Evidence ({selectedEntry.evidenceIds.length})
                    </span>
                    {selectedEntry.evidenceIds.length === 0 ? (
                      <p className="mt-1 text-[11px] text-[var(--color-text-3)]">No external evidence IDs attached.</p>
                    ) : (
                      <ul className="mt-1 space-y-0.5 font-mono text-[10px] text-[var(--color-text-2)] break-all">
                        {selectedEntry.evidenceIds.slice(0, 6).map((eid) => (
                          <li key={eid}>{eid}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : null}
            </motion.div>
          </AnimatePresence>
        </aside>
      </div>
    </div>
  );
}

export function FrictionRadarViz({ view }: { readonly view: ApniObservatoryView }): JSX.Element {
  const { trends, events } = view.friction;

  if (trends.length === 0) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyTitle}>No recurring issues detected</p>
        <p className={styles.emptyBody}>
          If a tool fails repeatedly, answers miss the mark, or you keep correcting the same issue, APNI-X groups those patterns here and suggests concrete fixes.
        </p>
      </div>
    );
  }

  const maxCount = Math.max(1, ...trends.map((t: FrictionTrend) => t.count));

  return (
    <div className={styles.vizCanvasWrap}>
      <div className={styles.vizToolbar}>
        <div>
          <h3 className={styles.sectionTitle}>Recurring Pain Points</h3>
          <p className={styles.sectionDesc}>
            Patterns where chats struggled across {events.length} recorded issue(s), ranked by how often and how severely they happen.
          </p>
        </div>
        <span className={styles.monoTag}>{trends.length} active pattern(s)</span>
      </div>

      <div className={`${styles.twoCol} p-4`}>
        <div className={styles.vizDesktop}>
          <svg
            viewBox={`0 0 540 ${Math.max(130, 32 + trends.length * 36)}`}
            className="w-full h-auto"
            role="img"
            aria-label="Friction severity and frequency chart"
          >
          {trends.map((trend, idx) => {
            const y = 24 + idx * 36;
            const safeCount = Number.isFinite(trend.count) ? trend.count : 0;
            const safeSeverity = Number.isFinite(trend.severity) ? Math.min(1, Math.max(0, trend.severity)) : 0;
            const barWidth = Math.max(8, (safeCount / maxCount) * 240);
            const severityWidth = Math.max(6, safeSeverity * 240);
            const tone =
              trend.trend === 'rising'
                ? 'var(--color-error)'
                : trend.trend === 'flat'
                  ? 'var(--color-warning)'
                  : 'var(--color-success)';

            return (
              <g key={trend.kind}>
                <text
                  x="0"
                  y={y + 4}
                  fill="var(--color-text-1)"
                  fontSize="11"
                  fontFamily="var(--font-sans)"
                >
                  {humanizeToken(trend.kind)}
                </text>
                <rect
                  x="190"
                  y={y - 7}
                  width="240"
                  height="6"
                  rx="3"
                  fill="var(--color-surface-3)"
                />
                <rect
                  className={styles.svgBar}
                  x="190"
                  y={y - 7}
                  width={barWidth}
                  height="6"
                  rx="3"
                  fill="var(--color-brand)"
                />
                <rect
                  x="190"
                  y={y + 3}
                  width="240"
                  height="4"
                  rx="2"
                  fill="var(--color-surface-3)"
                />
                <rect
                  className={styles.svgBar}
                  x="190"
                  y={y + 3}
                  width={severityWidth}
                  height="4"
                  rx="2"
                  fill={tone}
                />
                <text
                  x="534"
                  y={y + 4}
                  textAnchor="end"
                  fill={tone}
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                >
                  {trend.recentCount}/{trend.count} · {trend.trend}
                </text>
              </g>
            );
          })}
          </svg>
        </div>

        <ul className={`${styles.insetPanel} ${styles.rowList}`}>
          {trends.map((trend) => {
            const safeSeverity = Number.isFinite(trend.severity) ? trend.severity : 0;
            return (
              <li key={trend.kind} className={styles.rowItem}>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[var(--color-text-1)]">
                    {humanizeToken(trend.kind)}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                    severity {safeSeverity.toFixed(2)} · {trend.recentCount}/{trend.count} {trend.trend}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--color-text-2)]">
                  Affected: {trend.affectedComponents.length > 0 ? trend.affectedComponents.join(', ') : 'general workflow'}
                </p>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
