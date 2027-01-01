import {
  DIAGNOSTIC_LEVEL_ORDER,
  type DiagnosticLevel,
  type DiagnosticMetrics,
  type DiagnosticQuery,
  type DiagnosticRecord,
  type ErrorCategory,
  type IncidentQuery,
  type IncidentRecord,
  type PageResult,
  type ProviderReliabilityStat,
  type RunSummary,
  type SpanQuery,
  type SpanRecord,
  type ToolReliabilityStat,
} from './types';

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 500;

export function clampLimit(limit?: number): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_PAGE_LIMIT;
  return Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.floor(limit)));
}

export interface TimeIdCursor {
  t: number;
  id: string;
}

export function encodeCursor(cursor: TimeIdCursor): string {
  const raw = JSON.stringify(cursor);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(raw, 'utf8').toString('base64url');
  }
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCursor(token?: string): TimeIdCursor | null {
  if (!token) return null;
  try {
    let raw: string;
    if (typeof Buffer !== 'undefined') {
      raw = Buffer.from(token, 'base64url').toString('utf8');
    } else {
      const padded = token.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((token.length + 3) % 4);
      raw = atob(padded);
    }
    const parsed = JSON.parse(raw) as Partial<TimeIdCursor>;
    if (typeof parsed.t === 'number' && typeof parsed.id === 'string') {
      return { t: parsed.t, id: parsed.id };
    }
  } catch {
    return null;
  }
  return null;
}

export function matchesRecordQuery(
  record: DiagnosticRecord,
  query: DiagnosticQuery,
  unresolvedFingerprints?: ReadonlySet<string>,
): boolean {
  if (query.userId !== undefined && query.userId !== null && record.userId !== query.userId) {
    return false;
  }
  if (query.level) {
    const levels = Array.isArray(query.level) ? query.level : [query.level];
    if (!levels.includes(record.level)) return false;
  }
  if (query.minLevel) {
    if (DIAGNOSTIC_LEVEL_ORDER[record.level] < DIAGNOSTIC_LEVEL_ORDER[query.minLevel]) return false;
  }
  if (query.category) {
    const categories = Array.isArray(query.category) ? query.category : [query.category];
    if (!categories.includes(record.category)) return false;
  }
  if (query.component && record.component !== query.component) return false;
  if (query.provider && record.provider !== query.provider) return false;
  if (query.model && record.model !== query.model) return false;
  if (query.runId && record.runId !== query.runId) return false;
  if (query.traceId && record.traceId !== query.traceId) return false;
  if (query.taskId && record.taskId !== query.taskId) return false;
  if (query.conversationId && record.conversationId !== query.conversationId) return false;
  if (query.toolName && record.toolName !== query.toolName) return false;
  if (query.fingerprint && record.fingerprint !== query.fingerprint) return false;
  if (query.from !== undefined && record.timestamp < query.from) return false;
  if (query.to !== undefined && record.timestamp > query.to) return false;
  if (query.unresolvedOnly) {
    if (!record.fingerprint || !unresolvedFingerprints?.has(record.fingerprint)) return false;
  }
  if (query.search && query.search.trim()) {
    const needle = query.search.trim().toLowerCase();
    const haystack = [
      record.message,
      record.event,
      record.component,
      record.operation,
      record.provider ?? '',
      record.model ?? '',
      record.toolName ?? '',
      record.traceId,
      record.runId ?? '',
      record.error?.message ?? '',
      record.error?.name ?? '',
      record.error?.code ?? '',
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function paginateByTimeId<T>(
  items: T[],
  getTime: (item: T) => number,
  getId: (item: T) => string,
  order: 'asc' | 'desc',
  cursorToken?: string,
  limit?: number,
): PageResult<T> {
  const safeLimit = clampLimit(limit);
  const sorted = [...items].sort((a, b) => {
    const dt = order === 'asc' ? getTime(a) - getTime(b) : getTime(b) - getTime(a);
    if (dt !== 0) return dt;
    const idA = getId(a);
    const idB = getId(b);
    return order === 'asc'
      ? (idA < idB ? -1 : idA > idB ? 1 : 0)
      : (idB < idA ? -1 : idB > idA ? 1 : 0);
  });

  const cursor = decodeCursor(cursorToken);
  const filtered = cursor
    ? sorted.filter((item) => {
        const t = getTime(item);
        const id = getId(item);
        if (order === 'asc') {
          return t > cursor.t || (t === cursor.t && id > cursor.id);
        }
        return t < cursor.t || (t === cursor.t && id < cursor.id);
      })
    : sorted;

  const page = filtered.slice(0, safeLimit);
  const hasMore = filtered.length > safeLimit;
  const last = page[page.length - 1];
  return {
    items: page,
    nextCursor: hasMore && last ? encodeCursor({ t: getTime(last), id: getId(last) }) : null,
    totalEstimate: filtered.length,
  };
}

export function matchesSpanQuery(span: SpanRecord, query: SpanQuery): boolean {
  if (query.userId !== undefined && query.userId !== null && span.userId !== query.userId) return false;
  if (query.traceId && span.traceId !== query.traceId) return false;
  if (query.runId && span.runId !== query.runId) return false;
  if (query.kind) {
    const kinds = Array.isArray(query.kind) ? query.kind : [query.kind];
    if (!kinds.includes(span.kind)) return false;
  }
  if (query.status) {
    const statuses = Array.isArray(query.status) ? query.status : [query.status];
    if (!statuses.includes(span.status)) return false;
  }
  if (query.from !== undefined && span.startTime < query.from) return false;
  if (query.to !== undefined && span.startTime > query.to) return false;
  return true;
}

export function matchesIncidentQuery(incident: IncidentRecord, query: IncidentQuery): boolean {
  if (query.userId !== undefined && query.userId !== null && incident.userId !== query.userId) return false;
  if (query.status) {
    const statuses = Array.isArray(query.status) ? query.status : [query.status];
    if (!statuses.includes(incident.status)) return false;
  }
  if (query.category) {
    const categories = Array.isArray(query.category) ? query.category : [query.category];
    if (!categories.includes(incident.category)) return false;
  }
  if (query.component && incident.component !== query.component) return false;
  if (query.minOccurrences !== undefined && incident.occurrenceCount < query.minOccurrences) return false;
  if (query.search && query.search.trim()) {
    const needle = query.search.trim().toLowerCase();
    const haystack = [
      incident.title,
      incident.sampleMessage,
      incident.component,
      incident.operation,
      incident.fingerprint,
      incident.developerNotes ?? '',
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function computeDiagnosticMetrics(
  records: readonly DiagnosticRecord[],
  incidents: readonly IncidentRecord[],
  options: { from?: number; to?: number } = {},
): DiagnosticMetrics {
  const from = options.from ?? 0;
  const to = options.to ?? Number.MAX_SAFE_INTEGER;
  const scoped = records.filter((r) => r.timestamp >= from && r.timestamp <= to);

  const countsByLevel: Record<DiagnosticLevel, number> = {
    trace: 0,
    debug: 0,
    info: 0,
    warn: 0,
    error: 0,
    fatal: 0,
  };
  const countsByCategory: Partial<Record<ErrorCategory, number>> = {};

  const providerMap = new Map<string, { provider: string; model: string; requests: number; failures: number; durationSum: number; durationCount: number }>();
  const toolMap = new Map<string, { toolName: string; attempts: number; failures: number; durationSum: number; durationCount: number }>();
  const stalledRunIds = new Set<string>();
  let recoveryAttempts = 0;
  let recoverySuccesses = 0;

  for (const r of scoped) {
    countsByLevel[r.level] = (countsByLevel[r.level] ?? 0) + 1;
    if (r.level === 'warn' || r.level === 'error' || r.level === 'fatal') {
      countsByCategory[r.category] = (countsByCategory[r.category] ?? 0) + 1;
    }

    if (r.event === 'model.stream_end' || r.event === 'model.request_failed') {
      const prov = r.provider || 'unknown';
      const mod = r.model || 'unknown';
      const key = `${prov}:${mod}`;
      const stat = providerMap.get(key) ?? { provider: prov, model: mod, requests: 0, failures: 0, durationSum: 0, durationCount: 0 };
      stat.requests += 1;
      if (r.event === 'model.request_failed' || r.level === 'error' || r.level === 'fatal') {
        stat.failures += 1;
      }
      if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)) {
        stat.durationSum += r.durationMs;
        stat.durationCount += 1;
      }
      providerMap.set(key, stat);
    }

    if (r.toolStage === 'completed' || r.toolStage === 'failed') {
      const toolName = r.toolName || 'unknown';
      const stat = toolMap.get(toolName) ?? { toolName, attempts: 0, failures: 0, durationSum: 0, durationCount: 0 };
      stat.attempts += 1;
      if (r.toolStage === 'failed') stat.failures += 1;
      if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)) {
        stat.durationSum += r.durationMs;
        stat.durationCount += 1;
      }
      toolMap.set(toolName, stat);
    }

    if (r.event === 'run.stalled' && r.runId) {
      stalledRunIds.add(r.runId);
    }

    if (r.event === 'recovery.attempt') {
      const outcome = r.metadata?.outcome;
      if (outcome && outcome !== 'selected') {
        recoveryAttempts += 1;
        if (outcome === 'recovered') recoverySuccesses += 1;
      }
    }
  }

  const providerReliability: ProviderReliabilityStat[] = [...providerMap.values()]
    .map((s) => ({
      provider: s.provider,
      model: s.model,
      requests: s.requests,
      failures: s.failures,
      successRate: s.requests > 0 ? (s.requests - s.failures) / s.requests : 1,
      avgDurationMs: s.durationCount > 0 ? Math.round(s.durationSum / s.durationCount) : 0,
    }))
    .sort((a, b) => b.requests - a.requests);

  const toolStats: ToolReliabilityStat[] = [...toolMap.values()]
    .map((s) => ({
      toolName: s.toolName,
      attempts: s.attempts,
      failures: s.failures,
      failureRate: s.attempts > 0 ? s.failures / s.attempts : 0,
      avgDurationMs: s.durationCount > 0 ? Math.round(s.durationSum / s.durationCount) : 0,
    }))
    .sort((a, b) => b.attempts - a.attempts);

  const totalToolAttempts = toolStats.reduce((sum, s) => sum + s.attempts, 0);
  const totalToolFailures = toolStats.reduce((sum, s) => sum + s.failures, 0);

  // Build 12 trend buckets across the observed span (or last 24h when empty).
  const minTs = scoped.length > 0 ? Math.min(...scoped.map((r) => r.timestamp)) : Date.now() - 24 * 60 * 60 * 1000;
  const maxTs = scoped.length > 0 ? Math.max(...scoped.map((r) => r.timestamp)) : Date.now();
  const spanMs = Math.max(12 * 60 * 1000, maxTs - minTs);
  const bucketWidth = Math.ceil(spanMs / 12);
  const buckets = Array.from({ length: 12 }, (_, idx) => ({
    bucketStart: minTs + idx * bucketWidth,
    errors: 0,
    total: 0,
  }));
  for (const r of scoped) {
    const idx = Math.min(11, Math.max(0, Math.floor((r.timestamp - minTs) / bucketWidth)));
    buckets[idx].total += 1;
    if (r.level === 'error' || r.level === 'fatal') {
      buckets[idx].errors += 1;
    }
  }

  return {
    countsByLevel,
    countsByCategory,
    openIncidents: incidents.filter((i) => i.status !== 'resolved').length,
    stalledRuns: stalledRunIds.size,
    providerReliability,
    toolFailureRate: totalToolAttempts > 0 ? totalToolFailures / totalToolAttempts : 0,
    toolStats,
    recoveryAttempts,
    recoverySuccesses,
    recoverySuccessRate: recoveryAttempts > 0 ? recoverySuccesses / recoveryAttempts : 1,
    trendBuckets: buckets,
  };
}

export function buildRunSummaries(records: readonly DiagnosticRecord[]): RunSummary[] {
  const byRun = new Map<string, RunSummary>();
  const finishedRuns = new Set<string>();

  for (const r of records) {
    const runKey = r.runId || r.traceId;
    if (!runKey) continue;
    const existing = byRun.get(runKey);
    const isErr = r.level === 'error' || r.level === 'fatal';
    const isStall = r.event === 'run.stalled';
    if (r.event === 'run.completed' || r.event === 'run.failed' || r.event === 'run.aborted') {
      finishedRuns.add(runKey);
    }

    if (!existing) {
      byRun.set(runKey, {
        runId: r.runId || r.traceId,
        traceId: r.traceId,
        parentTraceId: r.parentTraceId ?? null,
        kernelRunId: r.kernelRunId ?? null,
        conversationId: r.conversationId ?? null,
        taskId: r.taskId ?? null,
        source: r.source,
        provider: r.provider ?? null,
        model: r.model ?? null,
        startedAt: r.timestamp,
        lastEventAt: r.timestamp,
        recordCount: 1,
        errorCount: isErr ? 1 : 0,
        stalled: isStall,
        status: isStall ? 'stalled' : isErr ? 'error' : 'running',
      });
    } else {
      existing.startedAt = Math.min(existing.startedAt, r.timestamp);
      existing.lastEventAt = Math.max(existing.lastEventAt, r.timestamp);
      existing.recordCount += 1;
      if (isErr) existing.errorCount += 1;
      if (isStall) existing.stalled = true;
      if (!existing.provider && r.provider) existing.provider = r.provider;
      if (!existing.model && r.model) existing.model = r.model;
      if (!existing.kernelRunId && r.kernelRunId) existing.kernelRunId = r.kernelRunId;
      if (!existing.taskId && r.taskId) existing.taskId = r.taskId;
      if (!existing.parentTraceId && r.parentTraceId) existing.parentTraceId = r.parentTraceId;
    }
  }

  for (const [key, summary] of byRun) {
    if (summary.stalled) summary.status = 'stalled';
    else if (summary.errorCount > 0) summary.status = 'error';
    else if (finishedRuns.has(key)) summary.status = 'ok';
    else summary.status = 'running';
  }

  return [...byRun.values()].sort((a, b) => b.lastEventAt - a.lastEventAt);
}
