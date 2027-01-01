/**
 * The continual harness.
 *
 * Prime Agent keeps a durable harness around the model — prompts, memories,
 * skills and sub-agent specs that survive the conversation and are improved by
 * observing it. This is the same idea, scoped to one user and stored in the
 * app's existing intelligence store.
 *
 * Two rules keep it honest:
 *
 *   - An entry is data. It carries text, a trigger and evidence, never code,
 *     never a permission, never an evaluation rule.
 *   - An entry becomes `active` only after repeated evidence. One bad run
 *     creates a visible `candidate` that is never injected.
 */

import type { ExperienceOutcome, TaskCategory } from '../types';

export type HarnessEntryKind = 'prompt' | 'memory' | 'skill' | 'subagent';

export type HarnessEntryStatus = 'candidate' | 'active' | 'retired';

/** Where an entry may apply. An empty trigger matches every run. */
export interface HarnessTrigger {
  categories?: TaskCategory[];
  tools?: string[];
  keywords?: string[];
}

/** A sub-agent spec the orchestration layer can use to spawn a specialist. */
export interface SubagentSpec {
  role: string;
  capabilities: Array<'web_search' | 'code' | 'files' | 'system' | 'memory' | 'skills'>;
  maxIterations?: number;
  /** Scope of the child's work, as one sentence. */
  brief?: string;
}

export interface HarnessEntry {
  id: string;
  scope: string;
  kind: HarnessEntryKind;
  /** Stable kebab-case handle. Unique per scope and kind. */
  name: string;
  description: string;
  /** The injected text. Bounded at write time. */
  body: string;
  trigger: HarnessTrigger;
  status: HarnessEntryStatus;
  confidence: number;
  successCount: number;
  failureCount: number;
  /** Experience ids that justify this entry. */
  evidence: string[];
  provenance: 'refine' | 'user' | 'seed';
  version: number;
  createdAt: number;
  updatedAt: number;
  retiredAt?: number | null;
  /** Present for `subagent` entries. */
  spec?: SubagentSpec | null;
}

export type HarnessVersionAction = 'create' | 'update' | 'activate' | 'retire' | 'rollback';

/**
 * Append-only history. A rollback restores the `before` content as a new
 * version instead of rewriting history, so a reader can always reconstruct how
 * the harness got to its current shape.
 */
export interface HarnessVersionRecord {
  id: string;
  scope: string;
  entryId: string;
  version: number;
  action: HarnessVersionAction;
  before: HarnessEntry | null;
  after: HarnessEntry | null;
  evidence: string[];
  note: string;
  createdAt: number;
}

export interface HarnessSelection {
  entries: HarnessEntry[];
  block: string;
  chars: number;
  counts: Record<HarnessEntryKind, number>;
}

/** A proposed change from one refinement pass. Applied by the registry only. */
export interface HarnessProposal {
  id: string;
  kind: HarnessEntryKind;
  name: string;
  description: string;
  body: string;
  trigger: HarnessTrigger;
  action: 'create' | 'update' | 'retire';
  /** Set for update/retire. */
  targetId?: string;
  evidence: string[];
  confidence: number;
  reason: string;
  spec?: SubagentSpec | null;
}

export interface RefineResult {
  proposals: HarnessProposal[];
  applied: Array<{ entry: HarnessEntry; action: HarnessVersionAction }>;
  retired: HarnessEntry[];
  /** Proposals held back below the evidence threshold. */
  deferred: HarnessProposal[];
}

/** Structural subset of a run the refiner needs. */
export interface RefineObservation {
  id: string;
  category: TaskCategory;
  outcome: ExperienceOutcome;
  feedback: 'none' | 'correction' | 'praise' | 'rejection';
  failures: number;
  tools: Array<{ name: string; status: string; errorCategory?: string; observed?: boolean }>;
  sequence: string[];
  constraints: string[];
  rlmUsed: boolean;
}
