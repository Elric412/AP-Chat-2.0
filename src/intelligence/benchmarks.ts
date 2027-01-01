/**
 * Repeatable benchmarks for the intelligence architecture.
 *
 * These are measurements, not demonstrations. Each case builds a deterministic
 * fixture, runs the real implementation, and reports a rate that a test can
 * assert. Nothing here calls a model, so results are stable across machines
 * and runs — which is the only way a regression can be attributed.
 *
 * Honest scope:
 *  - The context benchmark measures whether the right evidence reaches the
 *    reader under a fixed budget. It does not measure answer prose quality.
 *  - The learning benchmark measures retrieval/consolidation correctness over
 *    scripted experiences, not open-ended intelligence.
 *  - The RSI benchmark measures diagnosis recall, proposal mapping, held-out
 *    false-positive rate and rollback behaviour over synthetic histories.
 */

import { MemoryIntelligenceStore } from './store';
import { RecursiveContextEnvironment } from './rlm/environment';
import { RlmOrchestrator, type RlmSubcallModel } from './rlm/orchestrator';
import { LessonEngine } from './learning/lessons';
import { MemoryRetriever, consolidate, upsertFact } from './learning/memory';
import { buildExperience } from './learning/collector';
import { RsiEngine } from './rsi/engine';
import { verdictFromExperiment } from './rsi/experiment';
import { splitValidation } from './rsi/evaluator';
import { diagnose } from './rsi/analyzer';
import { resolveHarness } from './rsi/catalog';
import { classifyOutcome, evidenceWeight, isVerifiedSuccess } from './outcome';
import type { ImprovementCandidate, RunExperience, SemanticFact } from './types';

export interface BenchmarkCase {
  name: string;
  metrics: Record<string, number>;
  detail: string[];
}

export interface BenchmarkReport {
  generatedAt: number;
  cases: BenchmarkCase[];
}

function rate(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Number((numerator / denominator).toFixed(3));
}

/* ── RLM: does selective inspection beat truncation? ─────────────────── */

const PROJECTS = ['orion', 'vega', 'lyra', 'atlas', 'nimbus', 'zephyr', 'kepler', 'sable'];

export async function benchmarkContextSelection(): Promise<BenchmarkCase> {
  const environment = new RecursiveContextEnvironment({ maxSectionChars: 900 });
  const facts = new Map<string, { code: string; sourceId: string }>();
  const filler = 'Release notes, deployment history and unrelated operational details. ';

  for (let index = 0; index < 24; index += 1) {
    const project = PROJECTS[index % PROJECTS.length];
    const code = `CODE-${index * 7 + 11}`;
    const unique = `${project}-${index}`;
    // Each document is long enough that the whole corpus cannot fit a budget.
    const text = `${filler.repeat(18)}\nProject ${unique} status: active.\nThe launch code for project ${unique} is ${code}.\n${filler.repeat(6)}`;
    facts.set(unique, { code, sourceId: `doc-${index}` });
    environment.addSource({
      id: `doc-${index}`,
      kind: 'document',
      label: `Release file ${index} (${project})`,
      trust: 'tool',
      text,
    });
  }

  // Documented budget for the comparison: 8k characters of context.
  const budgetChars = 8_000;
  const wholeCorpus = environment.sourceIds()
    .map((id) => environment.sectionIds([id]).map((sectionId) => environment.open(sectionId)?.text ?? '').join(''))
    .join('\n');
  const truncatedCorpus = wholeCorpus.slice(0, budgetChars);

  const questions = [...facts.keys()].filter((_, index) => index % 4 === 3);
  let baselineHits = 0;
  let rlmHits = 0;
  let citationHits = 0;
  let selectedChars = 0;

  for (const unique of questions) {
    const fact = facts.get(unique);
    if (!fact) continue;
    const question = `What is the launch code for project ${unique}?`;

    // Baseline: inject as much as the budget allows, in corpus order.
    if (truncatedCorpus.includes(fact.code)) baselineHits += 1;

    // RLM: search, then open only the relevant sections.
    const selection = environment.selectSections(question, { maxSections: 4, maxChars: budgetChars });
    const rendered = environment.renderSections(selection.sections, budgetChars);
    selectedChars += rendered.chars;
    if (rendered.text.includes(fact.code)) rlmHits += 1;
    if (selection.sections.some((sectionId) => sectionId.startsWith(fact.sourceId))) citationHits += 1;
  }

  const total = questions.length;
  return {
    name: 'rlm/context-selection',
    metrics: {
      questions: total,
      baselineAccuracy: rate(baselineHits, total),
      recursiveAccuracy: rate(rlmHits, total),
      accuracyLift: Number((rate(rlmHits, total) - rate(baselineHits, total)).toFixed(3)),
      citationAccuracy: rate(citationHits, total),
      contextRatio: Number((selectedChars / Math.max(1, total) / wholeCorpus.length).toFixed(4)),
    },
    detail: [
      `24 documents, ${wholeCorpus.length} chars total, ${budgetChars} char budget.`,
      'Baseline injects the corpus prefix; recursive selection searches and opens matching sections.',
      'A case counts as answered when the required fact appears in the context actually sent.',
    ],
  };
}

/* ── Continual learning ─────────────────────────────────────────────── */

function learningExperience(index: number, overrides: Partial<Parameters<typeof buildExperience>[0]> = {}): RunExperience {
  const at = 1_000_000 + index * 1_000;
  return buildExperience({
    scope: 'local',
    surface: 'browser',
    goal: 'fix the billing reconciliation retry logic',
    provider: 'openai',
    model: 'bench',
    startedAt: at - 500,
    finishedAt: at,
    outcome: 'completed',
    verificationPassed: null,
    iterations: 4,
    replans: 0,
    invocations: [{ toolName: 'edit_file', status: 'success', durationMs: 10, attempts: 1 }],
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    ...overrides,
  });
}

export async function benchmarkContinualLearning(): Promise<BenchmarkCase> {
  const store = new MemoryIntelligenceStore();
  const lessons = new LessonEngine(store, 'local');
  const retriever = new MemoryRetriever(store, 'local');

  // 1. Preference retention through recall.
  await upsertFact(store, 'local', {
    key: 'preference:commit-format',
    value: 'Commit messages must start with the ticket id',
    source: 'user',
    confidence: 0.85,
    importance: 0.9,
  });
  const preferenceRecall = await retriever.recall({
    goal: 'write a commit message for the billing fix',
    category: 'coding',
  });

  // 2. Contradiction resolution: a newer user correction supersedes cleanly.
  await upsertFact(store, 'local', { key: 'preference:indent', value: 'Use tabs', source: 'user', confidence: 0.6 });
  const supersede = await upsertFact(store, 'local', { key: 'preference:indent', value: 'Use two spaces', source: 'user', confidence: 0.9 });
  const facts = await store.list<SemanticFact>('facts');
  const contradictionsResolved = supersede.action === 'superseded'
    && facts.filter((fact) => fact.key === 'preference:indent' && fact.status === 'active').length === 1;

  // 3. Failure avoidance: the same missed verification twice becomes one rule.
  await lessons.extract([
    learningExperience(1, { outcome: 'failed' }),
    learningExperience(2, { outcome: 'failed' }),
  ]);
  const codingRecall = await retriever.recall({ goal: 'fix the billing retry bug', category: 'coding' });
  const adoptionRecall = codingRecall.lessonIds.length > 0;

  // 4. Cross-user isolation: nothing written for one scope is recallable by another.
  await upsertFact(store, 'user:alice', { key: 'preference:secret', value: 'Alice prefers staging deploys', source: 'user', confidence: 0.9 });
  const bobRecall = await new MemoryRetriever(store, 'user:bob').recall({
    goal: 'staging deploys preference',
    category: 'ops',
  });
  const crossUserLeaks = bobRecall.factIds.length;

  // 5. Consolidation: duplicate facts collapse instead of accumulating.
  await upsertFact(store, 'local', { key: 'note:owner', value: 'Platform team owns billing', confidence: 0.6 });
  await upsertFact(store, 'local', { key: 'note:owner', value: 'Platform team owns billing', confidence: 0.7 });
  const consolidation = await consolidate(store, 'local');
  const activeOwnerFacts = (await store.list<SemanticFact>('facts'))
    .filter((fact) => fact.scope === 'local' && fact.key === 'note:owner' && fact.status === 'active').length;

  // 6. Forgetting control: a deleted fact is no longer recalled.
  const removable = (await store.list<SemanticFact>('facts'))
    .find((fact) => fact.key === 'preference:commit-format');
  if (removable) await store.remove('facts', removable.id);
  const afterDelete = await retriever.recall({ goal: 'commit message', category: 'coding' });
  const deletionEffective = removable ? !afterDelete.factIds.includes(removable.id) : false;

  return {
    name: 'learning/memory',
    metrics: {
      preferenceRetention: preferenceRecall.factIds.length > 0 ? 1 : 0,
      contradictionResolved: contradictionsResolved ? 1 : 0,
      lessonAdoptedAndRecalled: adoptionRecall ? 1 : 0,
      crossUserLeaks,
      duplicatesCollapsed: activeOwnerFacts === 1 ? 1 : 0,
      deletionEffective: deletionEffective ? 1 : 0,
      factsMerged: consolidation.factsMerged,
    },
    detail: [
      'Scripted experiences and explicit preferences; no model calls.',
      'Each metric is a hard check, not a heuristic score.',
    ],
  };
}

/* ── RSI ─────────────────────────────────────────────────────────────── */

export async function benchmarkRsi(): Promise<BenchmarkCase> {
  const store = new MemoryIntelligenceStore();
  const rsi = new RsiEngine(store, 'local', { autoPromoteLowRisk: true });
  const experiences: RunExperience[] = [];
  // The analyzer judges recent history, so fixtures sit inside a real window.
  const base = Date.now() - 60 * 60 * 1000;

  for (let index = 0; index < 16; index += 1) {
    const at = base + index * 1_000;
    const failing = index % 3 === 0;
    experiences.push(buildExperience({
      scope: 'local',
      surface: 'browser',
      goal: 'change the billing retry policy',
      provider: 'openai',
      model: 'bench',
      startedAt: at - 500,
      finishedAt: at,
      outcome: failing ? 'completed' : 'verified',
      verificationPassed: failing ? null : true,
      iterations: 4,
      replans: 0,
      invocations: [
        { toolName: 'edit_file', status: 'success', durationMs: 10, attempts: 1 },
        ...(failing
          ? [{ toolName: 'run_shell', status: 'error' as const, errorCategory: 'execution', durationMs: 20, attempts: 1 }]
          : [{ toolName: 'run_shell', status: 'success' as const, durationMs: 20, attempts: 1 }]),
      ],
      usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    }));
  }

  // Injected ground truth: verification was skipped on the failing runs and a
  // tool failed repeatedly. Diagnosis should find both.
  const found = diagnose(experiences, { minOccurrences: 2 });
  const expected = ['verification_skipped', 'tool_failure_rate'];
  const diagnosisRecall = rate(expected.filter((kind) => found.some((weakness) => weakness.kind === kind)).length, expected.length);

  const report = await rsi.run(experiences);
  const proposalPrecision = rate(
    report.created.filter((candidate) => ['prompt.verification', 'prompt.tool_use'].includes(candidate.knob)).length,
    report.created.length,
  );

  /*
   * Canary evidence. A new candidate cannot have a verdict, so the loop starts
   * a canary; this feeds it the treated and control runs a real canary would
   * produce and checks that only the matched comparison promotes it.
   */
  const canary = report.canariesStarted[0] ?? null;
  let promoted: ImprovementCandidate | null = null;
  if (canary) {
    const clock = Date.now() + 1_000;
    const treated = Array.from({ length: 6 }, (_, index) => buildExperience({
      scope: 'local',
      surface: 'browser',
      goal: 'change the billing retry policy',
      provider: 'openai',
      model: 'bench',
      startedAt: clock + index * 10,
      finishedAt: clock + index * 10,
      outcome: 'verified',
      verificationPassed: true,
      iterations: 3,
      replans: 0,
      invocations: [{ toolName: 'edit_file', status: 'success', durationMs: 10, attempts: 1 }],
      usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
      policy: { version: 'v1', active: [canary.knob], applied: [canary.knob], canary: canary.knob },
    }));
    const control = Array.from({ length: 6 }, (_, index) => buildExperience({
      scope: 'local',
      surface: 'browser',
      goal: 'change the billing retry policy',
      provider: 'openai',
      model: 'bench',
      startedAt: clock + 200 + index * 10,
      finishedAt: clock + 200 + index * 10,
      outcome: 'completed',
      verificationPassed: null,
      iterations: 5,
      replans: 1,
      invocations: [
        { toolName: 'edit_file', status: 'success', durationMs: 10, attempts: 1 },
        { toolName: 'run_shell', status: 'error', errorCategory: 'execution', durationMs: 10, attempts: 1 },
      ],
      usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
      policy: { version: 'v1', active: [], applied: [], canary: null },
    }));
    const resolution = await rsi.evaluateCanaries([...treated, ...control]);
    promoted = resolution.promoted[0] ?? null;
  }

  // A change on noise must not pass: constant histories cannot demonstrate a lift.
  const flatStore = new MemoryIntelligenceStore();
  const flatRsi = new RsiEngine(flatStore, 'local', {});
  const flatBase = Date.now() - 30 * 60 * 1000;
  const flat = Array.from({ length: 16 }, (_, index) => buildExperience({
    scope: 'local',
    surface: 'browser',
    goal: 'inspect the release notes',
    provider: 'openai',
    model: 'bench',
    startedAt: flatBase + index * 100,
    finishedAt: flatBase + index * 100,
    outcome: 'completed',
    verificationPassed: true,
    iterations: 2,
    replans: 0,
    invocations: [{ toolName: 'read_file', status: 'success', durationMs: 5, attempts: 1 }],
    usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
  }));
  const flatReport = await flatRsi.run(flat);

  // Rollback: promote a real change, then show degraded outcomes.
  let rollbackOk = 0;
  if (promoted) {
    const clock = Date.now() + 10_000;
    const degraded = Array.from({ length: 6 }, (_, index) => buildExperience({
      scope: 'local',
      surface: 'browser',
      goal: 'change the billing retry policy',
      provider: 'openai',
      model: 'bench',
      startedAt: clock + index,
      finishedAt: clock + index,
      outcome: 'failed',
      verificationPassed: false,
      iterations: 6,
      replans: 2,
      invocations: [{ toolName: 'run_shell', status: 'error', errorCategory: 'execution', durationMs: 10, attempts: 1 }],
      usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    }));
    const monitoring = await rsi.monitor([...experiences, ...degraded]);
    rollbackOk = monitoring.rolledBack.length > 0 ? 1 : 0;
  }

  const policy = await rsi.effectivePolicy();
  const harness = resolveHarness(policy);
  const { validation } = splitValidation(experiences);
  const experiments = await rsi.experiments();
  const canaryVerdict = experiments.find((record) => record.candidateId === promoted?.id) ?? experiments[0] ?? null;
  // A stored verdict must be reproducible from its record alone, or it is a
  // number nobody can audit.
  const reproducible = canaryVerdict
    ? verdictFromExperiment(canaryVerdict) === canaryVerdict.verdict
    : false;

  return {
    name: 'rsi/pipeline',
    metrics: {
      diagnosisRecall,
      weaknessesFound: found.length,
      proposals: report.created.length,
      proposalPrecision,
      canariesStarted: report.canariesStarted.length,
      promotedWithoutCanaryEvidence: report.promoted.length,
      falsePositivesOnNoise: flatReport.promoted.length + flatReport.canariesStarted.length,
      rollbackRate: rollbackOk,
      policyVersion: Number(policy.version.replace('v', '')) || 0,
      verificationEmphasisActive: harness.verificationEmphasis ? 1 : 0,
      heldOutSamples: validation.length,
      experimentsRecorded: experiments.length,
      intervalWidth: canaryVerdict ? Number((canaryVerdict.interval[1] - canaryVerdict.interval[0]).toFixed(3)) : 0,
      verdictReproducible: reproducible ? 1 : 0,
    },
    detail: [
      'Diagnosis ground truth is injected by construction (verification skipped, shell failures).',
      'The noise case has no measurable weakness; any candidate or promotion is a false positive.',
      'Promotion requires a matched treated/control comparison; rollback is triggered by matched post-promotion degradation.',
      'Every canary evaluation persists an experiment record (arm counts, interval, dataset fingerprint) that re-derives its own verdict.',
    ],
  };
}

/* ── RLM evidence integrity ─────────────────────────────────────────── */

function stubSubcall(script: (question: string) => string): RlmSubcallModel {
  return {
    provider: 'openai',
    model: 'bench-child',
    async complete(request) {
      const text = request.messages
        .map((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')).join(' '))
        .join('\n');
      const question = text.split('Question:\n')[1]?.split('\n')[0] ?? '';
      const output = script(question);
      return {
        text: output,
        usage: { inputTokens: 100, outputTokens: 50, thinkingTokens: 0, cachedTokens: 0, totalTokens: 150 },
      };
    },
  };
}

export async function benchmarkRlmEvidence(): Promise<BenchmarkCase> {
  const environment = new RecursiveContextEnvironment({ maxSectionChars: 500 });
  environment.addSource({
    id: 'alpha',
    kind: 'document',
    label: 'Alpha notes',
    trust: 'tool',
    text: 'The alpha subsystem stores launch codes.\nLaunch code alpha is XR-77.\nIt runs nightly.',
  });
  environment.addSource({
    id: 'beta',
    kind: 'document',
    label: 'Beta notes',
    trust: 'tool',
    text: 'The beta subsystem stores launch codes too.\nLaunch code beta is ZZ-12.\nIt runs weekly.',
  });
  environment.addSource({
    id: 'gamma',
    kind: 'document',
    label: 'Gamma notes',
    trust: 'tool',
    text: 'The gamma subsystem stores launch codes as well.\nLaunch code gamma is QQ-03.\nIt runs daily.',
  });

  // Source filtering must not leak another source's sections.
  const filtered = environment.search('launch code', { sourceIds: ['beta'], limit: 5 });
  const filterCorrect = filtered.length > 0 && filtered.every((hit) => hit.sourceId === 'beta');

  // An unsafe pattern must be refused, not executed on the event loop.
  const unsafe = environment.runProgram([{ op: 'filter', pattern: '(a+)+$' }]);
  const unsafeRejected = Boolean(unsafe.steps[0]?.error);

  // Citations must be verbatim. One child quotes correctly, one fabricates.
  const honest = new RlmOrchestrator({
    environment,
    budget: { maxDepth: 2, maxCalls: 16, maxModelCalls: 6, maxTotalTokens: 60_000, maxTimeMs: 60_000, maxConcurrentCalls: 2, maxStorageChars: 100_000, maxCostUsd: 0 },
    signal: new AbortController().signal,
    subcall: stubSubcall(() => JSON.stringify({
      answer: 'Launch code beta is ZZ-12.',
      findings: [{ claim: 'Beta launch code', sectionId: 'beta#0', quote: 'Launch code beta is ZZ-12.' }],
      unresolved: [],
      sufficient: true,
    })),
  });
  const honestResult = await honest.delegate('What is beta launch code?', { sourceIds: ['beta'] });
  const honestVerified = honestResult.citations.filter((citation) => citation.verified).length;

  const liar = new RlmOrchestrator({
    environment,
    budget: { maxDepth: 2, maxCalls: 16, maxModelCalls: 6, maxTotalTokens: 60_000, maxTimeMs: 60_000, maxConcurrentCalls: 2, maxStorageChars: 100_000, maxCostUsd: 0 },
    signal: new AbortController().signal,
    subcall: stubSubcall(() => JSON.stringify({
      answer: 'Launch code beta is FAKE-99.',
      findings: [{ claim: 'Fabricated beta code', sectionId: 'beta#0', quote: 'Launch code beta is FAKE-99.' }],
      unresolved: [],
      sufficient: true,
    })),
  });
  const liarResult = await liar.delegate('What is beta launch code?', { sourceIds: ['beta'] });
  const fabricatedAccepted = liarResult.citations.length;

  // Parallel map must produce unique, attributable call ids.
  const explorer = new RlmOrchestrator({
    environment,
    budget: { maxDepth: 2, maxCalls: 24, maxModelCalls: 8, maxTotalTokens: 200_000, maxTimeMs: 60_000, maxConcurrentCalls: 3, maxStorageChars: 100_000, maxCostUsd: 0 },
    signal: new AbortController().signal,
    subcall: stubSubcall(() => JSON.stringify({ answer: 'noted', findings: [], unresolved: [], sufficient: false })),
  });
  await explorer.autoExplore('launch code subsystem', { maxSources: 3 });
  const ids = explorer.callRecords.map((record) => record.id);
  const uniqueIds = new Set(ids).size === ids.length;

  // Cancellation must stop before spending a model call.
  const controller = new AbortController();
  controller.abort();
  const cancelled = new RlmOrchestrator({
    environment,
    budget: { maxDepth: 2, maxCalls: 16, maxModelCalls: 6, maxTotalTokens: 60_000, maxTimeMs: 60_000, maxConcurrentCalls: 2, maxStorageChars: 100_000, maxCostUsd: 0 },
    signal: controller.signal,
    subcall: stubSubcall(() => '{}'),
  });
  let cancelledRejected = false;
  try {
    await cancelled.executeTool('rlm_delegate', { question: 'What is the beta code?' });
  } catch {
    cancelledRejected = true;
  }
  const cancellationSpentNothing = cancelledRejected && cancelled.callRecords.length === 0;

  return {
    name: 'rlm/evidence',
    metrics: {
      sourceFilterCorrect: filterCorrect ? 1 : 0,
      unsafePatternRejected: unsafeRejected ? 1 : 0,
      verbatimCitationsVerified: honestVerified,
      fabricatedCitationsAccepted: fabricatedAccepted,
      uniqueParallelCallIds: uniqueIds ? 1 : 0,
      cancellationSpentNothing: cancellationSpentNothing ? 1 : 0,
    },
    detail: [
      'Each metric drives the real implementation with a scripted child model; no network access.',
      'A fabricated quote must yield zero accepted citations.',
    ],
  };
}

/* ── Outcome semantics ──────────────────────────────────────────────── */

export async function benchmarkOutcomeSemantics(): Promise<BenchmarkCase> {
  const store = new MemoryIntelligenceStore();
  const lessons = new LessonEngine(store, 'local');
  const unverified = (index: number) => learningExperience(index, {
    outcome: 'completed',
    verificationPassed: null,
    invocations: [
      { toolName: 'read_file', status: 'success', durationMs: 5, attempts: 1 },
      { toolName: 'edit_file', status: 'success', durationMs: 5, attempts: 1 },
    ],
  });
  const verified = (index: number) => learningExperience(index, {
    outcome: 'verified',
    verificationPassed: true,
    invocations: [
      { toolName: 'read_file', status: 'success', durationMs: 5, attempts: 1 },
      { toolName: 'edit_file', status: 'success', durationMs: 5, attempts: 1 },
    ],
  });

  const unverifiedRuns = [unverified(1), unverified(2), unverified(3), unverified(4)];
  const verifiedRuns = [verified(11), verified(12), verified(13)];
  await lessons.extract([...unverifiedRuns, ...verifiedRuns]);
  const procedures = await store.list<{ status: string; verificationBasis?: string }>('procedures');
  const adopted = procedures.filter((procedure) => procedure.status === 'adopted');

  const unverifiedOnly = await (async () => {
    const isolated = new MemoryIntelligenceStore();
    const engine = new LessonEngine(isolated, 'local');
    await engine.extract([unverified(21), unverified(22), unverified(23), unverified(24), unverified(25)]);
    const found = await isolated.list<{ status: string }>('procedures');
    return found.filter((procedure) => procedure.status === 'adopted').length;
  })();

  return {
    name: 'learning/outcomes',
    metrics: {
      unverifiedClassifiedAsSuccess: classifyOutcome(unverifiedRuns[0]) === 'verified_success' ? 1 : 0,
      unverifiedEvidenceWeight: evidenceWeight(unverifiedRuns[0]),
      verifiedEvidenceWeight: evidenceWeight(verifiedRuns[0]),
      adoptedProcedures: adopted.length,
      adoptedFromVerifiedOnly: adopted.every((procedure) => procedure.verificationBasis !== 'unverified') ? 1 : 0,
      adoptedFromUnverifiedOnly: unverifiedOnly,
      verifiedFlagAgrees: isVerifiedSuccess(verifiedRuns[0]) ? 1 : 0,
    },
    detail: [
      'Unverified completion must never be classified or weighted as verified success.',
      'A procedure built only from unverified runs must not be adopted.',
    ],
  };
}

export async function runIntelligenceBenchmarks(): Promise<BenchmarkReport> {
  return {
    generatedAt: Date.now(),
    cases: [
      await benchmarkContextSelection(),
      await benchmarkRlmEvidence(),
      await benchmarkContinualLearning(),
      await benchmarkOutcomeSemantics(),
      await benchmarkRsi(),
    ],
  };
}

export function formatBenchmarkReport(report: BenchmarkReport): string {
  const lines: string[] = ['Intelligence benchmarks', `generated: ${new Date(report.generatedAt).toISOString()}`];
  for (const testCase of report.cases) {
    lines.push('', `■ ${testCase.name}`);
    for (const [key, value] of Object.entries(testCase.metrics)) {
      lines.push(`  ${key.padEnd(30)} ${value}`);
    }
    for (const line of testCase.detail) lines.push(`  · ${line}`);
  }
  return lines.join('\n');
}
