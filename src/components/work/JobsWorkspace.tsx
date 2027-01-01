import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  Archive,
  Ban,
  Check,
  ChevronDown,
  Clock,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { cn } from '@/lib/utils';
import { SegmentedTabs, type SegmentedTabItem } from '../workspace/SegmentedTabs';
import { MODEL_REGISTRY, findModel } from '../../constants/model-registry';
import { apiClient } from '../../lib/api-client';
import { isJobAwaitingUser, isTerminalJobStatus } from '../../jobs/types';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile, prefersReducedMotion } from '../../lib/motion';
import modalStyles from '../workspace/WorkspaceModal.module.css';
import styles from './JobsWorkspace.module.css';

interface JobProgress {
  phase: string;
  completedSteps: number;
  totalSteps: number | null;
  percent: number | null;
  detail: string | null;
}

interface JobUsage {
  modelTurns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  estimatedCostUsd: number;
}

interface JobAttention {
  kind: string;
  requestId: string | null;
  reason: string;
  since: number;
}

interface BackgroundJob {
  id: string;
  conversationId: string;
  title: string;
  objective: string;
  status: string;
  source: string;
  executionSurface: string;
  config: { modelId: string | null; providerId: string | null };
  routing: { mode: string; allowFallback: boolean };
  budget: { maxModelTurns: number; maxCostUsd: number; maxRuntimeMs: number };
  progress: JobProgress;
  usage: JobUsage;
  attention: JobAttention | null;
  errorCode: string | null;
  errorMessage: string | null;
  result: { text: string; artifactRefs: string[]; verificationPassed: boolean | null; verificationIssues: string[] } | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  attemptCount: number;
}

interface JobStep {
  id: string;
  seq: number;
  kind: string;
  name: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  modelId: string | null;
  providerId: string | null;
  routeDecisionId: string | null;
  outcomeUnknown: boolean;
  errorCategory: string | null;
  errorMessage: string | null;
  usage: JobUsage | null;
  result: string | null;
}

interface JobAttempt {
  id: string;
  attemptNumber: number;
  status: string;
  workerId: string;
  recoveryCount: number;
  startedAt: number;
  finishedAt: number | null;
  errorCategory: string | null;
  errorMessage: string | null;
  modelId: string | null;
  providerId: string | null;
  routeDecisionId: string | null;
  steps: JobStep[];
}

interface JobWait {
  id: string;
  kind: string;
  toolName: string | null;
  operation: string | null;
  target: string | null;
  reason: string;
  providerId: string | null;
  expiresAt: number | null;
  resolvedAt: number | null;
  resolution: string | null;
}

interface JobEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

interface JobDetail {
  job: BackgroundJob;
  attempts: JobAttempt[];
  waits: JobWait[];
  events: JobEvent[];
  latestSeq: number;
  nextStatuses: string[];
}

interface JobList {
  jobs: BackgroundJob[];
  durable: boolean;
  activeCount: number;
}

type FilterId = 'all' | 'active' | 'waiting' | 'finished';

const ROUTING_MODES = [
  { value: 'manual', label: 'Manual — use the model I pick' },
  { value: 'auto', label: 'Auto — best eligible model' },
  { value: 'quality_first', label: 'Quality first' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'cost_first', label: 'Cost first' },
  { value: 'latency_first', label: 'Latency first' },
] as const;

const FILTER_STATUSES: Record<FilterId, string[]> = {
  all: [],
  active: ['queued', 'planning', 'running', 'retrying'],
  waiting: ['waiting_approval', 'waiting_credentials', 'waiting_input', 'needs_attention', 'paused'],
  finished: ['completed', 'failed', 'cancelled'],
};

const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued',
  planning: 'Planning',
  running: 'Running',
  waiting_approval: 'Waiting for approval',
  waiting_credentials: 'Waiting for credentials',
  waiting_input: 'Waiting for input',
  paused: 'Paused',
  retrying: 'Retrying',
  needs_attention: 'Needs attention',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function toneOf(status: string): 'active' | 'waiting' | 'done' | 'failed' | 'idle' {
  if (status === 'completed') return 'done';
  if (status === 'failed' || status === 'cancelled') return 'failed';
  if (status === 'needs_attention' || status.startsWith('waiting_') || status === 'paused') return 'waiting';
  if (status === 'running' || status === 'planning' || status === 'retrying') return 'active';
  return 'idle';
}

function authHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', ...apiClient.getAuthHeaders() };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...authHeaders(), ...(init?.headers ?? {}) } });
  const text = await response.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      throw new Error(`Unexpected response (${response.status})`);
    }
  }
  if (!response.ok) {
    const body = data as { error?: { message?: string } | string; problems?: string[] };
    const message =
      typeof body.error === 'string' ? body.error : body.error?.message ?? `HTTP ${response.status}`;
    throw new Error(body.problems?.join('; ') ?? message);
  }
  return data as T;
}

function timeAgo(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function duration(step: JobStep | JobAttempt): string {
  const end = step.finishedAt ?? Date.now();
  const ms = Math.max(0, end - step.startedAt);
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

function money(value: number): string {
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function modelLabel(modelId: string | null): string {
  if (!modelId) return 'Not decided yet';
  const entry = findModel(modelId);
  return entry ? entry.displayName : modelId;
}

function AttentionCard({
  detail,
  busy,
  onApprove,
  onDeny,
  onCredentials,
  onResume,
}: {
  detail: JobDetail;
  busy: string | null;
  onApprove: (approvalId: string, approved: boolean) => void;
  onDeny: (approvalId: string) => void;
  onCredentials: () => void;
  onResume: () => void;
}) {
  const open = detail.waits.find((wait) => wait.resolvedAt === null);
  if (!open) return null;

  if (open.kind === 'approval') {
    return (
      <div className={styles.attention} data-tone="waiting">
        <div className={styles.attentionHead}>
          <ShieldCheck size={16} />
          <strong>Approval needed</strong>
        </div>
        <p>{open.reason}</p>
        <dl className={styles.attentionFacts}>
          <div>
            <dt>Tool</dt>
            <dd>{open.toolName ?? 'unknown'}</dd>
          </div>
          {open.target && (
            <div>
              <dt>Target</dt>
              <dd className={styles.mono}>{open.target}</dd>
            </div>
          )}
        </dl>
        <div className={styles.attentionActions}>
          <button type="button" className={styles.primary} disabled={busy !== null} onClick={() => onApprove(open.id, true)}>
            <Check size={14} /> Approve and continue
          </button>
          <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => onDeny(open.id)}>
            <X size={14} /> Deny
          </button>
        </div>
        <p className={styles.hint}>
          This request is persisted on the server and survives refreshes or restarts.
        </p>
      </div>
    );
  }

  if (open.kind === 'credentials') {
    return (
      <div className={styles.attention} data-tone="waiting">
        <div className={styles.attentionHead}>
          <AlertTriangle size={16} />
          <strong>{open.providerId ?? 'Provider'} credential needed</strong>
        </div>
        <p>{open.reason}</p>
        <div className={styles.attentionActions}>
          <a className={styles.primary} href="/settings/api-keys">
            Open API keys
          </a>
          <button type="button" className={styles.ghost} disabled={busy !== null} onClick={onCredentials}>
            <RefreshCw size={14} /> I saved the key
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.attention} data-tone="waiting">
      <div className={styles.attentionHead}>
        <Clock size={16} />
        <strong>Waiting for you</strong>
      </div>
      <p>{open.reason}</p>
      <div className={styles.attentionActions}>
        <button type="button" className={styles.primary} disabled={busy !== null} onClick={onResume}>
          <Play size={14} /> Continue
        </button>
      </div>
    </div>
  );
}

function JobDetailView({
  jobId,
  onChanged,
}: {
  jobId: string;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await request<JobDetail>(`/api/jobs/${jobId}`);
      setDetail(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load this job.');
    }
  }, [jobId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!detail) return;
    if (isTerminalJobStatus(detail.job.status as never)) return;
    const timer = setInterval(() => void load(), 3_000);
    return () => clearInterval(timer);
  }, [detail, load]);

  const act = useCallback(
    async (path: string, body?: Record<string, unknown>, key = path) => {
      setBusy(key);
      try {
        await request(`/api/jobs/${jobId}${path}`, {
          method: 'POST',
          body: body ? JSON.stringify(body) : undefined,
        });
        await load();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'That action failed.');
      } finally {
        setBusy(null);
      }
    },
    [jobId, load, onChanged],
  );

  if (!detail) {
    return (
      <div className={styles.detailEmpty}>
        {error ? <p className={styles.errorText}>{error}</p> : <p className={styles.hint}>Loading job…</p>}
      </div>
    );
  }

  const { job, attempts, events, nextStatuses } = detail;
  const terminal = isTerminalJobStatus(job.status as never);
  const openWait = detail.waits.find((wait) => wait.resolvedAt === null);
  const can = (status: string) => nextStatuses.includes(status);

  return (
    <div className={styles.detail}>
      <div className={styles.detailHead}>
        <div>
          <div className={styles.detailMeta}>
            <span className={styles.chip} data-tone={toneOf(job.status)}>
              {STATUS_LABEL[job.status] ?? job.status}
            </span>
            <span className={styles.mono}>{job.id.slice(0, 8)}</span>
            <span>{job.attemptCount} attempt{job.attemptCount === 1 ? '' : 's'}</span>
            <span>{timeAgo(job.updatedAt)}</span>
          </div>
          <h2>{job.title}</h2>
          <p className={styles.objective}>{job.objective}</p>
        </div>
        <div className={styles.detailActions}>
          {can('paused') && (
            <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => void act('/pause')}>
              <Pause size={14} /> Pause
            </button>
          )}
          {can('retrying') && !openWait && (
            <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => void act('/resume')}>
              <Play size={14} /> Resume
            </button>
          )}
          {can('retrying') && terminal && (
            <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => void act('/retry')}>
              <RotateCcw size={14} /> Retry
            </button>
          )}
          {can('cancelled') && (
            <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => void act('/cancel')}>
              <Ban size={14} /> Cancel
            </button>
          )}
          {terminal && (
            <button type="button" className={styles.ghost} disabled={busy !== null} onClick={() => void act('/archive')}>
              <Archive size={14} /> Archive
            </button>
          )}
        </div>
      </div>

      {error && <p className={styles.errorText}>{error}</p>}

      <AttentionCard
        detail={detail}
        busy={busy}
        onApprove={(approvalId, approved) => void act('/approve', { approvalId, approved })}
        onDeny={(approvalId) => void act('/approve', { approvalId, approved: false })}
        onCredentials={() => void act('/credentials', { providerId: openWait?.providerId ?? undefined })}
        onResume={() => void act('/resume')}
      />

      {job.status === 'needs_attention' && !openWait && (
        <div className={styles.attention} data-tone="failed">
          <div className={styles.attentionHead}>
            <AlertTriangle size={16} />
            <strong>Stopped and needs a decision</strong>
          </div>
          <p>{job.errorMessage ?? 'The runtime stopped before finishing.'}</p>
          <p className={styles.hint}>
            {job.errorCode === 'BUDGET_EXHAUSTED'
              ? 'A budget limit was reached. Raise the limit on a new job, or retry with a smaller objective.'
              : 'Retrying starts a new attempt and reuses every step that already completed.'}
          </p>
        </div>
      )}

      <div className={styles.panels}>
        <section className={styles.panel}>
          <h3>
            <Activity size={14} /> Progress
          </h3>
          <p className={styles.phase}>{job.progress.phase}</p>
          {job.progress.percent !== null ? (
            <div className={styles.progressTrack} role="progressbar" aria-valuenow={job.progress.percent} aria-valuemin={0} aria-valuemax={100}>
              <div className={styles.progressFill} style={{ width: `${job.progress.percent}%` }} />
            </div>
          ) : (
            <p className={styles.hint}>
              {job.progress.completedSteps} step{job.progress.completedSteps === 1 ? '' : 's'} completed.
            </p>
          )}
          {job.progress.detail && <p className={styles.hint}>{job.progress.detail}</p>}
        </section>

        <section className={styles.panel}>
          <h3>
            <ShieldCheck size={14} /> Model &amp; routing
          </h3>
          <dl className={styles.facts}>
            <div>
              <dt>Policy</dt>
              <dd>{job.routing.mode === 'manual' ? 'Manual (pinned)' : job.routing.mode}</dd>
            </div>
            <div>
              <dt>Model</dt>
              <dd>{modelLabel(job.config.modelId)}</dd>
            </div>
            <div>
              <dt>Provider</dt>
              <dd>{job.config.providerId ?? '—'}</dd>
            </div>
          </dl>
        </section>

        <section className={styles.panel}>
          <h3>
            <Clock size={14} /> Budget
          </h3>
          <dl className={styles.facts}>
            <div>
              <dt>Turns</dt>
              <dd>
                {job.usage.modelTurns} / {job.budget.maxModelTurns}
              </dd>
            </div>
            <div>
              <dt>Tool calls</dt>
              <dd>{job.usage.toolCalls}</dd>
            </div>
            <div>
              <dt>Tokens</dt>
              <dd>
                {job.usage.inputTokens.toLocaleString()} in · {job.usage.outputTokens.toLocaleString()} out
              </dd>
            </div>
            <div>
              <dt>Est. cost</dt>
              <dd>
                {money(job.usage.estimatedCostUsd)} / {money(job.budget.maxCostUsd)}
              </dd>
            </div>
          </dl>
        </section>
      </div>

      {job.result && (
        <section className={styles.panel}>
          <h3>
            <Check size={14} /> Result
          </h3>
          <pre className={styles.resultText}>{job.result.text}</pre>
          {job.result.verificationPassed !== null && (
            <p className={styles.hint}>
              Verification {job.result.verificationPassed ? 'passed' : 'failed'}
              {job.result.verificationIssues.length > 0 ? `: ${job.result.verificationIssues.join('; ')}` : '.'}
            </p>
          )}
          {job.result.artifactRefs.length > 0 && (
            <ul className={styles.artifactList}>
              {job.result.artifactRefs.map((ref) => (
                <li key={ref} className={styles.mono}>
                  {ref}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className={styles.panel}>
        <h3>
          <RotateCcw size={14} /> Attempts
        </h3>
        {attempts.length === 0 && <p className={styles.hint}>No attempt has run yet.</p>}
        {attempts
          .toReversed()
          .map((attempt) => (
            <div key={attempt.id} className={styles.attempt}>
              <div className={styles.attemptHead}>
                <strong>Attempt {attempt.attemptNumber}</strong>
                <span className={styles.chip} data-tone={attempt.status === 'running' ? 'active' : attempt.status === 'completed' ? 'done' : 'failed'}>
                  {attempt.status}
                </span>
                <span className={styles.mono}>{attempt.workerId}</span>
                <span>{duration(attempt)}</span>
                {attempt.recoveryCount > 0 && <span>recovered {attempt.recoveryCount}×</span>}
              </div>
              {attempt.errorMessage && <p className={styles.errorText}>{attempt.errorMessage}</p>}
              <ol className={styles.steps}>
                {attempt.steps.map((step) => (
                  <li key={step.id} className={styles.step}>
                    <span className={styles.stepSeq}>{step.seq}</span>
                    <span className={styles.stepKind}>{step.kind}</span>
                    <span className={styles.stepName}>{step.name}</span>
                    <span className={styles.chip} data-tone={step.status === 'completed' ? 'done' : step.status === 'in_flight' ? 'active' : 'failed'}>
                      {step.outcomeUnknown ? 'outcome unknown' : step.status}
                    </span>
                    <span className={styles.stepTime}>{duration(step)}</span>
                    {step.modelId && <span className={styles.mono}>{step.modelId}</span>}
                    {step.routeDecisionId && <span className={styles.mono}>route {step.routeDecisionId.slice(0, 8)}</span>}
                    {step.errorMessage && <span className={styles.errorText}>{step.errorMessage}</span>}
                  </li>
                ))}
              </ol>
            </div>
          ))}
      </section>

      <section className={styles.panel}>
        <h3>
          <Activity size={14} /> Timeline
        </h3>
        <ol className={styles.timeline}>
          {events
            .toReversed()
            .slice(0, 60)
            .map((event) => (
              <li key={event.seq} className={styles.timelineRow}>
                <span className={styles.mono}>#{event.seq}</span>
                <span className={styles.timelineType}>{event.type.replace(/_/g, ' ')}</span>
                <span className={styles.timelinePayload}>
                  {Object.entries(event.payload)
                    .filter(([, value]) => value !== null && value !== undefined && typeof value !== 'object')
                    .slice(0, 4)
                    .map(([key, value]) => `${key}: ${String(value)}`)
                    .join(' · ')}
                </span>
                <span className={styles.timelineTime}>{timeAgo(event.createdAt)}</span>
              </li>
            ))}
        </ol>
      </section>
    </div>
  );
}

export function JobsWorkspace({ createTrigger = 0 }: { createTrigger?: number }): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant' || prefersReducedMotion();
  const enterSec = isInstant ? 0.001 : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.max(0.085, Number((profile.exitMs / 1000).toFixed(3)));

  const [list, setList] = useState<JobList | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterId>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    title: '',
    objective: '',
    routingMode: 'manual',
    providerId: (MODEL_REGISTRY[0]?.providerId ?? 'google') as string,
    modelId: MODEL_REGISTRY[0]?.id ?? '',
    maxModelTurns: 30,
    maxCostUsd: 5,
  });
  // One key per submission: a retried submit is the same job, not a second one.
  const idempotencyKey = useRef<string>(crypto.randomUUID());

  useEffect(() => {
    if (createTrigger <= 0) return;
    setCreateOpen(true);
  }, [createTrigger]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return;
    params.delete('new');
    const nextQuery = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`);
    setCreateOpen(true);
  }, []);

  const load = useCallback(async () => {
    try {
      const statuses = FILTER_STATUSES[filter];
      const query = statuses.length > 0 ? `?status=${statuses.join(',')}` : '';
      const next = await request<JobList>(`/api/jobs${query}`);
      setList(next);
      setError(null);
      setSelected((current) => current ?? next.jobs[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load jobs.');
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasLiveWork = useMemo(
    () => (list?.jobs ?? []).some((job) => !isTerminalJobStatus(job.status as never)),
    [list],
  );

  useEffect(() => {
    if (!hasLiveWork) return;
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [hasLiveWork, load]);

  const providerModels = useMemo(
    () => MODEL_REGISTRY.filter((entry) => entry.providerId === form.providerId && !entry.deprecated),
    [form.providerId],
  );
  const providers = useMemo(() => [...new Set(MODEL_REGISTRY.map((entry) => entry.providerId))], []);

  const create = async () => {
    setCreating(true);
    setCreateError(null);
    try {
      const manual = form.routingMode === 'manual';
      const created = await request<{ job: BackgroundJob }>('/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          title: form.title,
          objective: form.objective,
          conversationId: `bg-${crypto.randomUUID()}`,
          idempotencyKey: idempotencyKey.current,
          source: 'agent',
          config: manual ? { modelId: form.modelId, providerId: form.providerId, agentMode: true } : { agentMode: true },
          routing: { mode: form.routingMode },
          budget: { maxModelTurns: form.maxModelTurns, maxCostUsd: form.maxCostUsd },
        }),
      });
      idempotencyKey.current = crypto.randomUUID();
      setForm((current) => ({ ...current, title: '', objective: '' }));
      setBudgetOpen(false);
      setCreateOpen(false);
      setSelected(created.job.id);
      await load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Could not create the job.');
    } finally {
      setCreating(false);
    }
  };

  const filteredJobs = useMemo(() => {
    const items = list?.jobs ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (job) =>
        job.title.toLowerCase().includes(q) ||
        job.objective.toLowerCase().includes(q) ||
        job.status.toLowerCase().includes(q),
    );
  }, [list?.jobs, searchQuery]);

  const needsYou = (list?.jobs ?? []).filter((job) => isJobAwaitingUser(job.status as never) || job.status === 'needs_attention').length;

  const filterTabs: ReadonlyArray<SegmentedTabItem<FilterId>> = [
    { id: 'all', label: 'All' },
    { id: 'active', label: 'Active' },
    { id: 'waiting', label: 'Needs you', count: needsYou > 0 ? needsYou : undefined },
    { id: 'finished', label: 'Finished' },
  ];

  return (
    <div className={styles.root}>
      {list && !list.durable && (
        <div className={styles.notice}>
          <AlertTriangle size={16} />
          <div>
            <strong>This deployment has no persistent execution host.</strong>
            <p>
              Background jobs are disabled in serverless mode so multi-step workers never terminate mid-run on tab close.
            </p>
          </div>
        </div>
      )}

      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <SegmentedTabs
            tabs={filterTabs}
            value={filter}
            onChange={setFilter}
            layoutId="jobs-filter-tabs"
            size="compact"
            ariaLabel="Filter background jobs"
          />
          <label className={styles.searchWrap}>
            <Search size={13} className={styles.searchIcon} aria-hidden="true" />
            <input
              type="text"
              className={styles.searchInput}
              placeholder="Filter jobs…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Filter jobs"
            />
          </label>
        </div>

        <div className={styles.toolbarActions}>
          <button type="button" className={styles.iconBtn} onClick={() => void load()} aria-label="Refresh jobs">
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          <button type="button" className={styles.primary} onClick={() => setCreateOpen(true)}>
            <Plus size={14} aria-hidden="true" /> New job
          </button>
        </div>
      </div>

      {error && (
        <p className={styles.errorBanner} role="alert">
          {error}
        </p>
      )}

      {list && filteredJobs.length === 0 ? (
        <div className={styles.emptyStage}>
          <Activity size={24} aria-hidden="true" />
          <h2>{filter === 'all' && !searchQuery ? 'No background jobs yet' : 'No matching jobs'}</h2>
          <p>
            Durable agent workers continue running across refreshes and stop at step boundaries whenever approval or credentials are required.
          </p>
          <button type="button" className={styles.primary} onClick={() => setCreateOpen(true)}>
            <Plus size={14} aria-hidden="true" /> Start background job
          </button>
        </div>
      ) : (
        <div className={styles.layout}>
          <section className={styles.rail} aria-label="Background jobs list">
            <div className={styles.railHead}>
              <span>{filteredJobs.length} job{filteredJobs.length === 1 ? '' : 's'}</span>
              {needsYou > 0 && <span>{needsYou} waiting</span>}
            </div>
            <ul className={styles.jobList}>
              <AnimatePresence initial={false}>
                {filteredJobs.map((job) => (
                  <motion.li
                    key={job.id}
                    initial={isInstant ? false : { opacity: 0, y: 5 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: isInstant
                        ? { duration: 0.001 }
                        : { duration: enterSec, ease: profile.easeOut },
                    }}
                    exit={
                      isInstant
                        ? { opacity: 0, transition: { duration: 0.001 } }
                        : {
                            opacity: 0,
                            y: -3,
                            transition: { duration: exitSec, ease: profile.easeOut },
                          }
                    }
                  >
                    <button
                      type="button"
                      className={styles.jobRow}
                      data-active={selected === job.id}
                      onClick={() => setSelected(job.id)}
                    >
                      <span className={styles.jobRowTop}>
                        <span className={styles.chip} data-tone={toneOf(job.status)}>
                          {STATUS_LABEL[job.status] ?? job.status}
                        </span>
                        <span className={styles.jobMeta}>{timeAgo(job.updatedAt)}</span>
                      </span>
                      <span className={styles.jobTitle}>{job.title}</span>
                      <span className={styles.jobMeta}>
                        {job.progress.phase} · {job.usage.modelTurns} turns · {money(job.usage.estimatedCostUsd)}
                      </span>
                    </button>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
          </section>

          <div className={styles.detailColumn}>
            {selected ? (
              <motion.div
                key={selected}
                initial={isInstant ? false : { opacity: 0, y: profile.travelPx }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: isInstant ? 0.001 : profile.enterMs / 1000, ease: profile.easeOut }}
              >
                <JobDetailView jobId={selected} onChanged={() => void load()} />
              </motion.div>
            ) : (
              <div className={styles.detailEmpty}>
                <p className={styles.hint}>Select a job to inspect attempts, step progress, routing policy, and cost.</p>
              </div>
            )}
          </div>
        </div>
      )}

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!creating) {
            setCreateOpen(open);
            if (!open) setCreateError(null);
          }
        }}
      >
        <DialogContent className={modalStyles.dialog}>
          <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
            <span className={modalStyles.headerIcon} aria-hidden="true">
              <Clock size={16} />
            </span>
            <div className={modalStyles.headerText}>
              <DialogTitle className={modalStyles.title}>New background job</DialogTitle>
              <DialogDescription className={modalStyles.description}>
                Schedule a durable multi-step worker with explicit model routing and budget caps.
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className={modalStyles.form}
            aria-busy={creating}
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <DialogBody className={modalStyles.body}>
              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="job-title">
                  Title
                </label>
                <input
                  id="job-title"
                  className={modalStyles.input}
                  value={form.title}
                  maxLength={200}
                  placeholder="Audit the payment retry path"
                  disabled={creating}
                  onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
                />
              </div>

              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="job-objective">
                  Objective
                </label>
                <textarea
                  id="job-objective"
                  className={modalStyles.textarea}
                  value={form.objective}
                  rows={3}
                  placeholder="Read src/payments/retry.ts, list every case that can double-charge, and propose a fix with tests."
                  disabled={creating}
                  onChange={(event) => setForm((current) => ({ ...current, objective: event.target.value }))}
                />
              </div>

              <div className={modalStyles.sectionBox}>
                <div className={modalStyles.fieldGroup}>
                  <label className={modalStyles.fieldLabel} htmlFor="job-routing-mode">
                    Model policy
                  </label>
                  <select
                    id="job-routing-mode"
                    className={modalStyles.select}
                    value={form.routingMode}
                    disabled={creating}
                    onChange={(event) => setForm((current) => ({ ...current, routingMode: event.target.value }))}
                  >
                    {ROUTING_MODES.map((mode) => (
                      <option key={mode.value} value={mode.value}>
                        {mode.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="t-disclosure" data-open={form.routingMode === 'manual' ? 'true' : 'false'}>
                  <div className="t-disclosure-inner" {...(form.routingMode !== 'manual' ? { inert: '' } : {})}>
                    <div className={modalStyles.disclosureSectionInner}>
                      <div className={modalStyles.fieldRow}>
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabel} htmlFor="job-provider">
                            Provider
                          </label>
                          <select
                            id="job-provider"
                            className={modalStyles.select}
                            value={form.providerId}
                            disabled={creating || form.routingMode !== 'manual'}
                            onChange={(event) => {
                              const providerId = event.target.value;
                              const first = MODEL_REGISTRY.find((entry) => entry.providerId === providerId && !entry.deprecated);
                              setForm((current) => ({ ...current, providerId, modelId: first?.id ?? '' }));
                            }}
                          >
                            {providers.map((providerId) => (
                              <option key={providerId} value={providerId}>
                                {providerId}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabel} htmlFor="job-model">
                            Model
                          </label>
                          <select
                            id="job-model"
                            className={modalStyles.select}
                            value={form.modelId}
                            disabled={creating || form.routingMode !== 'manual'}
                            onChange={(event) => setForm((current) => ({ ...current, modelId: event.target.value }))}
                          >
                            {providerModels.map((entry) => (
                              <option key={entry.id} value={entry.id}>
                                {entry.displayName}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className={modalStyles.disclosurePanel}>
                <button
                  type="button"
                  className={modalStyles.disclosureTrigger}
                  aria-expanded={budgetOpen}
                  aria-controls="job-budget-fields"
                  onClick={() => setBudgetOpen((open) => !open)}
                >
                  <span>Budget caps</span>
                  <span className={modalStyles.disclosureRight}>
                    <span className={modalStyles.disclosureSummary}>
                      {form.maxModelTurns} turns · {money(form.maxCostUsd)} max
                    </span>
                    <ChevronDown size={15} className={modalStyles.disclosureChevron} aria-hidden="true" />
                  </span>
                </button>
                <div className="t-disclosure" data-open={budgetOpen ? 'true' : 'false'}>
                  <div className="t-disclosure-inner" {...(!budgetOpen ? { inert: '' } : {})}>
                    <div id="job-budget-fields" className={modalStyles.disclosureContent}>
                      <div className={modalStyles.fieldRow}>
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabel} htmlFor="job-max-turns">
                            Max model turns
                          </label>
                          <input
                            id="job-max-turns"
                            className={modalStyles.input}
                            type="number"
                            min={1}
                            max={500}
                            value={form.maxModelTurns}
                            disabled={creating || !budgetOpen}
                            onChange={(event) => setForm((current) => ({ ...current, maxModelTurns: Number(event.target.value) }))}
                          />
                        </div>
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabel} htmlFor="job-max-cost">
                            Max estimated cost (USD)
                          </label>
                          <input
                            id="job-max-cost"
                            className={modalStyles.input}
                            type="number"
                            min={0}
                            step={0.5}
                            value={form.maxCostUsd}
                            disabled={creating || !budgetOpen}
                            onChange={(event) => setForm((current) => ({ ...current, maxCostUsd: Number(event.target.value) }))}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </DialogBody>

            <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
              <AnimatePresence initial={false}>
                {createError && (
                  <motion.div
                    className={modalStyles.errorWrap}
                    initial={isInstant ? false : { opacity: 0, y: -4 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: isInstant
                        ? { duration: 0.001 }
                        : { duration: enterSec * 0.85, ease: profile.easeOut },
                    }}
                    exit={
                      isInstant
                        ? { opacity: 0, transition: { duration: 0.001 } }
                        : {
                            opacity: 0,
                            y: -3,
                            transition: { duration: exitSec * 0.8, ease: profile.easeOut },
                          }
                    }
                  >
                    <p className={modalStyles.errorBox} role="alert">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>{createError}</span>
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
              <div className={modalStyles.footerActions}>
                <button
                  type="button"
                  className={modalStyles.cancelBtn}
                  onClick={() => setCreateOpen(false)}
                  disabled={creating}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={modalStyles.submitBtn}
                  disabled={creating || !form.title.trim() || form.objective.trim().length < 3 || (form.routingMode === 'manual' && !form.modelId)}
                >
                  {creating ? <Loader2 size={14} className={modalStyles.spin} /> : <Play size={14} />}
                  {creating ? 'Starting…' : 'Start job'}
                </button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
