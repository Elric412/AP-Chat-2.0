/**
 * Experience collection.
 *
 * A run becomes a structured record, not a saved transcript. The record is
 * what every later layer reads: lessons, procedures, diagnosis and policy
 * evaluation. It deliberately keeps aggregates and identifiers (tool names,
 * statuses, error categories) and only a bounded goal summary — enough to
 * learn from, not enough to leak a conversation into an aggregate.
 */

import { uuidv7 } from '../../lib/uuid';
import {
  bounded,
  categorizeGoal,
  extractConstraints,
  goalKeyFor,
} from '../text';
import { memoryLearningAllowedForScope } from '../../memory/capability';
import type {
  ExperienceOutcome,
  ExperienceOutcomeProvenance,
  ExperienceProvider,
  ExperienceTool,
  FeedbackSignal,
  IntelligenceStore,
  IntelligenceSurface,
  RunExperience,
  RunPolicyContext,
  RunSignals,
  ToolObservationState,
} from '../types';

export interface CollectInvocation {
  toolName: string;
  status: ExperienceTool['status'];
  errorCategory?: string;
  durationMs: number;
  attempts: number;
  invocationId?: string;
  /** Defaults to true except for the explicit `unobserved` status. */
  observed?: boolean;
}

export interface CollectExperienceInput {
  scope: string;
  surface: IntelligenceSurface;
  goal: string;
  provider: ExperienceProvider;
  model: string;
  startedAt: number;
  finishedAt?: number;
  outcome: ExperienceOutcome;
  verificationPassed: boolean | null;
  iterations: number;
  replans: number;
  invocations: readonly CollectInvocation[];
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  rlm: RunExperience['rlm'];
  feedback?: FeedbackSignal;
  /** Override category detection (agent mode calls are usually coding). */
  category?: RunExperience['category'];
  sensitivity?: RunExperience['sensitivity'];
  /** Harness context in force, for matched evaluation of policy changes. */
  policy?: RunPolicyContext;
  /** Recorded decision inputs, so a threshold patch can be replayed. */
  signals?: RunSignals;
  /** Provenance; callers mapping external records should set this. */
  provenance?: ExperienceOutcomeProvenance;
}

/** Schema version of records written by this module. */
export const EXPERIENCE_SCHEMA_VERSION = 2;

/** Tools whose success means the workspace changed. */
const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'run_shell', 'run_code', 'reset_sandbox']);

const KNOWN_OUTCOMES = new Set<string>(['verified', 'completed', 'failed', 'aborted', 'interrupted', 'partial', 'unknown']);

function normalizeOutcome(outcome: unknown): ExperienceOutcome {
  return typeof outcome === 'string' && KNOWN_OUTCOMES.has(outcome) ? outcome as ExperienceOutcome : 'unknown';
}

export function isObservedTool(tool: ExperienceTool): boolean {
  return tool.observed !== false && tool.status !== 'unobserved';
}

export function toolFailure(tool: ExperienceTool): boolean {
  return isObservedTool(tool) && (tool.status === 'error' || tool.status === 'timeout');
}

function observationState(tools: readonly ExperienceTool[]): ToolObservationState {
  if (tools.length === 0) return 'unobserved';
  const observed = tools.filter((tool) => tool.observed !== false && tool.status !== 'unobserved').length;
  return observed === tools.length ? 'observed' : observed === 0 ? 'unobserved' : 'partial';
}

/**
 * Validate a record at the ingestion boundary so downstream readers never have
 * to interpret contradictory or legacy data. Keeps schemaVersion 2: the new
 * fields are additive and older readers ignore them.
 */
export function normalizeExperience(experience: RunExperience): RunExperience {
  const incoming = experience as RunExperience & { outcome: unknown; tools?: unknown };
  const verificationPassed: boolean | null = experience.verificationPassed === true ? true : experience.verificationPassed === false ? false : null;
  let outcome = normalizeOutcome(incoming.outcome);
  // A verified label without a passing verification is only a completion.
  if (outcome === 'verified' && verificationPassed !== true) outcome = 'completed';
  // A failed task without a failed check keeps verification unknown unless one ran.
  const rawTools = Array.isArray(incoming.tools) ? incoming.tools as ExperienceTool[] : [];
  const tools: ExperienceTool[] = rawTools.map((tool) => {
    const unobserved = tool.status === 'unobserved';
    return {
      ...tool,
      observed: unobserved ? false : tool.observed !== false,
    };
  });
  const failures = tools.filter(toolFailure);
  const failureSignature = failures.length > 0
    ? [...new Set(failures.map((tool) => `${tool.name}:${tool.errorCategory ?? tool.status}`))].sort().join('|')
    : null;
  const toolObservations = observationState(tools);
  const legacy = experience.provenance === undefined;
  const provenance: ExperienceOutcomeProvenance = experience.provenance ?? {
    source: 'legacy',
    inferred: true,
    observedTask: true,
    toolObservations,
    verified: verificationPassed,
    ...(experience.outcome !== undefined ? { lifecycle: String(experience.outcome) } : {}),
  };
  return {
    ...experience,
    outcome,
    verificationPassed,
    toolCalls: tools.length,
    failures: failures.length,
    tools,
    sequence: tools.map((tool) => tool.name),
    failureSignature,
    ...(legacy ? { provenance } : {}),
  };
}

export function buildExperience(input: CollectExperienceInput): RunExperience {
  const tools: ExperienceTool[] = input.invocations.map((invocation) => ({
    name: invocation.toolName,
    status: invocation.status,
    ...(invocation.errorCategory ? { errorCategory: invocation.errorCategory } : {}),
    durationMs: Math.max(0, invocation.durationMs),
    attempts: Math.max(0, invocation.attempts),
    ...(invocation.invocationId ? { invocationId: invocation.invocationId } : {}),
    observed: invocation.status === 'unobserved' ? false : invocation.observed !== false,
  }));
  const failures = tools.filter(toolFailure);
  const failureSignature = failures.length > 0
    ? [...new Set(failures.map((tool) => `${tool.name}:${tool.errorCategory ?? tool.status}`))].sort().join('|')
    : null;
  const provenance: ExperienceOutcomeProvenance = input.provenance ?? {
    source: 'direct',
    inferred: false,
    observedTask: true,
    toolObservations: observationState(tools),
    verified: input.verificationPassed,
  };

  return {
    id: uuidv7(),
    scope: input.scope,
    surface: input.surface,
    createdAt: input.startedAt,
    finishedAt: input.finishedAt ?? Date.now(),
    goalKey: goalKeyFor(input.goal),
    goalSummary: bounded(input.goal, 240),
    category: input.category ?? categorizeGoal(input.goal),
    provider: input.provider,
    model: input.model,
    outcome: input.outcome,
    verificationPassed: input.verificationPassed,
    iterations: input.iterations,
    replans: input.replans,
    toolCalls: tools.length,
    failures: failures.length,
    tools,
    sequence: tools.map((tool) => tool.name),
    failureSignature,
    feedback: input.feedback ?? 'none',
    constraints: extractConstraints(input.goal),
    rlm: input.rlm,
    usage: input.usage,
    durationMs: Math.max(0, (input.finishedAt ?? Date.now()) - input.startedAt),
    sensitivity: input.sensitivity ?? (input.goal.length > 0 && /\b(password|secret|api[_ -]?key|token)\b/i.test(input.goal) ? 'sensitive' : 'normal'),
    schemaVersion: EXPERIENCE_SCHEMA_VERSION,
    ...(input.policy ? { policy: input.policy } : {}),
    ...(input.signals ? { signals: input.signals } : {}),
    provenance,
  };
}

export function touchedWorkspace(experience: RunExperience): boolean {
  return experience.tools.some((tool) => MUTATING_TOOLS.has(tool.name) && tool.status === 'success');
}

/**
 * Experience ledger: scoped read/write with retention. All reads go through
 * here so a caller cannot accidentally retrieve another scope's history.
 */
export class ExperienceLedger {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
  ) {}

  private get enabled(): boolean {
    return memoryLearningAllowedForScope(this.scope);
  }

  async record(experience: RunExperience): Promise<void> {
    if (!this.enabled) return;
    if (experience.scope !== this.scope) {
      throw new Error('Refusing to record an experience from another scope.');
    }
    await this.store.upsert('experiences', normalizeExperience(experience));
  }

  async list(): Promise<RunExperience[]> {
    if (!this.enabled) return [];
    const all = await this.store.list<RunExperience>('experiences');
    return all
      .filter((experience) => experience.scope === this.scope)
      .map(normalizeExperience)
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  async recent(limit = 40): Promise<RunExperience[]> {
    const all = await this.list();
    return all.slice(Math.max(0, all.length - limit));
  }

  async markFeedback(experienceId: string, feedback: FeedbackSignal): Promise<void> {
    if (!this.enabled) return;
    const all = await this.list();
    const experience = all.find((item) => item.id === experienceId);
    if (!experience) return;
    await this.store.upsert('experiences', { ...experience, feedback });
  }

  /** Drop experiences older than a retention window. */
  async prune(maxAgeDays = 120): Promise<number> {
    if (!this.enabled) return 0;
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const all = await this.list();
    const stale = all.filter((experience) => experience.finishedAt < cutoff);
    for (const experience of stale) await this.store.remove('experiences', experience.id);
    return stale.length;
  }
}
