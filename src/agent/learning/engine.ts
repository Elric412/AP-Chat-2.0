/**
 * Learning engine: retrieve relevant policy before a run and record the
 * outcome after it. Recording is best-effort; a broken store must never take
 * down the agent.
 */

import { uuidv7 } from '../../lib/uuid';
import type { ToolInvocationRecord } from '../types';
import {
  adviseFromPolicy,
  benchmarkPolicy,
  buildLearnedPolicy,
} from './policy';
import type {
  AgentExperience,
  ExperienceOutcome,
  ExperienceStore,
  LearningAdvice,
  ToolExperience,
} from './types';

export interface RecordExperienceInput {
  goal: string;
  scope?: string;
  invocations: readonly ToolInvocationRecord[];
  iterations: number;
  verification?: { passed: boolean } | null;
  startedAt: number;
  finishedAt?: number;
  capabilityKey?: string;
  failureSignature?: string | null;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'your', 'you',
  'please', 'make', 'build', 'create', 'using', 'use', 'run', 'can', 'will',
]);

/** Normalize a goal into a compact, privacy-preserving retrieval key. */
export function goalKeyFor(goal: string): string {
  return [...new Set(
    (goal.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter((token) => token.length > 2 && !STOP_WORDS.has(token)),
  )].slice(0, 12).join(' ');
}

function outcomeFor(
  invocations: readonly ToolInvocationRecord[],
  verification: { passed: boolean } | null | undefined,
): ExperienceOutcome {
  if (verification) return verification.passed ? 'verified' : 'failed';
  if (invocations.some((record) => record.status === 'error' || record.status === 'timeout')) return 'failed';
  return 'completed';
}

function toolExperiences(invocations: readonly ToolInvocationRecord[]): ToolExperience[] {
  return invocations.map((record) => ({
    toolName: record.toolName,
    status: record.status,
    ...(record.errorCategory ? { errorCategory: record.errorCategory } : {}),
    durationMs: record.durationMs,
    attempts: record.attempts,
  }));
}

export class LearningEngine {
  constructor(
    private readonly store: ExperienceStore,
    private readonly options: { scope?: string; minSamples?: number; apply?: boolean; now?: () => number } = {},
  ) {}

  private get scope(): string {
    return this.options.scope ?? 'local';
  }

  async experiences(): Promise<AgentExperience[]> {
    try {
      return await this.store.list(this.scope);
    } catch {
      return [];
    }
  }

  async advise(goal: string, availableTools: readonly string[] = []): Promise<LearningAdvice> {
    const experiences = await this.experiences();
    const minSamples = this.options.minSamples ?? 3;
    // Reserve the newest slice for validation once there is enough history.
    // A policy is never injected merely because it looks plausible in-sample.
    const holdoutSize = experiences.length >= minSamples * 2
      ? Math.max(minSamples, Math.floor(experiences.length * 0.3))
      : 0;
    const training = holdoutSize > 0 ? experiences.slice(0, -holdoutSize) : experiences;
    const validation = holdoutSize > 0 ? experiences.slice(-holdoutSize) : [];
    const policy = buildLearnedPolicy(training, minSamples);
    let advice = adviseFromPolicy(policy, availableTools, this.options.apply !== false);

    if (validation.length > 0) {
      const benchmark = benchmarkPolicy(policy, validation, minSamples);
      if (advice.applied && !benchmark.passed) {
        advice = {
          ...advice,
          applied: false,
          notes: [...advice.notes, 'Held-out validation did not confirm the measured tool improvement, so this policy was not applied.'],
          prompt: '',
        };
      }
      advice = { ...advice, validation: benchmark };
    }
    return advice;
  }

  async record(input: RecordExperienceInput): Promise<AgentExperience | null> {
    try {
      const now = this.options.now ?? (() => Date.now());
      const verification = input.verification ?? null;
      const tools = toolExperiences(input.invocations);
      const failures = tools
        .filter((tool) => tool.status === 'error' || tool.status === 'timeout')
        .map((tool) => `${tool.toolName}:${tool.errorCategory ?? tool.status}`)
        .sort();
      const experience: AgentExperience = {
        id: uuidv7(),
        scope: input.scope ?? this.scope,
        goalKey: goalKeyFor(input.goal),
        goalSummary: input.goal.replace(/\s+/g, ' ').trim().slice(0, 240),
        capabilityKey: input.capabilityKey ?? [...new Set(tools.map((tool) => tool.toolName))].sort().join(','),
        outcome: outcomeFor(input.invocations, verification),
        verificationPassed: verification ? verification.passed : null,
        iterations: input.iterations,
        dispatches: input.invocations.length,
        tools,
        sequence: tools.map((tool) => tool.toolName),
        failureSignature: input.failureSignature ?? (failures.length > 0 ? failures.join('|') : null),
        createdAt: input.startedAt,
        finishedAt: input.finishedAt ?? now(),
      };
      await this.store.append(experience);
      return experience;
    } catch (error) {
      console.warn('[agent-learning] failed to record experience', error);
      return null;
    }
  }
}
