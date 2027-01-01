import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { estimateCompetence, summariseComponent, verificationReliability } from '../../apni/self-model';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import {
  COMPETENCE_COMPONENT_KINDS,
  type CompetenceComponentKind,
  type ReliabilityBand,
} from '../../apni/types';
import { humanizeToken, type ApniObservatoryView } from './apni-types';
import styles from './ApniObservatory.module.css';

function bandColor(band: ReliabilityBand): string {
  switch (band) {
    case 'established':
      return 'var(--color-success)';
    case 'emerging':
      return 'var(--color-brand)';
    case 'low':
      return 'var(--color-error)';
    case 'unknown':
      return 'var(--color-text-3)';
  }
}

export function CompetenceMapViz({ view }: { readonly view: ApniObservatoryView }): JSX.Element {
  const [kindFilter, setKindFilter] = useState<'all' | CompetenceComponentKind>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const reduced = Boolean(useReducedMotion());
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  const cells = useMemo(() => {
    return view.competence
      .filter((record) => kindFilter === 'all' || record.componentKind === kindFilter)
      .map((record) => ({
        record,
        estimate: estimateCompetence(record, {
          activationSamples: view.learningPolicy.activationSamples,
        }),
      }));
  }, [view.competence, kindFilter, view.learningPolicy.activationSamples]);

  const components = useMemo(() => {
    const seen = new Map<string, { kind: CompetenceComponentKind; id: string }>();
    for (const record of view.competence) {
      if (kindFilter !== 'all' && record.componentKind !== kindFilter) continue;
      seen.set(`${record.componentKind}:${record.componentId}`, {
        kind: record.componentKind,
        id: record.componentId,
      });
    }
    return [...seen.values()].map((entry) => summariseComponent(view.competence, entry.kind, entry.id));
  }, [view.competence, kindFilter]);

  const verifierStats = useMemo(() => {
    return verificationReliability(
      view.competence.reduce(
        (total, record) => ({
          checked: total.checked + record.verification.checked,
          falseAcceptances: total.falseAcceptances + record.verification.falseAcceptances,
          falseRejections: total.falseRejections + record.verification.falseRejections,
        }),
        { checked: 0, falseAcceptances: 0, falseRejections: 0 },
      ),
    );
  }, [view.competence]);

  const selectedCell = cells.find((c) => c.record.id === selectedId) ?? cells[0] ?? null;

  if (view.competence.length === 0) {
    return (
      <div className="space-y-4">
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No track record collected yet</p>
          <p className={styles.emptyBody}>
            After each chat or task finishes, APNI-X records whether the chosen model, tool, or strategy worked well, along with its speed and cost. Anything with fewer than three runs stays marked as unknown instead of guessing.
          </p>
        </div>

        <section className={styles.surfaceQuiet}>
          <h3 className="text-sm font-medium text-[var(--color-text-1)]">Verification quality</h3>
          <p className="mt-1 text-xs text-[var(--color-text-2)]">{verifierStats.note}</p>
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className={styles.vizCanvasWrap}>
        <div className={styles.vizToolbar}>
          <div>
            <h2 className={styles.sectionTitle}>Track Record &amp; Confidence</h2>
            <p className={styles.sectionDesc}>
              Reliability ranges per model, tool, and task. Dashed lines mean there are still too few runs to be certain.
            </p>
          </div>
          <div className={styles.filterGroup} role="group" aria-label="Filter track record by component kind">
            <button
              type="button"
              aria-pressed={kindFilter === 'all'}
              className={styles.filterBtn}
              onClick={() => setKindFilter('all')}
            >
              All ({view.competence.length})
            </button>
            {COMPETENCE_COMPONENT_KINDS.map((kind) => {
              const count = view.competence.filter((c) => c.componentKind === kind).length;
              if (count === 0) return null;
              return (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={kindFilter === kind}
                  className={styles.filterBtn}
                  onClick={() => setKindFilter(kind)}
                >
                  {kind} ({count})
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.graphLayout}>
          <div className="p-4 min-w-0">
            <div className={styles.vizDesktop}>
              <svg
                viewBox={`0 0 760 ${Math.max(160, 44 + cells.slice(0, 18).length * 32)}`}
                className="w-full h-auto"
                role="img"
                aria-label="Success confidence ranges across models, tools, and tasks"
              >
                {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
                  const x = 250 + tick * 420;
                  return (
                    <g key={tick}>
                      <line
                        x1={x}
                        y1="20"
                        x2={x}
                        y2={32 + cells.slice(0, 18).length * 32}
                        stroke="var(--color-border-1)"
                        strokeDasharray={tick === 0.5 ? '3 3' : undefined}
                      />
                      <text
                        x={x}
                        y="14"
                        textAnchor="middle"
                        fill="var(--color-text-3)"
                        fontSize="10"
                        fontFamily="var(--font-mono)"
                      >
                        {Math.round(tick * 100)}%
                      </text>
                    </g>
                  );
                })}

                {cells.slice(0, 18).map(({ record, estimate }, idx) => {
                  const y = 42 + idx * 32;
                  const xLower = 250 + estimate.lower * 420;
                  const xUpper = 250 + estimate.upper * 420;
                  const xShrunk = 250 + estimate.shrunken * 420;
                  const color = bandColor(estimate.band);
                  const selected = selectedCell?.record.id === record.id;
                  const label = `${record.componentKind}:${record.componentId}`;
                  const truncLabel = label.length > 26 ? `${label.slice(0, 25)}…` : label;

                  return (
                    <g
                      key={record.id}
                      role="button"
                      tabIndex={0}
                      aria-pressed={selected}
                      aria-label={`${label} for ${record.conditions.taskType}: ${Math.round(estimate.lower * 100)} to ${Math.round(estimate.upper * 100)} percent, ${estimate.samples} samples, ${estimate.band}`}
                      className={styles.svgNodeGroup}
                      onClick={() => setSelectedId(record.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelectedId(record.id);
                        }
                      }}
                    >
                      <rect
                        className={styles.svgNodeRect}
                        x="4"
                        y={y - 13}
                        width="748"
                        height="26"
                        rx="5"
                        fill={selected ? 'var(--color-surface-2)' : 'transparent'}
                      />
                      <text
                        x="12"
                        y={y + 3}
                        fill={selected ? 'var(--color-text-1)' : 'var(--color-text-2)'}
                        fontSize="11"
                        fontFamily="var(--font-mono)"
                      >
                        {truncLabel}
                      </text>
                      <text
                        x="240"
                        y={y + 3}
                        textAnchor="end"
                        fill="var(--color-text-3)"
                        fontSize="10"
                        fontFamily="var(--font-mono)"
                      >
                        {humanizeToken(record.conditions.taskType)}
                      </text>

                      <line
                        x1={xLower}
                        y1={y}
                        x2={xUpper}
                        y2={y}
                        stroke={color}
                        strokeWidth={estimate.band === 'unknown' ? 2 : 3}
                        strokeDasharray={estimate.band === 'unknown' ? '3 3' : undefined}
                        strokeLinecap="round"
                      />
                      <line x1={xLower} y1={y - 5} x2={xLower} y2={y + 5} stroke={color} strokeWidth="1.5" />
                      <line x1={xUpper} y1={y - 5} x2={xUpper} y2={y + 5} stroke={color} strokeWidth="1.5" />

                      <circle
                        cx={xShrunk}
                        cy={y}
                        r={selected ? 4.5 : 3.5}
                        fill={color}
                        stroke="var(--color-surface-1)"
                        strokeWidth="1.5"
                      />

                      <text
                        x="744"
                        y={y + 3}
                        textAnchor="end"
                        fill="var(--color-text-2)"
                        fontSize="10"
                        fontFamily="var(--font-mono)"
                      >
                        n={estimate.samples} · {estimate.band}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            <div className={styles.vizMobile}>
              <div className={styles.mobileFlow}>
                {cells.slice(0, 18).map(({ record, estimate }) => {
                  const selected = selectedCell?.record.id === record.id;
                  const pct = Math.round(estimate.shrunken * 100);
                  return (
                    <button
                      key={record.id}
                      type="button"
                      aria-pressed={selected}
                      className={styles.mobileStageCard}
                      onClick={() => setSelectedId(record.id)}
                    >
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-xs text-[var(--color-text-1)] break-all">
                            {record.componentKind}:{record.componentId}
                          </span>
                          <span className="font-mono text-[11px] text-[var(--color-text-3)] shrink-0">
                            {humanizeToken(record.conditions.taskType)}
                          </span>
                        </div>
                        <div className={styles.progressTrack} aria-hidden="true">
                          <div className={styles.progressFill} style={{ width: `${Math.max(4, pct)}%` }} />
                        </div>
                        <p className="font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                          {Math.round(estimate.lower * 100)}–{Math.round(estimate.upper * 100)}% range · {estimate.samples} run(s) · {estimate.band}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <aside className={styles.graphInspector}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={selectedCell?.record.id ?? 'empty'}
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
                {selectedCell ? (
                  <div className="flex flex-col gap-3 text-xs">
                    <div>
                      <span className={styles.monoTag}>
                        {selectedCell.record.componentKind} · {selectedCell.estimate.band}
                      </span>
                      <h3 className="mt-1 text-sm font-semibold text-[var(--color-text-1)] break-all">
                        {selectedCell.record.componentId}
                      </h3>
                      <p className="mt-0.5 text-[var(--color-text-2)]">
                        Task: {humanizeToken(selectedCell.record.conditions.taskType)}
                        {selectedCell.record.conditions.projectId
                          ? ` · project ${selectedCell.record.conditions.projectId}`
                          : ''}
                      </p>
                    </div>

                    <dl className="grid grid-cols-2 gap-3 border-y border-[var(--color-border-1)] py-3 font-mono tabular-nums">
                      <div>
                        <dt className="text-[10px] text-[var(--color-text-3)]">SUCCESS RANGE</dt>
                        <dd className="mt-0.5 text-[var(--color-text-1)]">
                          {Math.round(selectedCell.estimate.lower * 100)}–{Math.round(selectedCell.estimate.upper * 100)}%
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] text-[var(--color-text-3)]">VERIFIED / RUNS</dt>
                        <dd className="mt-0.5 text-[var(--color-text-1)]">
                          {selectedCell.record.verifiedSuccesses}/{selectedCell.record.observations}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] text-[var(--color-text-3)]">AVG COST</dt>
                        <dd className="mt-0.5 text-[var(--color-text-1)]">
                          {selectedCell.estimate.costUsdPerRun === null
                            ? '—'
                            : `$${selectedCell.estimate.costUsdPerRun.toFixed(4)}`}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] text-[var(--color-text-3)]">AVG SPEED</dt>
                        <dd className="mt-0.5 text-[var(--color-text-1)]">
                          {selectedCell.estimate.latencyMsPerRun === null
                            ? '—'
                            : `${selectedCell.estimate.latencyMsPerRun} ms`}
                        </dd>
                      </div>
                    </dl>

                    <p className="leading-relaxed text-[var(--color-text-2)]">
                      {selectedCell.estimate.note}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-3)] font-mono">
                      {selectedCell.record.failures} failure(s) · {selectedCell.record.unverifiedRuns} unverified · Wilson 95% bound
                    </p>
                  </div>
                ) : null}
              </motion.div>
            </AnimatePresence>
          </aside>
        </div>
      </div>

      <div className={styles.splitHalf}>
        <section className={styles.surface}>
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>Summary by Component</h3>
            <span className={styles.sectionMeta}>{components.length} item(s)</span>
          </div>
          <ul className={`mt-3 ${styles.rowList}`}>
            {components.map((component) => (
              <li key={`${component.kind}:${component.componentId}`} className={styles.rowItem}>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono font-medium text-[var(--color-text-1)] break-all">
                    {component.kind}:{component.componentId}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                    {component.verified}/{component.observations} verified · {component.cells} context(s)
                  </span>
                </div>
                <p className="text-xs text-[var(--color-text-2)]">
                  Best at: {component.strongestTask ? humanizeToken(component.strongestTask) : 'unknown'} · Weakest at: {component.weakestTask ? humanizeToken(component.weakestTask) : 'unknown'}
                  {component.costUsdPerRun !== null ? ` · $${component.costUsdPerRun.toFixed(4)}/run` : ''}
                </p>
                <p className="text-[11px] text-[var(--color-text-3)]">{component.note}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className={styles.surfaceQuiet}>
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>Quality Check Reliability</h3>
            <span className={styles.sectionMeta}>{verifierStats.band}</span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--color-text-2)]">
            Measures how trustworthy automatic quality checks are, so faulty checks do not bias what APNI-X learns.
          </p>
          <dl className="mt-4 grid grid-cols-3 gap-3 border-t border-[var(--color-border-1)] pt-4 text-xs font-mono tabular-nums">
            <div>
              <dt className="text-[10px] text-[var(--color-text-3)]">CHECKED RUNS</dt>
              <dd className="mt-1 text-base font-semibold text-[var(--color-text-1)]">{verifierStats.checked}</dd>
            </div>
            <div>
              <dt className="text-[10px] text-[var(--color-text-3)]">FALSE PASS</dt>
              <dd className="mt-1 text-base font-semibold text-[var(--color-text-1)]">
                {verifierStats.falseAcceptanceRate === null
                  ? '—'
                  : `${Math.round(verifierStats.falseAcceptanceRate * 100)}%`}
              </dd>
            </div>
            <div>
              <dt className="text-[10px] text-[var(--color-text-3)]">FALSE FAIL</dt>
              <dd className="mt-1 text-base font-semibold text-[var(--color-text-1)]">
                {verifierStats.falseRejectionRate === null
                  ? '—'
                  : `${Math.round(verifierStats.falseRejectionRate * 100)}%`}
              </dd>
            </div>
          </dl>
          <p className="mt-3 text-[11px] text-[var(--color-text-3)]">{verifierStats.note}</p>
        </section>
      </div>
    </div>
  );
}
