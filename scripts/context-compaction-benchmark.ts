/**
 * Context compaction benchmark.
 *
 * Measures tokens removed, summaries retained, archive retrieval, integrity
 * checks and candidate validation on deterministic conversation fixtures.
 * This is not a model-quality evaluation; continuity is measured against
 * facts supplied to the summary and host-side integrity checks.
 */
import { performance } from 'node:perf_hooks';
import { compactHistory } from '../src/engine/compaction';
import { MemoryContextArchiveStore, restoreArchivedContext } from '../src/context/archive';
import { checkSummaryIntegrity, renderCompactionNote, type CompactionCandidate } from '../src/context/compaction';
import { PreparedCompactionScheduler, type PreparedCompactionStore } from '../src/context/scheduler';
import { accountContext } from '../src/context/accounting';
import { buildPreparedSummary } from '../src/context/prepare';
import type { MessageNode } from '../src/types/messages';

function node(index: number, total: number): MessageNode {
  const role = index % 2 === 0 ? 'user' : 'assistant';
  const isToolTurn = index % 7 === 3;
  const text = isToolTurn
    ? `Ran the verification command for step ${index}.`
    : `Requirement ${index}: preserve architectural decision D${index % 5}, file src/module-${index % 9}.ts and verification state. `.repeat(6);
  return {
    id: `m${index}`,
    conversationId: 'bench-conversation',
    parentId: index > 0 ? `m${index - 1}` : null,
    branchId: 'main',
    childIds: index < total - 1 ? [`m${index + 1}`] : [],
    activeChildIndex: 0,
    role,
    content: [{ type: 'text', text }],
    model: null,
    provider: null,
    parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: index,
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: isToolTurn
      ? [{
          toolCallId: `call_${index}`,
          output: `test run ${index}: ${index % 20 === 3 ? 'FAIL' : 'pass'} in src/module-${index % 9}.ts\n${'log line '.repeat(180)}`,
          isError: index % 20 === 3,
        }]
      : [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: index,
    _deleted: false,
  };
}

class BenchStore implements PreparedCompactionStore {
  private readonly records = new Map<string, CompactionCandidate[]>();
  async save(candidate: CompactionCandidate) {
    this.records.set(candidate.state.sessionId, [...(this.records.get(candidate.state.sessionId) ?? []), candidate]);
  }
  async load(sessionId: string) {
    return this.records.get(sessionId) ?? [];
  }
  async remove(candidateId: string) {
    for (const [key, list] of this.records) this.records.set(key, list.filter((entry) => entry.id !== candidateId));
  }
}

async function runScenario(turns: number) {
  const sessionId = `bench-${turns}`;
  const history = Array.from({ length: turns }, (_, index) => node(index, turns));
  const beforeIds = history.map((entry) => entry.id);
  const archive = new MemoryContextArchiveStore();
  const model = { contextWindow: 16_000, maxOutputTokens: 1_000 };
  const state = {
    sessionId,
    branchId: 'main',
    leafId: history.at(-1)!.id,
    epoch: 0,
    promptFingerprint: 'bench-prompt',
    toolsetFingerprint: 'bench-tools',
    workspaceRevision: 'rev-a',
    modelKey: 'bench/model',
  };
  const coverage = {
    goal: 'Keep the codebase build green',
    changedFiles: ['src/module-0.ts', 'src/module-1.ts'],
    failedCalls: [`test run 3: FAIL in src/module-3.ts`],
    pendingOperationIds: ['op-pending-1'],
    verified: false,
    verificationEvidence: [],
  };
  const started = performance.now();
  const result = await compactHistory(history, {
    model,
    maxSummaryTokens: 1_200,
    persistMemory: false,
    sessionId,
    ...state,
    trigger: 'manual',
    force: true,
    keepRecentMessages: 4,
    focusInstructions: ['Preserve failed test results', 'Preserve changed files'],
    archiveStore: archive,
    facts: coverage,
    pluginRefs: [{ pluginId: 'bench-plugin', version: '1.0.0', generation: 2 }],
    skillRefs: [{ id: 'code-review', ownerPluginId: 'bench-plugin' }],
  });
  const applyMs = performance.now() - started;

  const summary = result.structuredSummary;
  const note = summary ? renderCompactionNote(summary) : '';
  const checks = [
    { name: 'objective preserved', pass: Boolean(summary?.objective.includes('build green')) },
    { name: 'changed files preserved', pass: Boolean(summary?.files?.includes('src/module-0.ts')) },
    { name: 'failed checks stay failed', pass: Boolean(summary?.verification?.some((entry) => entry.status === 'failed')) },
    { name: 'pending operation kept pending', pass: summary?.pendingOperations?.some((entry) => entry.id === 'op-pending-1' && entry.state === 'pending') ?? false },
    { name: 'unverified work not marked verified', pass: !(summary?.verifiedFacts?.some((fact) => fact.fact.includes('test run 3'))) && (summary?.unverified?.length ?? 0) > 0 },
    { name: 'focus instructions kept as constraints', pass: Boolean(summary?.constraints?.some((entry) => entry.includes('Preserve failed test results'))) },
    { name: 'canonical history unchanged', pass: history.map((entry) => entry.id).join(',') === beforeIds.join(',') },
    { name: 'projection smaller than history', pass: result.messages.length < history.length && (result.report?.tokensSaved ?? 0) > 0 },
  ];
  const integrity = summary ? checkSummaryIntegrity(summary, { pendingOperationIds: ['op-pending-1'], failedChecks: ['test run 3'] }) : { ok: false, issues: ['missing summary'] };

  const retrieveStart = performance.now();
  const retrieved = await restoreArchivedContext(sessionId, { text: 'FAIL in src/module-3.ts' }, { store: archive });
  const retrieveMs = performance.now() - retrieveStart;
  const byToolCall = await restoreArchivedContext(sessionId, { toolCallId: 'call_3' }, { store: archive });

  const schedulerStore = new BenchStore();
  const scheduler = new PreparedCompactionScheduler({ store: schedulerStore, minIntervalMs: 0 });
  const accounting = accountContext({
    ...state,
    limits: { inputTokens: 128_000, outputTokens: 4_000, contextTokens: 128_000 },
    sources: [
      { id: 'system', kind: 'system', tokens: 8_000, method: 'estimated' },
      { id: 'tools', kind: 'tool-schemas', tokens: 6_000, method: 'estimated' },
      { id: 'history', kind: 'history', tokens: 96_000, method: 'estimated' },
    ],
    reserveTokens: 4_000,
    promptFingerprint: state.promptFingerprint,
    toolsetFingerprint: state.toolsetFingerprint,
  });
  const preparedSummary = buildPreparedSummary({
    objective: coverage.goal,
    assistantText: 'Work in progress.',
    toolNames: ['run_shell'],
    files: coverage.changedFiles,
    completed: true,
    unverified: [{ claim: 'Verification still pending', confidence: 'medium' }],
    verification: [{ check: 'test run 3', status: 'failed' }],
    pendingOperations: [{ id: 'op-pending-1', description: 'Pending operation', state: 'pending' }],
  });
  const prepStart = performance.now();
  const candidate = await scheduler.prepare({
    sessionId,
    state,
    accounting,
    candidateId: `cand_${turns}`,
    modelKey: accounting.modelKey,
    coveredThroughEntryId: state.leafId,
    summarize: async () => ({ summary: preparedSummary, summaryTokens: 140 }),
  });
  const prepareMs = performance.now() - prepStart;
  const takeStart = performance.now();
  const valid = await scheduler.takeValid(sessionId, state);
  const takeMs = performance.now() - takeStart;
  const stale = await scheduler.takeValid(sessionId, { ...state, epoch: state.epoch + 1, workspaceRevision: 'rev-b' });

  return {
    turns,
    tokensBefore: result.report?.tokensBefore ?? 0,
    tokensAfter: result.report?.tokensAfter ?? 0,
    tokensSaved: result.report?.tokensSaved ?? 0,
    reductionRatio: Number(((result.report?.tokensSaved ?? 0) / Math.max(1, result.report?.tokensBefore ?? 1)).toFixed(3)),
    summaryTokens: result.report?.summaryTokenCount ?? result.report?.summaryTokens ?? 0,
    summaryCostTokens: result.report?.summaryCostTokens ?? 0,
    preservedMessages: result.report?.preservedMessageCount ?? 0,
    archivedMessages: result.report?.archivedMessageCount ?? 0,
    archivedEntries: result.archive?.entries.length ?? 0,
    applyMs: Number(applyMs.toFixed(3)),
    retrievalMs: Number(retrieveMs.toFixed(3)),
    retrievalHit: retrieved.text.includes('FAIL in src/module-3.ts') && byToolCall.text.includes('test run 3'),
    noteChars: note.length,
    integrityOk: integrity.ok,
    continuityPassed: checks.filter((check) => check.pass).length,
    continuityTotal: checks.length,
    checks,
    prepareMs: Number(prepareMs.toFixed(3)),
    applyCandidateMs: Number(takeMs.toFixed(3)),
    candidatePrepared: Boolean(candidate),
    candidateApplied: Boolean(valid),
    staleCandidateRejected: stale === null,
  };
}

async function main() {
  const scenarios = [];
  for (const turns of [20, 100, 400]) scenarios.push(await runScenario(turns));
  console.log('| Turns | Tokens before | Tokens after | Saved | Reduction | Summary cost | Kept | Archived msgs | Integrity | Continuity | Apply ms | Retrieve ms |');
  console.log('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |');
  for (const row of scenarios) {
    console.log(`| ${row.turns} | ${row.tokensBefore} | ${row.tokensAfter} | ${row.tokensSaved} | ${(row.reductionRatio * 100).toFixed(1)}% | ${row.summaryTokens} | ${row.preservedMessages} | ${row.archivedMessages} | ${row.integrityOk ? 'pass' : 'fail'} | ${row.continuityPassed}/${row.continuityTotal} | ${row.applyMs} | ${row.retrievalMs} |`);
  }
  console.log(JSON.stringify({ scenarios }, null, 2));
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
