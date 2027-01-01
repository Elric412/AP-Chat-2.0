import { ArrowRight, ShieldCheck } from 'lucide-react';
import {
  MODE_DESCRIPTIONS,
  formatMetaActionLabel,
  formatRelativeTime,
  humanizeToken,
  timelineFamily,
  type ApniObservatoryView,
  type ControlsSectionAnchor,
  type ObservatoryLens,
} from './apni-types';
import { LearningLoopViz } from './LearningLoopViz';
import { ObservatoryReveal, RollingCount, TapButton } from './MotionPrimitives';
import styles from './ApniObservatory.module.css';

interface ObservatoryOverviewProps {
  readonly view: ApniObservatoryView;
  readonly onNavigateLens: (lens: ObservatoryLens, anchor?: ControlsSectionAnchor) => void;
}

export function ObservatoryOverview({
  view,
  onNavigateLens,
}: ObservatoryOverviewProps): JSX.Element {
  const { overview, latest } = view;
  const modeInfo = MODE_DESCRIPTIONS[overview.mode];
  const adaptedLevers = latest ? latest.decisions.filter((d) => d.tier !== 'default') : [];
  const heldBackCount = latest
    ? latest.decisions.filter((d) => d.tier === 'default' || d.tier === 'weak_inferred').length
    : 0;
  const rankedCandidates = view.meta
    .toSorted((a, b) => (b.expectedInfoValue - b.cost - b.risk) - (a.expectedInfoValue - a.cost - a.risk));
  const topCandidate = rankedCandidates[0] ?? null;

  return (
    <div className="flex flex-col gap-6">
      <ObservatoryReveal index={0}>
        <section className={styles.telemetryStrip} aria-label="Observatory summary">
          <div className={styles.telemetryCell}>
            <span className={styles.telemetryLabel}>Saved preferences</span>
            <span className={styles.telemetryValue}>
              <RollingCount value={overview.beliefs.active} />
              <span className={styles.telemetrySub}>
                active · {overview.beliefs.explicit} direct
              </span>
            </span>
          </div>

          <div className={styles.telemetryCell}>
            <span className={styles.telemetryLabel}>Tracked capabilities</span>
            <span className={styles.telemetryValue}>
              <RollingCount value={overview.competenceCells} />
              <span className={styles.telemetrySub}>model &amp; tool records</span>
            </span>
          </div>

          <div className={styles.telemetryCell}>
            <span className={styles.telemetryLabel}>Proven connections</span>
            <span className={styles.telemetryValue}>
              <RollingCount value={overview.relationships.active} />
              <span className={styles.telemetrySub}>
                active · {overview.relationships.verified} proven
              </span>
            </span>
          </div>

          <div className={styles.telemetryCell}>
            <span className={styles.telemetryLabel}>Completed chats</span>
            <span className={styles.telemetryValue}>
              <RollingCount value={overview.episodes} />
              <span className={styles.telemetrySub}>
                {overview.verifiedEpisodes} verified · {overview.policies} rule snapshot{overview.policies === 1 ? '' : 's'}
              </span>
            </span>
          </div>
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={1}>
        <section className={styles.sectionBlock}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Adaptive Learning Loop</h2>
              <p className={styles.sectionDesc}>
                Five connected steps guide how APNI-X prepares each reply and learns afterwards. {modeInfo.summary}
              </p>
            </div>
            <TapButton type="button" variant="ghost" onClick={() => onNavigateLens('controls', 'guardrails')}>
              <span>How all 8 parts work</span>
              <ArrowRight size={13} aria-hidden="true" />
            </TapButton>
          </div>
          <LearningLoopViz view={view} onNavigateLens={onNavigateLens} />
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={2}>
        <div className={styles.splitHalf}>
          <section className={styles.surface}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>Next-Reply Rules</h2>
                <p className={styles.sectionDesc}>
                  Current working-style rules active on your next turn.
                </p>
              </div>
              <TapButton type="button" variant="ghost" onClick={() => onNavigateLens('controls', 'next-reply-rules')}>
                <span>Inspect &amp; manage</span>
                <ArrowRight size={13} aria-hidden="true" />
              </TapButton>
            </div>

            {latest === null ? (
              <div className="mt-4 space-y-2 text-xs text-[var(--color-text-2)]">
                <p className="font-medium text-[var(--color-text-1)]">No active reply rules yet</p>
                <p className="leading-relaxed">
                  APNI-X builds a locked rule snapshot when a chat starts. Send a message in Chat, Agent, Research, or Swarm to see the rules applied to that reply.
                </p>
              </div>
            ) : (
              <div className="mt-4 flex flex-col gap-3 text-xs">
                <div className={styles.inlineMeta}>
                  <span className={`font-mono ${styles.toneBrand}`}>v{latest.version}</span>
                  <span>·</span>
                  <span>{MODE_DESCRIPTIONS[latest.mode].label} mode</span>
                  <span>·</span>
                  <span>{formatRelativeTime(latest.createdAt)}</span>
                  <span>·</span>
                  <span>{adaptedLevers.length} personalized</span>
                  <span>·</span>
                  <span>{heldBackCount} standard</span>
                </div>

                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-[var(--color-border-1)] pt-3">
                  <div>
                    <dt className="text-[11px] text-[var(--color-text-3)]">Answer detail</dt>
                    <dd className="mt-0.5 font-mono text-xs text-[var(--color-text-1)]">
                      {humanizeToken(latest.interaction.detailLevel)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--color-text-3)]">Verification</dt>
                    <dd className="mt-0.5 font-mono text-xs text-[var(--color-text-1)]">
                      {humanizeToken(latest.verification.intensity)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--color-text-3)]">Memory depth</dt>
                    <dd className="mt-0.5 font-mono text-xs text-[var(--color-text-1)] tabular-nums">
                      {latest.context.retrievalDepth} · {latest.context.memoryBudgetChars} chars
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-[var(--color-text-3)]">Permission limit</dt>
                    <dd className="mt-0.5 font-mono text-xs text-[var(--color-text-1)]">
                      {humanizeToken(latest.constraints.authorizationCeiling)}
                    </dd>
                  </div>
                </dl>

                {latest.execution.withheldTools.length > 0 && (
                  <p className="text-[11px] text-[var(--color-warning-text)]">
                    Paused tools: <span className="font-mono">{latest.execution.withheldTools.join(', ')}</span>
                  </p>
                )}

                {latest.intelligence.recommendedModelId && (
                  <p className="text-[11px] text-[var(--color-text-2)]">
                    Best model fit: <span className="font-mono text-[var(--color-text-1)]">{latest.intelligence.recommendedModelId}</span>
                  </p>
                )}

                <p className="flex items-start gap-1.5 border-t border-[var(--color-border-1)] pt-2.5 text-[11px] text-[var(--color-text-3)]">
                  <ShieldCheck size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span>Personalization only shapes style and context — it can never widen tool or permission limits.</span>
                </p>
              </div>
            )}
          </section>

          <section className={styles.surface}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>How APNI-X Picks Actions</h2>
                <p className={styles.sectionDesc}>
                  Compares expected helpfulness against speed cost and risk before each reply.
                </p>
              </div>
              {topCandidate && (
                <span className={`${styles.monoTag} ${styles.toneBrand}`}>
                  top: {formatMetaActionLabel(topCandidate.action)}
                </span>
              )}
            </div>

            <div className={`${styles.metaTableDesktop} mt-3`}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Approach</th>
                    <th className="text-right">Value</th>
                    <th className="text-right">Cost</th>
                    <th className="text-right">Risk</th>
                    <th className="text-right">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {rankedCandidates.slice(0, 6).map((candidate) => {
                    const net = candidate.expectedInfoValue - candidate.cost - candidate.risk;
                    const isTop = topCandidate?.action === candidate.action;
                    return (
                      <tr key={candidate.action}>
                        <td>
                          <div className="flex items-center gap-2">
                            <span
                              className={`${styles.statusDot} ${isTop ? styles.toneBrand : styles.toneSuccess}`}
                              aria-hidden="true"
                            />
                            <div className="min-w-0">
                              <span className="block text-xs font-medium text-[var(--color-text-1)]">
                                {formatMetaActionLabel(candidate.action)}
                              </span>
                              <span className="block font-mono text-[10px] text-[var(--color-text-3)]">
                                {candidate.action}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td className="text-right font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                          {candidate.expectedInfoValue.toFixed(2)}
                        </td>
                        <td className="text-right font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                          {candidate.cost.toFixed(2)}
                        </td>
                        <td className="text-right font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                          {candidate.risk.toFixed(2)}
                        </td>
                        <td
                          className={`text-right font-mono text-[11px] tabular-nums ${
                            net >= 0 ? styles.toneSuccess : styles.toneMuted
                          }`}
                        >
                          {net >= 0 ? `+${net.toFixed(2)}` : net.toFixed(2)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <ul className={`${styles.metaMobileList} mt-3 divide-y divide-[var(--color-border-1)]`}>
              {rankedCandidates.slice(0, 6).map((candidate) => {
                const net = candidate.expectedInfoValue - candidate.cost - candidate.risk;
                const isTop = topCandidate?.action === candidate.action;
                return (
                  <li key={candidate.action} className="py-2.5 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`${styles.statusDot} ${isTop ? styles.toneBrand : styles.toneSuccess}`}
                          aria-hidden="true"
                        />
                        <span className="text-xs font-medium text-[var(--color-text-1)]">
                          {formatMetaActionLabel(candidate.action)}
                        </span>
                      </div>
                      <span className={`font-mono text-[11px] tabular-nums ${net >= 0 ? styles.toneSuccess : styles.toneMuted}`}>
                        score {net >= 0 ? `+${net.toFixed(2)}` : net.toFixed(2)}
                      </span>
                    </div>
                    <div className="mt-1 grid grid-cols-3 gap-2 font-mono text-[11px] text-[var(--color-text-3)] tabular-nums">
                      <span>val {candidate.expectedInfoValue.toFixed(2)}</span>
                      <span>cost {candidate.cost.toFixed(2)}</span>
                      <span>risk {candidate.risk.toFixed(2)}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
      </ObservatoryReveal>

      <ObservatoryReveal index={3}>
        <div className={styles.splitHalf}>
          <section className={styles.surface}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>Recent Activity</h2>
                <p className={styles.sectionDesc}>Latest preference updates, rule snapshots, and learning notes.</p>
              </div>
              <TapButton type="button" variant="ghost" onClick={() => onNavigateLens('evolution')}>
                <span>Open activity</span>
                <ArrowRight size={13} aria-hidden="true" />
              </TapButton>
            </div>
            {view.timeline.length === 0 ? (
              <p className="mt-4 text-xs text-[var(--color-text-2)]">
                No updates recorded yet. Mode switches, saved preferences, and completed chats appear here automatically.
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-[var(--color-border-1)] text-xs">
                {view.timeline.slice(0, 5).map((entry) => (
                  <li key={entry.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <p className="font-medium text-[var(--color-text-1)] leading-snug">{entry.summary}</p>
                      <span className="font-mono text-[11px] text-[var(--color-text-3)] tabular-nums whitespace-nowrap">
                        {timelineFamily(entry.kind)} · {formatRelativeTime(entry.at)}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--color-text-2)]">{entry.detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.surfaceQuiet}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>Watchlist &amp; Status</h2>
                <p className={styles.sectionDesc}>Items waiting for review or additional chat runs.</p>
              </div>
              <TapButton type="button" variant="ghost" onClick={() => onNavigateLens('field')}>
                <span>Open connections</span>
                <ArrowRight size={13} aria-hidden="true" />
              </TapButton>
            </div>

            <div className="mt-3">
              <div className={styles.kvRow}>
                <span className="text-[var(--color-text-2)]">Preferences needing review</span>
                <span className={`font-mono tabular-nums ${overview.beliefs.disputed > 0 ? styles.toneWarning : styles.toneMuted}`}>
                  {overview.beliefs.disputed}
                </span>
              </div>
              <div className={styles.kvRow}>
                <span className="text-[var(--color-text-2)]">Suggested improvements waiting</span>
                <span className={`font-mono tabular-nums ${overview.proposals.candidate > 0 ? styles.toneBrand : styles.toneMuted}`}>
                  {overview.proposals.candidate}
                </span>
              </div>
              <div className={styles.kvRow}>
                <span className="text-[var(--color-text-2)]">Recurring pain points</span>
                <span className={`font-mono tabular-nums ${overview.friction > 0 ? styles.toneError : styles.toneMuted}`}>
                  {overview.friction}
                </span>
              </div>
              <div className={styles.kvRow}>
                <span className="text-[var(--color-text-2)]">Saved workflows (active / total)</span>
                <span className="font-mono tabular-nums whitespace-nowrap text-[var(--color-text-1)]">
                  {overview.recipes.active} / {overview.recipes.total}
                </span>
              </div>
              <div className={`${styles.kvRow} ${styles.kvRowStack}`}>
                <span className="text-[var(--color-text-2)]">Proactive tip status</span>
                <span className="text-xs text-[var(--color-text-1)]">
                  {view.suggestions.length > 0 ? view.suggestions[0].title : 'Quiet — nothing urgent'}
                </span>
              </div>
            </div>
          </section>
        </div>
      </ObservatoryReveal>
    </div>
  );
}
