import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  GitBranch,
  ListFilter,
  Radio,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { getAnimSpeedProfile } from '../../lib/motion';
import { useAppStore } from '../../store';
import { type DiagnosticAssistResult } from '../../diagnostics/assist';
import {
  assistUnifiedIncident,
  clearUnifiedDiagnostics,
  exportUnifiedDiagnostics,
  getUnifiedIncidentDetail,
  getUnifiedOverview,
  getUnifiedRunDetail,
  getUnifiedTraceDetail,
  listUnifiedRuns,
  queryUnifiedIncidents,
  queryUnifiedRecords,
  subscribeLiveDiagnostics,
  updateUnifiedIncident,
  type UnifiedIncidentDetail,
  type UnifiedOverviewResult,
  type UnifiedRunDetail,
  type UnifiedTraceDetail,
} from '../../diagnostics/client';
import {
  copyTextToClipboard,
  formatDiagnosticRecordReport,
  formatFullDiagnosticsReport,
  formatIncidentReport,
  formatIncidentStackReport,
  formatRunReport,
  formatSpanReport,
  formatTraceReport,
  formatVisibleLogsReport,
} from '../../diagnostics/format-report';
import { exportRecurringIncidentsForRsi } from '../../diagnostics/intelligence-hooks';
import type {
  DiagnosticLevel,
  DiagnosticRecord,
  ErrorCategory,
  IncidentRecord,
  IncidentStatus,
  RunSummary,
  SpanRecord,
} from '../../diagnostics/types';
import {
  exportErrorLog,
  getErrorLogSnapshot,
  subscribeErrorLog,
} from '../../lib/error-log';
import settingsStyles from '../SettingsPage.module.css';
import { ErrorLogSection } from './ErrorLogTab';
import styles from './DiagnosticsTab.module.css';

export type DiagnosticsSubView = 'overview' | 'logs' | 'runs' | 'errors' | 'traces';
export type ErrorsSectionFilter = 'all' | 'browser' | 'incidents';

export interface DiagnosticsTabProps {
  initialSubView?: DiagnosticsSubView;
  initialErrorsFilter?: ErrorsSectionFilter;
}

const LEVELS: DiagnosticLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const CATEGORIES: ErrorCategory[] = [
  'model',
  'protocol',
  'tool',
  'validation',
  'network',
  'persistence',
  'runtime',
  'context',
  'planning',
  'continuation',
  'recovery',
  'concurrency',
  'permission',
  'unknown',
];

const INITIAL_VISIBLE_LOGS = 60;

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour12: false });
  } catch {
    return String(ts);
  }
}

function formatDateTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return new Date(ts).toISOString();
  }
}

function downloadJsonText(filename: string, jsonText: string): void {
  try {
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch {
    // Ignore export download failures in non-DOM or restricted environments.
  }
}

interface SpanTreeNode {
  span: SpanRecord;
  depth: number;
}

function buildSpanTree(spans: readonly SpanRecord[]): SpanTreeNode[] {
  const byParent = new Map<string | null, SpanRecord[]>();
  const spanIds = new Set(spans.map((s) => s.spanId));
  for (const span of spans) {
    const parentKey = span.parentSpanId && spanIds.has(span.parentSpanId) ? span.parentSpanId : null;
    const list = byParent.get(parentKey) ?? [];
    list.push(span);
    byParent.set(parentKey, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.startTime - b.startTime);
  }

  const ordered: SpanTreeNode[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const span of byParent.get(parentId) ?? []) {
      ordered.push({ span, depth });
      visit(span.spanId, depth + 1);
    }
  };
  visit(null, 0);
  return ordered;
}

export function DiagnosticsTab({
  initialSubView = 'overview',
  initialErrorsFilter = 'all',
}: DiagnosticsTabProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const [subView, setSubView] = useState<DiagnosticsSubView>(initialSubView);
  const [errorsFilter, setErrorsFilter] = useState<ErrorsSectionFilter>(initialErrorsFilter);
  const [loading, setLoading] = useState(false);
  const [liveMode, setLiveMode] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [clearFeedback, setClearFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);
  const clearFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const browserErrorSnapshot = useSyncExternalStore(
    subscribeErrorLog,
    getErrorLogSnapshot,
    getErrorLogSnapshot,
  );

  useEffect(() => {
    setSubView(initialSubView);
  }, [initialSubView]);

  useEffect(() => {
    setErrorsFilter(initialErrorsFilter);
  }, [initialErrorsFilter]);

  const [overview, setOverview] = useState<UnifiedOverviewResult | null>(null);

  const [logRecords, setLogRecords] = useState<DiagnosticRecord[]>([]);
  const [logCursor, setLogCursor] = useState<string | null>(null);
  const [visibleLogLimit, setVisibleLogLimit] = useState(INITIAL_VISIBLE_LOGS);
  const [expandedRecordId, setExpandedRecordId] = useState<string | null>(null);
  const [logSearch, setLogSearch] = useState('');
  const [logLevel, setLogLevel] = useState<string>('');
  const [logCategory, setLogCategory] = useState<string>('');
  const [logComponent, setLogComponent] = useState('');
  const [logProvider, setLogProvider] = useState('');
  const [logRunId, setLogRunId] = useState('');
  const [logTraceId, setLogTraceId] = useState('');
  const [logToolName, setLogToolName] = useState('');
  const [logUnresolvedOnly, setLogUnresolvedOnly] = useState(false);
  const [logOrder, setLogOrder] = useState<'desc' | 'asc'>('desc');

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<UnifiedRunDetail | null>(null);
  const [expandedRunRecordId, setExpandedRunRecordId] = useState<string | null>(null);

  const [incidents, setIncidents] = useState<IncidentRecord[]>([]);
  const [incidentStatusFilter, setIncidentStatusFilter] = useState<string>('');
  const [incidentSearch, setIncidentSearch] = useState('');
  const [selectedFingerprint, setSelectedFingerprint] = useState<string | null>(null);
  const [incidentDetail, setIncidentDetail] = useState<UnifiedIncidentDetail | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [assistResult, setAssistResult] = useState<DiagnosticAssistResult | null>(null);
  const [assistLoading, setAssistLoading] = useState(false);
  const [rsiSignalCount, setRsiSignalCount] = useState<number | null>(null);

  const [traceInput, setTraceInput] = useState('');
  const [traceDetail, setTraceDetail] = useState<UnifiedTraceDetail | null>(null);
  const [expandedSpanId, setExpandedSpanId] = useState<string | null>(null);
  const [expandedTraceRecordId, setExpandedTraceRecordId] = useState<string | null>(null);

  const copyText = useCallback(async (text: string, id: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    }
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getUnifiedOverview();
      setOverview(res);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLogs = useCallback(
    async (cursor?: string | null) => {
      setLoading(true);
      try {
        const res = await queryUnifiedRecords({
          search: logSearch || undefined,
          level: logLevel ? (logLevel as DiagnosticLevel) : undefined,
          category: logCategory ? (logCategory as ErrorCategory) : undefined,
          component: logComponent || undefined,
          provider: logProvider || undefined,
          runId: logRunId || undefined,
          traceId: logTraceId || undefined,
          toolName: logToolName || undefined,
          unresolvedOnly: logUnresolvedOnly,
          order: logOrder,
          cursor: cursor ?? undefined,
          limit: 100,
        });
        if (cursor) {
          setLogRecords((prev) => [...prev, ...res.items]);
        } else {
          setLogRecords(res.items);
          setVisibleLogLimit(INITIAL_VISIBLE_LOGS);
        }
        setLogCursor(res.nextCursor);
      } finally {
        setLoading(false);
      }
    },
    [
      logCategory,
      logComponent,
      logLevel,
      logOrder,
      logProvider,
      logRunId,
      logSearch,
      logToolName,
      logTraceId,
      logUnresolvedOnly,
    ],
  );

  const loadRuns = useCallback(async () => {
    setLoading(true);
    try {
      const page = await listUnifiedRuns({ limit: 80 });
      setRuns(page.items);
      if (page.items.length > 0 && !selectedRunId) {
        setSelectedRunId(page.items[0].runId);
      }
    } finally {
      setLoading(false);
    }
  }, [selectedRunId]);

  const loadRunDetail = useCallback(async (runId: string) => {
    const detail = await getUnifiedRunDetail(runId);
    setRunDetail(detail);
    setExpandedRunRecordId(null);
  }, []);

  const loadIncidents = useCallback(async () => {
    setLoading(true);
    try {
      const page = await queryUnifiedIncidents({
        status: incidentStatusFilter ? (incidentStatusFilter as IncidentStatus) : undefined,
        search: incidentSearch || undefined,
        limit: 100,
      });
      setIncidents(page.items);
      if (page.items.length > 0 && !selectedFingerprint) {
        setSelectedFingerprint(page.items[0].fingerprint);
      }
    } finally {
      setLoading(false);
    }
  }, [incidentSearch, incidentStatusFilter, selectedFingerprint]);

  const loadIncidentDetail = useCallback(async (fingerprint: string) => {
    const detail = await getUnifiedIncidentDetail(fingerprint);
    setIncidentDetail(detail);
    setNotesDraft(detail?.incident.developerNotes ?? '');
    setAssistResult(null);
  }, []);

  const loadTrace = useCallback(async (traceId: string) => {
    if (!traceId.trim()) return;
    setLoading(true);
    try {
      const detail = await getUnifiedTraceDetail(traceId.trim());
      setTraceDetail(detail);
      setExpandedSpanId(null);
      setExpandedTraceRecordId(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (subView === 'overview') void loadOverview();
    else if (subView === 'logs') void loadLogs();
    else if (subView === 'runs') void loadRuns();
    else if (subView === 'errors') void loadIncidents();
  }, [subView, loadOverview, loadLogs, loadRuns, loadIncidents]);

  useEffect(() => {
    if (subView === 'runs' && selectedRunId) {
      void loadRunDetail(selectedRunId);
    }
  }, [subView, selectedRunId, loadRunDetail]);

  useEffect(() => {
    if (subView === 'errors' && selectedFingerprint) {
      void loadIncidentDetail(selectedFingerprint);
    }
  }, [subView, selectedFingerprint, loadIncidentDetail]);

  useEffect(() => {
    if (!liveMode) return;
    const filters =
      subView === 'runs' && selectedRunId
        ? { runId: selectedRunId }
        : subView === 'traces' && traceInput
          ? { traceId: traceInput }
          : {};
    return subscribeLiveDiagnostics(filters, (record) => {
      if (subView === 'logs') {
        setLogRecords((prev) => (logOrder === 'desc' ? [record, ...prev] : [...prev, record]).slice(0, 500));
      } else if (subView === 'runs' && record.runId === selectedRunId) {
        setRunDetail((prev) =>
          prev
            ? { ...prev, records: [...prev.records, record] }
            : { runId: selectedRunId ?? '', summary: null, records: [record], spans: [] },
        );
      }
    });
  }, [liveMode, logOrder, selectedRunId, subView, traceInput]);

  const openRunInspector = useCallback((runId: string) => {
    setSelectedRunId(runId);
    setSubView('runs');
  }, []);

  const openTraceInspector = useCallback(
    (traceId: string) => {
      setTraceInput(traceId);
      setSubView('traces');
      void loadTrace(traceId);
    },
    [loadTrace],
  );

  const openIncidentInspector = useCallback((fingerprint: string) => {
    setSelectedFingerprint(fingerprint);
    setErrorsFilter('incidents');
    setSubView('errors');
  }, []);

  const buildScopedReportText = useCallback(async (): Promise<string> => {
    const bundle = await exportUnifiedDiagnostics({
      runId: subView === 'runs' && selectedRunId ? selectedRunId : undefined,
      traceId: subView === 'traces' && traceInput ? traceInput : undefined,
      fingerprint: subView === 'errors' && selectedFingerprint ? selectedFingerprint : undefined,
    });
    return formatFullDiagnosticsReport(bundle, exportErrorLog());
  }, [selectedFingerprint, selectedRunId, subView, traceInput]);

  const handleExport = useCallback(async () => {
    const jsonText = await buildScopedReportText();
    downloadJsonText('diagnostics-export.json', jsonText);
  }, [buildScopedReportText]);

  const handleCopyFullReport = useCallback(async () => {
    const jsonText = await buildScopedReportText();
    await copyText(jsonText, 'top-report');
  }, [buildScopedReportText, copyText]);

  const handleSaveIncidentPatch = useCallback(
    async (patch: Partial<Pick<IncidentRecord, 'status' | 'developerNotes' | 'verifiedRecovery'>>) => {
      if (!selectedFingerprint) return;
      const updated = await updateUnifiedIncident(selectedFingerprint, patch);
      if (updated) {
        setIncidentDetail((prev) => (prev ? { ...prev, incident: updated } : null));
        setIncidents((prev) => prev.map((i) => (i.fingerprint === updated.fingerprint ? updated : i)));
      }
    },
    [selectedFingerprint],
  );

  const handleRunAssist = useCallback(async () => {
    if (!selectedFingerprint) return;
    setAssistLoading(true);
    try {
      const result = await assistUnifiedIncident(selectedFingerprint);
      setAssistResult(result);
    } finally {
      setAssistLoading(false);
    }
  }, [selectedFingerprint]);

  const handleExportRsiSignals = useCallback(() => {
    const signals = exportRecurringIncidentsForRsi(incidents, 2);
    setRsiSignalCount(signals.length);
  }, [incidents]);

  useEffect(() => {
    return () => {
      if (clearFeedbackTimerRef.current !== null) {
        clearTimeout(clearFeedbackTimerRef.current);
      }
    };
  }, []);

  const handleClearAll = useCallback(async () => {
    if (clearingAll) return;
    setClearingAll(true);
    setClearFeedback(null);
    if (clearFeedbackTimerRef.current !== null) {
      clearTimeout(clearFeedbackTimerRef.current);
      clearFeedbackTimerRef.current = null;
    }

    try {
      const result = await clearUnifiedDiagnostics();
      setLogRecords([]);
      setLogCursor(null);
      setVisibleLogLimit(INITIAL_VISIBLE_LOGS);
      setExpandedRecordId(null);
      setRuns([]);
      setSelectedRunId(null);
      setRunDetail(null);
      setExpandedRunRecordId(null);
      setIncidents([]);
      setSelectedFingerprint(null);
      setIncidentDetail(null);
      setNotesDraft('');
      setAssistResult(null);
      setRsiSignalCount(null);
      setTraceInput('');
      setTraceDetail(null);
      setExpandedSpanId(null);
      setExpandedTraceRecordId(null);
      setConfirmClearAll(false);

      await loadOverview();

      if (result.error) {
        setClearFeedback({
          tone: 'error',
          message: `Browser diagnostics cleared, but server clear failed: ${result.error}`,
        });
      } else {
        setClearFeedback({
          tone: 'ok',
          message: result.serverCleared
            ? 'Cleared all browser and server traces, errors, runs, and logs.'
            : 'Cleared all browser traces, errors, runs, and logs.',
        });
        clearFeedbackTimerRef.current = setTimeout(() => {
          setClearFeedback(null);
          clearFeedbackTimerRef.current = null;
        }, 4000);
      }
    } catch (err) {
      setConfirmClearAll(false);
      setClearFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to clear diagnostics.',
      });
    } finally {
      setClearingAll(false);
    }
  }, [clearingAll, loadOverview]);

  const visibleLogs = useMemo(() => logRecords.slice(0, visibleLogLimit), [logRecords, visibleLogLimit]);
  const spanTree = useMemo(() => buildSpanTree(traceDetail?.spans ?? []), [traceDetail]);

  const traceBounds = useMemo(() => {
    if (!traceDetail || traceDetail.spans.length === 0) return { min: 0, span: 1 };
    const min = Math.min(...traceDetail.spans.map((s) => s.startTime));
    const max = Math.max(...traceDetail.spans.map((s) => s.endTime ?? s.startTime + (s.durationMs ?? 1)));
    return { min, span: Math.max(1, max - min) };
  }, [traceDetail]);

  const totalErrorCount = browserErrorSnapshot.unique + (overview?.metrics.openIncidents ?? 0);
  const incidentSampleStack = incidentDetail?.incident.sampleError?.stack || incidentDetail?.incident.sampleStack;

  return (
    <div className={styles.root}>
      <div className={styles.topBar}>
        <nav className={styles.subNav} aria-label="Diagnostics sections">
          {(
            [
              { id: 'overview', label: 'Overview', icon: Activity },
              { id: 'logs', label: 'Logs', icon: ListFilter },
              { id: 'runs', label: 'Runs', icon: RefreshCw },
              { id: 'errors', label: 'Errors', icon: AlertTriangle, count: totalErrorCount },
              { id: 'traces', label: 'Traces', icon: GitBranch },
            ] as ReadonlyArray<{
              id: DiagnosticsSubView;
              label: string;
              icon: typeof Activity;
              count?: number;
            }>
          ).map((item) => {
            const active = subView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={styles.subNavBtn}
                data-active={active}
                onClick={() => setSubView(item.id)}
              >
                {active && (
                  <motion.span
                    layoutId="diagnostics-subnav-indicator"
                    className={styles.subNavIndicator}
                    aria-hidden="true"
                    transition={isInstant ? { duration: 0.001 } : profile.spring}
                  />
                )}
                <span className={styles.subNavBtnInner}>
                  <item.icon size={13} aria-hidden="true" />
                  <span>{item.label}</span>
                  {item.count !== undefined && item.count > 0 && (
                    <span className={styles.subNavCount}>{item.count}</span>
                  )}
                </span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className={styles.toolbarStrip}>
        <span className={styles.surfaceMeta}>
          <span
            className={styles.surfaceDot}
            data-connected={overview?.serverAvailable ? 'true' : 'false'}
            aria-hidden="true"
          />
          {overview?.serverAvailable ? 'Browser + Server' : 'Browser local'}
        </span>
        <div className={styles.toolbarButtons}>
          <button
            type="button"
            className={settingsStyles.actionBtn}
            onClick={() => setLiveMode((prev) => !prev)}
            aria-pressed={liveMode}
          >
            <Radio size={13} aria-hidden="true" />
            {liveMode ? 'Live: On' : 'Live: Off'}
          </button>
          <button
            type="button"
            className={settingsStyles.actionBtn}
            onClick={() => void handleCopyFullReport()}
          >
            {copiedId === 'top-report' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {copiedId === 'top-report' ? 'Copied' : 'Copy Report'}
          </button>
          <button type="button" className={settingsStyles.actionBtn} onClick={() => void handleExport()}>
            <Download size={13} aria-hidden="true" />
            Export JSON
          </button>
          {confirmClearAll ? (
            <div className={styles.confirmGroup}>
              <button
                type="button"
                className={settingsStyles.dangerBtn}
                onClick={() => void handleClearAll()}
                disabled={clearingAll}
              >
                <Trash2 size={13} aria-hidden="true" />
                {clearingAll ? 'Clearing...' : 'Confirm Clear All'}
              </button>
              <button
                type="button"
                className={settingsStyles.actionBtn}
                onClick={() => setConfirmClearAll(false)}
                disabled={clearingAll}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className={settingsStyles.dangerBtn}
              onClick={() => {
                setClearFeedback(null);
                setConfirmClearAll(true);
              }}
              disabled={clearingAll}
              aria-label="Clear all diagnostics"
            >
              <Trash2 size={13} aria-hidden="true" />
              Clear All
            </button>
          )}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {clearFeedback && (
          <motion.div
            key="clear-feedback"
            className={styles.clearBanner}
            data-tone={clearFeedback.tone}
            role={clearFeedback.tone === 'error' ? 'alert' : 'status'}
            initial={isInstant ? false : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={isInstant ? { opacity: 0 } : { opacity: 0, y: -4 }}
            transition={{ duration: isInstant ? 0.001 : 0.16, ease: profile.easeOut }}
          >
            <span>{clearFeedback.message}</span>
            <button
              type="button"
              className={styles.clearBannerClose}
              onClick={() => setClearFeedback(null)}
              aria-label="Dismiss notification"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <motion.div
        key={subView}
        initial={isInstant ? false : { opacity: 0, y: Math.min(6, profile.travelPx) }}
        animate={{ opacity: 1, y: 0 }}
        transition={
          isInstant
            ? { duration: 0.001 }
            : { duration: Math.max(0.14, profile.enterMs / 1000), ease: profile.easeOut }
        }
      >
      {subView === 'overview' && (
        <section aria-label="Diagnostics overview">
          <div className={styles.gridCards}>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statCardBtn}`}
              onClick={() => {
                setErrorsFilter('browser');
                setSubView('errors');
              }}
            >
              <span className={styles.statLabel}>Browser Error Log</span>
              <span className={styles.statValue}>{browserErrorSnapshot.unique}</span>
              <span className={styles.statSub}>
                {browserErrorSnapshot.total} total occurrences
              </span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statCardBtn}`}
              onClick={() => setSubView('logs')}
            >
              <span className={styles.statLabel}>Errors & Fatal</span>
              <span className={styles.statValue}>
                {(overview?.metrics.countsByLevel.error ?? 0) + (overview?.metrics.countsByLevel.fatal ?? 0)}
              </span>
              <span className={styles.statSub}>
                Warn: {overview?.metrics.countsByLevel.warn ?? 0} · Info: {overview?.metrics.countsByLevel.info ?? 0}
              </span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statCardBtn}`}
              onClick={() => {
                setErrorsFilter('incidents');
                setSubView('errors');
              }}
            >
              <span className={styles.statLabel}>Open Incidents</span>
              <span className={styles.statValue}>{overview?.metrics.openIncidents ?? 0}</span>
              <span className={styles.statSub}>Grouped by fingerprint</span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statCardBtn}`}
              onClick={() => setSubView('runs')}
            >
              <span className={styles.statLabel}>Stalled Runs</span>
              <span className={styles.statValue}>{overview?.metrics.stalledRuns ?? 0}</span>
              <span className={styles.statSub}>Heartbeat & continuation checks</span>
            </button>
            <div className={styles.statCard}>
              <span className={styles.statLabel}>Tool Failure Rate</span>
              <span className={styles.statValue}>
                {Math.round((overview?.metrics.toolFailureRate ?? 0) * 100)}%
              </span>
              <span className={styles.statSub}>
                Recovery rate: {Math.round((overview?.metrics.recoverySuccessRate ?? 1) * 100)}%
              </span>
            </div>
          </div>

          <div className={styles.panel} style={{ marginTop: 12 }}>
            <div className={styles.panelHead}>
              <h3 className={styles.panelTitle}>Error Trend</h3>
              <button
                type="button"
                className={settingsStyles.actionBtn}
                onClick={() => void loadOverview()}
                disabled={loading}
              >
                <RefreshCw size={13} aria-hidden="true" />
                Refresh
              </button>
            </div>
            <TrendSparkline buckets={overview?.metrics.trendBuckets ?? []} />
          </div>

          <div className={styles.panel} style={{ marginTop: 12 }}>
            <h3 className={styles.panelTitle}>Provider & Model Reliability</h3>
            {(overview?.metrics.providerReliability.length ?? 0) === 0 ? (
              <div className={styles.empty}>No model turns recorded yet.</div>
            ) : (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Model</th>
                      <th>Requests</th>
                      <th>Failures</th>
                      <th>Success</th>
                      <th>Avg ms</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview?.metrics.providerReliability.map((row) => (
                      <tr key={`${row.provider}:${row.model}`}>
                        <td>{row.provider}</td>
                        <td className={styles.mono}>{row.model}</td>
                        <td>{row.requests}</td>
                        <td>{row.failures}</td>
                        <td>{Math.round(row.successRate * 100)}%</td>
                        <td>{row.avgDurationMs}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className={styles.panel} style={{ marginTop: 12 }}>
            <h3 className={styles.panelTitle}>Tool Execution Reliability</h3>
            {(overview?.metrics.toolStats.length ?? 0) === 0 ? (
              <div className={styles.empty}>No tool invocations recorded yet.</div>
            ) : (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Tool</th>
                      <th>Attempts</th>
                      <th>Failures</th>
                      <th>Failure Rate</th>
                      <th>Avg ms</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview?.metrics.toolStats.map((tool) => (
                      <tr key={tool.toolName}>
                        <td className={styles.mono}>{tool.toolName}</td>
                        <td>{tool.attempts}</td>
                        <td>{tool.failures}</td>
                        <td>{Math.round(tool.failureRate * 100)}%</td>
                        <td>{tool.avgDurationMs}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {subView === 'logs' && (
        <section className={styles.panel} aria-label="Diagnostic logs">
          <div className={styles.filterBar}>
            <input
              type="text"
              className={styles.input}
              placeholder="Search message, event, error, trace or run ID"
              aria-label="Search diagnostic logs"
              value={logSearch}
              onChange={(e) => setLogSearch(e.target.value)}
            />
            <select
              className={styles.select}
              aria-label="Filter by level"
              value={logLevel}
              onChange={(e) => setLogLevel(e.target.value)}
            >
              <option value="">All levels</option>
              {LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </select>
            <select
              className={styles.select}
              aria-label="Filter by category"
              value={logCategory}
              onChange={(e) => setLogCategory(e.target.value)}
            >
              <option value="">All categories</option>
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
            <input
              type="text"
              className={styles.input}
              placeholder="Component"
              aria-label="Filter by component"
              value={logComponent}
              onChange={(e) => setLogComponent(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              placeholder="Provider"
              aria-label="Filter by provider"
              value={logProvider}
              onChange={(e) => setLogProvider(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              placeholder="Run ID"
              aria-label="Filter by run ID"
              value={logRunId}
              onChange={(e) => setLogRunId(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              placeholder="Trace ID"
              aria-label="Filter by trace ID"
              value={logTraceId}
              onChange={(e) => setLogTraceId(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              placeholder="Tool name"
              aria-label="Filter by tool name"
              value={logToolName}
              onChange={(e) => setLogToolName(e.target.value)}
            />
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={logUnresolvedOnly}
                onChange={(e) => setLogUnresolvedOnly(e.target.checked)}
              />
              Unresolved only
            </label>
            <select
              className={styles.select}
              aria-label="Sort order"
              value={logOrder}
              onChange={(e) => setLogOrder(e.target.value as 'asc' | 'desc')}
            >
              <option value="desc">Newest first</option>
              <option value="asc">Oldest first</option>
            </select>
            <button
              type="button"
              className={settingsStyles.actionBtn}
              onClick={() => void loadLogs()}
              disabled={loading}
            >
              Apply
            </button>
            <button
              type="button"
              className={settingsStyles.actionBtn}
              onClick={() => void copyText(formatVisibleLogsReport(visibleLogs), 'logs-visible')}
              disabled={visibleLogs.length === 0}
            >
              {copiedId === 'logs-visible' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copiedId === 'logs-visible' ? 'Copied' : 'Copy visible'}
            </button>
          </div>

          {visibleLogs.length === 0 ? (
            <div className={styles.empty}>No diagnostic records match the current filters.</div>
          ) : (
            <div className={styles.logList}>
              {visibleLogs.map((rec) => {
                const expanded = expandedRecordId === rec.id;
                const formatted = formatDiagnosticRecordReport(rec);
                return (
                  <div key={rec.id} className={styles.logRow}>
                    <div className={styles.logHead}>
                      <span className={styles.badge} data-tone={rec.level}>
                        {rec.level}
                      </span>
                      <span className={styles.badge}>{rec.category}</span>
                      <button
                        type="button"
                        className={styles.logMessageBtn}
                        aria-expanded={expanded}
                        onClick={() => setExpandedRecordId((cur) => (cur === rec.id ? null : rec.id))}
                      >
                        {rec.message}
                      </button>
                      <span className={styles.mono}>{formatTime(rec.timestamp)}</span>
                    </div>
                    <div className={styles.metaRow}>
                      <span>{rec.source}</span>
                      <span>{rec.component}.{rec.operation}</span>
                      {rec.toolName && <span>tool:{rec.toolName}</span>}
                      {rec.toolStage && <span>stage:{rec.toolStage}</span>}
                      {rec.provider && <span>{rec.provider}/{rec.model ?? ''}</span>}
                      {rec.runId && (
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => openRunInspector(rec.runId!)}
                        >
                          Run
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.linkBtn}
                        onClick={() => openTraceInspector(rec.traceId)}
                      >
                        Trace
                      </button>
                      {rec.fingerprint && (
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => openIncidentInspector(rec.fingerprint!)}
                        >
                          Incident
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.linkBtn}
                        onClick={() => void copyText(formatted, `log-entry:${rec.id}`)}
                      >
                        {copiedId === `log-entry:${rec.id}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                        {copiedId === `log-entry:${rec.id}` ? 'Copied' : 'Copy'}
                      </button>
                      <button
                        type="button"
                        className={styles.linkBtn}
                        onClick={() => void copyText(rec.traceId, rec.id)}
                      >
                        {copiedId === rec.id ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                        {copiedId === rec.id ? 'Copied' : 'Trace ID'}
                      </button>
                    </div>
                    {expanded && (
                      <div className={styles.preBox}>
                        <div className={styles.preHeader}>
                          <span className={styles.metaRow}>Redacted event payload</span>
                          <button
                            type="button"
                            className={styles.linkBtn}
                            onClick={() => void copyText(formatted, `log-json:${rec.id}`)}
                          >
                            {copiedId === `log-json:${rec.id}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                            {copiedId === `log-json:${rec.id}` ? 'Copied' : 'Copy JSON'}
                          </button>
                        </div>
                        <pre className={styles.pre}>{formatted}</pre>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className={styles.filterBar}>
            {logRecords.length > visibleLogLimit && (
              <button
                type="button"
                className={settingsStyles.actionBtn}
                onClick={() => setVisibleLogLimit((n) => n + INITIAL_VISIBLE_LOGS)}
              >
                Show more buffered ({logRecords.length - visibleLogLimit} remaining)
              </button>
            )}
            {logCursor && (
              <button
                type="button"
                className={settingsStyles.actionBtn}
                onClick={() => void loadLogs(logCursor)}
                disabled={loading}
              >
                Load older page
              </button>
            )}
          </div>
        </section>
      )}

      {subView === 'runs' && (
        <section className={styles.splitGrid} aria-label="Run inspector">
          <div className={styles.panel}>
            <div className={styles.panelHead}>
              <h3 className={styles.panelTitle}>Runs ({runs.length})</h3>
              <button type="button" className={styles.linkBtn} onClick={() => void loadRuns()}>
                Refresh
              </button>
            </div>
            {runs.length === 0 ? (
              <div className={styles.empty}>No runs captured yet.</div>
            ) : (
              <div className={styles.sideList}>
                {runs.map((run) => (
                  <button
                    key={run.runId}
                    type="button"
                    className={styles.sideItem}
                    data-selected={selectedRunId === run.runId}
                    onClick={() => setSelectedRunId(run.runId)}
                  >
                    <div className={styles.logHead}>
                      <span className={styles.badge} data-tone={run.status}>
                        {run.status}
                      </span>
                      <span className={styles.badge}>{run.source}</span>
                      <span className={styles.mono}>{formatTime(run.lastEventAt)}</span>
                    </div>
                    <div className={styles.sideItemTitle}>{run.runId}</div>
                    <div className={styles.metaRow}>
                      <span>{run.recordCount} events</span>
                      {run.errorCount > 0 && <span>{run.errorCount} errors</span>}
                      {run.model && <span>{run.model}</span>}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className={styles.panel}>
            {!runDetail ? (
              <div className={styles.empty}>Select a run to inspect its chronological timeline.</div>
            ) : (
              <>
                <div className={styles.panelHead}>
                  <div>
                    <h3 className={styles.panelTitle}>Run {runDetail.runId}</h3>
                    <div className={styles.metaRow}>
                      <span>Trace: {runDetail.summary?.traceId ?? runDetail.records[0]?.traceId ?? 'n/a'}</span>
                      {runDetail.summary?.parentTraceId && (
                        <span>Parent trace: {runDetail.summary.parentTraceId}</span>
                      )}
                      {runDetail.summary?.startedAt && (
                        <span>Started: {formatDateTime(runDetail.summary.startedAt)}</span>
                      )}
                    </div>
                  </div>
                  <div className={styles.topActions}>
                    <button
                      type="button"
                      className={settingsStyles.actionBtn}
                      onClick={() => void copyText(formatRunReport(runDetail), `run:${runDetail.runId}`)}
                    >
                      {copiedId === `run:${runDetail.runId}` ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                      {copiedId === `run:${runDetail.runId}` ? 'Copied' : 'Copy run'}
                    </button>
                    {(runDetail.summary?.traceId ?? runDetail.records[0]?.traceId) && (
                      <>
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() =>
                            void copyText(
                              runDetail.summary?.traceId ?? runDetail.records[0].traceId,
                              `run-trace:${runDetail.runId}`,
                            )
                          }
                        >
                          {copiedId === `run-trace:${runDetail.runId}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                          {copiedId === `run-trace:${runDetail.runId}` ? 'Copied' : 'Trace ID'}
                        </button>
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() =>
                            openTraceInspector(
                              runDetail.summary?.traceId ?? runDetail.records[0].traceId,
                            )
                          }
                        >
                          View Trace Waterfall
                        </button>
                      </>
                    )}
                    {runDetail.summary?.kernelRunId && (
                      <a
                        className={styles.linkBtn}
                        href={`/execution?runId=${encodeURIComponent(runDetail.summary.kernelRunId)}`}
                      >
                        <ExternalLink size={11} aria-hidden="true" /> Execution Kernel ({runDetail.summary.kernelRunId})
                      </a>
                    )}
                  </div>
                </div>

                <div className={styles.logList}>
                  {runDetail.records.map((rec) => {
                    const expanded = expandedRunRecordId === rec.id;
                    const formatted = formatDiagnosticRecordReport(rec);
                    return (
                      <div key={rec.id} className={styles.logRow}>
                        <div className={styles.logHead}>
                          <span className={styles.mono}>{formatTime(rec.timestamp)}</span>
                          <span className={styles.badge} data-tone={rec.level}>
                            {rec.level}
                          </span>
                          <span className={styles.badge}>{rec.event}</span>
                          <button
                            type="button"
                            className={styles.logMessageBtn}
                            aria-expanded={expanded}
                            onClick={() => setExpandedRunRecordId((cur) => (cur === rec.id ? null : rec.id))}
                          >
                            {rec.message}
                          </button>
                          <button
                            type="button"
                            className={styles.linkBtn}
                            onClick={() => void copyText(formatted, `run-rec:${rec.id}`)}
                          >
                            {copiedId === `run-rec:${rec.id}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                            {copiedId === `run-rec:${rec.id}` ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        {(rec.toolStage || rec.durationMs != null || rec.error) && (
                          <div className={styles.metaRow}>
                            <span>{rec.component}.{rec.operation}</span>
                            {rec.toolStage && <span>stage:{rec.toolStage}</span>}
                            {rec.durationMs != null && <span>{rec.durationMs}ms</span>}
                            {rec.error && <span>err:{rec.error.name}</span>}
                          </div>
                        )}
                        {expanded && (
                          <pre className={styles.pre}>{formatted}</pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {subView === 'errors' && (
        <section aria-label="Errors and incidents" className={styles.errorsStack}>
          <div className={styles.topBar}>
            <div className={styles.subNav} role="tablist" aria-label="Error views">
              {(
                [
                  { id: 'all', label: 'All Errors', count: browserErrorSnapshot.unique + incidents.length },
                  { id: 'browser', label: 'Browser Error Log', count: browserErrorSnapshot.unique },
                  { id: 'incidents', label: 'Grouped Incidents', count: incidents.length },
                ] as const
              ).map((tab) => {
                const active = errorsFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={styles.subNavBtn}
                    data-active={active}
                    onClick={() => setErrorsFilter(tab.id)}
                  >
                    {active && (
                      <motion.span
                        layoutId="diagnostics-errors-indicator"
                        className={styles.subNavIndicator}
                        aria-hidden="true"
                        transition={isInstant ? { duration: 0.001 } : profile.spring}
                      />
                    )}
                    <span className={styles.subNavBtnInner}>
                      <span>{tab.label}</span>
                      <span className={styles.subNavCount}>{tab.count}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {(errorsFilter === 'all' || errorsFilter === 'browser') && (
            <div className={styles.panel}>
              <div className={styles.sectionTitleRow}>
                <h3 className={styles.sectionHeading}>Browser Error Log</h3>
              </div>
              <ErrorLogSection compactEmpty={errorsFilter === 'all'} />
            </div>
          )}

          {(errorsFilter === 'all' || errorsFilter === 'incidents') && (
            <div className={errorsFilter === 'all' ? styles.sectionDivider : undefined}>
              {errorsFilter === 'all' && (
                <div className={styles.sectionTitleRow}>
                  <h3 className={styles.sectionHeading}>Grouped Diagnostic Incidents</h3>
                </div>
              )}

              <div className={styles.filterBar} style={{ marginBottom: 10 }}>
                <input
                  type="text"
                  className={styles.input}
                  placeholder="Search incidents by title, fingerprint, component or notes"
                  aria-label="Search incidents"
                  value={incidentSearch}
                  onChange={(e) => setIncidentSearch(e.target.value)}
                />
                <select
                  className={styles.select}
                  aria-label="Filter incidents by status"
                  value={incidentStatusFilter}
                  onChange={(e) => setIncidentStatusFilter(e.target.value)}
                >
                  <option value="">All statuses</option>
                  <option value="open">Open</option>
                  <option value="acknowledged">Acknowledged</option>
                  <option value="resolved">Resolved</option>
                </select>
                <button type="button" className={settingsStyles.actionBtn} onClick={() => void loadIncidents()}>
                  Filter
                </button>
                <button type="button" className={settingsStyles.actionBtn} onClick={handleExportRsiSignals}>
                  Prepare RSI Signals
                  {rsiSignalCount !== null ? ` (${rsiSignalCount})` : ''}
                </button>
              </div>

              <div className={styles.splitGrid}>
                <div className={styles.panel}>
                  <h3 className={styles.panelTitle}>Grouped Incidents ({incidents.length})</h3>
                  {incidents.length === 0 ? (
                    <div className={styles.empty}>No grouped error incidents recorded.</div>
                  ) : (
                    <div className={styles.sideList}>
                      {incidents.map((inc) => (
                        <button
                          key={inc.fingerprint}
                          type="button"
                          className={styles.sideItem}
                          data-selected={selectedFingerprint === inc.fingerprint}
                          onClick={() => setSelectedFingerprint(inc.fingerprint)}
                        >
                          <div className={styles.logHead}>
                            <span className={styles.badge} data-tone={inc.status}>
                              {inc.status}
                            </span>
                            <span className={styles.badge} data-tone={inc.level}>
                              {inc.category}
                            </span>
                            <span className={styles.mono}>×{inc.occurrenceCount}</span>
                          </div>
                          <div className={styles.sideItemTitle}>{inc.title}</div>
                          <div className={styles.metaRow}>
                            <span>{inc.affectedRuns.length} run(s)</span>
                            <span>{formatTime(inc.lastSeenAt)}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className={styles.panel}>
                  {!incidentDetail ? (
                    <div className={styles.empty}>Select an incident to inspect root-cause evidence and recovery links.</div>
                  ) : (
                    <>
                      <div className={styles.panelHead}>
                        <div>
                          <h3 className={styles.panelTitle}>{incidentDetail.incident.title}</h3>
                          <div className={styles.metaRow}>
                            <span className={styles.mono}>fp:{incidentDetail.incident.fingerprint}</span>
                            <span>Severity {incidentDetail.incident.severityScore}/100</span>
                            <span>Occurrences: {incidentDetail.incident.occurrenceCount}</span>
                            {incidentDetail.incident.verifiedRecovery && (
                              <span className={styles.badge} data-tone="ok">
                                Verified Recovery
                              </span>
                            )}
                          </div>
                        </div>
                        <div className={styles.topActions}>
                          <button
                            type="button"
                            className={settingsStyles.actionBtn}
                            onClick={() =>
                              void copyText(
                                formatIncidentReport(incidentDetail, assistResult),
                                `inc:${incidentDetail.incident.fingerprint}`,
                              )
                            }
                          >
                            {copiedId === `inc:${incidentDetail.incident.fingerprint}` ? (
                              <Check size={13} aria-hidden="true" />
                            ) : (
                              <Copy size={13} aria-hidden="true" />
                            )}
                            {copiedId === `inc:${incidentDetail.incident.fingerprint}` ? 'Copied' : 'Copy incident'}
                          </button>
                          {(['open', 'acknowledged', 'resolved'] as const).map((statusOption) => (
                            <button
                              key={statusOption}
                              type="button"
                              className={styles.linkBtn}
                              onClick={() => void handleSaveIncidentPatch({ status: statusOption })}
                            >
                              Mark {statusOption}
                            </button>
                          ))}
                          <button
                            type="button"
                            className={settingsStyles.actionBtn}
                            onClick={() => void handleRunAssist()}
                            disabled={assistLoading}
                          >
                            <Sparkles size={13} aria-hidden="true" />
                            {assistLoading ? 'Analyzing...' : 'Investigate'}
                          </button>
                        </div>
                      </div>

                      <div className={styles.preBox}>
                        <div className={styles.preHeader}>
                          <h4 className={styles.panelTitle}>Captured Error & Stack Trace</h4>
                          <button
                            type="button"
                            className={styles.linkBtn}
                            onClick={() =>
                              void copyText(
                                formatIncidentStackReport(incidentDetail.incident),
                                `inc-stack:${incidentDetail.incident.fingerprint}`,
                              )
                            }
                          >
                            {copiedId === `inc-stack:${incidentDetail.incident.fingerprint}` ? (
                              <Check size={11} aria-hidden="true" />
                            ) : (
                              <Copy size={11} aria-hidden="true" />
                            )}
                            {copiedId === `inc-stack:${incidentDetail.incident.fingerprint}` ? 'Copied' : 'Copy error & trace'}
                          </button>
                        </div>
                        <pre className={styles.pre} aria-label="Captured incident error">
                          {incidentSampleStack
                            ? `${incidentDetail.incident.sampleError?.message || incidentDetail.incident.sampleMessage}\n\n${incidentSampleStack}`
                            : incidentDetail.incident.sampleError?.message || incidentDetail.incident.sampleMessage}
                        </pre>
                      </div>

                      <div>
                        <h4 className={styles.panelTitle} style={{ marginBottom: 6 }}>
                          Tiered Root-Cause Evidence
                        </h4>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {(incidentDetail.incident.rootCauseTiers ?? []).map((tierItem, idx) => (
                            <div key={idx} className={styles.tierBlock} data-tier={tierItem.tier}>
                              <div className={styles.metaRow}>
                                <strong style={{ textTransform: 'uppercase' }}>{tierItem.tier}</strong>
                                <span>confidence {Math.round(tierItem.confidence * 100)}%</span>
                              </div>
                              <div>{tierItem.summary}</div>
                            </div>
                          ))}
                        </div>
                      </div>

                      {assistResult && (
                        <div className={styles.panel}>
                          <div className={styles.panelHead}>
                            <h4 className={styles.panelTitle}>Diagnostic Assist</h4>
                            <div className={styles.topActions}>
                              <span className={styles.badge}>
                                {assistResult.usedModel ? 'Evidence + Model Hypotheses' : 'Deterministic Evidence'}
                              </span>
                              <button
                                type="button"
                                className={styles.linkBtn}
                                onClick={() =>
                                  void copyText(
                                    JSON.stringify(assistResult, null, 2),
                                    `assist:${incidentDetail.incident.fingerprint}`,
                                  )
                                }
                              >
                                {copiedId === `assist:${incidentDetail.incident.fingerprint}` ? (
                                  <Check size={11} aria-hidden="true" />
                                ) : (
                                  <Copy size={11} aria-hidden="true" />
                                )}
                                {copiedId === `assist:${incidentDetail.incident.fingerprint}` ? 'Copied' : 'Copy analysis'}
                              </button>
                            </div>
                          </div>
                          <div className={styles.tierBlock} data-tier="confirmed">
                            <strong>Confirmed observations</strong>
                            {assistResult.confirmedObservations.map((line, i) => (
                              <div key={i}>{line}</div>
                            ))}
                          </div>
                          {assistResult.stronglySupportedCauses.length > 0 && (
                            <div className={styles.tierBlock} data-tier="supported">
                              <strong>Strongly supported</strong>
                              {assistResult.stronglySupportedCauses.map((line, i) => (
                                <div key={i}>{line}</div>
                              ))}
                            </div>
                          )}
                          {assistResult.plausibleHypotheses.length > 0 && (
                            <div className={styles.tierBlock} data-tier="hypothesis">
                              <strong>Plausible hypotheses (unverified)</strong>
                              {assistResult.plausibleHypotheses.map((line, i) => (
                                <div key={i}>{line}</div>
                              ))}
                            </div>
                          )}
                          {assistResult.suggestedActions.length > 0 && (
                            <div className={styles.tierBlock}>
                              <strong>Suggested next actions</strong>
                              {assistResult.suggestedActions.map((line, i) => (
                                <div key={i}>{line}</div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {incidentDetail.incident.linkedRecoveryAttempts.length > 0 && (
                        <div>
                          <h4 className={styles.panelTitle} style={{ marginBottom: 6 }}>
                            Linked Recovery Attempts
                          </h4>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            {incidentDetail.incident.linkedRecoveryAttempts.map((attempt, idx) => (
                              <div key={idx} className={styles.metaRow}>
                                <span className={styles.badge} data-tone={attempt.outcome === 'recovered' ? 'ok' : 'warn'}>
                                  {attempt.outcome}
                                </span>
                                <span className={styles.mono}>{attempt.strategy}</span>
                                {attempt.failureClass && <span>{attempt.failureClass}</span>}
                                {attempt.reason && <span>{attempt.reason}</span>}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      <div>
                        <h4 className={styles.panelTitle} style={{ marginBottom: 6 }}>
                          Developer Notes
                        </h4>
                        <textarea
                          className={styles.textarea}
                          aria-label="Developer notes"
                          value={notesDraft}
                          onChange={(e) => setNotesDraft(e.target.value)}
                          placeholder="Document root cause, workaround, or verification status..."
                        />
                        <div className={styles.topActions} style={{ marginTop: 6 }}>
                          <button
                            type="button"
                            className={settingsStyles.actionBtn}
                            onClick={() => void handleSaveIncidentPatch({ developerNotes: notesDraft })}
                          >
                            Save notes
                          </button>
                          {incidentDetail.incident.affectedRuns[0] && (
                            <button
                              type="button"
                              className={styles.linkBtn}
                              onClick={() => openRunInspector(incidentDetail.incident.affectedRuns[0])}
                            >
                              Inspect latest affected run
                            </button>
                          )}
                          {incidentDetail.incident.affectedTraces[0] && (
                            <button
                              type="button"
                              className={styles.linkBtn}
                              onClick={() => openTraceInspector(incidentDetail.incident.affectedTraces[0])}
                            >
                              Inspect trace ({incidentDetail.incident.affectedTraces[0]})
                            </button>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {subView === 'traces' && (
        <section className={styles.panel} aria-label="Trace waterfall">
          <div className={styles.filterBar}>
            <input
              type="text"
              className={styles.input}
              placeholder="Enter trace ID"
              aria-label="Trace ID"
              value={traceInput}
              onChange={(e) => setTraceInput(e.target.value)}
            />
            <button
              type="button"
              className={settingsStyles.actionBtn}
              onClick={() => void loadTrace(traceInput)}
            >
              Inspect Trace
            </button>
          </div>

          {!traceDetail ? (
            <div className={styles.empty}>
              Enter a trace ID or click "Trace" from any Log, Run, or Incident entry to inspect and copy nested execution spans.
            </div>
          ) : (
            <>
              <div className={styles.panelHead}>
                <div>
                  <h3 className={styles.panelTitle}>Trace {traceDetail.traceId}</h3>
                  <div className={styles.metaRow}>
                    <span>{traceDetail.spans.length} span(s)</span>
                    <span>{traceDetail.records.length} record(s)</span>
                  </div>
                </div>
                <div className={styles.topActions}>
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => void copyText(traceDetail.traceId, `trace-id:${traceDetail.traceId}`)}
                  >
                    {copiedId === `trace-id:${traceDetail.traceId}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                    {copiedId === `trace-id:${traceDetail.traceId}` ? 'Copied' : 'Copy Trace ID'}
                  </button>
                  <button
                    type="button"
                    className={settingsStyles.actionBtn}
                    onClick={() => void copyText(formatTraceReport(traceDetail), `trace-full:${traceDetail.traceId}`)}
                  >
                    {copiedId === `trace-full:${traceDetail.traceId}` ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    {copiedId === `trace-full:${traceDetail.traceId}` ? 'Copied' : 'Copy trace'}
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {spanTree.map(({ span, depth }) => {
                  const startOffsetPct = ((span.startTime - traceBounds.min) / traceBounds.span) * 100;
                  const dur = span.durationMs ?? (span.endTime ? span.endTime - span.startTime : 1);
                  const widthPct = Math.max(2, Math.min(100 - startOffsetPct, (dur / traceBounds.span) * 100));
                  const spanExpanded = expandedSpanId === span.spanId;
                  const formattedSpan = formatSpanReport(span);
                  return (
                    <div
                      key={span.spanId}
                      className={styles.spanRow}
                      style={{ marginLeft: `${Math.min(depth * 18, 90)}px` }}
                    >
                      <div className={styles.logHead}>
                        <button
                          type="button"
                          className={styles.spanHeadBtn}
                          aria-expanded={spanExpanded}
                          onClick={() => setExpandedSpanId((cur) => (cur === span.spanId ? null : span.spanId))}
                        >
                          <span className={styles.badge} data-tone={span.status}>
                            {span.status}
                          </span>
                          <span className={styles.badge}>{span.kind}</span>
                          <span className={styles.mono}>{span.name}</span>
                        </button>
                        <span className={styles.metaRow} style={{ marginLeft: 'auto' }}>
                          {span.durationMs !== null && span.durationMs !== undefined ? `${span.durationMs}ms` : 'running'}
                        </span>
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => void copyText(formattedSpan, `span:${span.spanId}`)}
                          aria-label={`Copy span ${span.name}`}
                        >
                          {copiedId === `span:${span.spanId}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                          {copiedId === `span:${span.spanId}` ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <div className={styles.spanBarTrack}>
                        <div
                          className={styles.spanBarFill}
                          data-status={span.status}
                          style={{ left: `${startOffsetPct}%`, width: `${widthPct}%` }}
                        />
                      </div>
                      {spanExpanded && (
                        <pre className={styles.pre}>{formattedSpan}</pre>
                      )}
                    </div>
                  );
                })}
              </div>

              {traceDetail.records.length > 0 && (
                <div className={styles.sectionDivider} style={{ marginTop: 8 }}>
                  <div className={styles.sectionTitleRow}>
                    <h4 className={styles.panelTitle}>Correlated Trace Records ({traceDetail.records.length})</h4>
                  </div>
                  <div className={styles.logList}>
                    {traceDetail.records.map((rec) => {
                      const recExpanded = expandedTraceRecordId === rec.id;
                      const formattedRec = formatDiagnosticRecordReport(rec);
                      return (
                        <div key={rec.id} className={styles.logRow}>
                          <div className={styles.logHead}>
                            <span className={styles.mono}>{formatTime(rec.timestamp)}</span>
                            <span className={styles.badge} data-tone={rec.level}>
                              {rec.level}
                            </span>
                            <button
                              type="button"
                              className={styles.logMessageBtn}
                              aria-expanded={recExpanded}
                              onClick={() => setExpandedTraceRecordId((cur) => (cur === rec.id ? null : rec.id))}
                            >
                              {rec.message}
                            </button>
                            <button
                              type="button"
                              className={styles.linkBtn}
                              onClick={() => void copyText(formattedRec, `trace-rec:${rec.id}`)}
                            >
                              {copiedId === `trace-rec:${rec.id}` ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                              {copiedId === `trace-rec:${rec.id}` ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                          {recExpanded && (
                            <pre className={styles.pre}>{formattedRec}</pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}
      </motion.div>
    </div>
  );
}

function TrendSparkline({
  buckets,
}: {
  buckets: ReadonlyArray<{ bucketStart: number; errors: number; total: number }>;
}) {
  if (buckets.length === 0) {
    return <div className={styles.empty}>No diagnostic trend data recorded yet.</div>;
  }
  const maxErr = Math.max(1, ...buckets.map((b) => b.errors));
  const points = buckets
    .map((b, idx) => {
      const x = (idx / Math.max(1, buckets.length - 1)) * 280 + 10;
      const y = 46 - (b.errors / maxErr) * 36;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg className={styles.sparkline} viewBox="0 0 300 54" role="img" aria-label="Diagnostic error trend">
      <polyline
        fill="none"
        stroke="var(--color-error, #ef4444)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  );
}
