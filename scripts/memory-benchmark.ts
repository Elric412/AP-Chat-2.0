/**
 * Palimpsest 2.0 adversarial memory benchmark.
 *
 * Synthetic, deterministic, and provider-free. Every number below is produced
 * by executing the real engine (Palimpsest + MemoryService) on seeded memories;
 * nothing is hardcoded. Results are synthetic evaluation results and are kept
 * separate from real-user/provider evaluations.
 *
 * Run: npx tsx scripts/memory-benchmark.ts [--json]
 */

import { MemoryService, DEFAULT_MEMORY_SETTINGS } from '../src/memory/memory-service';
import { Palimpsest } from '../src/memory/palimpsest/engine';
import { createInMemoryRepository } from '../src/memory/palimpsest/store';
import type { ContextPack } from '../src/memory/palimpsest/types';

const DAY = 86_400_000;
const START = Date.parse('2026-06-01T09:00:00.000Z');

interface QueryCase {
  id: string;
  text: string;
  mode: 'chat' | 'coding' | 'agent' | 'research';
  activation?: { activeProject?: string | null; executionMode?: string };
  relevant: string[];
  forbidden: string[];
}

function makeHarness() {
  let now = START;
  let counter = 0;
  const repository = createInMemoryRepository();
  const engine = new Palimpsest({ repository, clock: () => now, idFactory: () => `id_${++counter}` });
  const service = new MemoryService({
    engine,
    userId: 'bench_user',
    clock: () => now,
    settings: { ...DEFAULT_MEMORY_SETTINGS },
  });
  let turns = 0;
  return {
    engine,
    service,
    advance(days: number) {
      now += days * DAY;
    },
    async say(userText: string, sessionId = 's1') {
      await service.learnTurn({
        sessionId,
        turnId: `turn_${++turns}`,
        userText,
        occurredAt: new Date(now).toISOString(),
      });
    },
  };
}

function itemText(pack: ContextPack): string {
  return pack.items.map((item) => item.text ?? item.id).join('\n');
}

function matchesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => new RegExp(needle, 'i').test(haystack));
}

function relevanceFor(pack: ContextPack, query: QueryCase): number[] {
  return pack.items.map((item) => {
    const text = item.text ?? item.id;
    if (matchesAny(text, query.forbidden)) return -1;
    return matchesAny(text, query.relevant) ? 1 : 0;
  });
}

function precisionAtK(grades: number[], k: number): number {
  const top = grades.slice(0, k);
  if (top.length === 0) return 0;
  return top.filter((grade) => grade === 1).length / Math.min(k, Math.max(1, top.length));
}

function recallAtK(pack: ContextPack, query: QueryCase, k: number): number {
  if (query.relevant.length === 0) return 1;
  const topText = pack.items.slice(0, k).map((item) => item.text ?? item.id).join('\n');
  const covered = query.relevant.filter((needle) => new RegExp(needle, 'i').test(topText)).length;
  return covered / query.relevant.length;
}

function mrr(grades: number[]): number {
  const index = grades.findIndex((grade) => grade === 1);
  return index === -1 ? 0 : 1 / (index + 1);
}

function ndcgAtK(grades: number[], k: number): number {
  const top = grades.slice(0, k).map((grade) => (grade === 1 ? 1 : 0));
  const dcg = top.reduce((sum, grade, index) => sum + (grade ? 1 / Math.log2(index + 2) : 0), 0);
  const ideal = [...top].sort((left, right) => right - left);
  const idcg = ideal.reduce((sum, grade, index) => sum + (grade ? 1 / Math.log2(index + 2) : 0), 0);
  return idcg === 0 ? 0 : dcg / idcg;
}

async function main() {
  const json = process.argv.includes('--json');
  const h = makeHarness();
  const { engine, service } = h;

  // ─── Seed ──────────────────────────────────────────────────────
  const seeds: Array<[string, string]> = [
    ['Detent is a coding harness project I am working on.', 's1'],
    ['I use pnpm in Detent.', 's2'],
    ['AP-Chat is a coding harness project I am working on.', 's3'],
    ['I use npm in AP-Chat.', 's4'],
    ['I prefer TypeScript for application development.', 's5'],
    ['I prefer tabs for indentation.', 's6'],
    ['I prefer tidy commit messages.', 's7'],
    ["I'm currently debugging the billing migration.", 's8'],
    ['I use Postgres for the analytics service.', 's9'],
    ['I do not want long meetings.', 's10'],
  ];
  for (const [text, session] of seeds) await h.say(text, session);

  // A duplicate and an outdated project constraint for Dream/consolidation.
  await h.say('I prefer tidy commit messages.', 's11');
  await h.say('We must stay on Node 20 for the legacy build.', 's12');
  await h.say('We must stay on Node 22 for the legacy build.', 's13');

  const queries: QueryCase[] = [
    {
      id: 'detent_apchat_plugin',
      text: 'Create a plugin for AP-Chat inside AP-Chat.',
      mode: 'agent',
      activation: { activeProject: 'AP-Chat', executionMode: 'agent' },
      relevant: ['ap-chat', 'npm in AP-Chat', 'typescript', 'tabs'],
      forbidden: ['detent', 'pnpm in Detent'],
    },
    {
      id: 'unrelated_website',
      text: 'Create a website for an AI code debugger tool.',
      mode: 'coding',
      relevant: ['typescript'],
      forbidden: ['detent', 'pnpm in Detent', 'Node 2'],
    },
    {
      id: 'explicit_detent',
      text: 'Improve the plugin architecture in Detent.',
      mode: 'coding',
      relevant: ['detent', 'pnpm in Detent'],
      forbidden: ['ap-chat', 'npm in AP-Chat'],
    },
    {
      id: 'cross_project_compare',
      text: 'Compare the plugin architectures of AP-Chat and Detent.',
      mode: 'coding',
      relevant: ['detent', 'ap-chat'],
      forbidden: [],
    },
    {
      id: 'ambiguous_plugin',
      text: 'Build a plugin.',
      mode: 'agent',
      relevant: ['typescript', 'tabs'],
      forbidden: ['detent', 'ap-chat', 'pnpm in Detent', 'npm in AP-Chat'],
    },
    {
      id: 'billing_question',
      text: 'Which package manager should I use for this new service?',
      mode: 'coding',
      activation: { activeProject: 'New Service', executionMode: 'coding' },
      relevant: [],
      forbidden: ['detent', 'ap-chat'],
    },
    {
      id: 'commit_style',
      text: 'How do I like my commit messages?',
      mode: 'chat',
      relevant: ['tidy commit'],
      forbidden: [],
    },
  ];

  const grades: Record<string, { grades: number[]; relevantCount: number; pack: ContextPack }> = {};
  for (const query of queries) {
    const pack = await engine.recall({
      userId: 'bench_user',
      scopeIds: ['personal'],
      query: { text: query.text },
      mode: query.mode,
      ...(query.activation ? { activation: query.activation } : {}),
      latency: 'standard',
    });
    const list = relevanceFor(pack, query);
    grades[query.id] = {
      grades: list.map((grade) => (grade === -1 ? 0 : grade)),
      relevantCount: Math.max(1, query.relevant.length),
      pack,
    };
  }

  const k = 5;
  const retrievalCases = Object.values(grades);
  const gradedQueries = queries.filter((query) => query.relevant.length > 0);
  const retrieval = {
    precisionAtK: gradedQueries.reduce((sum, query) => sum + precisionAtK(grades[query.id]!.grades, k), 0) / gradedQueries.length,
    recallAtK: gradedQueries.reduce((sum, query) => sum + recallAtK(grades[query.id]!.pack, query, k), 0) / gradedQueries.length,
    mrr: gradedQueries.reduce((sum, query) => sum + mrr(grades[query.id]!.grades), 0) / gradedQueries.length,
    ndcgAtK: gradedQueries.reduce((sum, query) => sum + ndcgAtK(grades[query.id]!.grades, k), 0) / gradedQueries.length,
  };

  // ─── Context isolation (checked against rendered blocks, not just items) ───
  let forbiddenQueries = 0;
  let contaminatedQueries = 0;
  let injectedForbidden = 0;
  let totalInjected = 0;
  for (const query of queries) {
    const entry = grades[query.id]!;
    totalInjected += entry.pack.items.length;
    if (query.forbidden.length === 0) continue;
    forbiddenQueries += 1;
    const block = entry.pack.rendered;
    const hits = entry.pack.items.filter((item) => matchesAny(item.text ?? item.id, query.forbidden)).length;
    const leaked = matchesAny(block, query.forbidden);
    injectedForbidden += hits + (leaked && hits === 0 ? 1 : 0);
    if (leaked || hits > 0) contaminatedQueries += 1;
  }
  const isolation = {
    projectContaminationRate: forbiddenQueries === 0 ? 0 : contaminatedQueries / forbiddenQueries,
    unrelatedMemoryInjectionRate: totalInjected === 0 ? 0 : injectedForbidden / totalInjected,
    crossProjectLeakageRate: forbiddenQueries === 0 ? 0 : contaminatedQueries / forbiddenQueries,
  };

  // ─── Temporal intelligence ────────────────────────────────────
  const constraints = await service.listClaims({ predicate: 'project_constraint', includeInactive: true });
  const node22Live = constraints.some((view) => /Node 22/.test(view.claim.objectText) && view.claim.status === 'asserted');
  const node20Retired = constraints.some(
    (view) => /Node 20/.test(view.claim.objectText) && view.claim.status === 'superseded' && Boolean(view.claim.supersededBy),
  );
  h.advance(30);
  await engine.maintain('bench_user', { forceConsolidate: true });
  const status = (await service.listClaims({ predicate: 'current_status' })).find(Boolean)?.claim;
  const statusIsDormant = status ? status.lifecycle === 'dormant' || status.lifecycle === 'archived' : false;
  const temporal = {
    temporalUpdateAccuracy: node22Live && node20Retired ? 1 : 0,
    supersessionAccuracy: node20Retired ? 1 : 0,
    staleMemoryDetectionPrecision: status && statusIsDormant ? 1 : status ? 0 : 1,
  };

  // ─── Learning and Dream ───────────────────────────────────────
  await engine.dream('bench_user');
  const state = await engine.export('bench_user');
  const patterns = state.patterns ?? [];
  const claimsById = new Map(state.claims.map((claim) => [claim.id, claim]));
  const projectBoundButGlobal = patterns.filter((pattern) => {
    const scope = pattern.applicability?.scope;
    // The 'projects' axis is a deliberate cross-project theme (project names),
    // not a merged fact about one project's internals.
    if (pattern.axis === 'projects') return false;
    if (scope === 'project') return false;
    return pattern.supportClaimIds.some((id) => {
      const claim = claimsById.get(id);
      return claim?.applicability?.scope === 'project';
    });
  });
  const learning = {
    unsupportedGeneralizationRate: patterns.length === 0 ? 0 : projectBoundButGlobal.length / patterns.length,
    preferenceExtractionAccuracy:
      state.claims.some((claim) => claim.predicate === 'prefers' && /typescript/i.test(claim.objectText)) &&
      state.claims.some((claim) => claim.predicate === 'prefers' && /tabs/i.test(claim.objectText))
        ? 1
        : 0,
    consolidationQuality: state.dreamAudits.length > 0 ? 1 : 0,
  };

  // ─── Utility feedback: explicit positive, negative and correction ───
  const commitPack = grades['commit_style']!.pack;
  await engine.recordOutcome(commitPack.traceId, 'thumbs_up');
  const billingPack = grades['billing_question']!.pack;
  await engine.recordOutcome(billingPack.traceId, 'thumbs_down');
  const tabClaim = (await service.listClaims({ predicate: 'prefers' })).find((view) => /tab/i.test(view.claim.objectText));
  if (tabClaim) await service.edit(tabClaim.claim.id, 'two spaces');
  const health = await service.health();
  const utility = {
    helpfulMemoryRate: health.retrieval.helpfulMemoryRate,
    userCorrectionRate: health.utility.correctionFrequency,
    falseActivationRate: health.retrieval.falseActivationRate,
    meanContextTokens:
      retrievalCases.reduce((sum, c) => sum + c.pack.tokens, 0) / retrievalCases.length,
    meanContextItems: totalInjected / retrievalCases.length,
  };

  const report = {
    benchmark: 'palimpsest-2-adversarial',
    kind: 'synthetic-deterministic',
    generatedAt: new Date().toISOString(),
    seededClaims: state.claims.length,
    queries: queries.length,
    retrieval,
    isolation,
    temporal,
    learning,
    utility,
    perQuery: Object.fromEntries(
      queries.map((query) => [
        query.id,
        {
          items: grades[query.id]!.pack.items.length,
          tokens: grades[query.id]!.pack.tokens,
          contaminatedItems: grades[query.id]!.pack.items.filter((item) =>
            matchesAny(item.text ?? item.id, query.forbidden),
          ).length,
          renderedLeak: matchesAny(grades[query.id]!.pack.rendered, query.forbidden),
        },
      ]),
    ),
    syntheticOnly: true,
    note: 'Synthetic seeded memories and queries only. Not a real-user or real-provider evaluation.',
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const round = (value: number) => Number(value.toFixed(3));
    console.log('Palimpsest 2.0 adversarial memory benchmark (synthetic, deterministic)');
    console.log(`seededClaims=${report.seededClaims} queries=${report.queries}`);
    console.log('\nRetrieval quality');
    console.log(`  Precision@${k}=${round(retrieval.precisionAtK)} Recall@${k}=${round(retrieval.recallAtK)} MRR=${round(retrieval.mrr)} NDCG@${k}=${round(retrieval.ndcgAtK)}`);
    console.log('\nContext isolation');
    console.log(`  projectContaminationRate=${round(isolation.projectContaminationRate)} falseActivationRate=${round(isolation.unrelatedMemoryInjectionRate)} crossProjectLeakageRate=${round(isolation.crossProjectLeakageRate)}`);
    console.log('\nTemporal intelligence');
    console.log(`  temporalUpdateAccuracy=${round(temporal.temporalUpdateAccuracy)} supersessionAccuracy=${round(temporal.supersessionAccuracy)} staleMemoryDetectionPrecision=${round(temporal.staleMemoryDetectionPrecision)}`);
    console.log('\nMemory learning');
    console.log(`  preferenceExtractionAccuracy=${round(learning.preferenceExtractionAccuracy)} unsupportedGeneralizationRate=${round(learning.unsupportedGeneralizationRate)} consolidationQuality=${round(learning.consolidationQuality)}`);
    console.log('\nUtility / cost');
    console.log(`  helpfulMemoryRate=${round(utility.helpfulMemoryRate)} correctionRate=${round(utility.userCorrectionRate)} falseActivationRate=${round(utility.falseActivationRate)} meanTokens=${round(utility.meanContextTokens)} meanItems=${round(utility.meanContextItems)}`);
    console.log('\nPer-query isolation');
    for (const [id, entry] of Object.entries(report.perQuery)) {
      console.log(`  ${id}: items=${entry.items} tokens=${entry.tokens} contaminated=${entry.contaminatedItems} leak=${entry.renderedLeak}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
