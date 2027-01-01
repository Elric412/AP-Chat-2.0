import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { CheckCircle2, Play, Sparkles, XCircle } from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type { ApniEngine } from '../../apni/engine';
import type { ProposalEvaluation } from '../../apni/types';
import {
  formatDateTime,
  formatRelativeTime,
  humanizeToken,
  type ApniObservatoryView,
} from './apni-types';
import {
  DisclosureChevron,
  GridDisclosure,
  ObservatoryReveal,
  TapButton,
} from './MotionPrimitives';
import { FrictionRadarViz, LearningTimelineViz } from './TimelineAndFrictionViz';
import styles from './ApniObservatory.module.css';

interface EvolutionViewProps {
  readonly view: ApniObservatoryView;
  readonly engine: ApniEngine;
  readonly userId: string;
  readonly refresh: () => void;
  readonly onNotify: (message: string) => void;
}

export function EvolutionView({
  view,
  engine,
  userId,
  refresh,
  onNotify,
}: EvolutionViewProps): JSX.Element {
  const [consolidationNote, setConsolidationNote] = useState<string | null>(null);
  const [evaluatingId, setEvaluatingId] = useState<string | null>(null);
  const [evalMethod, setEvalMethod] = useState<ProposalEvaluation['method']>('replay');
  const [evalBaseline, setEvalBaseline] = useState('0.65');
  const [evalCandidate, setEvalCandidate] = useState('0.80');
  const [evalSamples, setEvalSamples] = useState('12');
  const [expandedEpisodeId, setExpandedEpisodeId] = useState<string | null>(null);
  const reduced = Boolean(useReducedMotion());
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  const windowTarget = Math.max(1, view.learningPolicy.consolidationWindow);
  const queueRatio = Math.min(100, Math.round((view.episodesSinceConsolidation / windowTarget) * 100));

  return (
    <div className="flex flex-col gap-6">
      <ObservatoryReveal index={0}>
        <section className={styles.surface}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Pattern Review Queue</h2>
              <p className={styles.sectionDesc}>
                Recent chats wait here until a batch finishes or you run a review now. Reviews only draft ideas — nothing changes automatically without proof or your approval.
              </p>
            </div>
            <TapButton
              type="button"
              variant="primary"
              onClick={() => {
                const res = engine.consolidate(userId);
                setConsolidationNote(res.note);
                refresh();
                onNotify(`Review finished: ${res.note}`);
              }}
            >
              <Play size={12} aria-hidden="true" />
              <span>Run pattern review</span>
            </TapButton>
          </div>

          <div className="mt-4 flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[var(--color-text-2)]">
                Chats since last review
              </span>
              <span className="font-mono text-[var(--color-text-1)] tabular-nums">
                {view.episodesSinceConsolidation} / {windowTarget} ({queueRatio}%)
              </span>
            </div>
            <div className={styles.progressTrack} role="progressbar" aria-valuenow={queueRatio} aria-valuemin={0} aria-valuemax={100}>
              <div className={styles.progressFill} style={{ width: `${queueRatio}%` }} />
            </div>
            <AnimatePresence initial={false}>
              {consolidationNote && (
                <motion.p
                  key={consolidationNote}
                  className="font-mono text-[11px] text-[var(--color-brand-text)]"
                  initial={isInstant ? false : { opacity: 0, y: 3 }}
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
                  {consolidationNote}
                </motion.p>
              )}
            </AnimatePresence>
          </div>
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={1}>
        <LearningTimelineViz entries={view.timeline} />
      </ObservatoryReveal>

      <ObservatoryReveal index={2}>
        <FrictionRadarViz view={view} />
      </ObservatoryReveal>

      <ObservatoryReveal index={3}>
        <div className={styles.splitHalf}>
          <section className={styles.surface}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>Suggested Improvements</h2>
                <p className={styles.sectionDesc}>
                  Ideas generated after repeated patterns or recurring pain points.
                </p>
              </div>
              <span className={styles.monoTag}>{view.proposals.length} total</span>
            </div>

            {view.proposals.length === 0 ? (
              <p className="mt-3 text-xs text-[var(--color-text-2)]">
                No suggestions yet. Ideas appear once consistent patterns build up across several chats.
              </p>
            ) : (
              <ul className={`${styles.rowList} mt-3`}>
                {view.proposals.map((proposal) => {
                  const isEvalOpen = evaluatingId === proposal.id;
                  const canDecide = proposal.status === 'candidate' || proposal.status === 'evaluating';
                  const statusTone =
                    proposal.status === 'promoted'
                      ? styles.toneSuccess
                      : proposal.status === 'rejected'
                        ? styles.toneError
                        : styles.toneWarning;

                  return (
                    <li key={proposal.id} className={styles.rowItem}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--color-text-1)]">{proposal.title}</span>
                        <span className={`font-mono text-[11px] ${statusTone}`}>{proposal.status}</span>
                      </div>
                      <p className="text-xs text-[var(--color-text-2)]">{proposal.hypothesis}</p>
                      <p className="text-[11px] text-[var(--color-text-3)]">{proposal.intervention}</p>
                      <p className="font-mono text-[11px] text-[var(--color-text-3)] tabular-nums">
                        {proposal.sampleCount} chat(s) · {Math.round(proposal.confidence * 100)}% confident · {proposal.evaluations.length} check(s)
                      </p>

                      {canDecide && (
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <TapButton
                            type="button"
                            variant="primary"
                            onClick={() => {
                              engine.promoteProposal(proposal.id, userId, 'approved from Control Center');
                              refresh();
                              onNotify(`Approved suggestion: ${proposal.title}`);
                            }}
                          >
                            <CheckCircle2 size={12} aria-hidden="true" />
                            <span>Approve</span>
                          </TapButton>
                          <TapButton
                            type="button"
                            onClick={() => {
                              engine.rejectProposal(proposal.id, userId, 'dismissed from Control Center');
                              refresh();
                              onNotify(`Dismissed suggestion: ${proposal.title}`);
                            }}
                          >
                            <XCircle size={12} aria-hidden="true" />
                            <span>Dismiss</span>
                          </TapButton>
                          <TapButton
                            type="button"
                            variant="ghost"
                            aria-expanded={isEvalOpen}
                            onClick={() => setEvaluatingId(isEvalOpen ? null : proposal.id)}
                          >
                            <span>Test score</span>
                            <DisclosureChevron open={isEvalOpen} />
                          </TapButton>
                        </div>
                      )}

                      <GridDisclosure open={isEvalOpen}>
                        <form
                          className={`${styles.insetPanel} mt-2 grid gap-2 text-xs sm:grid-cols-2`}
                          onSubmit={(event) => {
                            event.preventDefault();
                            const res = engine.evaluateProposal(proposal.id, userId, {
                              method: evalMethod,
                              baselineScore: Number(evalBaseline) || 0,
                              candidateScore: Number(evalCandidate) || 0,
                              samples: Math.max(1, Number(evalSamples) || 1),
                            });
                            setEvaluatingId(null);
                            refresh();
                            onNotify(res.reason);
                          }}
                        >
                          <label className="flex flex-col gap-1 text-[11px] text-[var(--color-text-2)]">
                            <span>Test method</span>
                            <select
                              className={styles.field}
                              value={evalMethod}
                              onChange={(event) => setEvalMethod(event.target.value as ProposalEvaluation['method'])}
                            >
                              <option value="replay">replay</option>
                              <option value="paired_comparison">paired comparison</option>
                              <option value="holdout">holdout</option>
                              <option value="rule_check">rule check</option>
                              <option value="human">human</option>
                            </select>
                          </label>
                          <label className="flex flex-col gap-1 text-[11px] text-[var(--color-text-2)]">
                            <span>Trials</span>
                            <input
                              type="number"
                              min={1}
                              className={styles.field}
                              value={evalSamples}
                              onChange={(event) => setEvalSamples(event.target.value)}
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-[11px] text-[var(--color-text-2)]">
                            <span>Baseline score</span>
                            <input
                              type="number"
                              step="0.01"
                              min={0}
                              max={1}
                              className={styles.field}
                              value={evalBaseline}
                              onChange={(event) => setEvalBaseline(event.target.value)}
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-[11px] text-[var(--color-text-2)]">
                            <span>New score</span>
                            <input
                              type="number"
                              step="0.01"
                              min={0}
                              max={1}
                              className={styles.field}
                              value={evalCandidate}
                              onChange={(event) => setEvalCandidate(event.target.value)}
                            />
                          </label>
                          <div className="sm:col-span-2 flex justify-end gap-2">
                            <TapButton type="button" variant="ghost" onClick={() => setEvaluatingId(null)}>
                              Cancel
                            </TapButton>
                            <TapButton type="submit" variant="primary">
                              Save test result
                            </TapButton>
                          </div>
                        </form>
                      </GridDisclosure>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <div className="flex flex-col gap-6 min-w-0">
            <section className={styles.surface}>
              <div className={styles.sectionHeader}>
                <div>
                  <h2 className={styles.sectionTitle}>Saved Workflows</h2>
                  <p className={styles.sectionDesc}>
                    Repeatable tool and skill mixes promoted only after proven results.
                  </p>
                </div>
                <span className={styles.monoTag}>{view.recipes.length} saved</span>
              </div>

              {view.recipes.length === 0 ? (
                <p className="mt-3 text-xs text-[var(--color-text-2)]">
                  No saved workflows yet. Workflows appear once the same model, skill, and tool mix succeeds repeatedly.
                </p>
              ) : (
                <ul className={`${styles.rowList} mt-3`}>
                  {view.recipes.map((recipe) => (
                    <li key={recipe.id} className={styles.rowItem}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--color-text-1)]">{recipe.name}</span>
                        <span className={`font-mono text-[11px] ${recipe.status === 'active' ? styles.toneSuccess : styles.toneBrand}`}>
                          {recipe.status}
                        </span>
                      </div>
                      <p className="font-mono text-[11px] text-[var(--color-text-2)] tabular-nums">
                        {recipe.successes} succeeded · {recipe.failures} failed · {Math.round(recipe.confidence * 100)}% confident · {recipe.components.topology}
                      </p>
                      <p className="text-[11px] text-[var(--color-text-2)]">
                        Skills: {recipe.components.skills.join(', ') || 'none'} · Tools: {recipe.components.tools.join(', ') || 'none'} · Check: {recipe.components.verification}
                      </p>
                      <p className="text-[11px] text-[var(--color-text-3)]">{recipe.compatibilityNote}</p>
                      {recipe.status !== 'active' && recipe.status !== 'rejected' && (
                        <div className="mt-1">
                          <TapButton
                            type="button"
                            onClick={() => {
                              engine.promoteRecipe(recipe.id, userId, {
                                samples: Math.max(recipe.successes, 0),
                                successes: recipe.successes,
                                failures: recipe.failures,
                              });
                              refresh();
                              onNotify(`Checked workflow ${recipe.name}`);
                            }}
                          >
                            Check readiness
                          </TapButton>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className={styles.surface}>
              <div className={styles.sectionHeader}>
                <div>
                  <h2 className={styles.sectionTitle}>Helpful Tips</h2>
                  <p className={styles.sectionDesc}>
                    Shows at most one timely tip at a time so APNI-X never gets in your way.
                  </p>
                </div>
                <Sparkles size={14} className="text-[var(--color-text-3)]" aria-hidden="true" />
              </div>

              {view.suggestions.length === 0 ? (
                <p className="mt-3 text-xs text-[var(--color-text-2)]">
                  Quiet right now — nothing urgent needs your attention.
                </p>
              ) : (
                <ul className={`${styles.rowList} mt-3`}>
                  {view.suggestions.map((suggestion) => (
                    <li key={suggestion.id} className={styles.rowItem}>
                      <p className="text-xs font-medium text-[var(--color-text-1)]">{suggestion.title}</p>
                      <p className="text-xs text-[var(--color-text-2)]">{suggestion.detail}</p>
                      <p className="font-mono text-[11px] text-[var(--color-text-3)] tabular-nums">
                        score {suggestion.score.toFixed(2)} · value {suggestion.expectedBenefit.toFixed(2)} · cost {suggestion.interruptionCost.toFixed(2)}
                      </p>
                      <div className="mt-1">
                        <TapButton
                          type="button"
                          onClick={() => {
                            engine.dismissSuggestion(userId, suggestion.id);
                            refresh();
                            onNotify('Tip hidden permanently');
                          }}
                        >
                          Hide permanently
                        </TapButton>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </ObservatoryReveal>

      <ObservatoryReveal index={4}>
        <section className={styles.surface}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Completed Chats</h2>
              <p className={styles.sectionDesc}>
                Outcome summaries from finished turns — full chat transcripts are never saved here.
              </p>
            </div>
            <span className={styles.monoTag}>{view.episodes.length} recorded</span>
          </div>

          {view.episodes.length === 0 ? (
            <p className="mt-3 text-xs text-[var(--color-text-2)]">
              No completed chats recorded yet.
            </p>
          ) : (
            <ul className={`${styles.rowList} mt-3`}>
              {view.episodes.slice(0, 20).map((ep) => {
                const open = expandedEpisodeId === ep.id;
                const statusLabel = ep.outcome.userCorrected
                  ? 'corrected'
                  : ep.outcome.verified
                    ? 'verified'
                    : ep.outcome.completed
                      ? 'completed'
                      : 'incomplete';
                const statusTone = ep.outcome.userCorrected
                  ? styles.toneWarning
                  : ep.outcome.verified
                    ? styles.toneSuccess
                    : styles.toneMuted;

                return (
                  <li key={ep.id} className={styles.rowItem}>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="font-mono text-[11px] text-[var(--color-text-1)]">
                          {ep.surface} · {humanizeToken(ep.taskType)}
                        </span>
                        <span className={styles.inlineMeta}>
                          <span className={statusTone}>{statusLabel}</span>
                          <span>·</span>
                          <span>rules v{ep.policyVersion}</span>
                          <span>·</span>
                          <span>{ep.components.strategy}</span>
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] text-[var(--color-text-3)] tabular-nums">
                          {formatRelativeTime(ep.endedAt)}
                        </span>
                        <TapButton
                          type="button"
                          variant="ghost"
                          aria-expanded={open}
                          onClick={() => setExpandedEpisodeId(open ? null : ep.id)}
                        >
                          <span>Details</span>
                          <DisclosureChevron open={open} />
                        </TapButton>
                      </div>
                    </div>

                    <GridDisclosure open={open}>
                      <div className={`${styles.insetPanel} mt-2 grid gap-2 text-[11px] sm:grid-cols-3`}>
                        <div>
                          <span className="text-[var(--color-text-3)]">Model &amp; Style</span>
                          <p className="font-mono text-[var(--color-text-1)]">
                            {ep.components.modelId ?? 'none'} ({ep.components.profileId ?? 'default'})
                          </p>
                        </div>
                        <div>
                          <span className="text-[var(--color-text-3)]">Check &amp; Tokens</span>
                          <p className="font-mono text-[var(--color-text-1)] tabular-nums">
                            {humanizeToken(ep.outcome.verificationMethod)} · {ep.outcome.tokens} tok
                          </p>
                        </div>
                        <div>
                          <span className="text-[var(--color-text-3)]">Speed &amp; Cost</span>
                          <p className="font-mono text-[var(--color-text-1)] tabular-nums">
                            {ep.outcome.latencyMs}ms · ${ep.outcome.costUsd.toFixed(4)} · {formatDateTime(ep.endedAt)}
                          </p>
                        </div>
                        {ep.components.tools.length > 0 && (
                          <div className="sm:col-span-3">
                            <span className="text-[var(--color-text-3)]">Tools used: </span>
                            <span className="font-mono text-[var(--color-text-2)]">
                              {ep.components.tools.join(', ')}
                            </span>
                          </div>
                        )}
                      </div>
                    </GridDisclosure>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </ObservatoryReveal>
    </div>
  );
}
