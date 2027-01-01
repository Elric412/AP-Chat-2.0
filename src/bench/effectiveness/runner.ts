/**
 * Real-provider intelligence effectiveness benchmark runner.
 *
 * Every result is produced by a live provider call and labelled real_provider.
 * Deterministic workload acceptance checks score the output; quality and cost
 * are reported separately and no blended score is computed. With no provider
 * key the runner exits non-zero and writes nothing, so no synthetic result can
 * be mistaken for a real-provider evaluation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getAdapter } from '../../adapters/registry';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { DEFAULT_RLM_BUDGET, type RlmBudget } from '../../intelligence/types';
import { planScaffoldFor } from '../../execution/effectiveness';
import { DEFAULT_HARNESS, renderHarnessBlock } from '../../intelligence/rsi/catalog';
import { planRlmDecision, planRlmExecution } from '../../intelligence/rlm/policy';
import type { ProviderId } from '../../types/models';
import type { TaskCategory } from '../../intelligence/types';
import {
  EFFECTIVENESS_WORKLOADS,
  scoreOutput,
  type BenchmarkWorkload,
  type EffectivenessDomain,
  type WorkloadScore,
} from './workloads';

export type ConfigurationId = 'baseline' | 'apni_x' | 'continual_learning' | 'rlm' | 'rsi_artifacts' | 'full_stack';

export const CONFIGURATION_IDS: readonly ConfigurationId[] = [
  'baseline',
  'apni_x',
  'continual_learning',
  'rlm',
  'rsi_artifacts',
  'full_stack',
];

export const CONFIGURATION_DESCRIPTIONS: Readonly<Record<ConfigurationId, string>> = {
  baseline: 'Static baseline; no adaptive systems. Same provider, model and parameters as every other arm.',
  apni_x: 'APNI-X planning lever: working plan seeded from the structured_decomposition scaffold (planScaffoldFor).',
  continual_learning: 'Continual Learning: validated test-first procedure steps recalled into the working plan.',
  rlm: 'RLM: strategy and guidance selected by planRlmDecision/planRlmExecution for a large multi-region task.',
  rsi_artifacts: 'RSI: harness block rendered by renderHarnessBlock from the active harness overrides.',
  full_stack: 'All four levers combined, same provider/model/parameters.',
};

const PROVIDER_KEY_ENV: Readonly<Record<string, readonly string[]>> = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  groq: ['GROQ_API_KEY'],
  cohere: ['COHERE_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  kimi: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  opencode: ['OPENCODE_API_KEY', 'OPENAI_API_KEY'],
  ollama: ['OLLAMA_API_KEY'],
};

export interface BenchmarkArgs {
  readonly provider: ProviderId;
  readonly model: string;
  readonly trials: number;
  readonly configurations: readonly ConfigurationId[];
  readonly outputPath: string;
  readonly workloadIds: readonly string[] | null;
  readonly timeoutMs: number;
}

export function resolveProviderKey(provider: ProviderId): string | null {
  if (provider === 'ollama') return process.env.OLLAMA_API_KEY ?? 'ollama';
  const names = PROVIDER_KEY_ENV[provider] ?? [`${provider.toUpperCase()}_API_KEY`];
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim().length > 0) return value.trim();
  }
  return null;
}

export function parseBenchmarkArgs(argv: readonly string[]): BenchmarkArgs {
  const read = (name: string): string | null => {
    const index = argv.indexOf(`--${name}`);
    if (index < 0) return null;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : null;
  };
  const provider = read('provider');
  const model = read('model');
  if (!provider || !model) {
    throw new Error('Both --provider and --model are required. Example: --provider openai --model gpt-4o-mini');
  }
  const trialsRaw = Number.parseInt(read('trials') ?? '1', 10);
  const trials = Number.isFinite(trialsRaw) ? Math.min(10, Math.max(1, trialsRaw)) : 1;
  const configsRaw = read('configs');
  const configurations = configsRaw
    ? configsRaw.split(',').map((value) => value.trim()).filter((value): value is ConfigurationId => CONFIGURATION_IDS.includes(value as ConfigurationId))
    : [...CONFIGURATION_IDS];
  if (configurations.length === 0) throw new Error(`No valid configuration in --configs. Valid: ${CONFIGURATION_IDS.join(', ')}`);
  const workloadsRaw = read('workloads');
  const workloadIds = workloadsRaw ? workloadsRaw.split(',').map((value) => value.trim()).filter(Boolean) : null;
  const timeoutRaw = Number.parseInt(read('timeout-ms') ?? '60000', 10);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputPath = read('out')
    ?? path.join('.agent-work', 'intelligence-effectiveness', 'benchmark-runs', `effectiveness-${stamp}.json`);
  return {
    provider: provider as ProviderId,
    model,
    trials,
    configurations,
    outputPath,
    workloadIds,
    timeoutMs: Number.isFinite(timeoutRaw) ? Math.min(180_000, Math.max(5_000, timeoutRaw)) : 60_000,
  };
}

/** System sections built from the real modules each configuration represents. */
export function configurationSections(config: ConfigurationId, workload: BenchmarkWorkload): string[] {
  const sections: string[] = [];
  const plan = planScaffoldFor('structured_decomposition');
  const procedure = planScaffoldFor('test_first_implementation');
  if ((config === 'apni_x' || config === 'full_stack') && plan) {
    sections.push(`Planning policy (structured_decomposition):\n${plan}`);
  }
  if ((config === 'continual_learning' || config === 'full_stack') && procedure) {
    sections.push(`Validated procedure (test_first_implementation, adapted from executed runs):\n${procedure}`);
  }
  if (config === 'rlm' || config === 'full_stack') {
    const rlmPlan = planRlmDecision({
      goal: workload.title,
      category: workload.category as TaskCategory,
      historyTokens: 8_000,
      externalChars: 32_000,
      largestSourceChars: 9_000,
      contextWindowTokens: 8_192,
      subcallAvailable: true,
      mode: 'chat',
      requested: 'auto',
      sourceCount: 4,
      independentRegions: 4,
      crossRegionDependencies: 1,
      uncertainty: 0.6,
      complexity: 'high',
    });
    const execution = planRlmExecution({ strategy: rlmPlan.strategy, budget: DEFAULT_RLM_BUDGET as RlmBudget });
    const guidance = execution.guidance.join(' ');
    sections.push(`Recursive problem-solving strategy (${execution.strategy}): ${guidance}`);
  }
  if (config === 'rsi_artifacts' || config === 'full_stack') {
    const harness = renderHarnessBlock(
      {
        ...DEFAULT_HARNESS,
        verificationEmphasis: true,
        toolUseEmphasis: true,
        contextGuidance: true,
        repeatAdviceAt: 1,
        preferredTools: [],
        strategies: [],
      },
      { category: workload.category as TaskCategory },
    );
    if (harness.trim().length > 0) sections.push(`Harness policy:\n${harness}`);
  }
  return sections;
}

export interface TrialRecord {
  readonly configuration: ConfigurationId;
  readonly workloadId: string;
  readonly domain: EffectivenessDomain;
  readonly trial: number;
  readonly passed: boolean;
  readonly score: number;
  readonly checks: WorkloadScore['checks'];
  readonly outputChars: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly latencyMs: number;
  readonly error: string | null;
}

export interface ConfigurationSummary {
  readonly configuration: ConfigurationId;
  readonly description: string;
  readonly trials: number;
  readonly failures: number;
  readonly quality: { readonly meanAcceptanceScore: number; readonly passRate: number; readonly byDomain: Readonly<Record<string, number>> };
  readonly efficiency: { readonly meanInputTokens: number | null; readonly meanOutputTokens: number | null; readonly meanTotalTokens: number | null; readonly meanLatencyMs: number };
  readonly costUsd: null;
  readonly comparisonToBaseline: { readonly qualityLift: number | null; readonly totalTokenRatio: number | null; readonly latencyRatio: number | null } | null;
}

export interface BenchmarkReport {
  readonly schemaVersion: 1;
  readonly evidenceClass: 'real_provider';
  readonly method: string;
  readonly caveats: readonly string[];
  readonly provider: ProviderId;
  readonly model: string;
  readonly parameters: { readonly temperature: number; readonly maxOutputTokens: null; readonly thinkingEnabled: false };
  readonly trials: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly configurations: readonly ConfigurationSummary[];
  readonly trialsDetail: readonly TrialRecord[];
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('benchmark call timed out'));
      return;
    }
    const onAbort = (): void => reject(new Error('benchmark call timed out'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function runSingleCall(input: {
  readonly provider: ProviderId;
  readonly model: string;
  readonly apiKey: string;
  readonly system: string;
  readonly workload: BenchmarkWorkload;
  readonly timeoutMs: number;
}): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null }> {
  const adapter = getAdapter(input.provider);
  if (!adapter) throw new Error(`No adapter registered for provider "${input.provider}".`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const stream = adapter.stream(input.apiKey, {
      model: input.model,
      messages: [
        { role: 'system', content: [{ type: 'text', text: input.system }] },
        { role: 'user', content: [{ type: 'text', text: input.workload.prompt }] },
      ],
      parameters: {
        ...DEFAULT_PARAMETERS,
        temperature: 0,
        maxOutputTokens: input.workload.maxOutputTokens,
        thinkingEnabled: false,
      },
      signal: controller.signal,
      webSearchEnabled: false,
      toolChoice: 'none',
    });
    const consume = async (): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null }> => {
      let text = '';
      let usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;
      for await (const event of stream) {
        if (event.type === 'delta_text' && event.content) text += event.content;
        else if (event.type === 'usage' && event.usage) {
          usage = {
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            totalTokens: event.usage.totalTokens,
          };
        } else if (event.type === 'error') {
          throw new Error(event.error?.message ?? `${input.provider} returned a stream error`);
        }
      }
      return { text, usage };
    };
    return await abortable(consume(), controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(4));
}

export async function runEffectivenessBenchmark(args: BenchmarkArgs, log: (line: string) => void = () => undefined): Promise<BenchmarkReport> {
  const apiKey = resolveProviderKey(args.provider);
  if (!apiKey) {
    const names = PROVIDER_KEY_ENV[args.provider] ?? [`${args.provider.toUpperCase()}_API_KEY`];
    throw new Error(
      `No API key found for provider "${args.provider}". Set one of ${names.join(', ')}. No results were written; synthetic results are never substituted for real-provider evidence.`,
    );
  }
  const workloads = args.workloadIds
    ? EFFECTIVENESS_WORKLOADS.filter((workload) => args.workloadIds?.includes(workload.id))
    : EFFECTIVENESS_WORKLOADS;
  if (workloads.length === 0) throw new Error('No matching workloads selected.');
  if (args.provider === 'ollama') {
    try {
      if (!await getAdapter('ollama')?.validateKey(apiKey)) throw new Error('Ollama daemon is not reachable.');
    } catch (error) {
      throw new Error(`Ollama is not available: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (getAdapter(args.provider) && await getAdapter(args.provider)?.validateKey(apiKey) === false) {
    // Invalid keys still produce provider errors per call; record them as failures rather than aborting the whole run.
    log(`Warning: provider "${args.provider}" rejected key validation; calls will be attempted and failures recorded.`);
  }

  const startedAt = Date.now();
  const records: TrialRecord[] = [];
  for (const configuration of args.configurations) {
    for (let trial = 0; trial < args.trials; trial += 1) {
      for (const workload of workloads) {
        const sections = configurationSections(configuration, workload);
        const system = [
          'You are a precise assistant. Follow the requested output format exactly.',
          ...sections,
        ].join('\n\n');
        const callStarted = Date.now();
        try {
          const result = await runSingleCall({ provider: args.provider, model: args.model, apiKey, system, workload, timeoutMs: args.timeoutMs });
          const score = scoreOutput(workload, result.text);
          records.push({
            configuration,
            workloadId: workload.id,
            domain: workload.domain,
            trial,
            passed: score.passed,
            score: score.score,
            checks: score.checks,
            outputChars: result.text.length,
            inputTokens: result.usage?.inputTokens ?? null,
            outputTokens: result.usage?.outputTokens ?? null,
            totalTokens: result.usage?.totalTokens ?? null,
            latencyMs: Date.now() - callStarted,
            error: null,
          });
          log(`${configuration} ${workload.id} trial ${trial + 1}: score ${score.score.toFixed(2)}`);
        } catch (error) {
          records.push({
            configuration,
            workloadId: workload.id,
            domain: workload.domain,
            trial,
            passed: false,
            score: 0,
            checks: [],
            outputChars: 0,
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            latencyMs: Date.now() - callStarted,
            error: error instanceof Error ? error.message : String(error),
          });
          log(`${configuration} ${workload.id} trial ${trial + 1}: ERROR ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  const summarize = (configuration: ConfigurationId): ConfigurationSummary => {
    const rows = records.filter((record) => record.configuration === configuration);
    const okRows = rows.filter((record) => record.error === null);
    const byDomain: Record<string, number> = {};
    for (const domain of [...new Set(rows.map((row) => row.domain))]) {
      const domainRows = rows.filter((row) => row.domain === domain);
      byDomain[domain] = Number((domainRows.reduce((total, row) => total + row.score, 0) / Math.max(1, domainRows.length)).toFixed(4));
    }
    return {
      configuration,
      description: CONFIGURATION_DESCRIPTIONS[configuration],
      trials: rows.length,
      failures: rows.length - okRows.length,
      quality: {
        meanAcceptanceScore: mean(rows.map((row) => row.score)) ?? 0,
        passRate: rows.length === 0 ? 0 : Number((rows.filter((row) => row.passed).length / rows.length).toFixed(4)),
        byDomain,
      },
      efficiency: {
        meanInputTokens: mean(rows.map((row) => row.inputTokens).filter((value): value is number => value !== null)),
        meanOutputTokens: mean(rows.map((row) => row.outputTokens).filter((value): value is number => value !== null)),
        meanTotalTokens: mean(rows.map((row) => row.totalTokens).filter((value): value is number => value !== null)),
        meanLatencyMs: mean(rows.map((row) => row.latencyMs)) ?? 0,
      },
      costUsd: null,
      comparisonToBaseline: null,
    };
  };

  const baseSummaries = args.configurations.map(summarize);
  const baseline = baseSummaries.find((summary) => summary.configuration === 'baseline') ?? null;
  const configurations = baseSummaries.map((summary): ConfigurationSummary => {
    if (!baseline || summary.configuration === 'baseline') return summary;
    const baseTokens = baseline.efficiency.meanTotalTokens;
    const summaryTokens = summary.efficiency.meanTotalTokens;
    return {
      ...summary,
      comparisonToBaseline: {
        qualityLift: Number((summary.quality.meanAcceptanceScore - baseline.quality.meanAcceptanceScore).toFixed(4)),
        totalTokenRatio: baseTokens && baseTokens > 0 && summaryTokens !== null ? Number((summaryTokens / baseTokens).toFixed(3)) : null,
        latencyRatio: baseline.efficiency.meanLatencyMs > 0
          ? Number((summary.efficiency.meanLatencyMs / baseline.efficiency.meanLatencyMs).toFixed(3))
          : null,
      },
    };
  });

  const report: BenchmarkReport = {
    schemaVersion: 1,
    evidenceClass: 'real_provider',
    method: 'Each configuration runs the same provider, model, temperature (0) and workload prompts. The only difference is the system section(s) built from the real planning, procedural, RLM and RSI harness modules. Outputs are scored by deterministic acceptance checks per workload; no model judge is used.',
    caveats: [
      'These are live provider calls; no synthetic or recorded responses are included.',
      'This benchmark measures single-turn configuration guidance, not the full multi-step agent executor.',
      'Quality and efficiency are reported separately; no blended score is computed.',
      'Cost is not computed because provider pricing is not applied in this runner; token counts and latency are recorded.',
    ],
    provider: args.provider,
    model: args.model,
    parameters: { temperature: 0, maxOutputTokens: null, thinkingEnabled: false },
    trials: args.trials,
    startedAt,
    finishedAt: Date.now(),
    configurations,
    trialsDetail: records,
  };
  fs.mkdirSync(path.dirname(args.outputPath), { recursive: true });
  fs.writeFileSync(args.outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}
