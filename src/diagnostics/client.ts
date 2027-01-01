import { apiClient } from '../lib/api-client';
import { clearErrorLog } from '../lib/error-log';
import { buildEvidenceBundle, investigateIncident, type DiagnosticAssistResult } from './assist';
import type { CollectorEvent } from './collector';
import { getBrowserDiagnosticCollector, getBrowserDiagnosticStore } from './browser-runtime';
import { buildRunSummaries, computeDiagnosticMetrics, paginateByTimeId } from './query';
import { redactExportBundle } from './redact';
import type {
  DiagnosticMetrics,
  DiagnosticQuery,
  DiagnosticRecord,
  DiagnosticSource,
  IncidentQuery,
  IncidentRecord,
  PageResult,
  RunSummary,
  SpanRecord,
} from './types';

export interface UnifiedClientOptions {
  includeServer?: boolean;
}

export interface UnifiedOverviewResult {
  metrics: DiagnosticMetrics;
  sources: DiagnosticSource[];
  serverAvailable: boolean;
}

export interface UnifiedRunDetail {
  runId: string;
  summary: RunSummary | null;
  records: DiagnosticRecord[];
  spans: SpanRecord[];
}

export interface UnifiedIncidentDetail {
  incident: IncidentRecord;
  records: DiagnosticRecord[];
  spans: SpanRecord[];
}

export interface UnifiedTraceDetail {
  traceId: string;
  spans: SpanRecord[];
  records: DiagnosticRecord[];
}

export interface ClearUnifiedDiagnosticsResult {
  localCleared: boolean;
  errorLogCleared: boolean;
  serverCleared: boolean;
  serverAvailable: boolean;
  error?: string;
}

const API_BASE = '/api/diagnostics';

function safeAuthHeaders(): Record<string, string> {
  try {
    return apiClient.getAuthHeaders();
  } catch {
    return {};
  }
}

async function fetchServerJson<T>(path: string, init?: RequestInit): Promise<{ ok: true; data: T } | { ok: false }> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return { ok: false };
  }
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...safeAuthHeaders(),
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

export async function clearUnifiedDiagnostics(
  options: UnifiedClientOptions = {},
): Promise<ClearUnifiedDiagnosticsResult> {
  await getBrowserDiagnosticCollector().clearPending();
  await getBrowserDiagnosticStore().clear();
  clearErrorLog();

  let serverAvailable = false;
  let serverCleared = false;
  let error: string | undefined;

  if ((options.includeServer ?? true) && typeof window !== 'undefined' && typeof fetch === 'function') {
    try {
      const res = await fetch(API_BASE, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...safeAuthHeaders(),
        },
      });
      const rawText = await res.text().catch(() => '');
      const trimmed = rawText.trim();
      const isHtmlFallback =
        trimmed.startsWith('<!doctype') || trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html');

      if (res.ok && !isHtmlFallback) {
        serverAvailable = true;
        serverCleared = true;
      } else if (!isHtmlFallback && res.status !== 404 && res.status !== 501 && res.status !== 502 && res.status !== 503) {
        serverAvailable = true;
        try {
          const parsed = JSON.parse(rawText) as { error?: unknown };
          error = typeof parsed?.error === 'string' ? parsed.error : `Failed to clear server diagnostics (HTTP ${res.status}).`;
        } catch {
          error = `Failed to clear server diagnostics (HTTP ${res.status}).`;
        }
      }
    } catch {
      serverAvailable = false;
      serverCleared = false;
    }
  }

  return {
    localCleared: true,
    errorLogCleared: true,
    serverCleared,
    serverAvailable,
    ...(error ? { error } : {}),
  };
}

function buildRecordQueryString(query: DiagnosticQuery): string {
  const params = new URLSearchParams();
  if (query.level) params.set('level', Array.isArray(query.level) ? query.level.join(',') : query.level);
  if (query.minLevel) params.set('minLevel', query.minLevel);
  if (query.category) params.set('category', Array.isArray(query.category) ? query.category.join(',') : query.category);
  if (query.component) params.set('component', query.component);
  if (query.provider) params.set('provider', query.provider);
  if (query.model) params.set('model', query.model);
  if (query.runId) params.set('runId', query.runId);
  if (query.traceId) params.set('traceId', query.traceId);
  if (query.taskId) params.set('taskId', query.taskId);
  if (query.conversationId) params.set('conversationId', query.conversationId);
  if (query.toolName) params.set('toolName', query.toolName);
  if (query.fingerprint) params.set('fingerprint', query.fingerprint);
  if (query.from !== undefined) params.set('from', String(query.from));
  if (query.to !== undefined) params.set('to', String(query.to));
  if (query.search) params.set('search', query.search);
  if (query.unresolvedOnly) params.set('unresolvedOnly', 'true');
  if (query.order) params.set('order', query.order);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return params.toString();
}

function mergeRecords(local: readonly DiagnosticRecord[], remote: readonly DiagnosticRecord[]): DiagnosticRecord[] {
  const byId = new Map<string, DiagnosticRecord>();
  for (const r of local) byId.set(r.id, r);
  for (const r of remote) byId.set(r.id, r);
  return [...byId.values()];
}

function mergeSpans(local: readonly SpanRecord[], remote: readonly SpanRecord[]): SpanRecord[] {
  const byId = new Map<string, SpanRecord>();
  for (const s of local) byId.set(s.spanId, s);
  for (const s of remote) byId.set(s.spanId, s);
  return [...byId.values()].sort((a, b) => a.startTime - b.startTime);
}

function mergeIncidents(local: readonly IncidentRecord[], remote: readonly IncidentRecord[]): IncidentRecord[] {
  const byFp = new Map<string, IncidentRecord>();
  for (const inc of local) byFp.set(inc.fingerprint, inc);
  for (const inc of remote) {
    const existing = byFp.get(inc.fingerprint);
    if (!existing) {
      byFp.set(inc.fingerprint, inc);
    } else {
      byFp.set(inc.fingerprint, {
        ...existing,
        lastSeenAt: Math.max(existing.lastSeenAt, inc.lastSeenAt),
        firstSeenAt: Math.min(existing.firstSeenAt, inc.firstSeenAt),
        occurrenceCount: Math.max(existing.occurrenceCount, inc.occurrenceCount),
        affectedRuns: [...new Set([...existing.affectedRuns, ...inc.affectedRuns])].slice(-50),
        affectedTraces: [...new Set([...existing.affectedTraces, ...inc.affectedTraces])].slice(-50),
        affectedComponents: [...new Set([...existing.affectedComponents, ...inc.affectedComponents])].slice(-20),
        status: existing.status === 'open' || inc.status === 'open' ? 'open' : existing.status,
        verifiedRecovery: Boolean(existing.verifiedRecovery || inc.verifiedRecovery),
      });
    }
  }
  return [...byFp.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.severityScore - a.severityScore);
}

async function flushBrowserCollector(): Promise<void> {
  try {
    await getBrowserDiagnosticCollector().flush();
  } catch {
    // Ignore flush failures during UI read.
  }
}

export async function getUnifiedOverview(
  options: UnifiedClientOptions & { from?: number; to?: number } = {},
): Promise<UnifiedOverviewResult> {
  await flushBrowserCollector();
  const browserStore = getBrowserDiagnosticStore();
  const includeServer = options.includeServer ?? true;

  const [localRecords, localIncidents, serverOverview] = await Promise.all([
    browserStore.queryRecords({ from: options.from, to: options.to, limit: 500, order: 'desc' }),
    browserStore.queryIncidents({ limit: 500 }),
    includeServer
      ? fetchServerJson<{ metrics: DiagnosticMetrics }>(
          `/overview${options.from || options.to ? `?${new URLSearchParams({ ...(options.from ? { from: String(options.from) } : {}), ...(options.to ? { to: String(options.to) } : {}) })}` : ''}`,
        )
      : Promise.resolve({ ok: false as const }),
  ]);

  let serverAvailable = false;
  let allRecords = localRecords.items;
  let allIncidents = localIncidents.items;

  if (includeServer && serverOverview.ok) {
    serverAvailable = true;
    const [remoteRecords, remoteIncidents] = await Promise.all([
      fetchServerJson<PageResult<DiagnosticRecord>>(`/records?limit=500`),
      fetchServerJson<PageResult<IncidentRecord>>(`/incidents?limit=500`),
    ]);
    if (remoteRecords.ok) allRecords = mergeRecords(allRecords, remoteRecords.data.items);
    if (remoteIncidents.ok) allIncidents = mergeIncidents(allIncidents, remoteIncidents.data.items);
  }

  const metrics = computeDiagnosticMetrics(allRecords, allIncidents, { from: options.from, to: options.to });
  const sources = [...new Set(allRecords.map((r) => r.source))];
  return { metrics, sources, serverAvailable };
}

export async function queryUnifiedRecords(
  query: DiagnosticQuery & UnifiedClientOptions = {},
): Promise<PageResult<DiagnosticRecord> & { serverAvailable: boolean }> {
  await flushBrowserCollector();
  const { includeServer = true, ...recordQuery } = query;
  const browserStore = getBrowserDiagnosticStore();

  const localLimit = Math.max(recordQuery.limit ?? 50, 200);
  const qs = buildRecordQueryString({ ...recordQuery, cursor: undefined, limit: localLimit });
  const [localPage, serverPage] = await Promise.all([
    browserStore.queryRecords({ ...recordQuery, limit: localLimit }),
    includeServer
      ? fetchServerJson<PageResult<DiagnosticRecord>>(`/records${qs ? `?${qs}` : ''}`)
      : Promise.resolve({ ok: false as const }),
  ]);

  if (!serverPage.ok) {
    const paged = paginateByTimeId(
      localPage.items,
      (r) => r.timestamp,
      (r) => r.id,
      recordQuery.order ?? 'desc',
      recordQuery.cursor,
      recordQuery.limit,
    );
    return { ...paged, serverAvailable: false };
  }

  const merged = mergeRecords(localPage.items, serverPage.data.items);
  const paged = paginateByTimeId(
    merged,
    (r) => r.timestamp,
    (r) => r.id,
    recordQuery.order ?? 'desc',
    recordQuery.cursor,
    recordQuery.limit,
  );
  return { ...paged, serverAvailable: true };
}

export async function listUnifiedRuns(
  options: UnifiedClientOptions & { limit?: number; cursor?: string } = {},
): Promise<PageResult<RunSummary> & { serverAvailable: boolean }> {
  await flushBrowserCollector();
  const includeServer = options.includeServer ?? true;
  const browserStore = getBrowserDiagnosticStore();

  const [localRuns, serverRuns] = await Promise.all([
    browserStore.listRuns({ limit: options.limit ?? 100 }),
    includeServer
      ? fetchServerJson<PageResult<RunSummary>>(`/runs?limit=${options.limit ?? 100}`)
      : Promise.resolve({ ok: false as const }),
  ]);

  const byRun = new Map<string, RunSummary>();
  for (const run of localRuns.items) byRun.set(run.runId, run);
  if (serverRuns.ok) {
    for (const run of serverRuns.data.items) {
      const existing = byRun.get(run.runId);
      if (!existing || run.lastEventAt > existing.lastEventAt) {
        byRun.set(run.runId, run);
      }
    }
  }

  const paged = paginateByTimeId(
    [...byRun.values()],
    (r) => r.lastEventAt,
    (r) => r.runId,
    'desc',
    options.cursor,
    options.limit ?? 50,
  );
  return { ...paged, serverAvailable: serverRuns.ok };
}

export async function getUnifiedRunDetail(
  runId: string,
  options: UnifiedClientOptions = {},
): Promise<UnifiedRunDetail | null> {
  await flushBrowserCollector();
  const includeServer = options.includeServer ?? true;
  const browserStore = getBrowserDiagnosticStore();

  const [localRecs, localSpans, serverDetail] = await Promise.all([
    browserStore.queryRecords({ runId, order: 'asc', limit: 500 }),
    browserStore.querySpans({ runId, order: 'asc', limit: 500 }),
    includeServer ? fetchServerJson<UnifiedRunDetail>(`/runs/${encodeURIComponent(runId)}`) : Promise.resolve({ ok: false as const }),
  ]);

  const records = mergeRecords(localRecs.items, serverDetail.ok ? serverDetail.data.records : [])
    .sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
  const spans = mergeSpans(localSpans.items, serverDetail.ok ? serverDetail.data.spans : []);

  if (records.length === 0 && spans.length === 0) return null;
  const summary = buildRunSummaries(records)[0] ?? (serverDetail.ok ? serverDetail.data.summary : null);
  return { runId, summary, records, spans };
}

export async function queryUnifiedIncidents(
  query: IncidentQuery & UnifiedClientOptions = {},
): Promise<PageResult<IncidentRecord> & { serverAvailable: boolean }> {
  await flushBrowserCollector();
  const { includeServer = true, ...incQuery } = query;
  const browserStore = getBrowserDiagnosticStore();

  const params = new URLSearchParams();
  if (incQuery.status) params.set('status', Array.isArray(incQuery.status) ? incQuery.status.join(',') : incQuery.status);
  if (incQuery.category) params.set('category', Array.isArray(incQuery.category) ? incQuery.category.join(',') : incQuery.category);
  if (incQuery.component) params.set('component', incQuery.component);
  if (incQuery.search) params.set('search', incQuery.search);
  if (incQuery.minOccurrences !== undefined) params.set('minOccurrences', String(incQuery.minOccurrences));
  params.set('limit', String(Math.max(incQuery.limit ?? 50, 200)));

  const [localPage, serverPage] = await Promise.all([
    browserStore.queryIncidents({ ...incQuery, limit: 200 }),
    includeServer
      ? fetchServerJson<PageResult<IncidentRecord>>(`/incidents?${params.toString()}`)
      : Promise.resolve({ ok: false as const }),
  ]);

  const merged = mergeIncidents(localPage.items, serverPage.ok ? serverPage.data.items : []);
  const paged = paginateByTimeId(
    merged,
    (i) => i.lastSeenAt,
    (i) => i.fingerprint,
    'desc',
    incQuery.cursor,
    incQuery.limit ?? 50,
  );
  return { ...paged, serverAvailable: serverPage.ok };
}

export async function getUnifiedIncidentDetail(
  fingerprint: string,
  options: UnifiedClientOptions = {},
): Promise<UnifiedIncidentDetail | null> {
  await flushBrowserCollector();
  const includeServer = options.includeServer ?? true;
  const browserStore = getBrowserDiagnosticStore();

  const [localInc, localRecs, serverRes] = await Promise.all([
    browserStore.getIncident(fingerprint),
    browserStore.queryRecords({ fingerprint, order: 'desc', limit: 50 }),
    includeServer ? fetchServerJson<UnifiedIncidentDetail>(`/incidents/${encodeURIComponent(fingerprint)}`) : Promise.resolve({ ok: false as const }),
  ]);

  const mergedInc = mergeIncidents(localInc ? [localInc] : [], serverRes.ok ? [serverRes.data.incident] : [])[0];
  if (!mergedInc) return null;

  const records = mergeRecords(localRecs.items, serverRes.ok ? serverRes.data.records : [])
    .sort((a, b) => b.timestamp - a.timestamp);
  const traceId = mergedInc.affectedTraces[mergedInc.affectedTraces.length - 1];
  const localSpans = traceId ? await browserStore.querySpans({ traceId, order: 'asc', limit: 200 }) : { items: [] };
  const spans = mergeSpans(localSpans.items, serverRes.ok ? serverRes.data.spans : []);

  return { incident: mergedInc, records, spans };
}

export async function updateUnifiedIncident(
  fingerprint: string,
  patch: Partial<Pick<IncidentRecord, 'status' | 'developerNotes' | 'verifiedRecovery'>>,
  options: UnifiedClientOptions = {},
): Promise<IncidentRecord | null> {
  const browserStore = getBrowserDiagnosticStore();
  const localUpdated = await browserStore.updateIncident(fingerprint, {
    ...patch,
    ...(patch.status !== undefined ? { resolvedAt: patch.status === 'resolved' ? Date.now() : null } : {}),
  });

  if (options.includeServer ?? true) {
    const serverRes = await fetchServerJson<{ incident: IncidentRecord }>(
      `/incidents/${encodeURIComponent(fingerprint)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    if (serverRes.ok && !localUpdated) {
      return serverRes.data.incident;
    }
  }
  return localUpdated;
}

export async function getUnifiedTraceDetail(
  traceId: string,
  options: UnifiedClientOptions = {},
): Promise<UnifiedTraceDetail | null> {
  await flushBrowserCollector();
  const includeServer = options.includeServer ?? true;
  const browserStore = getBrowserDiagnosticStore();

  const [localSpans, localRecs, serverRes] = await Promise.all([
    browserStore.querySpans({ traceId, order: 'asc', limit: 500 }),
    browserStore.queryRecords({ traceId, order: 'asc', limit: 500 }),
    includeServer ? fetchServerJson<UnifiedTraceDetail>(`/traces/${encodeURIComponent(traceId)}`) : Promise.resolve({ ok: false as const }),
  ]);

  const spans = mergeSpans(localSpans.items, serverRes.ok ? serverRes.data.spans : []);
  const records = mergeRecords(localRecs.items, serverRes.ok ? serverRes.data.records : [])
    .sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
  if (spans.length === 0 && records.length === 0) return null;
  return { traceId, spans, records };
}

export async function assistUnifiedIncident(
  fingerprint: string,
  options: UnifiedClientOptions = {},
): Promise<DiagnosticAssistResult | null> {
  if (options.includeServer ?? true) {
    const remote = await fetchServerJson<{ assist: DiagnosticAssistResult }>(`/assist`, {
      method: 'POST',
      body: JSON.stringify({ fingerprint }),
    });
    if (remote.ok) return remote.data.assist;
  }

  const detail = await getUnifiedIncidentDetail(fingerprint, { includeServer: false });
  if (!detail) return null;
  const runs = buildRunSummaries(detail.records);
  const bundle = buildEvidenceBundle({
    incident: detail.incident,
    records: detail.records,
    spans: detail.spans,
    relatedRuns: runs,
  });
  return investigateIncident(bundle);
}

function spanMatchesScope(
  span: SpanRecord,
  allowedTraceIds: ReadonlySet<string>,
  allowedRunIds: ReadonlySet<string>,
): boolean {
  if (span.traceId) return allowedTraceIds.has(span.traceId);
  return Boolean(span.runId && allowedRunIds.has(span.runId));
}

export async function exportUnifiedDiagnostics(
  filters: { runId?: string; traceId?: string; fingerprint?: string } & UnifiedClientOptions = {},
): Promise<Record<string, unknown>> {
  await flushBrowserCollector();
  const includeServer = filters.includeServer ?? true;
  const [recordsPage, incidentsPage] = await Promise.all([
    queryUnifiedRecords({
      runId: filters.runId,
      traceId: filters.traceId,
      fingerprint: filters.fingerprint,
      order: 'asc',
      limit: 500,
      includeServer,
    }),
    queryUnifiedIncidents({ limit: 200, includeServer }),
  ]);

  const matchedIncidents = filters.fingerprint
    ? incidentsPage.items.filter((i) => i.fingerprint === filters.fingerprint)
    : incidentsPage.items;

  const browserStore = getBrowserDiagnosticStore();
  let localSpans: SpanRecord[] = [];

  if (filters.fingerprint) {
    const allowedTraceIds = new Set<string>();
    const allowedRunIds = new Set<string>();
    for (const r of recordsPage.items) {
      if (r.traceId) allowedTraceIds.add(r.traceId);
      if (r.runId) allowedRunIds.add(r.runId);
    }
    if (!filters.runId && !filters.traceId) {
      for (const inc of matchedIncidents) {
        for (const t of inc.affectedTraces) allowedTraceIds.add(t);
        for (const r of inc.affectedRuns) allowedRunIds.add(r);
      }
    }

    if (filters.runId || filters.traceId) {
      const page = await browserStore.querySpans({
        runId: filters.runId,
        traceId: filters.traceId,
        order: 'asc',
        limit: 500,
      });
      localSpans = page.items.filter((s) => spanMatchesScope(s, allowedTraceIds, allowedRunIds));
    } else if (allowedTraceIds.size > 0 || allowedRunIds.size > 0) {
      const pages = await Promise.all([
        ...[...allowedTraceIds].map((traceId) => browserStore.querySpans({ traceId, order: 'asc', limit: 500 })),
        ...[...allowedRunIds].map((runId) => browserStore.querySpans({ runId, order: 'asc', limit: 500 })),
      ]);
      localSpans = mergeSpans(
        pages.flatMap((p) => p.items).filter((s) => spanMatchesScope(s, allowedTraceIds, allowedRunIds)),
        [],
      );
    }
  } else {
    const spansPage = await browserStore.querySpans({
      runId: filters.runId,
      traceId: filters.traceId,
      order: 'asc',
      limit: 500,
    });
    localSpans = spansPage.items;
  }

  let spans = localSpans;
  if (includeServer) {
    const params = new URLSearchParams();
    if (filters.runId) params.set('runId', filters.runId);
    if (filters.traceId) params.set('traceId', filters.traceId);
    if (filters.fingerprint) params.set('fingerprint', filters.fingerprint);
    const qs = params.toString();
    const serverExport = await fetchServerJson<{ spans?: SpanRecord[] }>(`/export${qs ? `?${qs}` : ''}`);
    if (serverExport.ok && Array.isArray(serverExport.data.spans)) {
      spans = mergeSpans(localSpans, serverExport.data.spans);
    }
  }

  return redactExportBundle({
    exportedAt: new Date().toISOString(),
    schemaVersion: 1,
    filters: {
      runId: filters.runId ?? null,
      traceId: filters.traceId ?? null,
      fingerprint: filters.fingerprint ?? null,
    },
    records: recordsPage.items,
    spans,
    incidents: matchedIncidents,
  });
}

export function subscribeLiveDiagnostics(
  filters: { runId?: string; traceId?: string; includeServer?: boolean },
  onRecord: (record: DiagnosticRecord) => void,
): () => void {
  const seenIds = new Set<string>();
  const emitIfMatch = (record: DiagnosticRecord) => {
    if (filters.runId && record.runId !== filters.runId) return;
    if (filters.traceId && record.traceId !== filters.traceId) return;
    if (seenIds.has(record.id)) return;
    seenIds.add(record.id);
    if (seenIds.size > 5_000) seenIds.clear();
    onRecord(record);
  };

  const collector = getBrowserDiagnosticCollector();
  const unsubLocal = collector.subscribe((event: CollectorEvent) => {
    if (event.type === 'record') emitIfMatch(event.record);
  });

  let es: EventSource | null = null;
  if ((filters.includeServer ?? true) && typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
    const params = new URLSearchParams();
    if (filters.runId) params.set('runId', filters.runId);
    if (filters.traceId) params.set('traceId', filters.traceId);
    try {
      const sessionId = apiClient.getSessionId();
      if (sessionId && sessionId.startsWith('sess_')) {
        params.set('sessionId', sessionId);
      }
    } catch {
      // ignore
    }
    const url = `${API_BASE}/stream${params.toString() ? `?${params.toString()}` : ''}`;
    try {
      es = new EventSource(url);
      es.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data) as { type?: string; record?: DiagnosticRecord };
          if (parsed?.type === 'record' && parsed.record) {
            emitIfMatch(parsed.record);
          }
        } catch {
          // Ignore malformed SSE frames.
        }
      };
      es.onerror = () => {
        // EventSource handles backoff retries; if endpoint is unavailable locally, close gracefully on 404/closed state.
        if (es?.readyState === EventSource.CLOSED) {
          es.close();
        }
      };
    } catch {
      es = null;
    }
  }

  return () => {
    unsubLocal();
    es?.close();
  };
}
