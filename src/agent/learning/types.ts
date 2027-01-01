/**
 * Experience types for the agent's continual-learning layer.
 *
 * An experience is a compact, inspectable outcome record — not a transcript.
 * It captures which tools ran, how they failed, and whether the run was
 * verified, so the policy layer can learn from many runs without replaying
 * conversation text into the prompt.
 */

import type { ToolInvocationRecord } from '../types';

export type ExperienceOutcome = 'verified' | 'completed' | 'failed';

export interface ToolExperience {
  toolName: string;
  status: ToolInvocationRecord['status'];
  errorCategory?: ToolInvocationRecord['errorCategory'];
  durationMs: number;
  attempts: number;
}

export interface AgentExperience {
  id: string;
  /** Isolation boundary, e.g. `user:alice` on the server or `local` in a browser. */
  scope: string;
  /** Normalized task signature used for retrieval, never the raw prompt. */
  goalKey: string;
  goalSummary: string;
  capabilityKey: string;
  outcome: ExperienceOutcome;
  verificationPassed: boolean | null;
  iterations: number;
  dispatches: number;
  tools: ToolExperience[];
  /** Tool names in dispatch order; the source for learned transitions. */
  sequence: string[];
  failureSignature: string | null;
  createdAt: number;
  finishedAt: number;
}

export interface ExperienceStore {
  list(scope?: string): Promise<AgentExperience[]>;
  append(experience: AgentExperience): Promise<void>;
}

export interface PolicyBenchmark {
  /** Success rate of every counted tool call in the held-out slice. */
  baselineRate: number;
  /** Success rate of the tools the policy would prefer. */
  candidateRate: number;
  lift: number;
  samples: number;
  preferredTools: string[];
  passed: boolean;
}

export interface LearningAdvice {
  applied: boolean;
  sampleCount: number;
  policyVersion: string;
  preferredTools: string[];
  avoidTools: string[];
  recommendedFirst: string | null;
  notes: string[];
  /** Held-out check; null until enough experience exists to reserve a slice. */
  validation: PolicyBenchmark | null;
  /** Prompt-ready block. Empty when the policy has not earned promotion. */
  prompt: string;
}

export interface LearningRunConfig {

  store: ExperienceStore;
  scope?: string;
  /** Minimum observed calls before a tool is preferred or avoided. */
  minSamples?: number;
  /** Set false to observe only; no learned block is injected. */
  apply?: boolean;
}
