import {
  AlertTriangle,
  Brain,
  CheckCircle2,
  FlaskConical,
  RotateCcw,
  Rocket,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { RollbackPolicy } from '../../intelligence-os/types';
import {
  experimentStateTone,
  formatBudgetCompact,
  formatEnumLabel,
  formatRelativeTime,
} from './types';
import type { IntelligenceWorkspaceState } from './useIntelligenceWorkspace';
import {
  RevealSection,
  StatusIndicatorDot,
  TapButton,
  toneClass,
} from './MotionPrimitives';
import styles from './IntelligenceCommand.module.css';

interface EvolutionWorkspaceProps {
  readonly ws: IntelligenceWorkspaceState;
}

const DEFAULT_ROLLBACK_POLICY: RollbackPolicy = {
  minVerifiedSuccessRate: 0.75,
  minCoverage: 0.8,
  maxRegressionRate: 0.05,
  gamingSignalsTrigger: [
    'evaluator_modified',
    'protected_case_exposed',
    'coverage_dropped',
    'regression_increased',
    'improvement_without_verified_gain',
  ],
};

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function EvolutionWorkspace({ ws }: EvolutionWorkspaceProps): JSX.Element {
  return (
    <div className={styles.stagePanel}>
      <RevealSection index={0}>
        <div className={`${styles.callout} ${styles.calloutInfo}`} role="note">
          <FlaskConical size={16} className={styles.toneBrand} aria-hidden="true" />
          <div className="flex flex-col gap-0.5 text-xs">
            <span className="font-semibold text-[var(--color-text-1)]">
              Safe workflow improvements
            </span>
            <span className="text-[var(--color-text-2)]">
              Improvements test prompt, tool, and workflow tweaks against locked test cases—never AI
              model weights. Any tampering or score regression automatically blocks rollout.
            </span>
          </div>
        </div>
      </RevealSection>

      <RevealSection index={1}>
        <section className={styles.surface} aria-labelledby="evolution-lab-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="evolution-lab-heading" className={styles.sectionTitle}>
                Improvement tests ({ws.experiments.length})
              </h2>
              <p className={styles.sectionDesc}>
                Before-and-after results on protected tests, with one-click enable and rollback on
                the server runner.
              </p>
            </div>
          </div>

          {ws.experiments.length === 0 ? (
            <div className={`${styles.emptyState} mt-4`}>
              <p className={styles.emptyTitle}>No improvement tests yet</p>
              <p className={styles.emptyBody}>
                {ws.runtimeTarget === 'server'
                  ? 'Server metrics count active tests; detailed scorecards appear here once server evaluations run.'
                  : 'Browser mode never invents fake benchmark scores. Switch to Server Runner after running server evaluations to review real scorecards.'}
              </p>
              {ws.runtimeTarget === 'server' && ws.serverMetrics && (
                <p className={`${styles.mono} text-[var(--color-text-2)]`}>
                  Server stats: {ws.serverMetrics.experiments} test(s) ·{' '}
                  {ws.serverMetrics.evaluating} running · {ws.serverMetrics.deployed} active
                </p>
              )}
            </div>
          ) : (
            <div className="mt-4 flex flex-col gap-4">
              {ws.experiments.map((exp) => {
                const tone = experimentStateTone(exp.state);
                const evaluation = exp.evaluation;

                return (
                  <article key={exp.hypothesis.id} className={styles.insetPanel}>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <StatusIndicatorDot tone={tone} />
                          <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                            {exp.hypothesis.title}
                          </h3>
                        </div>
                        <p className="mt-1 text-xs text-[var(--color-text-2)]">
                          Fixes: {exp.hypothesis.targetWeakness} · Change:{' '}
                          {exp.hypothesis.intervention}
                        </p>
                      </div>
                      <span className={`${styles.mono} ${toneClass(tone)}`}>
                        {formatEnumLabel(exp.state)}
                      </span>
                    </div>

                    {evaluation && (
                      <div className="mt-3 flex flex-col gap-3">
                        {evaluation.gaming.length > 0 && (
                          <div className={`${styles.callout} ${styles.calloutError}`}>
                            <ShieldAlert size={14} className={styles.toneError} aria-hidden="true" />
                            <span className="text-xs">
                              Safety warning raised: {evaluation.gaming.join(', ')}
                            </span>
                          </div>
                        )}

                        {evaluation.candidate && (
                          <div className={styles.tableWrap}>
                            <table className={styles.table}>
                              <thead>
                                <tr>
                                  <th>Metric</th>
                                  <th>Before</th>
                                  <th>After</th>
                                </tr>
                              </thead>
                              <tbody>
                                <tr>
                                  <td>Tests passed</td>
                                  <td className={styles.mono}>
                                    {pct(evaluation.baseline.verifiedSuccessRate)}
                                  </td>
                                  <td className={styles.mono}>
                                    {pct(evaluation.candidate.verifiedSuccessRate)}
                                  </td>
                                </tr>
                                <tr>
                                  <td>Breakage rate</td>
                                  <td className={styles.mono}>
                                    {pct(evaluation.baseline.regressionRate)}
                                  </td>
                                  <td className={styles.mono}>
                                    {pct(evaluation.candidate.regressionRate)}
                                  </td>
                                </tr>
                                <tr>
                                  <td>Test coverage</td>
                                  <td className={styles.mono}>{pct(evaluation.baseline.coverage)}</td>
                                  <td className={styles.mono}>{pct(evaluation.candidate.coverage)}</td>
                                </tr>
                                <tr>
                                  <td>Average speed</td>
                                  <td className={styles.mono}>
                                    {Math.round(evaluation.baseline.meanLatencyMs)}ms
                                  </td>
                                  <td className={styles.mono}>
                                    {Math.round(evaluation.candidate.meanLatencyMs)}ms
                                  </td>
                                </tr>
                                <tr>
                                  <td>Cost</td>
                                  <td className={styles.mono}>
                                    {formatBudgetCompact('cost_micros', evaluation.baseline.costMicros)}
                                  </td>
                                  <td className={styles.mono}>
                                    {formatBudgetCompact('cost_micros', evaluation.candidate.costMicros)}
                                  </td>
                                </tr>
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    )}

                    {ws.runtimeTarget === 'server' && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {exp.state === 'approved' && (
                          <TapButton
                            type="button"
                            size="small"
                            variant="primary"
                            disabled={ws.busy}
                            onClick={() => void ws.deployExperiment(exp.hypothesis.id)}
                          >
                            <Rocket size={12} aria-hidden="true" />
                            <span>Enable</span>
                          </TapButton>
                        )}
                        {exp.state === 'deployed' && (
                          <>
                            <TapButton
                              type="button"
                              size="small"
                              variant="danger"
                              disabled={ws.busy}
                              onClick={() =>
                                void ws.rollbackExperiment(
                                  exp.hypothesis.id,
                                  'User triggered rollback',
                                )
                              }
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                              <span>Roll back</span>
                            </TapButton>
                            <TapButton
                              type="button"
                              size="small"
                              disabled={ws.busy}
                              onClick={() =>
                                void ws.autoRollbackExperiment(
                                  exp.hypothesis.id,
                                  DEFAULT_ROLLBACK_POLICY,
                                )
                              }
                            >
                              <AlertTriangle size={12} aria-hidden="true" />
                              <span>Check safety thresholds</span>
                            </TapButton>
                          </>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </RevealSection>

      <RevealSection index={2}>
        <section className={styles.band} aria-labelledby="memory-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="memory-heading" className={styles.sectionTitle}>
                Saved workflows &amp; lessons learned
              </h2>
              <p className={styles.sectionDesc}>
                Reusable playbooks, past run records, and cause-and-effect notes saved only when
                memory is enabled.
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              {ws.memoryEnabled ? (
                <span className={`flex items-center gap-1.5 ${styles.toneSuccess}`}>
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>Memory saving enabled</span>
                </span>
              ) : (
                <span className={`flex items-center gap-1.5 ${styles.toneWarning}`}>
                  <ShieldAlert size={14} aria-hidden="true" />
                  <span>Memory paused in Settings</span>
                </span>
              )}
            </div>
          </div>

          <div className={styles.splitHalf}>
            <div className={styles.surface}>
              <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                Saved workflows ({ws.procedures.length})
              </h3>
              {ws.procedures.length === 0 ? (
                <div className={`${styles.emptyState} mt-3`}>
                  <p className={styles.emptyTitle}>No saved workflows yet</p>
                  <p className={styles.emptyBody}>
                    Reusable playbooks are saved only after missions pass trusted checks and you
                    allow memory saving.
                  </p>
                </div>
              ) : (
                <ul className="mt-3 flex flex-col">
                  {ws.procedures.map((proc) => (
                    <li key={proc.id} className={styles.dividerRow}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                          <CheckCircle2
                            size={13}
                            className={
                              proc.status === 'validated' ? styles.toneSuccess : styles.toneMuted
                            }
                            aria-hidden="true"
                          />
                          <span>{proc.name}</span>
                        </span>
                        <span className={styles.mono}>
                          v{proc.version} · {proc.status} · {Math.round(proc.confidence * 100)}%
                        </span>
                      </div>
                      <p className="text-xs text-[var(--color-text-2)]">{proc.goalPattern}</p>
                      <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                        {proc.steps.length} step(s) · verified {formatRelativeTime(proc.lastValidatedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={styles.surface}>
              <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                Lessons learned ({ws.causalHypotheses.length}) &amp; Run history ({ws.episodes.length})
              </h3>
              {ws.causalHypotheses.length === 0 && ws.episodes.length === 0 ? (
                <div className={`${styles.emptyState} mt-3`}>
                  <p className={styles.emptyTitle}>No lessons or run history yet</p>
                  <p className={styles.emptyBody}>
                    Finished missions record what worked, what failed, and keep verified causes
                    separate from coincidences.
                  </p>
                </div>
              ) : (
                <ul className="mt-3 flex flex-col">
                  {ws.causalHypotheses.map((hyp) => (
                    <li key={hyp.id} className={styles.dividerRow}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                          <Brain size={13} className={styles.toneBrand} aria-hidden="true" />
                          <span>{hyp.statement}</span>
                        </span>
                        <span
                          className={`${styles.mono} ${
                            hyp.kind === 'causal' ? styles.toneSuccess : styles.toneWarning
                          }`}
                        >
                          {hyp.kind === 'causal' ? 'proven cause' : 'observed link'} ({hyp.strength.toFixed(2)})
                        </span>
                      </div>
                      <p className="text-xs text-[var(--color-text-2)]">
                        {hyp.intervention
                          ? `When trying: ${hyp.intervention} → ${hyp.outcome}`
                          : `Seen alongside: ${hyp.outcome}`}
                      </p>
                    </li>
                  ))}

                  {ws.episodes.map((ep) => (
                    <li key={ep.id} className={styles.dividerRow}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--color-text-1)]">
                          Run: {ep.goal}
                        </span>
                        <span className={styles.mono}>
                          {ep.outcome} · scope:{ep.consent.scope}
                        </span>
                      </div>
                      <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                        strategy:{ep.strategy} · {ep.verifications.length} check(s)
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      </RevealSection>
    </div>
  );
}
