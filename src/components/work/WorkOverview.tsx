import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Inbox,
  ListChecks,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { apiClient } from '../../lib/api-client';
import { isJobAwaitingUser, isTerminalJobStatus } from '../../jobs/types';
import type { Commitment, Decision } from '../../superagent/types';
import styles from './WorkOverview.module.css';

interface OverviewJob {
  id: string;
  title: string;
  objective: string;
  status: string;
  progress: { phase: string; completedSteps: number };
  attention: { kind: string; reason: string } | null;
  updatedAt: number;
}

interface JobsOverviewPayload {
  jobs: OverviewJob[];
  durable: boolean;
  activeCount: number;
}

interface CommitmentsOverviewPayload {
  commitments: Commitment[];
  inbox: Decision[];
  scoreboard: {
    commitmentsCreated: number;
    commitmentsClosed: number;
  };
}

interface WorkOverviewProps {
  onNavigateTab: (tab: 'jobs' | 'commitments', query?: string) => void;
}

function jobTone(status: string): string {
  if (status === 'completed') return 'ok';
  if (status === 'failed' || status === 'cancelled') return 'bad';
  if (status === 'needs_attention' || status.startsWith('waiting_') || status === 'paused') return 'attention';
  if (status === 'running' || status === 'planning' || status === 'retrying') return 'live';
  return 'idle';
}

function commitmentTone(state: Commitment['state']): string {
  if (state === 'delivered' || state === 'closed') return 'ok';
  if (state === 'failed' || state === 'cancelled') return 'bad';
  if (state === 'awaiting_human') return 'attention';
  if (state === 'active' || state === 'verifying') return 'live';
  return 'idle';
}

export function WorkOverview({ onNavigateTab }: WorkOverviewProps): JSX.Element {
  const [jobsData, setJobsData] = useState<JobsOverviewPayload | null>(null);
  const [commitmentsData, setCommitmentsData] = useState<CommitmentsOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const headers = apiClient.getAuthHeaders();
      const [jobsRes, saRes] = await Promise.all([
        fetch('/api/jobs', { headers }).catch(() => null),
        fetch('/api/superagent/state', { headers }).catch(() => null),
      ]);

      if (jobsRes && jobsRes.ok) {
        const text = await jobsRes.text();
        if (text) setJobsData(JSON.parse(text) as JobsOverviewPayload);
      }
      if (saRes && saRes.ok) {
        const text = await saRes.text();
        if (text) setCommitmentsData(JSON.parse(text) as CommitmentsOverviewPayload);
      }
    } catch {
      /* Sub-views expose detailed host diagnostics */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const jobs = jobsData?.jobs ?? [];
  const commitments = commitmentsData?.commitments ?? [];
  const inbox = commitmentsData?.inbox ?? [];

  const activeJobs = jobs.filter((job) => !isTerminalJobStatus(job.status as never));
  const finishedJobs = jobs.filter((job) => isTerminalJobStatus(job.status as never));
  const waitingJobs = jobs.filter(
    (job) => isJobAwaitingUser(job.status as never) || job.status === 'needs_attention',
  );
  const openCommitments = commitments.filter(
    (item) => item.state === 'proposed' || item.state === 'active' || item.state === 'verifying' || item.state === 'awaiting_human',
  );
  const totalAttention = waitingJobs.length + inbox.length;

  return (
    <div className={styles.root}>
      {jobsData && !jobsData.durable && (
        <div className={styles.notice}>
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>Background jobs require a persistent execution host.</strong>
            <span>
              Commitments and ledger workflows remain available, while durable worker jobs pause in serverless deployments.
            </span>
          </div>
        </div>
      )}

      <div className={styles.actionBar}>
        <div className={styles.actionGroup}>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => onNavigateTab('jobs', '?new=1')}
          >
            <Plus size={14} aria-hidden="true" /> New background job
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={() => onNavigateTab('commitments', '?new=1')}
          >
            <Plus size={14} aria-hidden="true" /> New commitment
          </button>
        </div>
        <button
          type="button"
          className={styles.ghostBtn}
          onClick={() => void load()}
          aria-label="Refresh work overview"
        >
          <RefreshCw size={14} className={loading ? styles.spinning : undefined} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <section className={styles.summaryStrip} aria-label="Work summary">
        <div className={styles.summaryCell}>
          <span className={styles.summaryLabel}>Needs attention</span>
          <span className={styles.summaryValue} data-tone={totalAttention > 0 ? 'attention' : undefined}>
            {totalAttention}
          </span>
          <span className={styles.summaryMeta}>
            {waitingJobs.length} job wait{waitingJobs.length === 1 ? '' : 's'} · {inbox.length} inbox
          </span>
        </div>
        <div className={styles.summaryCell}>
          <span className={styles.summaryLabel}>Active jobs</span>
          <span className={styles.summaryValue} data-tone={activeJobs.length > 0 ? 'live' : undefined}>
            {activeJobs.length}
          </span>
          <span className={styles.summaryMeta}>{jobs.length} total worker jobs</span>
        </div>
        <div className={styles.summaryCell}>
          <span className={styles.summaryLabel}>Open commitments</span>
          <span className={styles.summaryValue} data-tone={openCommitments.length > 0 ? 'live' : undefined}>
            {openCommitments.length}
          </span>
          <span className={styles.summaryMeta}>{commitments.length} on ledger</span>
        </div>
        <div className={styles.summaryCell}>
          <span className={styles.summaryLabel}>Completed</span>
          <span className={styles.summaryValue}>
            {(commitmentsData?.scoreboard.commitmentsClosed ?? 0) + finishedJobs.length}
          </span>
          <span className={styles.summaryMeta}>
            {commitmentsData?.scoreboard.commitmentsClosed ?? 0} delivered · {finishedJobs.length} finished jobs
          </span>
        </div>
      </section>

      <section className={styles.section} aria-label="Needs your decision">
        <header className={styles.sectionHead}>
          <h2>
            <Inbox size={15} aria-hidden="true" /> Needs your decision
          </h2>
          {inbox.length > 0 && (
            <button type="button" className={styles.sectionLink} onClick={() => onNavigateTab('commitments', '?view=inbox')}>
              Open inbox <ArrowRight size={13} aria-hidden="true" />
            </button>
          )}
        </header>
        {totalAttention === 0 ? (
          <p className={styles.emptyHint}>
            <CheckCircle2 size={13} aria-hidden="true" style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
            Nothing is waiting for approval, credentials, or human acceptance.
          </p>
        ) : (
          <div className={styles.queueList}>
            {waitingJobs.map((job) => (
              <button
                key={`job-${job.id}`}
                type="button"
                className={styles.queueItem}
                onClick={() => onNavigateTab('jobs')}
              >
                <span className={styles.queueBody}>
                  <span className={styles.queueMeta}>
                    <span className={styles.kindTag}>Job wait</span>
                    <span>{job.status.replace(/_/g, ' ')}</span>
                  </span>
                  <span className={styles.queueTitle}>{job.title}</span>
                  <span className={styles.queueReason}>{job.attention?.reason ?? job.objective}</span>
                </span>
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            ))}
            {inbox.map((decision) => (
              <button
                key={`dec-${decision.id}`}
                type="button"
                className={styles.queueItem}
                onClick={() => onNavigateTab('commitments', '?view=inbox')}
              >
                <span className={styles.queueBody}>
                  <span className={styles.queueMeta}>
                    <span className={styles.kindTag}>Commitment inbox</span>
                    <span>{decision.kind}</span>
                  </span>
                  <span className={styles.queueTitle}>{decision.card.title}</span>
                  <span className={styles.queueReason}>
                    {decision.card.options.find((o) => o.id === decision.card.recommended)?.consequence ?? decision.card.undo}
                  </span>
                </span>
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
      </section>

      <div className={styles.columns}>
        <section className={styles.section} aria-label="Recent background jobs">
          <header className={styles.sectionHead}>
            <h2>
              <Activity size={15} aria-hidden="true" /> Background jobs
            </h2>
            <button type="button" className={styles.sectionLink} onClick={() => onNavigateTab('jobs')}>
              View all <ArrowRight size={13} aria-hidden="true" />
            </button>
          </header>
          {jobs.length === 0 ? (
            <p className={styles.emptyHint}>No background jobs recorded yet.</p>
          ) : (
            <div className={styles.rowList}>
              {jobs.slice(0, 5).map((job) => (
                <button
                  key={job.id}
                  type="button"
                  className={styles.rowCard}
                  onClick={() => onNavigateTab('jobs')}
                >
                  <span className={styles.rowMain}>
                    <span className={styles.rowTitle}>{job.title}</span>
                    <span className={styles.rowSub}>
                      {job.progress.phase} · {job.progress.completedSteps} steps
                    </span>
                  </span>
                  <span className={styles.stateText} data-tone={jobTone(job.status)}>
                    {job.status.replace(/_/g, ' ')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className={styles.section} aria-label="Tracked commitments">
          <header className={styles.sectionHead}>
            <h2>
              <ListChecks size={15} aria-hidden="true" /> Commitments
            </h2>
            <button type="button" className={styles.sectionLink} onClick={() => onNavigateTab('commitments')}>
              View ledger <ArrowRight size={13} aria-hidden="true" />
            </button>
          </header>
          {commitments.length === 0 ? (
            <p className={styles.emptyHint}>No commitments on the ledger yet.</p>
          ) : (
            <div className={styles.rowList}>
              {commitments.slice(0, 5).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={styles.rowCard}
                  onClick={() => onNavigateTab('commitments')}
                >
                  <span className={styles.rowMain}>
                    <span className={styles.rowTitle}>{item.title}</span>
                    <span className={styles.rowSub}>{item.intent}</span>
                  </span>
                  <span className={styles.stateText} data-tone={commitmentTone(item.state)}>
                    {item.state.replace(/_/g, ' ')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
