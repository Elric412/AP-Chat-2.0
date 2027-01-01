import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, Copy, Download, FileText, Pause, Play, Square } from 'lucide-react';

import type { MessageNode, ToolResult } from '../../types/messages';
import { useLiveResearch, useResearchNotice } from '../../research/live-store';
import { WebSearch, WebSearchCitation, type WebSource } from '../ui/web-search';
import { getResearchEngine } from '../../web/research-runtime';
import { renderDossierMarkdown } from '../../research/synthesize';
import { researchPdfBlob } from '../../research/pdf';
import type { ResearchEvent, ResearchRunState } from '../../research/types';
import { apiClient } from '../../lib/api-client';
import { cn } from '../../lib/utils';
import styles from './ResearchRunPanel.module.css';

type ResearchMeta = NonNullable<ToolResult['research']>;

interface FindingView {
  claimId: string;
  statement: string;
  status: string;
  sources: Array<{ title: string; url: string; domain?: string }>;
}

interface SourceView {
  title: string;
  url: string;
  domain: string;
  category?: string;
  independence?: string;
  publishedAt?: string;
}

interface ResearchView {
  objective?: string;
  summary?: string;
  findings: FindingView[];
  contradictions: string[];
  unresolved: string[];
  sources: SourceView[];
  metrics?: ResearchMeta['metrics'];
  complete?: boolean;
  gaps?: string[];
}

const ACTIVE_STAGES = new Set([
  'compiling',
  'planning',
  'researching',
  'analyzing',
  'verifying',
  'synthesizing',
  'auditing',
  'recovering',
]);

function stageLabel(stage: string): string {
  return stage.replace(/_/g, ' ');
}

function fromMeta(meta: ResearchMeta | undefined): ResearchView | null {
  if (!meta) return null;
  return {
    ...(meta.objective ? { objective: meta.objective } : {}),
    ...(meta.summary ? { summary: meta.summary } : {}),
    findings: meta.findings ?? [],
    contradictions: meta.contradictions ?? [],
    unresolved: meta.unresolved ?? [],
    sources: meta.sources ?? [],
    ...(meta.metrics ? { metrics: meta.metrics } : {}),
    ...(meta.complete !== undefined ? { complete: meta.complete } : {}),
    ...(meta.gaps ? { gaps: meta.gaps } : {}),
  };
}

function fromRun(run: ResearchRunState): ResearchView {
  const dossier = run.dossier;
  if (!dossier) return fromMeta({
    runId: run.runId,
    projectId: run.projectId,
    profile: run.profile,
    stage: run.stage,
    ...(run.completion ? { complete: run.completion.complete, gaps: run.completion.gaps } : {}),
    objective: run.contract.objective,
  }) as ResearchView;
  return {
    objective: run.contract.objective,
    summary: dossier.executiveSummary,
    findings: dossier.keyFindings.map((finding) => ({
      claimId: finding.claimId,
      statement: finding.statement,
      status: finding.status,
      sources: finding.sources,
    })),
    contradictions: dossier.contradictions.map((contradiction) => contradiction.description),
    unresolved: dossier.unresolvedQuestions.map((question) => question.question),
    sources: dossier.sources,
    metrics: dossier.metrics,
    ...(run.completion ? { complete: run.completion.complete, gaps: run.completion.gaps } : {}),
  };
}

function quoteFor(run: ResearchRunState | undefined, claimId: string): string | null {
  if (!run) return null;
  const claim = run.evidence.claims.find((item) => item.id === claimId);
  if (!claim) return null;
  const passage = run.evidence.passages.find((item) => item.id === claim.passageId);
  if (!passage) return null;
  const quote = passage.text.slice(claim.charRange[0], claim.charRange[1]).trim();
  return quote || null;
}

function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

function download(name: string, text: string): void {
  downloadBlob(name, new Blob([text], { type: 'text/markdown;charset=utf-8' }));
}

function faviconFor(url: string): string | undefined {
  try {
    return `https://www.google.com/s2/favicons?domain=${new URL(url).hostname}&sz=64`;
  } catch {
    return undefined;
  }
}

interface LiveSearchView {
  sources: WebSource[];
  query?: string;
  searches: number;
}

interface FailureFact {
  label: string;
  value: string;
}

interface ResearchFailureView {
  message: string;
  facts: FailureFact[];
  guidance?: string;
}

function failureViewFromNormalized(value: unknown): ResearchFailureView | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as {
    message?: unknown;
    category?: unknown;
    component?: unknown;
    operation?: unknown;
    stage?: unknown;
    provider?: unknown;
    model?: unknown;
    providerCode?: unknown;
    code?: unknown;
    httpStatus?: unknown;
    retryable?: unknown;
    retryAfterMs?: unknown;
    recovery?: { action?: unknown; reason?: unknown; fallbackAllowed?: unknown };
    details?: Record<string, unknown>;
  };
  const message = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : '';
  const details = rec.details ?? {};
  const facts: FailureFact[] = [];
  const add = (label: string, candidate: unknown): void => {
    if (candidate === null || candidate === undefined || candidate === '') return;
    if (typeof candidate === 'boolean') {
      facts.push({ label, value: candidate ? 'yes' : 'no' });
      return;
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      facts.push({ label, value: String(candidate) });
      return;
    }
    if (typeof candidate === 'string' && candidate.trim()) facts.push({ label, value: candidate.trim() });
  };
  const detailString = (key: string): unknown => {
    const item = details[key];
    return typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' ? item : undefined;
  };
  add('Category', typeof rec.category === 'string' ? rec.category.replace(/_/g, ' ') : undefined);
  add('Component', rec.component);
  add('Operation', rec.operation);
  add('Stage', rec.stage);
  add('Provider', detailString('provider') ?? rec.provider);
  add('Model', rec.model);
  add('Provider code', detailString('providerCode') ?? rec.providerCode ?? rec.code);
  add('HTTP status', detailString('httpStatus') ?? rec.httpStatus);
  add('Retryable', typeof rec.retryable === 'boolean' ? rec.retryable : undefined);
  add('Retry after (ms)', rec.retryAfterMs);
  add('Attempts', detailString('attempts'));
  add('Fallback attempted', detailString('fallbackAttempted'));
  add('Remaining search budget', detailString('remainingSearchBudget'));
  add('Duration (ms)', detailString('durationMs'));
  if (typeof rec.recovery?.action === 'string') {
    facts.push({ label: 'Recovery', value: rec.recovery.action.replace(/_/g, ' ') });
  }
  if (!message && facts.length === 0) return null;
  return {
    message: message || 'Research failed before a message was recorded.',
    facts,
    ...(typeof rec.recovery?.reason === 'string' && rec.recovery.reason.trim()
      ? { guidance: rec.recovery.reason.trim() }
      : {}),
  };
}

function researchFailureView(
  run: ResearchRunState | undefined,
  events: ResearchEvent[],
): ResearchFailureView | null {
  const fromRun = failureViewFromNormalized(run?.lastFailure);
  if (fromRun) return fromRun;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    const data = event.data ?? {};
    const normalized = failureViewFromNormalized(data.error);
    if (normalized) return normalized;
  }
  if (run?.error) {
    return {
      message: run.error,
      facts: run.lastFailure?.recovery?.action
        ? [{ label: 'Recovery', value: run.lastFailure.recovery.action.replace(/_/g, ' ') }]
        : [],
    };
  }
  return null;
}

/** Only genuine engine events become cards; absence of an event renders nothing. */
function buildLiveSearch(events: ResearchEvent[]): LiveSearchView {
  const byUrl = new Map<string, WebSource>();
  let query: string | undefined;
  let searches = 0;

  const add = (title: string, url: string): void => {
    if (!/^https?:\/\//.test(url) || byUrl.has(url)) return;
    byUrl.set(url, { id: url, title: title || url, url, favicon: faviconFor(url) });
  };

  for (const event of events) {
    const data = event.data ?? {};
    if (event.type === 'QUERY_EXECUTED') {
      const queries = Array.isArray(data.queries)
        ? data.queries.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
      searches += queries.length;
      if (queries.length > 0) query = queries[queries.length - 1];
    }
    if (event.type === 'SOURCE_DISCOVERED' && Array.isArray(data.sources)) {
      for (const source of data.sources) {
        if (!source || typeof source !== 'object') continue;
        const item = source as { title?: unknown; url?: unknown };
        if (typeof item.url === 'string') add(typeof item.title === 'string' ? item.title : '', item.url);
      }
    }
    if (event.type === 'SOURCE_INSPECTED' && typeof data.url === 'string') {
      add(typeof data.title === 'string' ? data.title : '', data.url);
    }
  }

  return { sources: [...byUrl.values()], ...(query ? { query } : {}), searches };
}

export function ResearchRunPanel({ message }: { message: MessageNode }): JSX.Element | null {
  const result = message.toolResults.findLast((item) => item.research);
  const meta = result?.research;
  const researchCall = message.toolCalls.some(
    (call) =>
      call.toolName === 'web_plan' ||
      call.toolName === 'web_research' ||
      call.toolName.startsWith('research_'),
  );
  const live = useLiveResearch(meta || researchCall ? message.conversationId : undefined);
  const liveMatches = Boolean(live && ((!meta && researchCall) || live.runId === meta?.runId));
  const serverResearchId = (() => {
    const call = message.toolCalls.find((item) => item.toolName === 'web_research');
    const value = call?.arguments?.researchRunId;
    return typeof value === 'string' ? value : undefined;
  })();
  const [restored, setRestored] = useState<ResearchRunState | undefined>(undefined);
  // Server research checkpoints are written throughout the run, not only at
  // the end. Reading one once left the panel on "researching" with no plan or
  // findings until the report arrived, so while the run is live we follow the
  // checkpoint it is actually writing. It stops at a terminal stage.
  useEffect(() => {
    if (!serverResearchId || live) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const TERMINAL_STAGES = new Set(['completed', 'failed', 'cancelled']);

    const load = async (): Promise<void> => {
      try {
        const response = await fetch(`/api/runs/${encodeURIComponent(serverResearchId)}/research`, {
          headers: apiClient.getAuthHeaders(),
        });
        if (!response.ok) throw new Error('checkpoint unavailable');
        const body = (await response.json()) as { state?: ResearchRunState };
        if (cancelled) return;
        if (body.state) setRestored(body.state);
        if (!body.state || !TERMINAL_STAGES.has(body.state.stage)) {
          timer = setTimeout(() => { void load(); }, 2500);
        }
      } catch {
        // The first checkpoint can lag the run's creation. Keep polling while
        // this message stays mounted instead of giving up on one early 404.
        if (!cancelled) timer = setTimeout(() => { void load(); }, 2500);
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [serverResearchId, live]);
  const run = liveMatches ? live : restored;
  const notice = useResearchNotice(meta || researchCall ? message.conversationId : undefined);
  const noticeMatches = Boolean(
    notice && ((!meta && !run) || notice.runId === (run?.runId ?? meta?.runId)),
  );
  const serverRun = Boolean(serverResearchId || (!run && noticeMatches));
  const liveEvents = useMemo(
    () => run?.events ?? (noticeMatches ? notice?.events ?? [] : []),
    [run?.events, noticeMatches, notice?.events],
  );
  const liveSearch = useMemo(() => buildLiveSearch(liveEvents), [liveEvents]);
  const showSearch = Boolean(liveSearch.query || liveSearch.sources.length > 0);
  const [open, setOpen] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [planText, setPlanText] = useState('');

  useEffect(() => {
    if (run) setPlanText(run.contract.subQuestions.map((question) => question.question).join('\n'));
  }, [run]);

  const view = useMemo(() => (run ? fromRun(run) : fromMeta(meta)), [run, meta]);
  if (!meta && !run && !noticeMatches) return null;

  // A finished tool result is authoritative. Transport notices and early
  // checkpoints lag behind it, which otherwise leaves a completed run labelled
  // "researching" forever.
  const metaStage = meta?.stage;
  const liveStage = run?.stage ?? (noticeMatches ? notice?.stage : undefined);
  const stage = metaStage && !ACTIVE_STAGES.has(metaStage)
    ? metaStage
    : liveStage ?? metaStage ?? 'researching';
  const searchActive = ACTIVE_STAGES.has(stage);
  const profile = run?.profile ?? meta?.profile ?? 'normal';
  const runId = run?.runId ?? meta?.runId ?? (noticeMatches ? notice?.runId : undefined) ?? '';
  const expanded = open ?? stage === 'awaiting_approval';
  const outputText = typeof result?.output === 'string' ? result.output : '';
  const text = run?.dossier ? renderDossierMarkdown(run.dossier) : outputText;

  const control = async (action: 'pause' | 'resume' | 'cancel', questions?: string[]): Promise<void> => {
    if (!message.conversationId) return;
    setBusy(true);
    try {
      // Server research checkpoints live in the durable run; controlling it
      // through a freshly-created browser engine would control nothing.
      if (serverRun && action !== 'resume') {
        if (action === 'pause') await apiClient.pauseRun(runId);
        else await apiClient.cancelRun(runId);
        return;
      }
      const engine = getResearchEngine(message.conversationId);
      if (action === 'pause') await engine.pause(runId);
      else if (action === 'cancel') await engine.cancel(runId);
      else await engine.resume({ runId, ...(questions && questions.length > 0 ? { questions } : {}) });
    } finally {
      setBusy(false);
    }
  };

  const runEditedPlan = (): void => {
    const questions = planText
      .split('\n')
      .map((question) => question.replace(/^\s*[-*\d.]+\s*/, '').trim())
      .filter((question) => question.length >= 4);
    void control('resume', questions.length > 0 ? questions : undefined);
  };

  const findings = view?.findings ?? [];
  const sources = view?.sources ?? [];
  const contradictions = view?.contradictions ?? [];
  const unresolved = view?.unresolved ?? [];
  const latestEvents = liveEvents.slice(-8).reverse();
  const failure = stage === 'failed' || run?.error || run?.lastFailure
    ? researchFailureView(run, liveEvents)
    : null;

  return (
    <section className={styles.panel} aria-label="Research run">
      <button
        type="button"
        className={styles.header}
        aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}
      >
        <FileText size={14} strokeWidth={2} className={styles.headerIcon} aria-hidden="true" />
        <span className={styles.title}>{profile === 'deep' ? 'Deep research' : 'Research'}</span>
        <span className={styles.stage} data-stage={stage}>{stageLabel(stage)}</span>
        <span className={styles.spacer} />
        {findings.length > 0 && (
          <span className={styles.count}>
            {findings.length} finding{findings.length === 1 ? '' : 's'}
          </span>
        )}
        <ChevronDown
          size={14}
          strokeWidth={2.2}
          className={cn(styles.chevron, expanded && styles.chevronOpen)}
          aria-hidden="true"
        />
      </button>

      {expanded && (
        <div className={styles.body}>
          {view?.objective && <p className={styles.objective}>{view.objective}</p>}

          {failure && (
            <div className={styles.failure} role="alert">
              <h4 className={styles.sectionTitle}>What went wrong</h4>
              <p className={styles.failureMessage}>{failure.message}</p>
              {failure.facts.length > 0 && (
                <dl className={styles.failureFacts}>
                  {failure.facts.map((fact) => (
                    <div key={fact.label} className={styles.failureFact}>
                      <dt>{fact.label}</dt>
                      <dd>{fact.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {failure.guidance && <p className={styles.note}>{failure.guidance}</p>}
            </div>
          )}

          {showSearch && (
            <div className={styles.searchActivity}>
              <WebSearch
                sources={liveSearch.sources}
                status={searchActive ? 'searching' : 'done'}
                {...(liveSearch.query ? { query: liveSearch.query } : {})}
                label={searchActive
                  ? undefined
                  : `Researched ${liveSearch.searches} ${liveSearch.searches === 1 ? 'query' : 'queries'} · ${liveSearch.sources.length} sources`}
                defaultOpen={searchActive}
                linked
                className="min-w-0"
              />
            </div>
          )}

          {run && stage === 'awaiting_approval' && (
            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>Plan · edit before investigating</h4>
              <textarea
                className={styles.planEditor}
                aria-label="Research plan questions, one per line"
                value={planText}
                onChange={(event) => setPlanText(event.target.value)}
                rows={Math.min(12, Math.max(3, run.contract.subQuestions.length + 1))}
                spellCheck={false}
              />
              <p className={styles.note}>
                One question per line. Nothing has been fetched yet; the number of questions
                changes what the investigation covers, within the same budget.
              </p>
            </div>
          )}

          {view?.summary && (
            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>Summary</h4>
              <p className={styles.summary}>{view.summary}</p>
            </div>
          )}

          {findings.length > 0 && (
            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>Verified findings</h4>
              <ul className={styles.findings}>
                {findings.map((finding) => {
                  const quote = quoteFor(run, finding.claimId);
                  return (
                    <li key={finding.claimId} className={styles.finding}>
                      <div className={styles.findingHead}>
                        <span className={styles.claimStatus} data-status={finding.status}>
                          {finding.status}
                        </span>
                        <p className={styles.statement}>{finding.statement}</p>
                      </div>
                      {quote && <blockquote className={styles.quote}>{quote}</blockquote>}
                      {finding.sources.length > 0 && (
                        <div className={styles.citations}>
                          {finding.sources.slice(0, 4).map((source, index) => (
                            <WebSearchCitation
                              key={source.url}
                              source={{ id: source.url, title: source.title, url: source.url }}
                              index={index + 1}
                              linked
                            />
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {contradictions.length > 0 && (
            <details className={styles.section} open>
              <summary className={styles.sectionTitle}>Contradictions · {contradictions.length}</summary>
              <ul className={styles.list}>
                {contradictions.map((contradiction) => (
                  <li key={contradiction}>{contradiction}</li>
                ))}
              </ul>
            </details>
          )}

          {unresolved.length > 0 && (
            <details className={styles.section}>
              <summary className={styles.sectionTitle}>Unresolved · {unresolved.length}</summary>
              <ul className={styles.list}>
                {unresolved.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ul>
            </details>
          )}

          {sources.length > 0 && !showSearch && (
            <details className={styles.section}>
              <summary className={styles.sectionTitle}>Sources · {sources.length}</summary>
              <ul className={styles.sources}>
                {sources.map((source) => (
                  <li key={source.url} className={styles.source}>
                    <a href={source.url} target="_blank" rel="noreferrer noopener">
                      {source.title}
                    </a>
                    <span className={styles.sourceMeta}>
                      {source.domain}
                      {source.category ? ` · ${source.category}` : ''}
                      {source.independence === 'shared_origin' ? ' · shared origin' : ''}
                      {source.publishedAt ? ` · ${source.publishedAt.slice(0, 10)}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {run && run.investigation.nodes.length > 0 && (
            <details className={styles.section}>
              <summary className={styles.sectionTitle}>
                Investigations · {run.investigation.nodes.filter((node) => node.status === 'completed').length} of{' '}
                {run.investigation.nodes.length} complete
              </summary>
              <ul className={styles.list}>
                {run.investigation.nodes.slice(0, 24).map((node) => (
                  <li key={node.id} className={styles.investigation}>
                    <span className={styles.taskStatus} data-status={node.status}>
                      {node.status}
                    </span>
                    <span>{node.question}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {!run && !view?.summary && (
            <p className={styles.note}>
              This investigation is running on the durable server. Its stage and activity below are
              real execution events; the full report appears when the run completes.
            </p>
          )}

          {latestEvents.length > 0 && (
            <details className={styles.section}>
              <summary className={styles.sectionTitle}>Activity</summary>
              <ul className={styles.list}>
                {latestEvents.map((event) => (
                  <li key={`${event.at}-${event.id}`} className={styles.event}>
                    <span className={styles.eventType}>{event.type.replace(/_/g, ' ').toLowerCase()}</span>
                    <span>{event.message}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {view?.metrics && (
            <p className={styles.metrics}>
              {view.metrics.searches} searches · {view.metrics.sourcesOpened} pages ·{' '}
              {view.metrics.claims} claims ·{' '}
              {view.metrics.metricsVersion === 2
                ? `${view.metrics.independentlyVerifiedClaims ?? 0} verified · ${view.metrics.supportedClaims ?? 0} supported`
                : `${view.metrics.verifiedClaims} supported/verified (legacy)`} ·{' '}
              {view.metrics.independentOrigins} independent origins
              {view.metrics.contradictions > 0 ? ` · ${view.metrics.contradictions} contradictions` : ''}
            </p>
          )}

          {view?.complete === false && (view.gaps?.length ?? 0) > 0 && (
            <p className={styles.gaps}>Stopped without meeting: {view.gaps!.join('; ')}</p>
          )}

          {run && stage === 'awaiting_approval' && (
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={runEditedPlan}
              >
                <Play size={13} aria-hidden="true" /> Run plan
              </button>
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={() => void control('cancel')}
              >
                <Square size={13} aria-hidden="true" /> Cancel
              </button>
            </div>
          )}

          {run && ACTIVE_STAGES.has(stage) && (
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={() => void control('pause')}
              >
                <Pause size={13} aria-hidden="true" /> Pause
              </button>
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={() => void control('cancel')}
              >
                <Square size={13} aria-hidden="true" /> Stop
              </button>
            </div>
          )}

          {run && stage === 'paused' && (
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={() => void control('resume')}
              >
                <Play size={13} aria-hidden="true" /> Resume
              </button>
              <button
                type="button"
                className={styles.action}
                disabled={busy}
                onClick={() => void control('cancel')}
              >
                <Square size={13} aria-hidden="true" /> Stop
              </button>
            </div>
          )}

          {text && (
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.action}
                onClick={() => {
                  if (!navigator.clipboard) return;
                  void navigator.clipboard.writeText(text).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }).catch(() => undefined);
                }}
              >
                <Copy size={13} aria-hidden="true" /> {copied ? 'Copied' : 'Copy report'}
              </button>
              <button
                type="button"
                className={styles.action}
                onClick={() => download(`research-${runId.slice(0, 8)}.md`, text)}
              >
                <Download size={13} aria-hidden="true" /> Markdown
              </button>
              <button
                type="button"
                className={styles.action}
                onClick={() => downloadBlob(
                  `research-${runId.slice(0, 8)}.pdf`,
                  researchPdfBlob(text, `Research report ${runId.slice(0, 8)}`),
                )}
              >
                <Download size={13} aria-hidden="true" /> PDF
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
