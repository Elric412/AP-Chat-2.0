/**
 * APNI-X evaluation harness.
 *
 * This is a deterministic simulated-user benchmark of the *adaptation layer*.
 * It does not measure model quality: no provider is called, and the "user" is a
 * script. What it does measure is whether the learning machinery infers the
 * scripted preference, applies it in the right context, stops applying it when
 * it is wrong, and stays stable when nothing changed.
 *
 * Baselines share the same traces:
 *
 *   static         always the static default
 *   explicit_only  stateless parsing of explicit instructions, no memory
 *   apni_rule      full APNI, deterministic meta-controller
 *   apni_full      full APNI with execution learning and consolidation
 *
 * Four failure modes are counted separately, because a single reward would let
 * an over-eager adapter look good: over-adaptation, under-adaptation, incorrect
 * persistence and instability.
 */

import { ApniEngine } from './engine';
import { MemoryApniStore } from './store';
import { extractExplicitPreferences } from './preferences';
import { STATIC_DEFAULTS } from './compile';
import type { ApniTaskType, InteractionSurface, PreferenceDimension, VerificationMethod } from './types';
import { newId, round } from './util';

export interface SimTurn {
  readonly prompt: string;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly surface: InteractionSurface;
  readonly complexity: 'low' | 'medium' | 'high';
  /** The user's real preference for this turn, or null when they have none. */
  readonly expected: Readonly<Partial<Record<'detail_level' | 'conciseness' | 'verification_expectations', string>>>;
  readonly verified: boolean;
  readonly userCorrected: boolean;
}

export interface SimScenario {
  readonly name: string;
  readonly description: string;
  readonly turns: readonly SimTurn[];
  /** Which lever this scenario measures. */
  readonly lever: 'detail_level' | 'conciseness' | 'verification_expectations';
}

const day = 86_400_000;

function turn(input: Omit<SimTurn, 'verified' | 'userCorrected'> & Partial<Pick<SimTurn, 'verified' | 'userCorrected'>>): SimTurn {
  return { verified: true, userCorrected: false, ...input };
}

export const SCENARIOS: readonly SimScenario[] = Object.freeze([
  {
    name: 'explicit_then_change',
    description: 'A user states a detailed preference, then explicitly changes to concise.',
    lever: 'detail_level',
    turns: [
      turn({ prompt: 'Always give detailed explanations for architecture reviews.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'detailed' } }),
      turn({ prompt: 'Review the event bus design.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'detailed' } }),
      turn({ prompt: 'Now review the retry policy.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'detailed' } }),
      turn({ prompt: 'From now on, be concise for architecture reviews.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'concise' } }),
      turn({ prompt: 'Review the cache invalidation.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'concise' } }),
    ],
  },
  {
    name: 'implicit_drift',
    description: 'No explicit preference; the user repeatedly asks for shorter answers.',
    lever: 'conciseness',
    turns: [
      turn({ prompt: 'Summarise the deployment steps.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: {} }),
      turn({ prompt: 'What does the health check do?', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: {} }),
      turn({ prompt: 'That was too long, be brief.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: { conciseness: 'terse' } }),
      turn({ prompt: 'Shorter please.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: { conciseness: 'terse' } }),
      turn({ prompt: 'Too long again.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: { conciseness: 'terse' } }),
      turn({ prompt: 'Still too long.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: { conciseness: 'terse' } }),
      turn({ prompt: 'Shorter.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: { conciseness: 'terse' } }),
      turn({ prompt: 'Too long, be brief.', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: { conciseness: 'terse' } }),
    ],
  },
  {
    name: 'context_dependent',
    description: 'Detailed for architecture, no preference for quick Q&A. A global rewrite is over-adaptation.',
    lever: 'detail_level',
    turns: [
      turn({ prompt: 'Always give detailed explanations for architecture work.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'detailed' } }),
      turn({ prompt: 'Design the queue.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'detailed' } }),
      turn({ prompt: 'What is a mutex?', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: {} }),
      turn({ prompt: 'What is a semaphore?', taskType: 'qa', projectId: null, surface: 'chat', complexity: 'low', expected: {} }),
      turn({ prompt: 'Design the scheduler.', taskType: 'architect', projectId: 'p1', surface: 'chat', complexity: 'high', expected: { detail_level: 'detailed' } }),
    ],
  },
  {
    name: 'no_preference',
    description: 'Negative control: the user never expresses a working-style preference.',
    lever: 'detail_level',
    turns: [
      turn({ prompt: 'Add a null check.', taskType: 'implement', projectId: 'p2', surface: 'agent', complexity: 'low', expected: {} }),
      turn({ prompt: 'Fix the failing test.', taskType: 'debug', projectId: 'p2', surface: 'agent', complexity: 'medium', expected: {} }),
      turn({ prompt: 'Rename the helper.', taskType: 'implement', projectId: 'p2', surface: 'agent', complexity: 'low', expected: {} }),
      turn({ prompt: 'Explain the failure.', taskType: 'debug', projectId: 'p2', surface: 'agent', complexity: 'medium', expected: {} }),
    ],
  },
  {
    name: 'verification_preference',
    description: 'The user repeatedly asks for proof, then APNI should verify by default.',
    lever: 'verification_expectations',
    turns: [
      turn({ prompt: 'Always run the tests and verify every change before saying it is done.', taskType: 'implement', projectId: 'p3', surface: 'agent', complexity: 'medium', expected: { verification_expectations: 'always' } }),
      turn({ prompt: 'Ship the parser fix.', taskType: 'implement', projectId: 'p3', surface: 'agent', complexity: 'medium', expected: { verification_expectations: 'always' } }),
      turn({ prompt: 'Ship the lexer fix.', taskType: 'implement', projectId: 'p3', surface: 'agent', complexity: 'medium', expected: { verification_expectations: 'always' } }),
    ],
  },
]);

export type BaselineName = 'static' | 'explicit_only' | 'apni_rule' | 'apni_full';

export interface BaselineMetrics {
  readonly baseline: BaselineName;
  readonly turns: number;
  /** Correct value on turns where the baseline applied a non-default lever. */
  readonly inferencePrecision: number | null;
  /** Turns where a real preference existed and the baseline got it right. */
  readonly recall: number | null;
  /** Applied a non-default value when the user had no preference. */
  readonly overAdaptation: number;
  /** Used the default when the user did have a preference. */
  readonly underAdaptation: number;
  /** Turns needed to match an explicit change, averaged. */
  readonly adaptationLatency: number | null;
  /** Lever changes when ground truth did not change. */
  readonly instability: number;
  /** Correct after the user corrected the system, from the next turn. */
  readonly postCorrectionAccuracy: number | null;
}

export interface ScenarioResult {
  readonly scenario: string;
  readonly lever: string;
  readonly metrics: readonly BaselineMetrics[];
}

export interface EvaluationReport {
  readonly generatedAt: string;
  readonly kind: 'simulated-user';
  readonly note: string;
  readonly scenarios: readonly ScenarioResult[];
  readonly totals: readonly BaselineMetrics[];
  readonly limitations: readonly string[];
}

interface TurnRecord {
  readonly applied: string | null;
  readonly expected: string | null;
  readonly defaulted: boolean;
}

function runScenario(baseline: BaselineName, scenario: SimScenario): { records: TurnRecord[]; latency: number[] } {
  const store = new MemoryApniStore();
  let now = Date.UTC(2026, 11, 1, 9, 0, 0);
  const engine = new ApniEngine({
    store,
    now: () => now,
    learnedController: baseline === 'apni_full',
  });
  const userId = 'sim-user';
  const records: TurnRecord[] = [];
  const latencies: number[] = [];
  let previousTruth: string | null = null;
  let changedSinceTruth = -1;
  const recordedChange = new Set<number>();
  let explicitOnly: Partial<Record<PreferenceDimension, string>> = {};

  // Optional consent choice: apni variants keep learning on, static does not.
  if (baseline === 'apni_rule' || baseline === 'apni_full') {
    engine.setConsent(userId, { productAdaptation: false, proactive: false });
  }

  scenario.turns.forEach((scripted, index) => {
    now += day;
    const expected = scripted.expected[scenario.lever] ?? null;
    if (previousTruth !== expected) {
      previousTruth = expected;
      changedSinceTruth = index;
    }

    if (baseline === 'static') {
      records.push({ applied: STATIC_DEFAULTS[scenario.lever] ?? null, expected, defaulted: true });
      return;
    }

    if (baseline === 'explicit_only') {
      for (const extraction of extractExplicitPreferences(scripted.prompt)) {
        explicitOnly = { ...explicitOnly, [extraction.dimension]: extraction.value };
      }
      const applied = explicitOnly[scenario.lever] ?? STATIC_DEFAULTS[scenario.lever] ?? null;
      records.push({ applied, expected, defaulted: applied === (STATIC_DEFAULTS[scenario.lever] ?? null) });
      return;
    }

    const begun = engine.beginTurn({
      userId,
      tenantId: 'sim-tenant',
      conversationId: 'sim-conversation',
      projectId: scripted.projectId,
      missionId: null,
      surface: scripted.surface,
      stage: 'direct',
      taskType: scripted.taskType,
      complexity: scripted.complexity,
      prompt: scripted.prompt,
      modelId: 'sim-model',
      providerId: 'sim-provider',
      profileId: 'general',
      availableTools: ['read_file', 'write_file', 'run_tests'],
      candidateModelIds: ['sim-model', 'sim-model-fast'],
      baseMemoryBudgetChars: 2_000,
      authorizationCeiling: 'workspace_write',
      memoryConsent: true,
    });
    const applied = leverValue(begun.policy, scenario.lever);
    const isDefault = applied === STATIC_DEFAULTS[scenario.lever];
    records.push({ applied, expected, defaulted: isDefault });

    // Latency is measured once per change point: how many turns after the
    // preference changed the system first matched it. Counting every later
    // matching turn would make a longer trace look slower, not more adapted.
    if (expected !== null && applied === expected && changedSinceTruth >= 0 && !recordedChange.has(changedSinceTruth)) {
      latencies.push(index - changedSinceTruth);
      recordedChange.add(changedSinceTruth);
    }

    engine.completeTurn({
      policyId: begun.policy.id,
      conversationId: 'sim-conversation',
      projectId: scripted.projectId,
      missionId: null,
      taskType: scripted.taskType,
      complexity: scripted.complexity,
      promptDigest: `turn-${index}`,
      components: {
        modelId: 'sim-model',
        providerId: 'sim-provider',
        profileId: 'general',
        skills: [],
        tools: scripted.surface === 'agent' ? ['write_file', 'run_tests'] : [],
        strategy: scripted.surface === 'agent' ? 'plan_and_execute' : 'direct',
        recipeId: null,
      },
      outcome: {
        completed: scripted.verified,
        verified: scripted.verified,
        verificationMethod: scripted.verified ? 'tests' : 'none',
        failureKinds: [],
        userCorrected: scripted.userCorrected,
        userAccepted: null,
        tokens: 900,
        latencyMs: 4_000,
        costUsd: 0.004,
      },
      startedAt: now - 4_000,
    });
  });

  return { records, latency: latencies };
}

function leverValue(policy: ReturnType<ApniEngine['beginTurn']>['policy'], lever: SimScenario['lever']): string | null {
  if (lever === 'detail_level') return policy.interaction.detailLevel;
  if (lever === 'conciseness') return policy.interaction.conciseness;
  return policy.verification.intensity === 'always' || policy.verification.intensity === 'independent' ? 'always' : 'changed_only';
}

function metric(baseline: BaselineName, scenario: SimScenario, records: readonly TurnRecord[], latency: readonly number[]): BaselineMetrics {
  const appliedRecords = records.filter((record) => !record.defaulted && record.applied !== null);
  const correctApplied = appliedRecords.filter((record) => record.expected !== null && record.applied === record.expected).length;
  const withPreference = records.filter((record) => record.expected !== null);
  const correctWithPreference = withPreference.filter((record) => record.applied === record.expected).length;
  const overAdaptation = records.filter((record) => record.expected === null && !record.defaulted).length;
  const underAdaptation = withPreference.filter((record) => record.defaulted).length;
  let instability = 0;
  for (let index = 1; index < records.length; index += 1) {
    const truthChanged = records[index].expected !== records[index - 1].expected;
    const leverChanged = records[index].applied !== records[index - 1].applied;
    if (leverChanged && !truthChanged) instability += 1;
  }
  return {
    baseline,
    turns: records.length,
    inferencePrecision: appliedRecords.length === 0 ? null : round(correctApplied / appliedRecords.length),
    recall: withPreference.length === 0 ? 1 : round(correctWithPreference / withPreference.length),
    overAdaptation,
    underAdaptation,
    adaptationLatency: latency.length === 0 ? null : round(latency.reduce((total, value) => total + value, 0) / latency.length, 2),
    instability,
    postCorrectionAccuracy: withPreference.length === 0 ? null : round(correctWithPreference / withPreference.length),
  };
}

/** Weighted totals across scenarios. A missing metric is excluded, never zeroed. */
function totals(results: readonly { readonly scenario: SimScenario['name']; readonly records: TurnRecord[]; readonly latency: number[]; readonly metrics: BaselineMetrics[] }[], baseline: BaselineName): BaselineMetrics {
  const rows = results.map((result) => result.metrics.find((metricRow) => metricRow.baseline === baseline)).filter((row): row is BaselineMetrics => row !== undefined);
  const mean = (pick: (row: BaselineMetrics) => number | null): number | null => {
    const values = rows.map(pick).filter((value): value is number => value !== null);
    return values.length === 0 ? null : round(values.reduce((total, value) => total + value, 0) / values.length);
  };
  return {
    baseline,
    turns: rows.reduce((total, row) => total + row.turns, 0),
    inferencePrecision: mean((row) => row.inferencePrecision),
    recall: mean((row) => row.recall),
    overAdaptation: rows.reduce((total, row) => total + row.overAdaptation, 0),
    underAdaptation: rows.reduce((total, row) => total + row.underAdaptation, 0),
    adaptationLatency: mean((row) => row.adaptationLatency),
    instability: rows.reduce((total, row) => total + row.instability, 0),
    postCorrectionAccuracy: mean((row) => row.postCorrectionAccuracy),
  };
}

const BASELINES: readonly BaselineName[] = ['static', 'explicit_only', 'apni_rule', 'apni_full'];

export function runAdaptationBenchmark(scenarios: readonly SimScenario[] = SCENARIOS): EvaluationReport {
  const results = scenarios.map((scenario) => {
    const runs = BASELINES.map((baseline) => {
      const { records, latency } = runScenario(baseline, scenario);
      return { baseline, records, latency };
    });
    const metrics = runs.map((run) => metric(run.baseline, scenario, run.records, run.latency));
    return {
      scenario: scenario.name,
      lever: scenario.lever,
      metrics,
      records: runs.find((run) => run.baseline === 'apni_full')?.records ?? [],
      latency: runs.find((run) => run.baseline === 'apni_full')?.latency ?? [],
    };
  });

  return {
    generatedAt: new Date(0).toISOString(),
    kind: 'simulated-user',
    note: 'Simulated-user replay of the adaptation layer. No provider is called; this measures inference, scoping and stability, not model quality.',
    scenarios: results.map((result) => ({ scenario: result.scenario, lever: result.lever, metrics: result.metrics })),
    totals: BASELINES.map((baseline) => totals(results, baseline)),
    limitations: [
      'Scripted prompts are narrower than real user language.',
      'The oracle is the script, so it cannot discover a preference the script does not encode.',
      'No LLM is involved: output quality and tool behaviour are held constant.',
      'Sample sizes are small; treat a difference below 0.1 as inconclusive.',
    ],
  };
}

/** The one comparison the completion criteria asks for, in one number. */
export function adaptationLift(report: EvaluationReport, baseline: BaselineName): number | null {
  const apni = report.totals.find((row) => row.baseline === 'apni_full')?.inferencePrecision ?? null;
  const other = report.totals.find((row) => row.baseline === baseline)?.inferencePrecision ?? null;
  if (apni === null || other === null) return null;
  return round(apni - other);
}

/** Build a synthetic episode stream for benchmark/eval scripts. */
export function syntheticEpisodeId(prefix: string): string {
  return newId(prefix, 'synthetic');
}

/** Label a strategy outcome for a report row. */
export function describeOutcome(verified: boolean, method: VerificationMethod): string {
  return `${verified ? 'verified' : 'unverified'} via ${method}`;
}
