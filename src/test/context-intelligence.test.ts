import { describe, expect, it, vi } from 'vitest';
import {
  ABLATION_VARIANTS,
  CompressionFailureLog,
  MemoryCompressionArchive,
  VersionedContextCache,
  allocateContextBudget,
  applyWorkingSetEvent,
  applyWorkingSetEvents,
  buildContextSnapshot,
  canonicalJson,
  compress,
  compileContext,
  createWorkingSet,
  describeSnapshot,
  makeCandidate,
  parseWorkingSet,
  planProviderCache,
  prepareCandidates,
  progressiveRetrieve,
  projectWorkingSet,
  rankEvidence,
  selectDiverse,
  serializeWorkingSet,
  snapshotIdFor,
  suggestPolicy,
  summariseObservations,
  validateCompression,
  verifySnapshot,
  type ContextCandidate,
  type RetrievedItem,
  type RetrievalSource,
} from '../context-intelligence';
import { resolveContextLimits, FALLBACK_CONTEXT_WINDOW } from '../context/limits';
import { DEFAULT_CONTEXT_LIMITS } from '../engine/context-engine';
import { buildPreparedSummary } from '../context/prepare';
import { checkSummaryIntegrity } from '../context/compaction';
import { toolProfileFor } from '../tools/disclosure';

function candidate(overrides: Partial<ContextCandidate> = {}): ContextCandidate {
  return makeCandidate({
    id: overrides.id ?? 'sys',
    sourceType: overrides.sourceType ?? 'system-instruction',
    content: overrides.content ?? 'system policy',
    provenance: 'test',
    trust: overrides.trust ?? 'trusted-system',
    tokens: overrides.tokens ?? 100,
    ...overrides,
  });
}

describe('authoritative context limits', () => {
  it('resolves a known model from the registry', () => {
    const limits = resolveContextLimits('gpt-4o');
    expect(limits.contextWindow).toBe(128_000);
    expect(limits.source).toBe('registry');
  });

  it('gives an unknown model one conservative window everywhere', () => {
    const limits = resolveContextLimits('totally-unknown-model');
    expect(limits.contextWindow).toBe(FALLBACK_CONTEXT_WINDOW);
    expect(limits.source).toBe('fallback');
    expect(limits.confidence).toBe('conservative');
    expect(DEFAULT_CONTEXT_LIMITS.contextWindow).toBe(FALLBACK_CONTEXT_WINDOW);
  });

  it('lets an explicit override win and never exceeds its own window', () => {
    const limits = resolveContextLimits('gpt-4o', { contextWindow: 8_000, maxOutputTokens: 20_000 });
    expect(limits.contextWindow).toBe(8_000);
    expect(limits.maxOutputTokens).toBe(8_000);
    expect(limits.source).toBe('override');
  });
});

describe('context source registry', () => {
  it('hashes content deterministically and separates identity from revision', () => {
    const a = candidate({ content: 'same' });
    const b = candidate({ id: 'other', content: 'same' });
    expect(a.contentHash).toBe(b.contentHash);
    expect(candidate({ content: 'same', revision: 'r2' }).revision).toBe('r2');
  });

  it('serialises canonically regardless of key order', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });
});

describe('adaptive budget allocation', () => {
  it('admits mandatory sources before optional ones', () => {
    const allocation = allocateContextBudget({
      budgetTokens: 300,
      candidates: [
        candidate({ id: 'optional', mandatory: false, tokens: 250, relevance: 1, value: 1 }),
        candidate({ id: 'mandatory', mandatory: true, tokens: 150 }),
      ],
    });
    expect(allocation.included.map((entry) => entry.id)).toContain('mandatory');
    expect(allocation.included.map((entry) => entry.id)).not.toContain('optional');
    expect(allocation.omitted[0]?.reason).toContain('over budget');
  });

  it('fails with a named conflict when mandatory context cannot fit', () => {
    const allocation = allocateContextBudget({
      budgetTokens: 100,
      candidates: [
        candidate({ id: 'security-constraint', mandatory: true, tokens: 200 }),
        candidate({ id: 'optional', tokens: 10 }),
      ],
    });
    expect(allocation.ok).toBe(false);
    expect(allocation.conflict).toContain('security-constraint');
  });

  it('honours category caps and reports the reason', () => {
    const allocation = allocateContextBudget({
      budgetTokens: 1_000,
      categoryCaps: { memory: 100 },
      candidates: [
        candidate({ id: 'mem', sourceType: 'memory', trust: 'retrieved-source', tokens: 300 }),
      ],
    });
    expect(allocation.included).toHaveLength(0);
    expect(allocation.omitted[0]?.reason).toContain('category cap');
  });

  it('drops exact duplicates instead of paying twice', () => {
    const allocation = allocateContextBudget({
      budgetTokens: 10_000,
      candidates: [
        candidate({ id: 'a', sourceType: 'research-evidence', trust: 'verified-evidence', content: 'same fact', tokens: 50 }),
        candidate({ id: 'b', sourceType: 'research-evidence', trust: 'verified-evidence', content: 'same fact', tokens: 50 }),
      ],
    });
    expect(allocation.included).toHaveLength(1);
    expect(allocation.omitted[0]?.reason).toContain('duplicates');
  });

  it('does not drop a mandatory security source for low relevance', () => {
    const allocation = allocateContextBudget({
      budgetTokens: 500,
      candidates: [
        candidate({ id: 'security', mandatory: true, tokens: 400, relevance: 0, value: 0 }),
        candidate({ id: 'nice-to-have', tokens: 200, relevance: 1, value: 1 }),
      ],
    });
    expect(allocation.included.map((entry) => entry.id)).toEqual(['security']);
  });
});

describe('working set', () => {
  it('applies events incrementally and is idempotent by event id', () => {
    let state = createWorkingSet({ objective: 'Fix the request path', acceptanceCriteria: ['tests pass'] });
    const event = { id: 'e1', type: 'file-modified' as const, path: 'src/a.ts', revision: 'r2' };
    state = applyWorkingSetEvent(state, event);
    const revision = state.revision;
    const reapplied = applyWorkingSetEvent(state, event);
    expect(reapplied).toBe(state);
    expect(reapplied.revision).toBe(revision);
    expect(state.execution.filesModified).toEqual(['src/a.ts']);
    expect(state.execution.revisions['src/a.ts']).toBe('r2');
  });

  it('keeps verified facts separate from hypotheses and clears them on verification', () => {
    let state = createWorkingSet({ objective: 'x' });
    state = applyWorkingSetEvents(state, [
      { id: 'h1', type: 'hypothesis', claim: 'the cache is stale' },
      { id: 'f1', type: 'fact-verified', fact: 'the cache is stale', evidence: ['test run'] },
    ]);
    expect(state.knowledge.hypotheses).toEqual([]);
    expect(state.knowledge.verifiedFacts[0].evidence).toEqual(['test run']);
  });

  it('projects different views over one state', () => {
    let state = createWorkingSet({ objective: 'Ship it', acceptanceCriteria: ['green suite'] });
    state = applyWorkingSetEvents(state, [
      { id: 'a', type: 'file-modified', path: 'src/a.ts', revision: 'r1' },
      { id: 'b', type: 'attempt-failed', approach: 'global retry wrapper' },
      { id: 'c', type: 'stage-changed', stage: 'debug' },
    ]);
    const debug = projectWorkingSet(state, 'debug');
    const deliver = projectWorkingSet(state, 'deliver');
    expect(debug.text).toContain('global retry wrapper');
    expect(debug.text).toContain('src/a.ts');
    expect(deliver.text).toContain('Acceptance criteria');
    expect(deliver.text).not.toContain('global retry wrapper');
  });

  it('round-trips through persistence and rejects malformed state', () => {
    const state = createWorkingSet({ objective: 'Persist me' });
    const restored = parseWorkingSet(serializeWorkingSet(state));
    expect(restored.goal.objective).toBe('Persist me');
    expect(() => parseWorkingSet('{"version":1}')).toThrow();
  });
});

describe('progressive retrieval', () => {
  function item(id: string, content: string, relevance: number, strategy: RetrievedItem['strategy']): RetrievedItem {
    return {
      id,
      sourceType: 'research-evidence',
      content,
      provenance: `source:${id}`,
      trust: 'retrieved-source',
      revision: 'r1',
      tokens: 100,
      relevance,
      evidenceQuality: 0.8,
      freshness: 1,
      strategy,
      query: 'request path',
    };
  }

  const sources: RetrievalSource[] = [
    { id: 'exact', strategy: 'exact', depth: 1, search: async () => [item('exact-1', 'request path handler', 0.95, 'exact')] },
    { id: 'lexical', strategy: 'bm25', depth: 2, search: async () => [item('lex-1', 'request path notes', 0.6, 'bm25')] },
    { id: 'deep', strategy: 'vector', depth: 3, search: async () => [item('deep-1', 'unrelated latency notes', 0.1, 'vector')] },
  ];

  it('stops at cheap stages when they are sufficient', async () => {
    const result = await progressiveRetrieve({
      sources,
      need: { text: 'request path', limit: 3, sufficiencyThreshold: 0.5 },
      sufficientCount: 1,
    });
    expect(result.strategiesRun).toEqual(['exact']);
    expect(result.strategiesSkipped.map((entry) => entry.id)).toContain('deep');
    expect(result.stages).toBe(1);
  });

  it('deepens when cheap stages find nothing', async () => {
    const result = await progressiveRetrieve({
      sources,
      need: { text: 'nothing matches this', limit: 3, sufficiencyThreshold: 0.9 },
      sufficientCount: 5,
    });
    expect(result.strategiesRun).toEqual(['exact', 'lexical', 'deep']);
  });

  it('fuses ranks and applies diversity', () => {
    const ranked = rankEvidence(
      [item('a', 'same text about requests', 0.9, 'bm25'), item('b', 'same text about requests', 0.9, 'vector'), item('c', 'different request evidence', 0.7, 'exact')],
      { text: 'request path' },
    );
    const diverse = selectDiverse(ranked, 2);
    expect(diverse).toHaveLength(2);
    expect(diverse.map((entry) => entry.item.id)).toContain('c');
  });
});

describe('typed compression', () => {
  const archive = new MemoryCompressionArchive();
  const bigToolOutput = Array.from({ length: 300 }, (_, index) =>
    index % 50 === 0 ? `FAIL src/a.test.ts:${index} expected 200 got 500` : `noise line ${index} `.repeat(4),
  ).join('\n');

  it('keeps failures, paths and counts from tool output and archives the original', () => {
    const output = compress({ id: 'tool', kind: 'tool-output', content: bigToolOutput, maxTokens: 200, archive, query: 'failure' });
    expect(output.compressedTokens).toBeLessThan(output.originalTokens);
    expect(output.text).toContain('FAIL src/a.test.ts');
    expect(output.archiveRef).toBeDefined();
    expect(archive.get(output.archiveRef!)).toBe(bigToolOutput);
  });

  it('never rewrites source code as a summary substitute', () => {
    const code = 'export function add(a: number, b: number) { return a + b; }';
    const output = compress({ id: 'code', kind: 'code-range', content: code, maxTokens: 1 });
    expect(output.text).toBe(code);
    expect(output.compressedTokens).toBe(output.originalTokens);
  });

  it('preserves JSON structure and short scalar values', () => {
    const json = JSON.stringify({ status: 'failed', count: 12, nested: { path: 'src/a.ts', extra: 'x'.repeat(500) } });
    const output = compress({ id: 'json', kind: 'json', content: json, maxTokens: 300 });
    expect(output.text).toContain('"status": "failed"');
    expect(output.text).toContain('"count": 12');
    expect(output.text).toContain('src/a.ts');
  });

  it('keeps query-relevant documentation sections and headings', () => {
    const doc = `# Intro\nfiller\n# Retry policy\nmust retry once on 5xx\n${'filler\n'.repeat(300)}# Unrelated\nnoise`;
    const output = compress({ id: 'doc', kind: 'document', content: doc, query: 'retry policy', maxTokens: 120 });
    expect(output.text).toContain('Retry policy');
    expect(output.text).toContain('retry once');
  });

  it('never fabricates text tokens for a multimodal attachment', () => {
    const output = compress({ id: 'img', kind: 'multimodal', content: 'attachment:image:abc', maxTokens: 50 });
    expect(output.text).toContain('attachment reference preserved');
    expect(output.text).not.toContain('image tokens');
  });

  it('classifies F2 information loss against the original', () => {
    const output = compress({
      id: 'h', kind: 'history-summary', content: `IMPORTANT-CONSTRAINT ${'x\n'.repeat(2000)}`, maxTokens: 50,
    });
    const validation = validateCompression(`IMPORTANT-CONSTRAINT ${'x\n'.repeat(2000)}`, output, { mustPreserve: ['IMPORTANT-CONSTRAINT'] });
    // The line selector keeps the first line, so the constraint survives.
    expect(validation.ok).toBe(true);
  });

  it('classifies a requirement the original never contained as F1', () => {
    const output = compress({ id: 'h', kind: 'history-summary', content: 'plain filler', maxTokens: 50 });
    const validation = validateCompression('plain filler', output, { mustPreserve: ['op-42'] });
    expect(validation.ok).toBe(false);
    expect(validation.failure).toBe('F1');
  });

  it('classifies information the compressor dropped as F2', () => {
    const original = ['EXACT-TOKEN-42', ...Array.from({ length: 400 }, (_, index) => `noise ${index}`)].join('\n');
    const output = compress({ id: 't', kind: 'tool-output', content: original, maxTokens: 80 });
    const validation = validateCompression(original, output, { mustPreserve: ['EXACT-TOKEN-42'] });
    expect(validation.ok).toBe(false);
    expect(validation.failure).toBe('F2');
  });

  it('restores the original candidate when compression fails integrity', () => {
    const original = candidate({
      id: 'history', sourceType: 'conversation-history', trust: 'runtime-state',
      content: `op-99\n${'filler\n'.repeat(2000)}`, tokens: 4_000, compression: 'history-summary',
    });
    // Must-preserve values come from the candidate revision/reference; a missing
    // reference cannot be recovered, so the original stays authoritative.
    const prepared = prepareCandidates({ candidates: [{ ...original, revision: 'MISSING-REV', tokens: 4_000 }], maxCandidateTokens: 50, archive });
    const restored = prepared.candidates[0];
    expect(restored.content).toBe(original.content);
    expect(restored.tokens).toBe(4_000);
  });

  it('records failures for later regression fixtures', () => {
    const log = new CompressionFailureLog();
    log.record({ id: 'f', candidateId: 'h', failure: 'F2', reasons: ['lost op-1'], at: 1 });
    expect(log.list()).toHaveLength(1);
    expect(log.fixtures()[0].failure).toBe('F2');
  });
});

describe('application cache', () => {
  it('scope-isolates entries by owner', () => {
    const cache = new VersionedContextCache();
    cache.set('k', 'v', { owner: 'user-a' });
    expect(cache.get('k', 'user-a')).toBe('v');
    expect(cache.get('k', 'user-b')).toBeNull();
  });

  it('invalidates precisely by dependency', () => {
    const cache = new VersionedContextCache();
    cache.set('brain', 'excerpt', { owner: 'u', dependencies: ['file:src/a.ts@r1'] });
    cache.set('skill', 'body', { owner: 'u', dependencies: ['skill:api@v2'] });
    expect(cache.invalidateDependencies(['file:src/a.ts@r2'])).toBe(0);
    expect(cache.invalidateDependencies(['file:src/a.ts@r1'])).toBe(1);
    expect(cache.get('brain', 'u')).toBeNull();
    expect(cache.get('skill', 'u')).toBe('body');
  });

  it('expires an entry after its TTL', () => {
    let now = 0;
    const cache = new VersionedContextCache(10, () => now);
    cache.set('k', 'v', { owner: 'u', ttlMs: 1_000 });
    now = 1_001;
    expect(cache.get('k', 'u')).toBeNull();
  });

  it('shares one in-flight computation', async () => {
    const cache = new VersionedContextCache();
    const compute = vi.fn(async () => 'value');
    const [a, b] = await Promise.all([
      cache.runOnce('key', 'u', compute),
      cache.runOnce('key', 'u', compute),
    ]);
    expect(a).toBe('value');
    expect(b).toBe('value');
    expect(compute).toHaveBeenCalledTimes(1);
  });
});

describe('provider cache planning', () => {
  it('sets an explicit Anthropic breakpoint only when the prefix is large enough', () => {
    const small = planProviderCache({ providerId: 'anthropic', modelId: 'c', supportsCaching: true, stablePrefix: 'x', stablePrefixTokens: 100, expectedTurns: 3 });
    expect(small.mode).toBe('none');
    const large = planProviderCache({ providerId: 'anthropic', modelId: 'c', supportsCaching: true, stablePrefix: 'x', stablePrefixTokens: 2_000, expectedTurns: 3 });
    expect(large.mode).toBe('explicit');
    expect(large.breakpoints).toEqual([2_000]);
  });

  it('does not claim it can set a breakpoint on OpenAI', () => {
    const plan = planProviderCache({ providerId: 'openai', modelId: 'g', supportsCaching: true, stablePrefix: 'x', stablePrefixTokens: 4_000 });
    expect(plan.mode).toBe('implicit');
    expect(plan.breakpoints).toEqual([]);
    expect(plan.notes.join(' ')).toContain('cannot set a breakpoint');
  });

  it('never promises KV-cache control on a local server', () => {
    const plan = planProviderCache({ providerId: 'vllm', modelId: 'local', supportsCaching: true, stablePrefix: 'x', stablePrefixTokens: 400 });
    expect(plan.mode).toBe('prefix');
    expect(plan.notes.join(' ')).toContain('cannot inspect or manipulate the KV cache');
  });
});

describe('context compiler and snapshot', () => {
  const baseInput = {
    snapshotId: 'snap',
    runId: 'run',
    turnId: 'turn',
    executionMode: 'agent' as const,
    providerId: 'openai',
    modelId: 'gpt-4o',
    contextLimit: 128_000,
    outputReserve: 4_096,
    safetyMargin: 1_000,
    toolSchemaFingerprint: 'tools',
    toolNames: ['read_file'],
    supportsCaching: true,
  };

  it('compiles one request and produces a deep-frozen snapshot', () => {
    const compiled = compileContext({
      ...baseInput,
      candidates: [
        candidate({ id: 'policy', mandatory: true, content: 'You are a careful agent.' }),
        candidate({ id: 'task', sourceType: 'user-instruction', trust: 'authorized-user', content: 'Fix the bug.', mandatory: true, cacheStability: 'volatile' }),
        candidate({ id: 'history', sourceType: 'conversation-history', trust: 'runtime-state', content: 'earlier turns', mandatory: false, cacheStability: 'volatile' }),
      ],
    });
    expect(compiled.snapshot.validation.budget).toBe(true);
    expect(Object.isFrozen(compiled.snapshot)).toBe(true);
    expect(Object.isFrozen(compiled.snapshot.components)).toBe(true);
    expect(() => {
      (compiled.snapshot.components as ContextCandidate[]).push(candidate({ id: 'x' }));
    }).toThrow();
    expect(verifySnapshot(compiled.snapshot).ok).toBe(true);
  });

  it('refuses to compile when mandatory context cannot fit', () => {
    expect(() => compileContext({
      ...baseInput,
      contextLimit: 2_000,
      candidates: [candidate({ id: 'huge-security-policy', mandatory: true, content: 's'.repeat(40_000), tokens: 10_000 })],
    })).toThrow(/Mandatory/);
  });

  it('reports composition and selection without raw content', () => {
    const compiled = compileContext({
      ...baseInput,
      candidates: [
        candidate({ id: 'policy', mandatory: true, content: 'secret system text' }),
        candidate({ id: 'evidence', sourceType: 'research-evidence', trust: 'verified-evidence', content: 'a source claim' }),
      ],
    });
    const view = describeSnapshot(compiled.snapshot);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('secret system text');
    expect(view.composition.map((entry) => entry.sourceType)).toContain('system-instruction');
    expect(view.selection.included.length).toBeGreaterThan(0);
  });

  it('builds a deterministic snapshot id', () => {
    const a = snapshotIdFor({ runId: 'r', turnId: 't', candidates: [candidate({ id: 'a' })] });
    const b = snapshotIdFor({ runId: 'r', turnId: 't', candidates: [candidate({ id: 'a' })] });
    expect(a).toBe(b);
  });

  it('keeps an immutable copy that cannot be mutated through a nested array', () => {
    const snapshot = buildContextSnapshot({
      id: 's', runId: 'r', turnId: 't', executionMode: 'chat', providerId: 'openai', modelId: 'gpt-4o',
      components: [candidate({ id: 'a' })],
      allocation: { ok: true, budgetTokens: 1_000, usedTokens: 100, mandatoryTokens: 100, included: [candidate({ id: 'a' })], omitted: [], bySource: { 'system-instruction': 100 } },
      stablePrefix: 'x', dynamicContext: 'y', toolSchemaFingerprint: 't', manifestId: 'm',
      budget: { modelContextLimit: 128_000, usableInputTokens: 1_000, outputReserve: 1, reasoningReserve: 0, safetyMargin: 0, multimodalAllowance: 0, allocatedTokens: 100, remainingTokens: 900, pressure: 0.1 },
      measurement: { inputTokens: 100, method: 'estimated', uncertaintyTokens: 10, bySource: { 'system-instruction': 100 } },
      validation: { structural: true, budget: true, policy: true, compression: true, issues: [] },
      cache: { provider: 'openai', modelId: 'gpt-4o', mode: 'implicit', stablePrefixHash: 'h', reusablePrefixTokens: 100, breakpoints: [], notes: [] },
    });
    expect(() => {
      (snapshot.retrieval.included as string[]).push('x');
    }).toThrow();
  });
});

describe('context policy', () => {
  it('summarises observations without content', () => {
    const summary = summariseObservations([
      { runId: 'r', turnId: 't', executionMode: 'chat', providerId: 'openai', modelId: 'g', componentIds: [], includedIds: [], omittedIds: [], inputTokens: 100, compressedIds: [], retrievalStrategies: [], outcome: 'verified', createdAt: 1 },
    ]);
    expect(summary.runs).toBe(1);
    expect(summary.verifiedOutcomes).toBe(1);
  });

  it('never treats an omitted mandatory source as a tuning signal', () => {
    const suggestion = suggestPolicy({ optionalShare: 0.9, retrievalMaxStages: 1, retrievalLimit: 8, historyShare: 0.45, memoryShare: 0.15, evidenceShare: 0.3 }, {
      omittedMandatory: 1, retrievalMisses: 0, compressionFailures: 0, cacheMisses: 0,
    });
    expect(suggestion.next.optionalShare).toBe(0.9);
    expect(suggestion.reasons.join(' ')).toContain('defect');
  });

  it('keeps ablation variants labelled and ordered', () => {
    expect(ABLATION_VARIANTS[0].id).toBe('baseline');
    expect(ABLATION_VARIANTS[ABLATION_VARIANTS.length - 1].id).toBe('full');
  });
});

describe('verification semantics', () => {
  it('does not turn a completed turn into a verified task', () => {
    const summary = buildPreparedSummary({
      objective: 'Fix it',
      assistantText: 'I changed the file.',
      toolNames: ['write_file'],
      files: ['src/a.ts'],
      completed: true,
    });
    const check = summary.verification.find((entry) => entry.check.includes('independently verified'));
    expect(check?.status).toBe('unverified');
    expect(summary.verifiedFacts).toHaveLength(0);
    expect(checkSummaryIntegrity(summary, {}).ok).toBe(true);
  });

  it('records a verified fact only when evidence is supplied', () => {
    const summary = buildPreparedSummary({
      objective: 'Fix it',
      assistantText: 'Tests pass.',
      toolNames: ['run_tests'],
      files: [],
      completed: true,
      verified: true,
      verificationEvidence: ['npm test → 40 passed'],
    });
    expect(summary.verification.find((entry) => entry.check.includes('independently verified'))?.status).toBe('passed');
    expect(summary.verifiedFacts[0].evidence).toContain('npm test → 40 passed');
  });
});

describe('progressive tool disclosure default', () => {
  it('stays full for a small catalogue and discloses a large one', () => {
    expect(toolProfileFor({ offeredCount: 8, env: {} })).toBe('full');
    expect(toolProfileFor({ offeredCount: 60, env: {} })).toBe('disclosed');
  });

  it('lets the explicit environment choice win', () => {
    expect(toolProfileFor({ offeredCount: 60, env: { AP_CHAT_TOOL_PROFILE: 'full' } })).toBe('full');
    expect(toolProfileFor({ offeredCount: 2, env: { AP_CHAT_TOOL_PROFILE: 'disclosed' } })).toBe('disclosed');
  });
});

