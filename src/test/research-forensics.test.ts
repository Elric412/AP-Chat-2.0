/**
 * Research execution forensics regressions.
 *
 * Drives the real ResearchEngine against deterministic ports to verify:
 * provider failures are classified with actionable context and recovery,
 * empty successes stay distinct from provider failures, page/extraction
 * failures keep their last successful state, checkpoints remain resilient,
 * and the lifecycle emits ended parent/child spans.
 */
import { describe, expect, it } from 'vitest';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import type {
  ResearchDocument,
  ResearchPortResult,
  ResearchRunStore,
  ResearchSearchHit,
  ResearchToolPort,
} from '../research/types';
import type { DiagnosticCollector } from '../diagnostics/collector';
import type { DiagnosticRecord, SpanRecord } from '../diagnostics/types';
import { createTraceContext } from '../diagnostics/ids';
import { createTracer } from '../diagnostics/trace';

const OBJECTIVE = 'Assess quantum error correction reliability in production systems.';

const HIT: ResearchSearchHit = {
  title: 'Quantum error correction production reliability',
  url: 'https://example.org/qec-reliability',
  snippet: 'Quantum error correction reliability in production systems is measured by logical error rate.',
  source: 'example.org',
  trust: 'reputable',
};

function page(text: string, url = HIT.url, title = HIT.title): ResearchDocument {
  return {
    url,
    finalUrl: url,
    title,
    domain: 'example.org',
    publishedAt: '2026-09-01T00:00:00Z',
    fetchedAt: 1,
    trust: 'reputable',
    text,
    passages: [{ chunkId: 'c_0', text, charRange: [0, text.length] }],
    accessible: true,
  };
}

function captureCollector() {
  const records: DiagnosticRecord[] = [];
  const spans: SpanRecord[] = [];
  const collector = {
    record: (input: DiagnosticRecord) => { records.push(input); },
    recordSpan: (input: SpanRecord) => { spans.push(input); },
    flush: async () => undefined,
  } as unknown as DiagnosticCollector;
  return { collector, records, spans };
}

function engineWith(
  tools: ResearchToolPort,
  options: { store?: ResearchRunStore; collector?: DiagnosticCollector } = {},
) {
  const { collector, records, spans } = options.collector
    ? { collector: options.collector, records: [] as DiagnosticRecord[], spans: [] as SpanRecord[] }
    : captureCollector();
  const trace = createTraceContext({ runId: 'research_forensic', source: 'server' });
  const tracer = createTracer(collector, trace, {
    component: 'research-engine',
    operation: 'research',
    executionRoute: 'server:research',
  });
  const engine = new ResearchEngine({
    store: options.store ?? new MemoryResearchRunStore(),
    tools,
    tracer,
  });
  return { engine, records, spans, trace };
}

function findRecord(records: DiagnosticRecord[], event: string): DiagnosticRecord | undefined {
  return records.find((record) => record.event === event);
}

describe('Research search failure forensics', () => {
  it('classifies search provider authentication failure, exposes actionable context and stops retrying', async () => {
    let searches = 0;
    const tools: ResearchToolPort = {
      async search() {
        searches += 1;
        return {
          ok: false,
          code: 'provider_error',
          message: 'Unauthorized: invalid API key for ExampleSearch',
          warnings: [],
          failure: {
            provider: 'ExampleSearch',
            operation: 'search',
            httpStatus: 401,
            providerCode: 'invalid_api_key',
            retryable: false,
            attempts: 1,
            fallbackAttempted: false,
          },
        };
      },
      async open() {
        throw new Error('open must not be called after search auth failure');
      },
    };
    const { engine, records, spans } = engineWith(tools);

    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(searches).toBeGreaterThan(0);
    expect(outcome.error).toMatch(/search/i);
    expect(outcome.run?.usage.opens).toBe(0);

    // The run retains the real provider failure, not a generic coverage error.
    const failure = outcome.errorDetails ?? outcome.run?.lastFailure;
    expect(failure).toBeDefined();
    expect(failure?.providerCode).toBe('invalid_api_key');
    expect(failure?.httpStatus).toBe(401);
    expect(failure?.category).toBe('permission');
    expect(failure?.recovery?.action).toBe('configure_credentials');
    expect(failure?.retryable).toBe(false);
    expect(failure?.details?.provider).toBe('ExampleSearch');
    expect(failure?.details?.operation).toBe('search');
    expect(failure?.details?.attempts).toBe(1);
    expect(failure?.details?.fallbackAttempted).toBe(false);
    expect(typeof failure?.details?.remainingSearchBudget).toBe('number');

    const failedRecord = findRecord(records, 'research.investigation.failed');
    expect(failedRecord).toBeDefined();
    expect(failedRecord?.error?.httpStatus).toBe(401);
    expect(failedRecord?.error?.details?.provider).toBe('ExampleSearch');
    expect(failedRecord?.error?.recovery?.action).toBe('configure_credentials');
    expect(failedRecord?.metadata?.lastSuccessfulState).toMatchObject({
      openedDocs: 0,
      queryCount: expect.any(Number),
      successfulSearchCount: 0,
    });

    // Search lifecycle spans exist and were closed.
    const ended = spans.filter((span) => span.status !== 'running');
    const names = ended.map((span) => span.name);
    expect(names).toContain('research.run');
    expect(names).toContain('research.investigation.execute');
    expect(names).toContain('research.search.dispatch');
    expect(names).toContain('research.search.provider');
    expect(ended.every((span) => span.endTime !== null && span.durationMs !== null)).toBe(true);
    const providerSpan = ended.find((span) => span.name === 'research.search.provider');
    expect(providerSpan?.status).toBe('error');
    expect(providerSpan?.attributes?.code).toBe('provider_error');
    expect(ended.some((span) => span.name === 'research.search.dispatch' && span.status === 'error')).toBe(true);
  });

  it('respects Retry-After on 429 and reports retryable provider rate-limit context', async () => {
    const tools: ResearchToolPort = {
      async search() {
        return {
          ok: false,
          code: 'rate_limited',
          message: 'Too many requests',
          warnings: [],
          failure: {
            provider: 'ExampleSearch',
            operation: 'search',
            httpStatus: 429,
            providerCode: 'rate_limit_exceeded',
            retryable: true,
            retryAfterMs: 4_000,
            attempts: 2,
            fallbackAttempted: true,
            budgetRemaining: 4,
          },
        };
      },
      async open() {
        throw new Error('open must not be called');
      },
    };
    const { engine, records, spans } = engineWith(tools);
    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;

    const failure = outcome.errorDetails ?? outcome.run?.lastFailure;
    expect(failure?.httpStatus).toBe(429);
    expect(failure?.retryAfterMs).toBe(4_000);
    expect(failure?.recovery?.action).toBe('respect_retry_after');
    expect(failure?.retryable).toBe(true);
    expect(failure?.recovery?.retryAfterMs).toBe(4_000);
    expect(failure?.details?.fallbackAttempted).toBe(true);
    expect(failure?.details?.attempts).toBe(2);

    const failedRecord = findRecord(records, 'research.investigation.failed');
    expect(failedRecord?.error?.details?.retryAfterMs).toBe(4_000);
    expect(failedRecord?.error?.details?.fallbackAttempted).toBe(true);
    expect(failedRecord?.error?.details?.remainingSearchBudget).toBeGreaterThanOrEqual(0);
    const providerSpan = spans.find((span) => span.name === 'research.search.provider' && span.status !== 'running');
    expect(providerSpan?.status).toBe('error');
    expect(providerSpan?.attributes?.code).toBe('rate_limited');
  });

  it('preserves stack and cause when the tool port throws a timeout error', async () => {
    const timeoutCause = Object.assign(new Error('upstream request timeout after 15s'), { code: 'ETIMEDOUT' });
    const thrown = new Error('search transport aborted');
    Object.defineProperty(thrown, 'cause', { value: timeoutCause, enumerable: false, configurable: true, writable: true });
    const tools: ResearchToolPort = {
      async search() {
        throw thrown;
      },
      async open() {
        throw new Error('open must not be called');
      },
    };
    const { engine } = engineWith(tools);
    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    const failure = outcome.errorDetails ?? outcome.run?.lastFailure;
    expect(failure?.stack).toContain('search transport aborted');
    expect(failure?.cause).toContain('upstream request timeout after 15s');
    expect(failure?.category).toBe('search');
    expect(failure?.retryable).toBe(true);
    expect(failure?.recovery?.action).toBe('bounded_retry');
  });

  it('distinguishes a successful empty search from a provider failure', async () => {
    let opens = 0;
    const tools: ResearchToolPort = {
      async search() {
        return { ok: true, value: { query: OBJECTIVE, hits: [], warnings: [] }, warnings: [] };
      },
      async open() {
        opens += 1;
        throw new Error('open must not be called with no hits');
      },
    };
    const { engine, records, spans } = engineWith(tools);
    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(opens).toBe(0);

    const emptyRecord = findRecord(records, 'research.search.empty');
    expect(emptyRecord).toBeDefined();
    expect(emptyRecord?.level).toBe('info');
    expect(emptyRecord?.metadata?.operation).toBe('search');
    expect(records.some((record) => record.event === 'research.search.provider.failed')).toBe(false);
    expect(outcome.run?.usage.searchResponses).toBeGreaterThan(0);
    expect(outcome.run?.usage.searchFailures ?? 0).toBe(0);

    const providerSpan = spans.find((span) => span.name === 'research.search.provider' && span.status !== 'running');
    expect(providerSpan?.status).toBe('ok');
    expect(providerSpan?.attributes?.hits).toBe(0);

    const failure = outcome.errorDetails ?? outcome.run?.lastFailure;
    expect(failure?.details?.provider).toBeUndefined();
    expect(failure?.message).toMatch(/no usable results|no usable sources|gather evidence|question coverage|research failed/i);
  });
});

describe('Research page, extraction and checkpoint failures', () => {
  it('reports page-open provider failures with source identity and actionable details', async () => {
    const tools: ResearchToolPort = {
      async search() {
        return { ok: true, value: { query: OBJECTIVE, hits: [HIT], warnings: [] }, warnings: [] };
      },
      async open() {
        return {
          ok: false,
          code: 'forbidden',
          message: 'HTTP 403 Forbidden opening example.org',
          warnings: [],
          failure: {
            provider: 'ExampleSearch',
            operation: 'open',
            httpStatus: 403,
            providerCode: 'forbidden',
            retryable: false,
            attempts: 1,
          },
        };
      },
    };
    const { engine, records, spans } = engineWith(tools);
    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    // Pages were attempted but unreachable: the engine returns an honest
    // incomplete dossier, while the structured failure remains inspectable.
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const failure = outcome.run?.lastFailure;
    expect(failure?.details?.operation).toBe('open');
    expect(failure?.details?.sourceDomain).toBe('example.org');
    expect(failure?.httpStatus).toBe(403);
    expect(failure?.recovery?.action).toBe('configure_credentials');
    expect(failure?.stack ?? '').toBeTypeOf('string');

    const failedRecord = findRecord(records, 'research.investigation.failed');
    expect(failedRecord?.error?.details?.sourceDomain).toBe('example.org');
    expect(failedRecord?.metadata?.lastSuccessfulState).toMatchObject({ openedDocs: 0 });
    const openSpan = spans.find((span) => span.name === 'research.page.open' && span.status !== 'running');
    expect(openSpan?.status).toBe('error');
    expect(openSpan?.attributes?.code).toBe('forbidden');
    expect(openSpan?.attributes?.sourceDomain).toBe('example.org');
    expect(spans.some((span) => span.name === 'research.document.extract')).toBe(false);
  });

  it('records extraction failure when an opened page has no relevant evidence', async () => {
    const unrelated = page(
      'A completely unrelated gardening article about tomato yields and soil acidity.',
      HIT.url,
      'Gardening yields and soil acidity',
    );
    const tools: ResearchToolPort = {
      async search() {
        return { ok: true, value: { query: OBJECTIVE, hits: [HIT], warnings: [] }, warnings: [] };
      },
      async open() {
        return { ok: true, value: unrelated, warnings: [] };
      },
    };
    const { engine, records, spans } = engineWith(tools);
    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.run.usage.opens).toBeGreaterThan(0);
    expect(outcome.run.completion?.complete).toBe(false);
    const extractSpan = spans.find((span) => span.name === 'research.document.extract' && span.status !== 'running');
    expect(extractSpan).toBeDefined();
    expect(extractSpan?.status).toBe('error');
    expect(extractSpan?.attributes?.unrelated).toBe(true);
    const ingestSpan = spans.find((span) => span.name === 'research.evidence.ingest' && span.status !== 'running');
    expect(ingestSpan?.status).toBe('error');
    const failedRecord = findRecord(records, 'research.investigation.failed');
    expect(failedRecord).toBeDefined();
    expect(failedRecord?.error?.details?.openedDocs).toBeGreaterThan(0);
    expect(failedRecord?.error?.details?.extractionFailures).toBeGreaterThan(0);
    expect(failedRecord?.metadata?.lastSuccessfulState).toMatchObject({
      openedDocs: expect.any(Number),
      newClaims: 0,
    });
  });

  it('keeps executing and reports a diagnostic when checkpoint persistence fails, without replacing the root error', async () => {
    class FlakyStore extends MemoryResearchRunStore {
      saves = 0;
      override async save(state: Parameters<MemoryResearchRunStore['save']>[0]): Promise<void> {
        this.saves += 1;
        if (this.saves === 1) throw new Error('checkpoint disk unavailable');
        await super.save(state);
      }
    }
    const store = new FlakyStore();
    const tools: ResearchToolPort = {
      async search() {
        return {
          ok: false,
          code: 'provider_error',
          message: 'Unauthorized: missing search key',
          warnings: [],
          failure: {
            provider: 'ExampleSearch',
            operation: 'search',
            httpStatus: 401,
            providerCode: 'missing_credentials',
            retryable: false,
          },
        };
      },
      async open() {
        throw new Error('open must not be called');
      },
    };
    const { engine, records } = engineWith(tools, { store });
    const outcome = await engine.start({ objective: OBJECTIVE, profile: 'normal' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(store.saves).toBeGreaterThan(1);
    expect(outcome.run?.warnings.some((warning) => warning.includes('Checkpoint failed: checkpoint disk unavailable'))).toBe(true);
    // The original research failure remains the reported error.
    expect(outcome.error).toMatch(/search/i);

    const checkpointRecord = findRecord(records, 'research.checkpoint_failed');
    expect(checkpointRecord).toBeDefined();
    expect(checkpointRecord?.error?.category).toBe('checkpoint');
    expect(checkpointRecord?.error?.recovery?.safeToResume).toBe(false);
    expect(checkpointRecord?.error?.details?.checkpoint).toBeGreaterThanOrEqual(1);
    expect(checkpointRecord?.metadata?.safeState).toBeDefined();
  });
});
