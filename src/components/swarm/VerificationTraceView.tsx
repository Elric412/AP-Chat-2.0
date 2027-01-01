import { useId, useMemo, useState } from 'react';
import {
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  ChevronDown,
  ChevronRight,
  Sparkles,
  Scale,
  DollarSign,
  Clock,
} from 'lucide-react';
import type { ReviewVerdict } from '../../types/swarm/verification';
import styles from './VerificationTraceView.module.css';

interface VerificationTraceViewProps {
  verdicts: Record<string, ReviewVerdict>;
  nodeTitles?: Record<string, string>;
}

const STATUS_LABELS: Record<string, string> = {
  accepted: 'Accepted',
  accept: 'Accepted',
  needs_followup: 'Follow-up',
  insufficient_evidence: 'Low evidence',
  contradictory: 'Contradictory',
  needs_replan: 'Replan',
  rejected: 'Rejected',
  reject: 'Rejected',
};

const METHOD_LABELS: Record<string, string> = {
  token_logprob_expectation: 'Logprobs',
  structured_distribution: 'Distribution',
  heuristic_deterministic: 'Heuristic',
  fallback_calibrated: 'Fallback',
};

type VerdictTone = 'accepted' | 'warning' | 'rejected';

function getVerdictTone(verdict: ReviewVerdict): VerdictTone {
  if (verdict.unverified) return 'warning';
  switch (verdict.status) {
    case 'accepted':
      return 'accepted';
    case 'needs_followup':
    case 'insufficient_evidence':
      return 'warning';
    case 'contradictory':
    case 'rejected':
    case 'needs_replan':
    default:
      return 'rejected';
  }
}

function formatStatusLabel(raw: string): string {
  const mapped = STATUS_LABELS[raw];
  if (mapped) return mapped;
  const cleaned = raw.replace(/_/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : 'Unknown';
}

function formatMethodLabel(raw?: string): string {
  if (!raw) return 'Calibrated';
  return METHOD_LABELS[raw] ?? raw.replace(/_/g, ' ');
}

function clampScorePct(score?: number): number {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score * 100)));
}

export function VerificationTraceView({ verdicts, nodeTitles = {} }: VerificationTraceViewProps): JSX.Element {
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({});
  const baseId = useId();

  const taskIds = useMemo(() => Object.keys(verdicts || {}), [verdicts]);

  const summary = useMemo(() => {
    let accepted = 0;
    let followup = 0;
    let unverified = 0;
    let rejected = 0;
    let scoreSum = 0;
    let scoreCount = 0;

    for (const taskId of taskIds) {
      const verdict = verdicts[taskId];
      if (verdict.unverified) {
        unverified++;
      } else {
        const tone = getVerdictTone(verdict);
        if (tone === 'accepted') accepted++;
        else if (tone === 'warning') followup++;
        else rejected++;
      }

      if (typeof verdict.overallScore === 'number' && Number.isFinite(verdict.overallScore)) {
        scoreSum += verdict.overallScore;
        scoreCount++;
      }
    }

    return {
      accepted,
      followup,
      unverified,
      rejected,
      avgPct: scoreCount > 0 ? clampScorePct(scoreSum / scoreCount) : null,
    };
  }, [taskIds, verdicts]);

  const toggleExpand = (taskId: string) => {
    setExpandedTasks((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  if (taskIds.length === 0) {
    return (
      <div className={styles.emptyState}>
        <ShieldCheck size={28} className={styles.emptyIcon} aria-hidden="true" />
        <p className={styles.emptyText}>No verifications recorded for this run yet.</p>
        <span className={styles.emptySubtext}>Verifier evaluations appear as tasks complete their execution.</span>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <div className={styles.headerRow}>
          <div className={styles.headerTitle}>
            <ShieldCheck size={15} className={styles.headerIcon} aria-hidden="true" />
            <span>Verifier Evaluations ({taskIds.length})</span>
          </div>
          {summary.avgPct !== null && (
            <span className={styles.avgScore} title="Average score across evaluations">
              avg {summary.avgPct}%
            </span>
          )}
        </div>
        <div className={styles.headerMeta}>
          <span className={styles.headerDesc}>Criteria scoring &amp; probability checks</span>
          <div className={styles.tallyRow} aria-label="Evaluation summary">
            {summary.accepted > 0 && (
              <span className={styles.tallyItem} data-tone="accepted">{summary.accepted} accepted</span>
            )}
            {summary.followup > 0 && (
              <span className={styles.tallyItem} data-tone="warning">{summary.followup} follow-up</span>
            )}
            {summary.unverified > 0 && (
              <span className={styles.tallyItem} data-tone="warning">{summary.unverified} unverified</span>
            )}
            {summary.rejected > 0 && (
              <span className={styles.tallyItem} data-tone="rejected">{summary.rejected} rejected</span>
            )}
          </div>
        </div>
      </div>

      <div className={styles.verdictsList}>
        {taskIds.map((taskId, index) => {
          const v = verdicts[taskId];
          const isExpanded = Boolean(expandedTasks[taskId]);
          const taskName = nodeTitles[taskId] || taskId;
          const scorePct = clampScorePct(v.overallScore);
          const hasScore = typeof v.overallScore === 'number' && Number.isFinite(v.overallScore);
          const tone = getVerdictTone(v);
          const rawBadgeText = v.unverified ? 'unverified' : (v.decision ?? v.status);
          const badgeLabel = v.unverified ? 'Unverified' : formatStatusLabel(rawBadgeText);
          const methodLabel = formatMethodLabel(v.scoreMethod);
          const detailsId = `${baseId}-details-${index}`;

          return (
            <div key={taskId} className={styles.verdictCard} data-status={v.status} data-tone={tone}>
              <button
                type="button"
                className={styles.cardSummary}
                onClick={() => toggleExpand(taskId)}
                aria-expanded={isExpanded}
                aria-controls={detailsId}
              >
                <div className={styles.summaryTop}>
                  <div className={styles.summaryLead}>
                    <span className={styles.expandIcon} aria-hidden="true">
                      {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </span>
                    <StatusIcon tone={tone} />
                    <span className={styles.taskTitle} title={taskName}>
                      {taskName}
                    </span>
                  </div>

                  <span
                    className={styles.statusBadge}
                    data-status={v.status}
                    data-tone={tone}
                    title={rawBadgeText}
                  >
                    {badgeLabel}
                  </span>
                </div>

                <div className={styles.summaryBottom}>
                  <div className={styles.scoreContainer}>
                    <div className={styles.scoreBarTrack} aria-hidden="true">
                      <div
                        className={styles.scoreBarFill}
                        style={{ width: `${hasScore ? scorePct : 0}%` }}
                        data-status={v.status}
                        data-tone={tone}
                      />
                    </div>
                    <span className={styles.scoreNumber}>{hasScore ? `${scorePct}%` : '—'}</span>
                  </div>

                  <span className={styles.methodPill} title={v.scoreMethod ?? 'calibrated'}>
                    {methodLabel}
                  </span>
                </div>
              </button>

              <div
                id={detailsId}
                className="t-disclosure"
                data-open={isExpanded ? 'true' : 'false'}
                {...(!isExpanded ? { inert: '' } : {})}
              >
                <div className="t-disclosure-inner">
                  <div className={styles.detailsPanel}>
                    {v.unverified && (
                      <div className={styles.unverifiedNotice}>
                        This result was marked unverified and cannot be treated as accepted.
                      </div>
                    )}

                    {v.feedback && (
                      <div className={styles.feedbackSection}>
                        <span className={styles.sectionLabel}>Verdict Feedback</span>
                        <p className={styles.feedbackText}>{v.feedback}</p>
                      </div>
                    )}

                    {v.criteriaScores && v.criteriaScores.length > 0 && (
                      <div className={styles.criteriaSection}>
                        <span className={styles.sectionLabel}>
                          <Scale size={13} aria-hidden="true" />
                          Criteria Decomposition ({v.criteriaScores.length})
                        </span>
                        <div className={styles.criteriaGrid}>
                          {v.criteriaScores.map((c) => {
                            const critPct = clampScorePct(c.score);
                            const critHasScore = typeof c.score === 'number' && Number.isFinite(c.score);
                            return (
                              <div key={c.criterionId} className={styles.criterionRow}>
                                <div className={styles.critHeader}>
                                  <span className={styles.critName}>{c.name}</span>
                                  <span className={styles.critScore}>{critHasScore ? `${critPct}%` : '—'}</span>
                                </div>
                                <div className={styles.critBarTrack}>
                                  <div
                                    className={styles.critBarFill}
                                    style={{ width: `${critHasScore ? critPct : 0}%` }}
                                    data-passed={c.passed}
                                  />
                                </div>
                                {c.reasoning && (
                                  <p className={styles.critReasoning}>{c.reasoning}</p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {v.gaps && v.gaps.length > 0 && (
                      <div className={styles.gapsSection}>
                        <span className={styles.sectionLabel}>Identified Gaps</span>
                        <ul className={styles.gapsList}>
                          {v.gaps.map((gap, i) => (
                            <li key={i} className={styles.gapItem}>{gap}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {v.suggestedRemediation && (
                      <div className={styles.remediationSection}>
                        <span className={styles.sectionLabel}>Remediation Guidance</span>
                        <p className={styles.remediationText}>{v.suggestedRemediation}</p>
                      </div>
                    )}

                    <div className={styles.metaFooter}>
                      {v.verifierModel && (
                        <span className={styles.footerItem}>
                          <Sparkles size={12} aria-hidden="true" />
                          <span>Model: {v.verifierModel.model}</span>
                        </span>
                      )}
                      {v.latencyMs !== undefined && (
                        <span className={styles.footerItem}>
                          <Clock size={12} aria-hidden="true" />
                          <span>{(v.latencyMs / 1000).toFixed(2)}s</span>
                        </span>
                      )}
                      {v.costEstimate !== undefined && v.costEstimate > 0 && (
                        <span className={styles.footerItem}>
                          <DollarSign size={12} aria-hidden="true" />
                          <span>${v.costEstimate.toFixed(5)}</span>
                        </span>
                      )}
                      {v.evaluations > 1 && (
                        <span className={styles.footerItem}>
                          Repeated passes: {v.evaluations}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StatusIcon({ tone }: { tone: VerdictTone }): JSX.Element {
  switch (tone) {
    case 'accepted':
      return <CheckCircle2 size={15} className={styles.iconAccepted} aria-hidden="true" />;
    case 'warning':
      return <AlertTriangle size={15} className={styles.iconFollowup} aria-hidden="true" />;
    case 'rejected':
    default:
      return <XCircle size={15} className={styles.iconRejected} aria-hidden="true" />;
  }
}
