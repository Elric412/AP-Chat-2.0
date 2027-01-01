import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Archive,
  ArrowDownCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  FileText,
  Gauge,
  History,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { compactHistory } from '../../engine/compaction';
import { estimateConversationTokens } from '../../engine/context-engine';
import { findModel } from '../../constants/model-registry';
import { backdropTransition, drawerRightMotion } from '../../lib/motion';
import { resolveCompactionPolicy, currentContextEpoch, type CompactionReport } from '../../context/policy';
import { getContextArchiveStore, type ArchivedContextEntry } from '../../context/archive';
import { buildPluginContextSnapshot } from '../../plugin/context-sources';
import { hashContent } from '../../execution/graph';
import styles from './CompactionDrawer.module.css';

const KIND_LABELS: Record<string, string> = {
  system: 'System prompt',
  developer: 'Developer instructions',
  profile: 'Profile',
  instructions: 'Instructions',
  'plugin-prompt': 'Plugin prompts',
  'plugin-tools': 'Plugin tools',
  'tool-schemas': 'Tool schemas',
  skills: 'Skill catalog',
  'skill-body': 'Skill bodies',
  memory: 'Memory',
  history: 'Conversation history',
  'tool-results': 'Tool results',
  attachments: 'Attachments',
  'user-request': 'Current request',
  'workspace-state': 'Workspace state',
  summary: 'Prior summary',
  multimodal: 'Multimodal',
  tools: 'Tools',
  other: 'Other',
};

function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens)) return '—';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(1)}k`;
  return tokens.toLocaleString();
}

function formatTime(at: number): string {
  try {
    return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '—';
  }
}

function parseFocus(raw: string): string[] {
  return raw.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 12);
}

function statusClass(status: CompactionReport['status']): string {
  if (status === 'applied') return styles.statusOk;
  if (status === 'rejected' || status === 'failed') return styles.statusError;
  if (status === 'prepared') return styles.statusPending;
  return styles.statusMuted;
}

export function CompactionDrawer(): JSX.Element | null {
  const open = useAppStore((s) => s.compactionDrawerOpen);
  const setOpen = useAppStore((s) => s.setCompactionDrawerOpen);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const compactionEnabled = useAppStore((s) => s.compactionEnabled);
  const setCompactionEnabled = useAppStore((s) => s.setCompactionEnabled);
  const compactionMaxSummaryTokens = useAppStore((s) => s.compactionMaxSummaryTokens);
  const focusText = useAppStore((s) => s.compactionFocusInstructions);
  const setFocusText = useAppStore((s) => s.setCompactionFocusInstructions);
  const lastReport = useAppStore((s) => s.lastCompactionReport);
  const contextUsage = useAppStore((s) => s.contextUsage);
  const manualRequest = useAppStore((s) => s.manualCompactionRequest);
  const requestManualCompaction = useAppStore((s) => s.requestManualCompaction);
  const clearManualCompaction = useAppStore((s) => s.clearManualCompaction);
  const setLastCompactionReport = useAppStore((s) => s.setLastCompactionReport);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const activeBranch = useAppStore((s) => s.getActiveBranchMessages());
  const openWorkspaceView = useAppStore((s) => s.openWorkspaceView);
  const addToast = useAppStore((s) => s.addToast);

  const [compacting, setCompacting] = useState(false);
  const [archivedEntries, setArchivedEntries] = useState<ArchivedContextEntry[]>([]);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [openEntryId, setOpenEntryId] = useState<string | null>(null);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  const model = useMemo(() => findModel(selectedModelId), [selectedModelId]);
  const conversationId = activeConversationId ?? activeBranch[0]?.conversationId ?? 'local';

  const effectiveWindow = model?.contextWindow ?? 32_768;
  const outputReserve = Math.max(1024, model?.maxOutputTokens ?? 4096);
  const fallbackTotal = useMemo(() => estimateConversationTokens(activeBranch), [activeBranch]);
  const usage = contextUsage ?? {
    modelKey: `${model?.providerId ?? 'local'}/${selectedModelId}`,
    usableWindow: Math.max(1, effectiveWindow - outputReserve),
    totalTokens: fallbackTotal,
    pressure: fallbackTotal / Math.max(1, effectiveWindow - outputReserve),
    byKind: { history: fallbackTotal },
    warnings: [],
    capturedAt: 0,
  };
  const pressure = Number.isFinite(usage.pressure) ? usage.pressure : 0;
  const pressurePct = Math.min(100, Math.max(0, Math.round(pressure * 100)));
  const policy = useMemo(
    () => resolveCompactionPolicy(
      { usableWindow: Math.max(1_000, usage.usableWindow) },
      { maxSummaryTokens: compactionMaxSummaryTokens },
    ),
    [usage.usableWindow, compactionMaxSummaryTokens],
  );
  const headroom = Math.max(0, usage.usableWindow - usage.totalTokens);
  const breakdown = useMemo(
    () => Object.entries(usage.byKind)
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1]),
    [usage.byKind],
  );

  const loadArchive = useCallback(async (force = false) => {
    if (!open && !force) return;
    try {
      const store = getContextArchiveStore();
      const entries = await store.listBySession(conversationId, 40);
      setArchivedEntries(entries.toSorted((a, b) => b.createdAt - a.createdAt));
    } catch {
      setArchivedEntries([]);
    }
  }, [conversationId, open]);

  useEffect(() => {
    if (!open) return;
    void loadArchive(true);
  }, [open, loadArchive, lastReport?.at]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  const handleManualCompact = async () => {
    if (activeBranch.length <= 2) {
      addToast({ type: 'info', title: 'Conversation is too short to compact', dismissible: true });
      return;
    }
    setCompacting(true);
    try {
      const focusInstructions = parseFocus(focusText);
      const last = activeBranch[activeBranch.length - 1];
      const pluginSnapshot = buildPluginContextSnapshot({ mode: 'chat', includeToolSchemas: false });
      const res = await compactHistory(activeBranch, {
        model,
        maxSummaryTokens: compactionMaxSummaryTokens,
        persistMemory: false,
        query: 'Manual compaction summary',
        tag: 'manual-compaction',
        sessionId: conversationId,
        branchId: last?.branchId ?? 'main',
        leafId: last?.id ?? 'root',
        epoch: currentContextEpoch(conversationId),
        promptFingerprint: hashContent({ manual: true, focus: focusInstructions, model: selectedModelId }),
        toolsetFingerprint: hashContent({ manual: true }),
        trigger: 'manual',
        focusInstructions,
        force: true,
        archiveStore: getContextArchiveStore(),
        facts: {
          goal: activeBranch.find((node) => node.role === 'user')?.content
            ?.map((part) => (part.type === 'text' ? part.text : ''))
            .join(' ')
            .slice(0, 400) ?? 'Continue the current task.',
          verified: false,
          pluginRefs: pluginSnapshot.pluginRefs,
          skillRefs: pluginSnapshot.skillRefs,
        },
      });
      if (res.report) setLastCompactionReport(res.report);
      await loadArchive(true);
      if (res.summary && res.report?.status === 'applied') {
        requestManualCompaction({
          conversationId,
          focusInstructions,
          keepRecentMessages: policy.keepRecentMessages,
        });
        addToast({
          type: 'success',
          title: `Compaction prepared: ${res.droppedIds.length} earlier turn(s) archived and summarized. It applies to your next message.`,
          dismissible: true,
        });
      } else if (res.report && !res.report.validationOk) {
        addToast({
          type: 'error',
          title: 'Compaction was rejected by the integrity check',
          description: res.report.validationIssues?.join(' · '),
          dismissible: true,
        });
      } else if (res.summary) {
        addToast({
          type: 'info',
          title: 'Context is already within limits — nothing needed to be applied.',
          dismissible: true,
        });
      } else {
        addToast({
          type: 'info',
          title: res.report?.failureReason ?? 'Conversation is already within limits.',
          dismissible: true,
        });
      }
    } catch (e) {
      console.error('Compaction failed', e);
      addToast({ type: 'error', title: 'Compaction failed', dismissible: true });
    } finally {
      setCompacting(false);
    }
  };

  const severityClass = pressure >= policy.hardAt
    ? styles.pressureHigh
    : pressure >= policy.compactAt
      ? styles.pressureWarn
      : pressure >= policy.prepareAt
        ? styles.pressurePrepare
        : styles.pressureOk;

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className={styles.backdrop}
            onClick={() => setOpen(false)}
            aria-hidden="true"
            initial={backdropTransition.initial}
            animate={backdropTransition.animate}
            exit={backdropTransition.exit}
          />
          <motion.div
            className={styles.drawer}
            role="dialog"
            aria-modal="true"
            aria-label="Context compaction"
            initial={drawerRightMotion.initial}
            animate={drawerRightMotion.animate}
            exit={drawerRightMotion.exit}
          >
            <div className={styles.header}>
              <div className={styles.headerLeft}>
                <Zap size={18} className="text-primary" />
                <span className={styles.title}>Context Compaction</span>
              </div>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setOpen(false)}
                aria-label="Close compaction drawer"
              >
                <X size={16} />
              </button>
            </div>

            <div className={styles.body}>
              <section className={styles.card} aria-label="Current context usage">
                <div className={styles.cardHeader}>
                  <div className={styles.cardTitle}>
                    <Gauge size={16} />
                    <span>Context usage</span>
                  </div>
                  <span className={`${styles.badge} ${severityClass}`}>{pressurePct}% used</span>
                </div>

                <div className={styles.pressureTrack} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pressurePct} aria-label="Context pressure">
                  <div className={styles.thresholdPrepare} style={{ left: `${policy.prepareAt * 100}%` }} title={`Prepare at ${Math.round(policy.prepareAt * 100)}%`} />
                  <div className={styles.thresholdCompact} style={{ left: `${policy.compactAt * 100}%` }} title={`Compact at ${Math.round(policy.compactAt * 100)}%`} />
                  <div className={`${styles.pressureFill} ${severityClass}`} style={{ width: `${pressurePct}%` }} />
                </div>
                <div className={styles.thresholdLegend}>
                  <span>Prepare {Math.round(policy.prepareAt * 100)}%</span>
                  <span>Compact {Math.round(policy.compactAt * 100)}%</span>
                  <span>Hard {Math.round(policy.hardAt * 100)}%</span>
                </div>

                <div className={styles.statsGrid}>
                  <div className={styles.statItem}>
                    <span className={styles.statLabel}>Used / window</span>
                    <span className={styles.statVal}>{formatTokens(usage.totalTokens)} / {formatTokens(usage.usableWindow)}</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statLabel}>Headroom</span>
                    <span className={styles.statVal}>{formatTokens(headroom)}</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statLabel}>Active turns</span>
                    <span className={styles.statVal}>{activeBranch.length}</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statLabel}>Model window</span>
                    <span className={styles.statVal}>{model?.contextWindow ? `${Math.round(model.contextWindow / 1024)}k` : 'Unknown'}</span>
                  </div>
                </div>
                {usage.warnings.length > 0 && (
                  <div className={styles.warningNote}>
                    <ShieldAlert size={13} />
                    <span>{usage.warnings[0]}</span>
                  </div>
                )}
                {!contextUsage && (
                  <p className={styles.hint}>Estimated from conversation history. Run a turn for the full token breakdown by source.</p>
                )}
              </section>

              <section className={styles.card} aria-label="Token breakdown by source">
                <div className={styles.cardHeader}>
                  <div className={styles.cardTitle}>
                    <FileText size={16} />
                    <span>Where the tokens go</span>
                  </div>
                  <span className={styles.mutedMeta}>{usage.modelKey}</span>
                </div>
                {breakdown.length === 0 ? (
                  <p className={styles.emptyText}>No context sources recorded yet.</p>
                ) : (
                  <div className={styles.breakdownList}>
                    {breakdown.slice(0, 9).map(([kind, tokens]) => {
                      const share = usage.totalTokens > 0 ? Math.round((tokens / usage.totalTokens) * 100) : 0;
                      return (
                        <div key={kind} className={styles.breakdownRow}>
                          <div className={styles.breakdownHead}>
                            <span className={styles.breakdownLabel}>{KIND_LABELS[kind] ?? kind}</span>
                            <span className={styles.breakdownValue}>{formatTokens(tokens)} · {share}%</span>
                          </div>
                          <div className={styles.breakdownTrack}>
                            <div className={styles.breakdownFill} style={{ width: `${Math.max(2, share)}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <p className={styles.hint}>
                  Summarizing history cannot fix a large fixed prefix. If tool schemas, plugin prompts or attachments dominate, reduce disclosure or pick a larger-window model.
                </p>
              </section>

              <section className={styles.card} aria-label="Compaction controls">
                <div className={styles.cardHeader}>
                  <div className={styles.cardTitle}>
                    <Sparkles size={16} />
                    <span>Compaction</span>
                  </div>
                  <label className={styles.switchRow}>
                    <input
                      type="checkbox"
                      checked={compactionEnabled}
                      onChange={(event) => setCompactionEnabled(event.target.checked)}
                      className={styles.checkbox}
                    />
                    <span>Automatic compaction</span>
                  </label>
                </div>
                <p className={styles.cardDesc}>
                  Compaction builds a smaller model-visible projection. Older raw turns are archived and stay retrievable — the canonical conversation history is never deleted.
                </p>

                <label className={styles.fieldLabel} htmlFor="compaction-focus">Focus instructions (optional)</label>
                <textarea
                  id="compaction-focus"
                  className={styles.focusInput}
                  value={focusText}
                  onChange={(event) => setFocusText(event.target.value)}
                  rows={3}
                  maxLength={2000}
                  placeholder={'Preserve architectural decisions\nPreserve file changes and verification results\nPreserve research evidence and unresolved issues'}
                />
                <p className={styles.hint}>One instruction per line. Focus instructions guide what the summary keeps; they never grant permissions or mark unverified work as done.</p>

                {manualRequest && manualRequest.conversationId === conversationId && (
                  <div className={styles.pendingNote}>
                    <Clock3 size={13} />
                    <span>
                      Manual compaction is queued for your next message.
                      {manualRequest.focusInstructions.length > 0 ? ` Focus: ${manualRequest.focusInstructions.join('; ')}` : ''}
                    </span>
                    <button type="button" className={styles.textBtn} onClick={clearManualCompaction}>Cancel</button>
                  </div>
                )}

                <button
                  type="button"
                  className={styles.actionBtn}
                  onClick={handleManualCompact}
                  disabled={compacting || activeBranch.length <= 2}
                >
                  <ArrowDownCircle size={15} />
                  <span>{compacting ? 'Preparing compaction…' : 'Compact older turns now'}</span>
                </button>
                {activeBranch.length <= 2 && (
                  <p className={styles.hint}>This conversation needs more than two turns before it can be compacted.</p>
                )}
              </section>

              <section className={styles.card} aria-label="Last compaction result">
                <div className={styles.cardHeader}>
                  <div className={styles.cardTitle}>
                    <History size={16} />
                    <span>Last compaction</span>
                  </div>
                  {lastReport && (
                    <span className={`${styles.badge} ${statusClass(lastReport.status)}`}>{lastReport.status}</span>
                  )}
                </div>
                {!lastReport ? (
                  <p className={styles.emptyText}>No compaction has run in this session yet.</p>
                ) : (
                  <>
                    <div className={styles.reportGrid}>
                      <div className={styles.reportItem}>
                        <span className={styles.statLabel}>When</span>
                        <span className={styles.reportVal}>{formatTime(lastReport.at)} · {lastReport.trigger}</span>
                      </div>
                      <div className={styles.reportItem}>
                        <span className={styles.statLabel}>Tokens before → after</span>
                        <span className={styles.reportVal}>{formatTokens(lastReport.tokensBefore)} → {formatTokens(lastReport.tokensAfter)}</span>
                      </div>
                      <div className={styles.reportItem}>
                        <span className={styles.statLabel}>Saved</span>
                        <span className={styles.reportVal}>{formatTokens(lastReport.tokensSaved)} tokens</span>
                      </div>
                      <div className={styles.reportItem}>
                        <span className={styles.statLabel}>Summary cost</span>
                        <span className={styles.reportVal}>{formatTokens(lastReport.summaryCostTokens ?? lastReport.summaryTokens)} tokens</span>
                      </div>
                      <div className={styles.reportItem}>
                        <span className={styles.statLabel}>Messages kept / archived</span>
                        <span className={styles.reportVal}>{lastReport.preservedMessageCount} / {lastReport.archivedMessageCount}</span>
                      </div>
                      <div className={styles.reportItem}>
                        <span className={styles.statLabel}>Headroom after</span>
                        <span className={styles.reportVal}>{formatTokens(lastReport.headroomAfter)}</span>
                      </div>
                    </div>

                    <div className={lastReport.validationOk ? styles.validationOk : styles.validationWarn}>
                      {lastReport.validationOk ? <ShieldCheck size={14} /> : <ShieldAlert size={14} />}
                      <span>
                        {lastReport.validationOk
                          ? 'Integrity check passed against execution state'
                          : `Integrity check failed: ${lastReport.validationIssues?.join(' · ') || 'unknown issue'}`}
                      </span>
                    </div>
                    {lastReport.failureReason && (
                      <p className={styles.failureText}>{lastReport.failureReason}</p>
                    )}
                    {lastReport.focusInstructions && lastReport.focusInstructions.length > 0 && (
                      <div className={styles.focusApplied}>
                        <span className={styles.statLabel}>Focus applied</span>
                        <span>{lastReport.focusInstructions.join(' · ')}</span>
                      </div>
                    )}
                    {lastReport.summaryPreview && (
                      <button
                        type="button"
                        className={styles.summaryToggle}
                        onClick={() => setSummaryExpanded((value) => !value)}
                        aria-expanded={summaryExpanded}
                      >
                        {summaryExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span>Summary preview</span>
                      </button>
                    )}
                    {summaryExpanded && lastReport.summaryPreview && (
                      <div className={styles.summaryBox}>{lastReport.summaryPreview}</div>
                    )}
                    <div className={styles.archiveSummaryRow}>
                      <span>{lastReport.archivedMessageCount} raw message(s), {(lastReport.archivedEntryIds ?? []).length || archivedEntries.length} archived entr{(lastReport.archivedEntryIds ?? []).length === 1 || archivedEntries.length === 1 ? 'y' : 'ies'} retained</span>
                    </div>
                  </>
                )}
              </section>

              <section className={styles.card} aria-label="Archived context">
                <div className={styles.cardHeader}>
                  <button
                    type="button"
                    className={styles.archiveToggle}
                    onClick={() => setArchiveExpanded((value) => !value)}
                    aria-expanded={archiveExpanded}
                  >
                    {archiveExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    <Archive size={15} />
                    <span>Archived context ({archivedEntries.length})</span>
                  </button>
                  <button
                    type="button"
                    className={styles.textBtn}
                    onClick={() => {
                      setOpen(false);
                      openWorkspaceView('session-log');
                    }}
                  >
                    Open session log
                  </button>
                </div>
                <p className={styles.hint}>
                  Full archive content stays available to the model through <code>read_archive</code> by entry id, tool call, file path, artifact or query.
                </p>
                {archiveExpanded && (
                  archivedEntries.length === 0 ? (
                    <p className={styles.emptyText}>Nothing has been archived for this conversation yet.</p>
                  ) : (
                    <div className={styles.archiveList}>
                      {archivedEntries.map((entry) => {
                        const expanded = openEntryId === entry.id;
                        return (
                          <div key={entry.id} className={styles.archiveEntry}>
                            <button
                              type="button"
                              className={styles.archiveEntryHead}
                              onClick={() => setOpenEntryId(expanded ? null : entry.id)}
                              aria-expanded={expanded}
                            >
                              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              <span className={styles.archiveKind}>{entry.kind}</span>
                              <span className={styles.archiveTitle}>
                                {entry.toolName ?? entry.path ?? entry.sourceRef ?? entry.role ?? entry.id}
                              </span>
                              <span className={styles.archiveMeta}>{formatTokens(entry.tokens)} · {formatTime(entry.createdAt)}</span>
                            </button>
                            {expanded && (
                              <div className={styles.archiveEntryBody}>
                                <div className={styles.archiveMetaLine}>
                                  <span>id: {entry.id}</span>
                                  {entry.toolCallId && <span>toolCallId: {entry.toolCallId}</span>}
                                  {entry.messageId && <span>messageId: {entry.messageId}</span>}
                                </div>
                                <pre className={styles.archivePreview}>{entry.content.slice(0, 900)}{entry.content.length > 900 ? '\n… [truncated preview; the model can retrieve the rest]' : ''}</pre>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )
                )}
              </section>

              <p className={styles.footerNote}>
                <CheckCircle2 size={12} />
                <span>Summaries keep task state, verification status and pending operations; the host validates them against durable state before applying.</span>
              </p>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
