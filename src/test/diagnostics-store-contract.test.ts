import { describe, expect, it } from 'vitest';
import type { IDBPDatabase } from 'idb';
import type { ByokChatDB } from '../db/schema';
import { BrowserDiagnosticStore } from '../diagnostics/store-browser';
import { ServerDiagnosticStore } from '../diagnostics/store-server';
import type { DiagnosticRecord, DiagnosticStore, IncidentRecord, SpanRecord } from '../diagnostics/types';

function createMemoryIdbShim(): IDBPDatabase<ByokChatDB> {
  const tables: Record<string, Map<string, Record<string, unknown>>> = {
    diagnostic_records: new Map(),
    diagnostic_spans: new Map(),
    diagnostic_incidents: new Map(),
  };

  const keyFields: Record<string, string> = {
    diagnostic_records: 'id',
    diagnostic_spans: 'spanId',
    diagnostic_incidents: 'fingerprint',
  };

  const indexFields: Record<string, Record<string, string>> = {
    diagnostic_records: {
      'by-traceId': 'traceId',
      'by-runId': 'runId',
      'by-level': 'level',
      'by-category': 'category',
      'by-fingerprint': 'fingerprint',
      'by-timestamp': 'timestamp',
    },
    diagnostic_spans: {
      'by-traceId': 'traceId',
      'by-runId': 'runId',
      'by-parentSpanId': 'parentSpanId',
      'by-startTime': 'startTime',
    },
    diagnostic_incidents: {
      'by-status': 'status',
      'by-category': 'category',
      'by-lastSeenAt': 'lastSeenAt',
    },
  };

  const db = {
    transaction(storeName: string) {
      const table = tables[storeName];
      const keyField = keyFields[storeName];
      return {
        objectStore() {
          return {
            async put(val: Record<string, unknown>) {
              table.set(String(val[keyField]), structuredClone(val));
            },
            async delete(key: string) {
              table.delete(String(key));
            },
          };
        },
        done: Promise.resolve(),
      };
    },
    async put(storeName: string, val: Record<string, unknown>) {
      const keyField = keyFields[storeName];
      tables[storeName].set(String(val[keyField]), structuredClone(val));
    },
    async get(storeName: string, key: string) {
      const found = tables[storeName].get(String(key));
      return found ? structuredClone(found) : undefined;
    },
    async getAll(storeName: string) {
      return [...tables[storeName].values()].map((item) => structuredClone(item));
    },
    async getAllFromIndex(storeName: string, indexName: string, key: unknown) {
      const field = indexFields[storeName]?.[indexName];
      if (!field) return [];
      return [...tables[storeName].values()]
        .filter((item) => item[field] === key)
        .map((item) => structuredClone(item));
    },
    async clear(storeName: string) {
      tables[storeName].clear();
    },
  };

  return db as unknown as IDBPDatabase<ByokChatDB>;
}

interface StoreTarget {
  name: string;
  create: () => { store: DiagnosticStore; cleanup: () => void };
}

const TARGETS: StoreTarget[] = [
  {
    name: 'ServerDiagnosticStore (SQLite)',
    create: () => {
      const store = ServerDiagnosticStore.openMemory({ sweepIntervalMs: 0 });
      return { store, cleanup: () => store.close() };
    },
  },
  {
    name: 'BrowserDiagnosticStore (IndexedDB contract)',
    create: () => {
      const shim = createMemoryIdbShim();
      const store = new BrowserDiagnosticStore({ dbProvider: async () => shim, sweepIntervalMs: 0 });
      return { store, cleanup: () => store.dispose() };
    },
  },
];

function sampleRecords(baseTs: number): DiagnosticRecord[] {
  return [
    {
      id: 'rec_1',
      seq: 1,
      timestamp: baseTs + 100,
      level: 'info',
      category: 'runtime',
      event: 'run.started',
      message: 'Started run A',
      traceId: 'trace_a',
      spanId: 'span_root_a',
      runId: 'run_a',
      userId: 'user_1',
      source: 'browser',
      component: 'local-chat-runner',
      operation: 'run.start',
      provider: 'openai',
      model: 'gpt-4o',
    },
    {
      id: 'rec_2',
      seq: 2,
      timestamp: baseTs + 200,
      level: 'error',
      category: 'validation',
      event: 'tool.stage.validated',
      message: 'Failed tool validation with Bearer secret_token_xyz',
      traceId: 'trace_a',
      spanId: 'span_tool_a',
      runId: 'run_a',
      userId: 'user_1',
      source: 'browser',
      component: 'tool-pipeline',
      operation: 'tool.validated',
      toolName: 'run_shell',
      toolStage: 'validated',
      durationMs: 45,
      fingerprint: 'fp_val_1',
      error: {
        name: 'ValidationError',
        message: 'missing command sk-proj-123456789',
        failureClass: 'MISSING_ARGUMENT',
      },
    },
    {
      id: 'rec_3',
      seq: 3,
      timestamp: baseTs + 300,
      level: 'warn',
      category: 'network',
      event: 'model.provider_retry',
      message: 'Rate limit hit',
      traceId: 'trace_b',
      spanId: 'span_model_b',
      runId: 'run_b',
      userId: 'user_2',
      source: 'server',
      component: 'agent-runner',
      operation: 'model.retry',
      provider: 'anthropic',
      model: 'claude-3-7',
      durationMs: 120,
      fingerprint: 'fp_net_2',
    },
    {
      id: 'rec_4',
      seq: 4,
      timestamp: baseTs + 400,
      level: 'fatal',
      category: 'persistence',
      event: 'checkpoint.failed',
      message: 'Checkpoint write failed',
      traceId: 'trace_a',
      spanId: 'span_cp_a',
      runId: 'run_a',
      userId: 'user_1',
      source: 'browser',
      component: 'tool-pipeline',
      operation: 'tool.persisted',
      fingerprint: 'fp_pers_3',
    },
  ];
}

function sampleSpans(baseTs: number): SpanRecord[] {
  return [
    {
      spanId: 'span_root_a',
      parentSpanId: null,
      traceId: 'trace_a',
      runId: 'run_a',
      userId: 'user_1',
      source: 'browser',
      kind: 'run',
      name: 'agent.run',
      startTime: baseTs + 100,
      endTime: baseTs + 450,
      durationMs: 350,
      status: 'error',
    },
    {
      spanId: 'span_tool_a',
      parentSpanId: 'span_root_a',
      traceId: 'trace_a',
      runId: 'run_a',
      userId: 'user_1',
      source: 'browser',
      kind: 'tool',
      name: 'tool.run_shell',
      startTime: baseTs + 150,
      endTime: baseTs + 210,
      durationMs: 60,
      status: 'error',
      attributes: { apiKey: 'raw-key-should-redact' },
    },
  ];
}

function sampleIncidents(baseTs: number): IncidentRecord[] {
  return [
    {
      fingerprint: 'fp_val_1',
      category: 'validation',
      level: 'error',
      severityScore: 68,
      title: 'tool-pipeline.tool.validated: missing command',
      component: 'tool-pipeline',
      operation: 'tool.validated',
      firstSeenAt: baseTs + 200,
      lastSeenAt: baseTs + 200,
      occurrenceCount: 2,
      affectedRuns: ['run_a'],
      affectedTraces: ['trace_a'],
      affectedComponents: ['tool-pipeline'],
      status: 'open',
      sampleMessage: 'missing command sk-proj-123456789',
      linkedRecoveryAttempts: [{ at: baseTs + 210, strategy: 'slot_fill', outcome: 'recovered' }],
      userId: 'user_1',
      source: 'browser',
      verifiedRecovery: true,
    },
    {
      fingerprint: 'fp_pers_3',
      category: 'persistence',
      level: 'fatal',
      severityScore: 98,
      title: 'tool-pipeline.tool.persisted: Checkpoint write failed',
      component: 'tool-pipeline',
      operation: 'tool.persisted',
      firstSeenAt: baseTs + 400,
      lastSeenAt: baseTs + 400,
      occurrenceCount: 1,
      affectedRuns: ['run_a'],
      affectedTraces: ['trace_a'],
      affectedComponents: ['tool-pipeline'],
      status: 'resolved',
      sampleMessage: 'Checkpoint write failed',
      linkedRecoveryAttempts: [],
      userId: 'user_1',
      source: 'browser',
      resolvedAt: baseTs + 420,
    },
  ];
}

describe.each(TARGETS)('DiagnosticStore contract: $name', ({ create }) => {
  it('writes, redacts, queries, paginates, updates incidents, aggregates runs/metrics, and sweeps retention', async () => {
    const { store, cleanup } = create();
    try {
      const now = Date.now();
      await store.writeRecords(sampleRecords(now));
      await store.writeSpans(sampleSpans(now));
      for (const inc of sampleIncidents(now)) {
        await store.upsertIncident(inc);
      }

      // Query & redaction verification
      const allUser1 = await store.queryRecords({ userId: 'user_1', order: 'asc', limit: 10 });
      expect(allUser1.items.map((r) => r.id)).toEqual(['rec_1', 'rec_2', 'rec_4']);
      expect(allUser1.items[1].message).not.toContain('secret_token_xyz');
      expect(allUser1.items[1].error?.message).not.toContain('123456789');

      // Cursor pagination without gaps or duplicates
      const page1 = await store.queryRecords({ userId: 'user_1', order: 'desc', limit: 2 });
      expect(page1.items.map((r) => r.id)).toEqual(['rec_4', 'rec_2']);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = await store.queryRecords({ userId: 'user_1', order: 'desc', limit: 2, cursor: page1.nextCursor! });
      expect(page2.items.map((r) => r.id)).toEqual(['rec_1']);
      expect(page2.nextCursor).toBeNull();

      // Filters: minLevel, category, toolName, search, unresolvedOnly
      const minWarn = await store.queryRecords({ minLevel: 'error' });
      expect(minWarn.items.map((r) => r.id).sort()).toEqual(['rec_2', 'rec_4']);

      const unresolved = await store.queryRecords({ userId: 'user_1', unresolvedOnly: true });
      expect(unresolved.items.map((r) => r.id)).toEqual(['rec_2']);

      const searchTool = await store.queryRecords({ toolName: 'run_shell', search: 'validation' });
      expect(searchTool.items.map((r) => r.id)).toEqual(['rec_2']);

      // Spans & nested attribute redaction
      const spans = await store.querySpans({ traceId: 'trace_a', order: 'asc' });
      expect(spans.items.map((s) => s.spanId)).toEqual(['span_root_a', 'span_tool_a']);
      expect(spans.items[1].attributes?.apiKey).toBe('[REDACTED]');

      // Incidents + tenant isolation + update redaction
      expect(await store.getIncident('fp_val_1', 'user_2')).toBeNull();
      const incList = await store.queryIncidents({ userId: 'user_1', status: 'open' });
      expect(incList.items.map((i) => i.fingerprint)).toEqual(['fp_val_1']);
      expect(incList.items[0].sampleMessage).not.toContain('123456789');

      const updatedInc = await store.updateIncident(
        'fp_val_1',
        { status: 'acknowledged', developerNotes: 'Used Bearer secret_note_12345 during triage' },
        'user_1',
      );
      expect(updatedInc?.status).toBe('acknowledged');
      expect(updatedInc?.developerNotes).not.toContain('secret_note_12345');

      // Metrics & Run summaries
      const metrics = await store.getMetrics({ userId: 'user_1' });
      expect(metrics.countsByLevel.error).toBe(1);
      expect(metrics.countsByLevel.fatal).toBe(1);
      expect(metrics.openIncidents).toBe(1);

      const runs = await store.listRuns({ userId: 'user_1' });
      expect(runs.items).toHaveLength(1);
      expect(runs.items[0].runId).toBe('run_a');
      expect(runs.items[0].status).toBe('error');

      // Retention sweep: drop records older than cutoff / over maxRecords
      await store.writeRecords([
        {
          id: 'rec_old',
          seq: 1,
          timestamp: now - 10 * 24 * 60 * 60 * 1000,
          level: 'info',
          category: 'runtime',
          event: 'old.event',
          message: 'Expired',
          traceId: 'trace_old',
          runId: 'run_old',
          userId: 'user_1',
          source: 'browser',
          component: 'test',
          operation: 'op',
        },
      ]);
      const swept = await store.sweepRetention({ maxAgeMs: 24 * 60 * 60 * 1000, maxRecords: 20 });
      expect(swept.deletedRecords).toBe(1);

      // Scoped clear preserves other tenants
      await store.clear('user_1');
      expect((await store.queryRecords({ userId: 'user_1' })).items).toHaveLength(0);
      expect((await store.queryRecords({ userId: 'user_2' })).items).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});
