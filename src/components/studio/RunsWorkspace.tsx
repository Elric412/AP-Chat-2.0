import { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  FileCheck2,
  FileText,
  GitFork,
  History,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  X,
  XCircle,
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
import { OperationalRunPanel } from '../execution/OperationalSections';
import { useAppStore } from '../../store';
import { apiClient } from '../../lib/api-client';
import { getAnimSpeedProfile, prefersReducedMotion } from '../../lib/motion';
import type {
  ExecutionRunSummary,
  ExecutionSimulation,
  ExecutionSnapshot,
  ExecutionTrace,
  ExecutionVerdict,
} from '../../types/execution-studio';
import modalStyles from '../workspace/WorkspaceModal.module.css';
import styles from './RunsWorkspace.module.css';

const ACTIVE_STATUSES = new Set(['READY', 'RUNNING', 'WAITING']);

function formatStatus(status: string): string {
  return status.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (letter: string) => letter.toUpperCase());
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function relativeTime(ts: number): string {
  const delta = Date.now() - ts;
  if (delta < 45_000) return 'just now';
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function statusTone(status: string): string {
  if (status === 'SUCCEEDED') return 'ok';
  if (status === 'FAILED' || status === 'CANCELLED') return 'bad';
  if (status === 'NEEDS_ATTENTION') return 'attention';
  if (status === 'RUNNING' || status === 'READY') return 'live';
  return 'idle';
}

function verdictTone(verdict: ExecutionVerdict | null): string {
  if (verdict === 'VERIFIED') return 'ok';
  if (verdict === 'PARTIALLY_VERIFIED') return 'attention';
  if (verdict === 'FAILED') return 'bad';
  if (verdict === 'BLOCKED' || verdict === 'UNVERIFIED' || verdict === 'INCONCLUSIVE') return 'attention';
  return 'idle';
}

function payloadSummary(payload: Record<string, unknown>): string {
  const omit = new Set(['originalRequest', 'permissions', 'input']);
  const entries = Object.entries(payload).filter(([key, value]) => !omit.has(key) && value !== null && value !== undefined);
  if (entries.length === 0) return '—';
  return entries
    .slice(0, 3)
    .map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return `${key}: ${text.length > 64 ? `${text.slice(0, 61)}…` : text}`;
    })
    .join(' · ');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(startMs: number, endMs: number): string {
  const delta = Math.max(0, endMs - startMs);
  if (delta < 1000) return `${delta} ms`;
  if (delta < 60_000) return `${(delta / 1000).toFixed(1)} s`;
  const mins = Math.floor(delta / 60_000);
  const secs = Math.round((delta % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

type RunStatusFilter = 'all' | 'active' | 'succeeded' | 'failed' | 'attention';

const STATUS_FILTER_OPTIONS: ReadonlyArray<{ id: RunStatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'succeeded', label: 'Done' },
  { id: 'failed', label: 'Failed' },
  { id: 'attention', label: 'Attention' },
];

function matchesStatusFilter(status: string, filter: RunStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return ACTIVE_STATUSES.has(status);
  if (filter === 'succeeded') return status === 'SUCCEEDED';
  if (filter === 'failed') return status === 'FAILED' || status === 'CANCELLED';
  return status === 'NEEDS_ATTENTION' || status === 'SUSPENDED';
}

interface RunsWorkspaceProps {
  projectName?: string | null;
  createTrigger?: number;
}

export function RunsWorkspace({ projectName, createTrigger = 0 }: RunsWorkspaceProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant' || prefersReducedMotion();
  const enterSec = isInstant ? 0.001 : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.max(0.085, Number((profile.exitMs / 1000).toFixed(3)));

  const [runs, setRuns] = useState<ExecutionRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ExecutionSnapshot | null>(null);
  const [trace, setTrace] = useState<ExecutionTrace | null>(null);
  const [simulation, setSimulation] = useState<ExecutionSimulation | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<'all' | 'project'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>('all');
  const [copiedId, setCopiedId] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createRequest, setCreateRequest] = useState('');
  const [createPath, setCreatePath] = useState('');
  const [createContent, setCreateContent] = useState('');
  const [createCriterion, setCreateCriterion] = useState('');
  const [needsApproval, setNeedsApproval] = useState(false);
  const [synthesizeContent, setSynthesizeContent] = useState(false);
  const [deliverablesOpen, setDeliverablesOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [forkOpen, setForkOpen] = useState(false);
  const [forkReason, setForkReason] = useState('');

  useEffect(() => {
    if (createTrigger <= 0) return;
    setCreateOpen(true);
  }, [createTrigger]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return;
    params.delete('new');
    const query = params.toString();
    const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
    window.history.replaceState(null, '', nextUrl);
    setCreateOpen(true);
  }, []);

  useEffect(() => {
    if (!projectName && scope === 'project') {
      setScope('all');
    }
  }, [projectName, scope]);

  const loadRuns = useCallback(async (): Promise<ExecutionRunSummary[]> => {
    const list = await apiClient.listExecutionRuns();
    setRuns(list);
    return list;
  }, []);

  const loadRun = useCallback(async (runId: string, quiet = false): Promise<void> => {
    if (!quiet) setLoading(true);
    try {
      const [nextSnapshot, nextTrace] = await Promise.all([
        apiClient.getExecutionSnapshot(runId),
        apiClient.getExecutionTrace(runId).catch(() => null),
      ]);
      setSnapshot(nextSnapshot);
      setTrace(nextTrace);
      setError(null);
    } catch (cause) {
      if (!quiet) setError(cause instanceof Error ? cause.message : 'This run could not be loaded.');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  const bootstrap = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const list = await loadRuns();
      const first = selectedRunId && list.some((run) => run.id === selectedRunId) ? selectedRunId : list[0]?.id;
      if (first) {
        setSelectedRunId(first);
        await loadRun(first, true);
      } else {
        setSnapshot(null);
        setTrace(null);
      }
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Execution runs could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [loadRuns, loadRun, selectedRunId]);

  useEffect(() => {
    void bootstrap();
    // Bootstrap once on mount; live polling and user actions refresh afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectRun = useCallback(
    (runId: string) => {
      setSelectedRunId(runId);
      setSimulation(null);
      void loadRun(runId);
    },
    [loadRun],
  );

  const isActive = snapshot ? ACTIVE_STATUSES.has(snapshot.run.status) : false;
  useEffect(() => {
    if (!selectedRunId || !isActive) return;
    const timer = window.setInterval(() => {
      void loadRun(selectedRunId, true);
      void loadRuns().catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [selectedRunId, isActive, loadRun, loadRuns]);

  const act = useCallback(
    async (action: 'advance' | 'pause' | 'resume' | 'cancel' | 'reconcile', label: string) => {
      if (!selectedRunId) return;
      setBusy(label);
      setError(null);
      try {
        const result = await apiClient.executionAction<{ snapshot?: ExecutionSnapshot }>(selectedRunId, action);
        if (result.snapshot) setSnapshot(result.snapshot);
        else await loadRun(selectedRunId, true);
        await loadRuns();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : `${label} failed.`);
      } finally {
        setBusy(null);
      }
    },
    [selectedRunId, loadRun, loadRuns],
  );

  const decideApproval = useCallback(
    async (approvalId: string, decision: 'approved' | 'denied') => {
      if (!selectedRunId) return;
      setBusy(decision);
      setError(null);
      try {
        const result = await apiClient.decideExecutionApproval(selectedRunId, approvalId, decision);
        if (!result.ok) {
          setError(result.reason ?? 'The approval could not be consumed.');
          return;
        }
        if (result.snapshot) setSnapshot(result.snapshot);
        await loadRuns();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'The approval could not be recorded.');
      } finally {
        setBusy(null);
      }
    },
    [selectedRunId, loadRuns],
  );

  const simulate = useCallback(async (): Promise<void> => {
    if (!selectedRunId) return;
    setBusy('simulate');
    setError(null);
    try {
      setSimulation(await apiClient.simulateExecutionRun(selectedRunId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Simulation failed.');
    } finally {
      setBusy(null);
    }
  }, [selectedRunId]);

  const createRun = useCallback(async (): Promise<void> => {
    if (!createRequest.trim()) {
      setCreateError('Describe what the run should deliver.');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const deliverablePath = createPath.trim();
      const deliverableContent = createContent;
      const requestText = createRequest.trim();
      if (deliverablePath && deliverableContent.trim().length === 0 && !synthesizeContent) {
        setDeliverablesOpen(true);
        setCreateError('Add artifact content, or enable model drafting.');
        return;
      }
      if (deliverablePath && deliverableContent.trim().length === 0 && synthesizeContent) {
        const fileName = deliverablePath.split('/').pop() ?? deliverablePath;
        if (!requestText.includes(deliverablePath) && !requestText.includes(fileName)) {
          setDeliverablesOpen(true);
          setCreateError(`Name ${deliverablePath} in the objective so the compiler knows what to draft.`);
          return;
        }
      }
      const result = await apiClient.createExecutionRun({
        request: requestText,
        approvalsRequired: needsApproval,
        synthesize: synthesizeContent,
        ...(deliverablePath && deliverableContent.trim().length > 0
          ? {
              deliverables: [
                {
                  path: deliverablePath,
                  content: deliverableContent,
                  ...(createCriterion.trim() ? { criterion: createCriterion.trim() } : {}),
                },
              ],
            }
          : {}),
      });
      if (result.questions && result.questions.length > 0) {
        setCreateError([...result.questions, ...(result.warnings ?? [])].join(' '));
        return;
      }
      if (!result.runId) {
        setCreateError('The compiler did not produce a runnable plan.');
        return;
      }
      setCreateOpen(false);
      setCreateRequest('');
      setCreatePath('');
      setCreateContent('');
      setCreateCriterion('');
      setNeedsApproval(false);
      setSynthesizeContent(false);
      setDeliverablesOpen(false);
      setSelectedRunId(result.runId);
      setSnapshot(result.snapshot ?? null);
      await loadRuns();
      await loadRun(result.runId, true);
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : 'The run could not be created.');
    } finally {
      setCreating(false);
    }
  }, [createRequest, createPath, createContent, createCriterion, needsApproval, synthesizeContent, loadRuns, loadRun]);

  const fork = useCallback(async (): Promise<void> => {
    if (!selectedRunId) return;
    setBusy('fork');
    setError(null);
    try {
      const result = await apiClient.forkExecutionRun(selectedRunId, forkReason.trim() || 'explore an alternative');
      setForkOpen(false);
      setForkReason('');
      setSelectedRunId(result.fork.runId);
      setSimulation(null);
      await loadRuns();
      await loadRun(result.fork.runId, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The run could not be forked.');
    } finally {
      setBusy(null);
    }
  }, [selectedRunId, forkReason, loadRuns, loadRun]);

  const scopedRuns = useMemo(() => {
    if (scope !== 'project' || !projectName) return runs;
    const token = projectName.toLowerCase();
    return runs.filter((run) => run.objective.toLowerCase().includes(token));
  }, [runs, scope, projectName]);

  const filterCounts = useMemo(() => {
    const counts: Record<RunStatusFilter, number> = {
      all: scopedRuns.length,
      active: 0,
      succeeded: 0,
      failed: 0,
      attention: 0,
    };
    for (const run of scopedRuns) {
      if (ACTIVE_STATUSES.has(run.status)) counts.active += 1;
      else if (run.status === 'SUCCEEDED') counts.succeeded += 1;
      else if (run.status === 'FAILED' || run.status === 'CANCELLED') counts.failed += 1;
      else if (run.status === 'NEEDS_ATTENTION' || run.status === 'SUSPENDED') counts.attention += 1;
    }
    return counts;
  }, [scopedRuns]);

  const visibleRuns = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return scopedRuns.filter((run) => {
      if (!matchesStatusFilter(run.status, statusFilter)) return false;
      if (!needle) return true;
      return (
        run.objective.toLowerCase().includes(needle)
        || run.id.toLowerCase().includes(needle)
        || (run.error?.toLowerCase().includes(needle) ?? false)
        || (run.verdict?.toLowerCase().includes(needle) ?? false)
      );
    });
  }, [scopedRuns, statusFilter, searchQuery]);

  const copyRunId = useCallback(async (runId: string) => {
    try {
      await navigator.clipboard.writeText(runId);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1400);
    } catch {
      setCopiedId(false);
    }
  }, []);

  const scopeTabs: ReadonlyArray<SegmentedTabItem<'all' | 'project'>> = useMemo(() => {
    if (!projectName) return [];
    return [
      { id: 'all', label: 'All runs', count: runs.length },
      {
        id: 'project',
        label: projectName,
        count: runs.filter((r) => r.objective.toLowerCase().includes(projectName.toLowerCase())).length,
      },
    ];
  }, [projectName, runs]);

  const criteriaById = useMemo(() => {
    const map = new Map<string, { description: string; mandatory: boolean; classification: string }>();
    for (const criterion of snapshot?.run.intent.acceptanceCriteria ?? []) {
      map.set(criterion.id, {
        description: criterion.description,
        mandatory: criterion.mandatory,
        classification: criterion.criterionClass,
      });
    }
    return map;
  }, [snapshot]);

  const pendingApprovals = useMemo(
    () => (snapshot?.approvals ?? []).filter((approval) => approval.consumedAt === null && approval.decision === null),
    [snapshot],
  );

  const journal = useMemo(
    () => (snapshot?.journal ?? []).toSorted((left, right) => right.runSeq - left.runSeq).slice(0, 40),
    [snapshot],
  );
  const historyBlocked = trace ? trace.compatibility.status !== 'compatible' : false;
  const appliedMigrations = trace?.compatibility.appliedMigrations ?? [];
  return (
    <div className={styles.workspace}>
      <p className={styles.srOnly} role="status" aria-live="polite">
        {loading ? 'Loading execution runs.' : snapshot ? `Showing ${snapshot.run.id}.` : 'No run selected.'}
      </p>

      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <span className={styles.toolbarCount}>
            <Activity size={14} aria-hidden="true" />
            {runs.length} run{runs.length === 1 ? '' : 's'}
          </span>
          {runs.some((run) => ACTIVE_STATUSES.has(run.status)) && (
            <span className={styles.liveText}>
              {runs.filter((run) => ACTIVE_STATUSES.has(run.status)).length} active
            </span>
          )}
          {scopeTabs.length > 0 && (
            <SegmentedTabs
              tabs={scopeTabs}
              value={scope}
              onChange={setScope}
              layoutId="studio-runs-scope"
              ariaLabel="Filter runs by project context"
              size="compact"
            />
          )}
        </div>

        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => void bootstrap()}
            aria-label="Refresh runs"
            title="Refresh runs"
          >
            <RefreshCw size={14} className={loading ? styles.spinning : undefined} aria-hidden="true" />
          </button>
          <button type="button" className={styles.primaryBtn} onClick={() => setCreateOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            New run
          </button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {error && (
          <motion.div
            className={styles.errorBanner}
            role="alert"
            initial={isInstant ? false : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
            exit={{ opacity: 0, y: -4, transition: { duration: isInstant ? 0.001 : 0.12 } }}
          >
            <span className={styles.errorMain}>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{error}</span>
            </span>
            <button type="button" className={styles.dismissBtn} onClick={() => setError(null)} aria-label="Dismiss error">
              <X size={13} aria-hidden="true" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {!loading && runs.length === 0 ? (
        <div className={styles.emptyStage}>
          <span className={styles.emptyIcon}>
            <History size={20} aria-hidden="true" />
          </span>
          <h2>No runs yet</h2>
          <p>
            Compile a run with explicit deliverables and acceptance criteria. Execution status and verification
            evidence are kept separate for every step.
          </p>
          <button type="button" className={styles.primaryBtn} onClick={() => setCreateOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            New run
          </button>
        </div>
      ) : (
        <div className={styles.layout}>
          <section className={styles.rail} aria-label="Autonomous runs">
            <div className={styles.railControls}>
              <div className={styles.searchWrap}>
                <Search size={13} className={styles.searchIcon} aria-hidden="true" />
                <input
                  type="search"
                  className={styles.searchInput}
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Filter by objective or ID…"
                  aria-label="Filter runs"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className={styles.searchClear}
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear filter"
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className={styles.filterRow} role="group" aria-label="Filter runs by status">
                {STATUS_FILTER_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={styles.filterTab}
                    aria-pressed={statusFilter === option.id}
                    onClick={() => setStatusFilter(option.id)}
                  >
                    <span>{option.label}</span>
                    <span className={styles.filterCount}>{filterCounts[option.id]}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className={styles.runList} aria-busy={loading}>
              {loading && runs.length === 0 ? (
                [0, 1, 2].map((item) => (
                  <div key={item} className={styles.skeletonCard} aria-hidden="true">
                    <div className={styles.skeletonCardTop}>
                      <div className={styles.skeletonObjective}>
                        <span className={styles.skeletonLine} style={{ width: '92%' }} />
                        <span className={styles.skeletonLine} style={{ width: '64%' }} />
                      </div>
                    </div>
                    <span className={styles.skeletonLine} data-width="short" />
                  </div>
                ))
              ) : visibleRuns.length === 0 ? (
                <div className={styles.railEmpty}>
                  <p className={styles.panelEmpty}>
                    {searchQuery || statusFilter !== 'all'
                      ? 'No runs match these filters.'
                      : `No runs match ${projectName}.`}
                  </p>
                  {(searchQuery || statusFilter !== 'all') && (
                    <button
                      type="button"
                      className={styles.resetFilterBtn}
                      onClick={() => {
                        setSearchQuery('');
                        setStatusFilter('all');
                      }}
                    >
                      Reset filters
                    </button>
                  )}
                </div>
              ) : (
                <AnimatePresence initial={false}>
                  {visibleRuns.map((run) => {
                    const active = run.id === selectedRunId;
                    return (
                      <motion.div
                        key={run.id}
                        className="w-full"
                        initial={isInstant ? false : { opacity: 0, y: 4 }}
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
                          className={styles.runCard}
                          data-active={active}
                          aria-current={active ? 'true' : undefined}
                          onClick={() => selectRun(run.id)}
                        >
                          <span className={styles.runObjective}>{run.objective}</span>
                          <span className={styles.runMeta}>
                            <span data-tone={statusTone(run.status)}>{formatStatus(run.status)}</span>
                            <span>·</span>
                            <span data-tone={verdictTone(run.verdict)}>{run.verdict ? formatStatus(run.verdict) : 'Unverified'}</span>
                            <span className={styles.runTime}>{relativeTime(run.updatedAt)}</span>
                          </span>
                          {run.error && <span className={styles.runError}>{run.error}</span>}
                        </button>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              )}
            </div>
          </section>

          <section className={styles.detail} aria-busy={loading}>
            <AnimatePresence mode="wait" initial={false}>
              {!snapshot ? (
                loading ? (
                  <motion.div
                    key="loading"
                    className={styles.detailSkeleton}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    aria-hidden="true"
                  >
                    <div className={styles.skeletonHead}>
                      <span className={styles.skeletonLine} style={{ width: '16%' }} />
                      <span className={styles.skeletonTitle} />
                      <span className={styles.skeletonLine} style={{ width: '58%' }} />
                    </div>
                    <div className={styles.skeletonSignals}>
                      {[0, 1, 2, 3].map((item) => (
                        <span key={item} className={styles.skeletonSignal} />
                      ))}
                    </div>
                    <div className={styles.skeletonPanels}>
                      <div className={styles.skeletonPanel} />
                      <div className={styles.skeletonPanel} />
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key="empty"
                    className={styles.emptyStage}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                  >
                    <History size={20} aria-hidden="true" />
                    <h2>Select a run</h2>
                    <p>Its journal, evidence, attempts, and replay options appear here.</p>
                  </motion.div>
                )
              ) : (
                <motion.article
                  key={snapshot.run.id}
                  className={styles.article}
                  initial={isInstant ? false : { opacity: 0, y: profile.travelPx }}
                  animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
                  exit={{ opacity: 0, transition: { duration: isInstant ? 0.001 : profile.exitMs / 1000 } }}
                >
                  <div className={styles.detailHead}>
                    <div className={styles.detailTitle}>
                      <div className={styles.runIdRow}>
                        <span className={styles.runId}>{snapshot.run.id}</span>
                        <button
                          type="button"
                          className={styles.copyIdBtn}
                          onClick={() => void copyRunId(snapshot.run.id)}
                          aria-label={copiedId ? 'Run ID copied' : 'Copy run ID'}
                          title="Copy run ID"
                        >
                          {copiedId ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                        </button>
                      </div>
                      <h2>{snapshot.run.intent.normalizedObjective}</h2>
                      <p>
                        Plan revision {snapshot.revision.revision} · duration{' '}
                        {formatDuration(snapshot.run.createdAt, snapshot.run.updatedAt)} · updated{' '}
                        {formatTime(snapshot.run.updatedAt)}
                        {snapshot.run.parentRunId ? ' · forked run' : ''}
                      </p>
                    </div>
                    <div className={styles.controls}>
                      {snapshot.run.status === 'SUSPENDED' && (
                        <button type="button" className={styles.ghostBtn} onClick={() => void act('resume', 'resume')} disabled={busy !== null}>
                          <Play size={13} aria-hidden="true" /> Resume
                        </button>
                      )}
                      {isActive && (
                        <button type="button" className={styles.ghostBtn} onClick={() => void act('pause', 'pause')} disabled={busy !== null}>
                          <Pause size={13} aria-hidden="true" /> Pause
                        </button>
                      )}
                      {snapshot.run.status === 'NEEDS_ATTENTION' && (
                        <button type="button" className={styles.ghostBtn} onClick={() => void act('reconcile', 'reconcile')} disabled={busy !== null}>
                          <ShieldCheck size={13} aria-hidden="true" /> Reconcile
                        </button>
                      )}
                      {!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(snapshot.run.status) && (
                        <button type="button" className={styles.dangerBtn} onClick={() => void act('cancel', 'cancel')} disabled={busy !== null}>
                          <Square size={12} aria-hidden="true" /> Cancel
                        </button>
                      )}
                    </div>
                  </div>

                  <dl className={styles.signals}>
                    <div className={styles.signal} data-tone={statusTone(snapshot.run.status)}>
                      <dt>Execution</dt>
                      <dd>{formatStatus(snapshot.run.status)}</dd>
                    </div>
                    <div className={styles.signal} data-tone={verdictTone(snapshot.run.verdict)}>
                      <dt>Verification</dt>
                      <dd>{snapshot.run.verdict ? formatStatus(snapshot.run.verdict) : 'Not checked'}</dd>
                    </div>
                    <div className={styles.signal}>
                      <dt>Attempts</dt>
                      <dd>{snapshot.attempts.length}</dd>
                    </div>
                    <div className={styles.signal}>
                      <dt>Evidence</dt>
                      <dd>{snapshot.evidence.length}</dd>
                    </div>
                    <div className={styles.signal}>
                      <dt>Artifacts</dt>
                      <dd>{snapshot.artifacts.length}</dd>
                    </div>
                  </dl>

                  {snapshot.run.error && (
                    <div className={styles.errorNote}>
                      <AlertTriangle size={14} aria-hidden="true" /> {snapshot.run.error}
                    </div>
                  )}

                  {snapshot.run.verdictReport && (
                    <div className={styles.verdictNote} data-tone={verdictTone(snapshot.run.verdict)}>
                      <ShieldCheck size={15} aria-hidden="true" />
                      <div>
                        <strong>{snapshot.run.verdictReport.verdict}</strong>
                        <span>
                          {snapshot.run.verdictReport.reasons.length > 0
                            ? snapshot.run.verdictReport.reasons.join(' · ')
                            : 'Every mandatory criterion has supporting evidence.'}
                        </span>
                      </div>
                    </div>
                  )}

                  <AnimatePresence initial={false}>
                    {pendingApprovals.map((approval) => (
                      <motion.div
                        key={approval.id}
                        className={styles.approval}
                        initial={isInstant ? false : { opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
                        exit={{ opacity: 0, y: -4, transition: { duration: isInstant ? 0.001 : 0.12 } }}
                      >
                        <div className={styles.approvalText}>
                          <strong>Exact-action approval required</strong>
                          <span>
                            {approval.toolId} → <code>{approval.target}</code> · params {approval.paramsHash.slice(0, 10)}… ·
                            expires {formatTime(approval.expiresAt)}
                          </span>
                        </div>
                        <div className={styles.approvalActions}>
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            onClick={() => void decideApproval(approval.id, 'denied')}
                            disabled={busy !== null}
                          >
                            Deny
                          </button>
                          <button
                            type="button"
                            className={styles.primaryBtn}
                            onClick={() => void decideApproval(approval.id, 'approved')}
                            disabled={busy !== null}
                          >
                            Approve
                          </button>
                        </div>
                      </motion.div>
                    ))}
                  </AnimatePresence>

                  <div className={styles.twoCol}>
                    <section className={styles.panel}>
                      <header className={styles.panelHead}>
                        <h3>
                          <FileCheck2 size={14} aria-hidden="true" /> Acceptance criteria
                        </h3>
                        <span>{snapshot.run.intent.acceptanceCriteria.length}</span>
                      </header>
                      <ul className={styles.criteria}>
                        {snapshot.run.intent.acceptanceCriteria.map((criterion) => {
                          const verdict = snapshot.run.verdictReport?.criteria.find(
                            (entry) => entry.criterionId === criterion.id,
                          );
                          const state = verdict?.state ?? 'NOT_CHECKED';
                          const tone =
                            state === 'PASSED'
                              ? 'ok'
                              : state === 'FAILED'
                                ? 'bad'
                                : state === 'NOT_CHECKED'
                                  ? 'idle'
                                  : 'attention';
                          const evidence = snapshot.evidence.filter((entry) => entry.criterionId === criterion.id);
                          return (
                            <li key={criterion.id} className={styles.criterion}>
                              <span className={styles.criterionState} data-tone={tone}>
                                {state === 'PASSED' ? (
                                  <CheckCircle2 size={13} aria-hidden="true" />
                                ) : state === 'FAILED' ? (
                                  <XCircle size={13} aria-hidden="true" />
                                ) : (
                                  <Clock size={13} aria-hidden="true" />
                                )}
                                {state.replace(/_/g, ' ').toLowerCase()}
                              </span>
                              <span className={styles.criterionText}>
                                {criteriaById.get(criterion.id)?.description ?? criterion.description}
                                <span className={styles.criterionMeta}>
                                  {criterion.criterionClass.replace(/_/g, ' ')} · {evidence.length} observation
                                  {evidence.length === 1 ? '' : 's'}
                                  {criterion.mandatory ? ' · mandatory' : ''}
                                </span>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </section>

                    <section className={styles.panel}>
                      <header className={styles.panelHead}>
                        <h3>
                          <FileText size={14} aria-hidden="true" /> Artifacts
                        </h3>
                        <span>{snapshot.artifacts.length}</span>
                      </header>
                      {snapshot.artifacts.length === 0 ? (
                        <p className={styles.panelEmpty}>No artifacts were committed.</p>
                      ) : (
                        <ul className={styles.artifacts}>
                          {snapshot.artifacts.map((artifact) => (
                            <li key={artifact.path}>
                              <span className={styles.artifactPath}>{artifact.path}</span>
                              <span className={styles.artifactMeta}>
                                {formatBytes(artifact.bytes)} · sha {artifact.sha256.slice(0, 10)}…
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  </div>

                  <OperationalRunPanel runId={snapshot.run.id} refreshKey={snapshot.journal.length} />

                  <section className={styles.panel} aria-label="Execution journal">
                    <header className={styles.panelHead}>
                      <h3>
                        <History size={14} aria-hidden="true" /> Journal
                      </h3>
                      <span>
                        newest first
                        {trace && trace.compatibility.status !== 'compatible'
                          ? ` · history ${trace.compatibility.status.replace(/_/g, ' ')}`
                          : appliedMigrations.length > 0
                            ? ' · history migrated'
                            : ''}
                      </span>
                    </header>
                    <ol className={styles.timeline}>
                      {journal.map((entry) => (
                        <li key={`${entry.runSeq}-${entry.kind}`} className={styles.timelineItem}>
                          <span className={styles.timelineSeq}>#{entry.runSeq}</span>
                          <span className={styles.timelineDot} />
                          <span className={styles.timelineBody}>
                            <span className={styles.timelineKind}>{entry.kind.replace(/_/g, ' ')}</span>
                            <span className={styles.timelineSummary}>{payloadSummary(entry.payload)}</span>
                          </span>
                          <span className={styles.timelineTime}>{formatTime(entry.ts)}</span>
                        </li>
                      ))}
                    </ol>
                  </section>

                  <section className={styles.panel} aria-label="Activity attempts">
                    <header className={styles.panelHead}>
                      <h3>
                        <Activity size={14} aria-hidden="true" /> Attempts
                      </h3>
                      <span>{snapshot.attempts.length}</span>
                    </header>
                    {snapshot.attempts.length === 0 ? (
                      <p className={styles.panelEmpty}>No tool activity was dispatched.</p>
                    ) : (
                      <div className={styles.attemptTableWrap}>
                        <div className={styles.attemptHeader} aria-hidden="true">
                          <span>Tool</span>
                          <span>Effect</span>
                          <span>Status</span>
                          <span>Node</span>
                          <span>Detail</span>
                        </div>
                        {snapshot.attempts.map((attempt) => (
                          <div key={attempt.id} className={styles.attemptRow}>
                            <span className={styles.attemptTool}>{attempt.toolId}</span>
                            <span className={styles.attemptEffect}>{attempt.effect.kind.replace(/_/g, ' ')}</span>
                            <span className={styles.attemptStatus} data-tone={statusTone(attempt.status)}>
                              {formatStatus(attempt.status)}
                            </span>
                            <span className={styles.attemptNode}>{attempt.nodeId}</span>
                            <span className={styles.attemptDetail}>
                              {attempt.failure?.message ??
                                (attempt.result.state === 'committed' ? 'result committed' : attempt.dispatch.state)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className={styles.replay} aria-label="Replay options">
                    <div>
                      <h3>Replay without side effects</h3>
                      <p>
                        Simulation re-runs orchestration and verification from recorded results. Fork creates a new run
                        at this history while keeping the original intact.
                      </p>
                      {trace && (historyBlocked || appliedMigrations.length > 0) && (
                        <div className={styles.historyNote}>
                          <History size={14} aria-hidden="true" />
                          <div>
                            <strong>
                              {historyBlocked ? 'History cannot be replayed yet' : 'History migrated for replay'}
                            </strong>{' '}
                            <span>
                              {historyBlocked
                                ? trace.compatibility.reasons.join(' · ') || 'An explicit migration is required.'
                                : appliedMigrations.join(' · ')}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                    <div className={styles.replayActions}>
                      <button
                        type="button"
                        className={styles.ghostBtn}
                        onClick={() => void simulate()}
                        disabled={busy !== null || historyBlocked}
                      >
                        {busy === 'simulate' ? <Loader2 size={13} className={styles.spinning} /> : <Play size={13} />}
                        Simulate
                      </button>
                      <button
                        type="button"
                        className={styles.ghostBtn}
                        onClick={() => setForkOpen(true)}
                        disabled={busy !== null || historyBlocked}
                      >
                        <GitFork size={13} aria-hidden="true" /> Fork
                      </button>
                    </div>
                  </section>

                  <AnimatePresence initial={false}>
                    {simulation && (
                      <motion.div
                        className={styles.simulation}
                        initial={isInstant ? false : { opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
                        exit={{ opacity: 0, y: -4, transition: { duration: isInstant ? 0.001 : 0.12 } }}
                      >
                        <header>
                          <span data-tone={verdictTone(simulation.verdict)}>{simulation.verdict}</span>
                          <span>0 external calls</span>
                          {simulation.missing.length > 0 && <span>{simulation.missing.length} missing results</span>}
                          <button type="button" onClick={() => setSimulation(null)} aria-label="Close simulation">
                            <X size={13} aria-hidden="true" />
                          </button>
                        </header>
                        <p>
                          {simulation.reasons.length > 0
                            ? simulation.reasons.join(' · ')
                            : 'Recorded results replay cleanly under the current runtime.'}
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {snapshot.run.parentRunId && (
                    <button
                      type="button"
                      className={styles.parentLink}
                      onClick={() => selectRun(snapshot.run.parentRunId as string)}
                    >
                      Open parent run <ArrowRight size={13} aria-hidden="true" />
                    </button>
                  )}
                </motion.article>
              )}
            </AnimatePresence>
          </section>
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
              <Activity size={16} />
            </span>
            <div className={modalStyles.headerText}>
              <DialogTitle className={modalStyles.title}>Compile a new run</DialogTitle>
              <DialogDescription className={modalStyles.description}>
                Describe the outcome. The compiler validates deliverables and criteria before anything runs.
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className={modalStyles.form}
            aria-busy={creating}
            onSubmit={(event) => {
              event.preventDefault();
              void createRun();
            }}
          >
            <DialogBody className={modalStyles.body}>
              <div className={modalStyles.fieldGroup}>
                <div className={modalStyles.fieldLabelRow}>
                  <label className={modalStyles.fieldLabel} htmlFor="studio-request">
                    Objective
                  </label>
                </div>
                <textarea
                  id="studio-request"
                  className={modalStyles.textarea}
                  value={createRequest}
                  onChange={(event) => setCreateRequest(event.target.value)}
                  placeholder="Write a release readiness report containing blockers and owners."
                  rows={3}
                  disabled={creating}
                  aria-describedby="studio-request-hint"
                />
                <p className={modalStyles.hint} id="studio-request-hint">
                  Name expected artifacts and anything they must contain.
                </p>
              </div>

              <div className={modalStyles.optionList}>
                <label className={modalStyles.toggleCard} data-checked={synthesizeContent}>
                  <input
                    type="checkbox"
                    checked={synthesizeContent}
                    onChange={(event) => setSynthesizeContent(event.target.checked)}
                    disabled={creating}
                  />
                  <span className={modalStyles.toggleCopy}>
                    <strong>Draft missing content</strong>
                    <span>Uses your saved provider key; the compiler still validates every artifact.</span>
                  </span>
                </label>
                <label className={modalStyles.toggleCard} data-checked={needsApproval}>
                  <input
                    type="checkbox"
                    checked={needsApproval}
                    onChange={(event) => setNeedsApproval(event.target.checked)}
                    disabled={creating}
                  />
                  <span className={modalStyles.toggleCopy}>
                    <strong>Require exact-action approval</strong>
                    <span>Pause before every effect until you approve its exact target.</span>
                  </span>
                </label>
              </div>

              <div className={modalStyles.disclosurePanel}>
                <button
                  type="button"
                  className={modalStyles.disclosureTrigger}
                  aria-expanded={deliverablesOpen}
                  aria-controls="studio-deliverable-fields"
                  onClick={() => setDeliverablesOpen((open) => !open)}
                >
                  <span>Deliverable &amp; verification</span>
                  <span className={modalStyles.disclosureRight}>
                    <span className={modalStyles.disclosureSummary}>
                      {createPath.trim() ? createPath.trim() : 'Optional'}
                    </span>
                    <ChevronDown size={15} className={modalStyles.disclosureChevron} aria-hidden="true" />
                  </span>
                </button>
                <div className="t-disclosure" data-open={deliverablesOpen ? 'true' : 'false'}>
                  <div className="t-disclosure-inner" {...(!deliverablesOpen ? { inert: '' } : {})}>
                    <div id="studio-deliverable-fields" className={modalStyles.disclosureContent}>
                      <div className={modalStyles.fieldRow}>
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabel} htmlFor="studio-path">
                            Artifact path
                          </label>
                          <input
                            id="studio-path"
                            className={modalStyles.input}
                            value={createPath}
                            onChange={(event) => setCreatePath(event.target.value)}
                            placeholder="reports/release.md"
                            disabled={creating || !deliverablesOpen}
                            aria-describedby="studio-path-hint"
                          />
                          <p className={modalStyles.hint} id="studio-path-hint">
                            Workspace-relative.
                          </p>
                        </div>
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabel} htmlFor="studio-criterion">
                            Extra criterion
                          </label>
                          <input
                            id="studio-criterion"
                            className={modalStyles.input}
                            value={createCriterion}
                            onChange={(event) => setCreateCriterion(event.target.value)}
                            placeholder="contains: blockers, owners"
                            disabled={creating || !deliverablesOpen}
                          />
                        </div>
                      </div>
                      <div className={modalStyles.fieldGroup}>
                        <label className={modalStyles.fieldLabel} htmlFor="studio-content">
                          Artifact content
                        </label>
                        <textarea
                          id="studio-content"
                          className={cn(modalStyles.textarea, modalStyles.monoTextarea)}
                          value={createContent}
                          onChange={(event) => setCreateContent(event.target.value)}
                          placeholder={'# Release readiness\n\nblockers: none\nowners: platform'}
                          rows={3}
                          disabled={!createPath.trim() || creating || !deliverablesOpen}
                          aria-describedby="studio-content-hint"
                        />
                        <p className={modalStyles.hint} id="studio-content-hint">
                          {synthesizeContent
                            ? 'Leave blank only if the objective names this path. Any text entered is used verbatim.'
                            : 'Required when a path is set, unless model drafting is enabled.'}
                        </p>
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
                <button type="submit" className={modalStyles.submitBtn} disabled={creating}>
                  {creating ? <Loader2 size={14} className={modalStyles.spin} /> : <ArrowRight size={14} />}
                  {creating ? 'Compiling…' : 'Compile and run'}
                </button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={forkOpen}
        onOpenChange={(open) => {
          if (busy !== 'fork') setForkOpen(open);
        }}
      >
        <DialogContent className={modalStyles.dialogCompact}>
          <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
            <span className={modalStyles.headerIcon} aria-hidden="true">
              <GitFork size={16} />
            </span>
            <div className={modalStyles.headerText}>
              <DialogTitle className={modalStyles.title}>Fork this run</DialogTitle>
              <DialogDescription className={modalStyles.description}>
                Replay recorded history into a new independent run while keeping the original intact.
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className={modalStyles.form}
            onSubmit={(event) => {
              event.preventDefault();
              void fork();
            }}
          >
            <DialogBody className={modalStyles.body}>
              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="studio-fork-reason">
                  Why fork?
                </label>
                <input
                  id="studio-fork-reason"
                  className={modalStyles.input}
                  value={forkReason}
                  onChange={(event) => setForkReason(event.target.value)}
                  placeholder="Try a different report structure"
                />
                <p className={modalStyles.hint}>
                  Effects are evaluated under current permissions and approvals.
                </p>
              </div>
            </DialogBody>
            <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
              <div className={modalStyles.footerActions}>
                <button
                  type="button"
                  className={modalStyles.cancelBtn}
                  onClick={() => setForkOpen(false)}
                  disabled={busy !== null}
                >
                  Cancel
                </button>
                <button type="submit" className={modalStyles.submitBtn} disabled={busy !== null}>
                  {busy === 'fork' ? <Loader2 size={14} className={modalStyles.spin} /> : <GitFork size={14} />}
                  Create fork
                </button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
