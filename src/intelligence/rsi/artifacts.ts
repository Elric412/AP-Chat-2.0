/**
 * Versioned improvement artifacts and the activation pipeline.
 *
 * A candidate proposal is not an improvement until it is an artifact with an
 * owner, an active version, a runtime consumer and a rollback path. This module
 * is the one writer of `artifacts` and `activations` records:
 *
 *   stage (validate, version) → evaluate (record checks) → activate (gated by
 *   risk class and validation) → rollback (restore previous active version)
 *
 * Enforced here, not by convention:
 *   - unknown, unsupported or class-D targets are refused;
 *   - class-C source patches are stored as reviewable patches (`review_required`)
 *     and can never become active runtime artifacts automatically;
 *   - a class-A/B artifact cannot activate without a passing validation that
 *     includes every required test from its target;
 *   - class-B activation requires an approver unless the caller's policy
 *     explicitly permits auto-promotion and the target is not security critical;
 *   - versions are monotonic per target and rollback restores the previous
 *     active version instead of deleting history.
 */

import { z } from 'zod';
import { uuidv7 } from '../../lib/uuid';
import type {
  AppliedArtifactRef,
  IntelligenceStore,
  PolicyPatch,
  TaskCategory,
} from '../types';
import {
  PROTECTED_SOURCE_SCOPES,
  requireImprovementTarget,
  type ChangeRiskClass,
  type ImprovementArtifactType,
  type ImprovementTargetSpec,
} from './targets';
import { containsUnsafeInstruction, validatePatch } from './catalog';

/* ── Payload contracts (parsed at the boundary) ─────────────────────────── */

const categorySchema = z.enum(['coding', 'research', 'analysis', 'writing', 'data', 'ops', 'conversation']);

const taskCategoriesSchema = z.array(categorySchema).max(7).optional();

const instructionPayloadSchema = z.object({
  kind: z.literal('instruction'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i),
  text: z.string().trim().min(15).max(320),
  categories: taskCategoriesSchema,
  tools: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
}).strict();

const contextCategoryOverrideSchema = z.object({
  recallMaxChars: z.number().int().min(240).max(4000).optional(),
  includeFacts: z.boolean().optional(),
  includeLessons: z.boolean().optional(),
  includeProcedures: z.boolean().optional(),
}).strict();

const contextPolicyPayloadSchema = z.object({
  kind: z.literal('context_policy'),
  recallMaxChars: z.number().int().min(240).max(4000).optional(),
  includeFacts: z.boolean().optional(),
  includeLessons: z.boolean().optional(),
  includeProcedures: z.boolean().optional(),
  categoryOverrides: z.record(categorySchema, contextCategoryOverrideSchema).optional(),
  compilationMode: z.enum(['baseline', 'leanness', 'evidence_heavy']).optional(),
  optionalShare: z.number().min(0.3).max(1).optional(),
  retrievalLimit: z.number().int().min(1).max(24).optional(),
}).strict();

const rlmPolicyPayloadSchema = z.object({
  kind: z.literal('rlm_policy'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i).optional(),
  pressureThresholdOffset: z.number().min(-0.2).max(0.3).optional(),
  maxDepth: z.number().int().min(1).max(3).optional(),
  maxCalls: z.number().int().min(4).max(64).optional(),
  maxModelCalls: z.number().int().min(1).max(16).optional(),
  decompose: z.enum(['auto', 'single_source', 'multi_source']).optional(),
}).strict();

const verificationPolicyPayloadSchema = z.object({
  kind: z.literal('verification_policy'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i).optional(),
  mode: z.enum(['strict', 'post_edit_check', 'evidence_first']),
  requireEvidenceBeforeClaim: z.boolean().optional(),
  categories: taskCategoriesSchema,
}).strict();

const planningPolicyPayloadSchema = z.object({
  kind: z.literal('planning_policy'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i).optional(),
  strategy: z.enum([
    'direct_execution',
    'structured_decomposition',
    'detailed_planning',
    'plan_and_execute',
    'test_first_implementation',
    'investigation_first_debugging',
    'research_first_solving',
    'incremental_implementation',
    'independent_review',
    'replanning_after_evidence',
  ]),
  categories: taskCategoriesSchema,
  note: z.string().trim().max(240).optional(),
}).strict();

const skillDefinitionPayloadSchema = z.object({
  kind: z.literal('skill_definition'),
  name: z.string().trim().min(2).max(64).regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i),
  description: z.string().trim().min(10).max(240),
  instructions: z.string().trim().min(40).max(8000),
  triggers: z.array(z.string().trim().min(2).max(80)).max(16).optional(),
  categories: taskCategoriesSchema,
  capabilities: z.array(z.enum(['sandbox', 'web_search', 'memory'])).max(3).optional(),
}).strict();

const workflowRecipePayloadSchema = z.object({
  kind: z.literal('workflow_recipe'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i).optional(),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().min(8).max(240),
  steps: z.array(z.string().trim().min(4).max(240)).min(2).max(12),
  categories: taskCategoriesSchema,
  tools: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
}).strict();

const researchStrategyPayloadSchema = z.object({
  kind: z.literal('research_strategy'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i),
  instructions: z.string().trim().min(20).max(600),
  maxQueries: z.number().int().min(1).max(12).optional(),
  requireSourceOpen: z.boolean().optional(),
  sourceDiversity: z.enum(['low', 'medium', 'high']).optional(),
  verifyCitations: z.boolean().optional(),
  categories: taskCategoriesSchema,
}).strict();

const routingRecommendationPayloadSchema = z.object({
  kind: z.literal('routing_recommendation'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i),
  category: categorySchema.optional(),
  preferredModels: z.array(z.string().trim().min(1).max(120)).max(6).optional(),
  avoidModels: z.array(z.string().trim().min(1).max(120)).max(6).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
  notes: z.string().trim().max(320).optional(),
}).strict();

const swarmRecipePayloadSchema = z.object({
  kind: z.literal('swarm_recipe'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i),
  specialists: z.array(z.string().trim().min(2).max(80)).min(1).max(8).optional(),
  maxAgents: z.number().int().min(1).max(12).optional(),
  requireSynthesis: z.boolean().optional(),
  instructions: z.string().trim().max(600).optional(),
  categories: taskCategoriesSchema,
}).strict();

const metaPolicyPayloadSchema = z.object({
  kind: z.literal('meta_policy'),
  id: z.string().trim().min(2).max(64).regex(/^[a-z0-9:_-]+$/i).optional(),
  minOccurrences: z.number().int().min(2).max(8).optional(),
  canaryShare: z.number().min(0.1).max(0.5).optional(),
  populationSize: z.number().int().min(2).max(12).optional(),
  evolutionBudget: z.number().int().min(2).max(24).optional(),
  prioritizationWeights: z.object({
    frequency: z.number().min(0).max(1).optional(),
    severity: z.number().min(0).max(1).optional(),
    impact: z.number().min(0).max(1).optional(),
    confidence: z.number().min(0).max(1).optional(),
    cost: z.number().min(0).max(1).optional(),
  }).strict().optional(),
  // Any attempt to redefine evaluation rules or gates is rejected by `.strict()`.
}).strict();

const sourcePatchPayloadSchema = z.object({
  kind: z.literal('source_patch'),
  summary: z.string().trim().min(10).max(400),
  files: z.array(z.string().trim().min(1).max(240)).min(1).max(20),
  patch: z.string().trim().min(10).max(80_000),
  tests: z.array(z.string().trim().min(2).max(160)).min(1).max(20),
  hypothesis: z.string().trim().max(320).optional(),
}).strict();

const behaviorPatchPayloadSchema = z.object({
  kind: z.literal('behavior_patch'),
  patch: z.custom<PolicyPatch>(
    (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
    'behavior_patch requires a PolicyPatch object',
  ),
}).strict();

const payloadSchemas: Record<ImprovementArtifactType, z.ZodTypeAny> = {
  behavior_patch: behaviorPatchPayloadSchema,
  instruction: instructionPayloadSchema,
  context_policy: contextPolicyPayloadSchema,
  rlm_policy: rlmPolicyPayloadSchema,
  verification_policy: verificationPolicyPayloadSchema,
  skill_definition: skillDefinitionPayloadSchema,
  workflow_recipe: workflowRecipePayloadSchema,
  research_strategy: researchStrategyPayloadSchema,
  routing_recommendation: routingRecommendationPayloadSchema,
  swarm_recipe: swarmRecipePayloadSchema,
  meta_policy: metaPolicyPayloadSchema,
  planning_policy: planningPolicyPayloadSchema,
  source_patch: sourcePatchPayloadSchema,
};

export interface InstructionPayload {
  kind: 'instruction';
  id: string;
  text: string;
  categories?: TaskCategory[];
  tools?: string[];
}

export interface ContextCategoryOverride {
  recallMaxChars?: number;
  includeFacts?: boolean;
  includeLessons?: boolean;
  includeProcedures?: boolean;
}

export interface ContextPolicyPayload {
  kind: 'context_policy';
  recallMaxChars?: number;
  includeFacts?: boolean;
  includeLessons?: boolean;
  includeProcedures?: boolean;
  categoryOverrides?: Partial<Record<TaskCategory, ContextCategoryOverride>>;
  compilationMode?: 'baseline' | 'leanness' | 'evidence_heavy';
  optionalShare?: number;
  retrievalLimit?: number;
}

export interface RlmPolicyPayload {
  kind: 'rlm_policy';
  id?: string;
  pressureThresholdOffset?: number;
  maxDepth?: number;
  maxCalls?: number;
  maxModelCalls?: number;
  decompose?: 'auto' | 'single_source' | 'multi_source';
}

export interface VerificationPolicyPayload {
  kind: 'verification_policy';
  id?: string;
  mode: 'strict' | 'post_edit_check' | 'evidence_first';
  requireEvidenceBeforeClaim?: boolean;
  categories?: TaskCategory[];
}

export interface SkillDefinitionPayload {
  kind: 'skill_definition';
  name: string;
  description: string;
  instructions: string;
  triggers?: string[];
  categories?: TaskCategory[];
  capabilities?: Array<'sandbox' | 'web_search' | 'memory'>;
}

export interface WorkflowRecipePayload {
  kind: 'workflow_recipe';
  id?: string;
  name: string;
  description: string;
  steps: string[];
  categories?: TaskCategory[];
  tools?: string[];
}

export interface ResearchStrategyPayload {
  kind: 'research_strategy';
  id: string;
  instructions: string;
  maxQueries?: number;
  requireSourceOpen?: boolean;
  sourceDiversity?: 'low' | 'medium' | 'high';
  verifyCitations?: boolean;
  categories?: TaskCategory[];
}

export interface RoutingRecommendationPayload {
  kind: 'routing_recommendation';
  id: string;
  category?: TaskCategory;
  preferredModels?: string[];
  avoidModels?: string[];
  reasoningEffort?: 'low' | 'medium' | 'high';
  notes?: string;
}

export interface SwarmRecipePayload {
  kind: 'swarm_recipe';
  id: string;
  specialists?: string[];
  maxAgents?: number;
  requireSynthesis?: boolean;
  instructions?: string;
  categories?: TaskCategory[];
}

export interface MetaPolicyPayload {
  kind: 'meta_policy';
  id?: string;
  minOccurrences?: number;
  canaryShare?: number;
  populationSize?: number;
  evolutionBudget?: number;
  prioritizationWeights?: {
    frequency?: number;
    severity?: number;
    impact?: number;
    confidence?: number;
    cost?: number;
  };
}

export interface PlanningPolicyPayload {
  kind: 'planning_policy';
  id?: string;
  strategy: 'direct_execution' | 'structured_decomposition' | 'detailed_planning' | 'plan_and_execute' | 'test_first_implementation' | 'investigation_first_debugging' | 'research_first_solving' | 'incremental_implementation' | 'independent_review' | 'replanning_after_evidence';
  categories?: TaskCategory[];
  note?: string;
}

export interface SourcePatchPayload {
  kind: 'source_patch';
  summary: string;
  files: string[];
  patch: string;
  tests: string[];
  hypothesis?: string;
}

export interface BehaviorPatchPayload {
  kind: 'behavior_patch';
  patch: PolicyPatch;
}

export type ImprovementArtifactPayload =
  | BehaviorPatchPayload
  | InstructionPayload
  | ContextPolicyPayload
  | RlmPolicyPayload
  | VerificationPolicyPayload
  | SkillDefinitionPayload
  | WorkflowRecipePayload
  | ResearchStrategyPayload
  | RoutingRecommendationPayload
  | SwarmRecipePayload
  | MetaPolicyPayload
  | PlanningPolicyPayload
  | SourcePatchPayload;

export type ArtifactStatus =
  | 'staged'
  | 'active'
  | 'superseded'
  | 'rolled_back'
  | 'rejected'
  | 'evaluation_failed'
  | 'review_required';

export interface ArtifactValidation {
  passed: boolean;
  method: string;
  checks: string[];
  evaluatedAt: number;
  evaluatorDigest: string;
  evaluationId: string | null;
  score: number | null;
  reason: string;
  interval?: [number, number];
  samples?: number;
}

export interface ArtifactProvenance {
  candidateId: string | null;
  hypothesisId: string | null;
  origin: 'heuristic' | 'reflective' | 'evolutionary' | 'apni' | 'meta' | 'manual';
  parentIds: string[];
  generation: number;
  weaknessId: string | null;
  evidenceIds: string[];
}

export interface ImprovementArtifact {
  id: string;
  scope: string;
  targetId: string;
  type: ImprovementArtifactType;
  version: number;
  payload: ImprovementArtifactPayload;
  checksum: string;
  riskClass: ChangeRiskClass;
  status: ArtifactStatus;
  validation: ArtifactValidation | null;
  provenance: ArtifactProvenance;
  createdAt: number;
  updatedAt: number;
  activatedAt: number | null;
  rolledBackAt: number | null;
  supersedes: string | null;
  note: string;
}

export interface ArtifactDraft {
  targetId: string;
  type: ImprovementArtifactType;
  payload: ImprovementArtifactPayload;
  provenance?: Partial<ArtifactProvenance>;
  note?: string;
}

export interface ActivationRecord {
  id: string;
  scope: string;
  targetId: string;
  artifactId: string;
  artifactVersion: number;
  previousArtifactId: string | null;
  action: 'activate' | 'rollback' | 'reject';
  activatedBy: string | null;
  reason: string;
  consumers: string[];
  at: number;
  checksum: string;
  evaluationId: string | null;
}

export interface ActivationOutcome {
  artifact: ImprovementArtifact;
  previous: ImprovementArtifact | null;
  activation: ActivationRecord;
  idempotent: boolean;
}

export interface ArtifactParseResult {
  ok: true;
  payload: ImprovementArtifactPayload;
}

export interface ArtifactParseFailure {
  ok: false;
  problem: string;
}

export type ArtifactResult = ArtifactParseResult | ArtifactParseFailure;

function canonicalize(value: ImprovementArtifactPayload): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === 'object') {
      const record = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) out[key] = sort(record[key]);
      return out;
    }
    return input;
  };
  return JSON.stringify(sort(value));
}

export function artifactChecksum(targetId: string, type: ImprovementArtifactType, payload: ImprovementArtifactPayload): string {
  const text = `${targetId}|${type}|${canonicalize(payload)}`;
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function allStrings(payload: ImprovementArtifactPayload): string[] {
  switch (payload.kind) {
    case 'instruction':
      return [payload.text];
    case 'verification_policy':
      return [payload.mode];
    case 'skill_definition':
      return [payload.name, payload.description, payload.instructions];
    case 'workflow_recipe':
      return [payload.name, payload.description, ...payload.steps];
    case 'research_strategy':
      return [payload.instructions];
    case 'routing_recommendation':
      return [payload.notes ?? ''];
    case 'swarm_recipe':
      return [payload.instructions ?? ''];
    case 'planning_policy':
      return [payload.strategy, payload.note ?? ''];
    case 'source_patch':
      return [payload.summary, payload.patch, payload.hypothesis ?? ''];
    case 'behavior_patch':
      return typeof payload.patch.value === 'string' ? [payload.patch.value] : [];
    default:
      return [];
  }
}

export function protectedSourcePathProblem(files: readonly string[]): string | null {
  for (const raw of files) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (normalized.includes('..') || normalized.startsWith('/')) {
      return `source patch path escapes the workspace: ${raw}`;
    }
    for (const scope of PROTECTED_SOURCE_SCOPES) {
      if (
        normalized === scope
        || normalized.startsWith(scope)
        || normalized.includes(`/${scope}`)
      ) {
        return `source patch may not touch protected scope "${scope}": ${raw}`;
      }
    }
  }
  return null;
}

/** Parse untrusted payload input into a typed artifact payload. */
export function parseArtifactPayload(type: ImprovementArtifactType, raw: unknown): ArtifactResult {
  const schema = payloadSchemas[type];
  if (!schema) return { ok: false, problem: `Unknown artifact type "${String(type)}".` };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      problem: `${type} payload invalid${first ? ` at ${first.path.join('.') || 'root'}: ${first.message}` : ''}.`,
    };
  }
  const payload = parsed.data as ImprovementArtifactPayload;
  if (payload.kind === 'behavior_patch') {
    const problem = validatePatch(payload.patch);
    if (problem) return { ok: false, problem };
  }
  if (payload.kind === 'source_patch') {
    const problem = protectedSourcePathProblem(payload.files);
    if (problem) return { ok: false, problem };
  }
  for (const text of allStrings(payload)) {
    if (containsUnsafeInstruction(text)) {
      return { ok: false, problem: `${type} contains an instruction that violates harness safety boundaries.` };
    }
  }
  return { ok: true, payload };
}

export class ArtifactRegistry {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async list(): Promise<ImprovementArtifact[]> {
    const rows = await this.store.list<ImprovementArtifact>('artifacts');
    return rows
      .filter((row) => row.scope === this.scope)
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  async listForTarget(targetId: string): Promise<ImprovementArtifact[]> {
    return (await this.list()).filter((row) => row.targetId === targetId);
  }

  async get(id: string): Promise<ImprovementArtifact | null> {
    return (await this.list()).find((row) => row.id === id) ?? null;
  }

  async activeFor(targetId: string): Promise<ImprovementArtifact | null> {
    const active = (await this.listForTarget(targetId)).filter((row) => row.status === 'active');
    return active.sort((left, right) => right.version - left.version)[0] ?? null;
  }

  async activeAll(): Promise<ImprovementArtifact[]> {
    const rows = (await this.list()).filter((row) => row.status === 'active');
    return rows.sort((left, right) => left.targetId.localeCompare(right.targetId));
  }

  async activeRefs(): Promise<AppliedArtifactRef[]> {
    return (await this.activeAll()).map((artifact) => ({
      artifactId: artifact.id,
      targetId: artifact.targetId,
      version: artifact.version,
      type: artifact.type,
      checksum: artifact.checksum,
    }));
  }

  async activations(targetId?: string): Promise<ActivationRecord[]> {
    const rows = await this.store.list<ActivationRecord>('activations');
    return rows
      .filter((row) => row.scope === this.scope)
      .filter((row) => !targetId || row.targetId === targetId)
      .sort((left, right) => left.at - right.at);
  }

  async findDuplicate(targetId: string, checksum: string): Promise<ImprovementArtifact | null> {
    const rows = await this.listForTarget(targetId);
    return rows.find((row) => row.checksum === checksum && row.status !== 'rolled_back' && row.status !== 'rejected') ?? null;
  }

  /**
   * Validate and stage a new artifact version.
   *
   * Refuses unknown/unsupported targets, class-D infrastructure, duplicate
   * payloads, wrong payload types for the target, and invalid payloads.
   */
  async stage(draft: ArtifactDraft): Promise<ImprovementArtifact> {
    const target: ImprovementTargetSpec = requireImprovementTarget(draft.targetId);
    if (!target.supported || target.riskClass === 'D' || target.activation === 'forbidden') {
      throw new Error(
        `Target "${draft.targetId}" is protected or unsupported: ${target.unsupportedReason ?? 'candidates may not modify it'}.`,
      );
    }
    if (!target.allowedChangeTypes.includes(draft.type)) {
      throw new Error(
        `Target "${draft.targetId}" does not allow artifact type "${draft.type}" (allowed: ${target.allowedChangeTypes.join(', ')}).`,
      );
    }
    const parsed = parseArtifactPayload(draft.type, draft.payload);
    if (!parsed.ok) throw new Error(parsed.problem);

    const checksum = artifactChecksum(draft.targetId, draft.type, parsed.payload);
    const duplicate = await this.findDuplicate(draft.targetId, checksum);
    if (duplicate) {
      throw new Error(`Duplicate: an identical ${draft.type} artifact already exists for ${draft.targetId} (${duplicate.id}).`);
    }

    const existing = await this.listForTarget(draft.targetId);
    const version = existing.reduce((max, row) => Math.max(max, row.version), 0) + 1;
    const now = this.now();
    const active = existing.find((row) => row.status === 'active') ?? null;
    const artifact: ImprovementArtifact = {
      id: uuidv7(),
      scope: this.scope,
      targetId: draft.targetId,
      type: draft.type,
      version,
      payload: parsed.payload,
      checksum,
      riskClass: target.riskClass,
      status: target.activation === 'review_patch' ? 'review_required' : 'staged',
      validation: null,
      provenance: {
        candidateId: draft.provenance?.candidateId ?? null,
        hypothesisId: draft.provenance?.hypothesisId ?? null,
        origin: draft.provenance?.origin ?? 'manual',
        parentIds: [...(draft.provenance?.parentIds ?? [])],
        generation: draft.provenance?.generation ?? 0,
        weaknessId: draft.provenance?.weaknessId ?? null,
        evidenceIds: [...(draft.provenance?.evidenceIds ?? [])].slice(0, 20),
      },
      createdAt: now,
      updatedAt: now,
      activatedAt: null,
      rolledBackAt: null,
      supersedes: active?.id ?? null,
      note: draft.note ?? '',
    };
    await this.store.upsert('artifacts', artifact);
    return artifact;
  }

  /** Record independent validation evidence for a staged artifact. */
  async recordEvaluation(artifactId: string, validation: ArtifactValidation): Promise<ImprovementArtifact> {
    const artifact = await this.get(artifactId);
    if (!artifact) throw new Error(`Unknown artifact: ${artifactId}`);
    const target = requireImprovementTarget(artifact.targetId);
    if (artifact.status === 'review_required') {
      // Reviewable patches are never activated by validation results.
      const updated: ImprovementArtifact = {
        ...artifact,
        validation,
        updatedAt: this.now(),
        note: validation.passed ? 'Patch validated; awaiting human review.' : 'Patch validation failed.',
      };
      await this.store.upsert('artifacts', updated);
      return updated;
    }
    const missing = target.requiredTests.filter((test) => !validation.checks.includes(test));
    const passed = validation.passed
      && validation.evaluatorDigest.length > 0
      && missing.length === 0
      && artifact.riskClass !== 'D';
    const next: ImprovementArtifact = {
      ...artifact,
      validation: { ...validation, passed, reason: missing.length > 0 ? `${validation.reason}; missing required checks: ${missing.join(', ')}` : validation.reason },
      status: passed ? 'staged' : 'evaluation_failed',
      updatedAt: this.now(),
    };
    await this.store.upsert('artifacts', next);
    return next;
  }

  /**
   * Activate a validated artifact.
   *
   * Class A may activate automatically when `allowAuto` is set (the user has
   * enabled automatic activation) or when a human approver is named. Class B
   * needs a human approver unless `allowAutoB` is set by an explicit policy,
   * and always needs staged rollout evidence. Class C/D never auto-activate.
   */
  async activate(
    artifactId: string,
    options: { approvedBy?: string | null; allowAuto?: boolean; allowAutoB?: boolean; reason?: string } = {},
  ): Promise<ActivationOutcome> {
    const artifact = await this.get(artifactId);
    if (!artifact) throw new Error(`Unknown artifact: ${artifactId}`);
    const target = requireImprovementTarget(artifact.targetId);
    if (target.riskClass === 'D' || !target.supported) {
      throw new Error(`Refusing to activate protected or unsupported target "${artifact.targetId}".`);
    }
    if (target.riskClass === 'C' || target.activation === 'review_patch') {
      throw new Error('Class C artifacts are reviewable patches only; activate them through code review and CI, never at runtime.');
    }
    if (artifact.status === 'active') {
      const existing = (await this.activations(artifact.targetId))
        .filter((row) => row.artifactId === artifact.id && row.action === 'activate')
        .pop();
      if (!existing) throw new Error(`Active artifact ${artifact.id} has no activation record.`);
      const previous = existing.previousArtifactId
        ? await this.get(existing.previousArtifactId)
        : null;
      return { artifact, previous, activation: existing, idempotent: true };
    }
    if (artifact.status === 'rolled_back' || artifact.status === 'rejected') {
      throw new Error(`Refusing to activate a ${artifact.status} artifact.`);
    }
    if (artifact.status === 'evaluation_failed') {
      throw new Error('Refusing to activate an artifact whose validation failed.');
    }
    const validation = artifact.validation;
    if (!validation || !validation.passed) {
      throw new Error('Refusing to activate without a passing independent validation.');
    }
    const missing = target.requiredTests.filter((test) => !validation.checks.includes(test));
    if (missing.length > 0) {
      throw new Error(`Required validation checks are missing: ${missing.join(', ')}.`);
    }
    const approvedBy = options.approvedBy?.trim() || null;
    if (artifact.riskClass === 'B') {
      const autoB = options.allowAutoB === true && target.approval !== 'ci_and_human';
      if (!approvedBy && !autoB) {
        throw new Error('Class B artifacts need human approval (or an explicit auto-promote policy) before activation.');
      }
      if (!validation.checks.includes('staged-rollout')) {
        throw new Error('Class B activation requires staged-rollout validation evidence.');
      }
    }
    if (artifact.riskClass === 'A' && !approvedBy && !options.allowAuto) {
      throw new Error('Class A activation needs either a human approver or an enabled automatic-activation policy.');
    }

    const previous = await this.activeFor(artifact.targetId);
    const now = this.now();
    if (previous && previous.id !== artifact.id) {
      await this.store.upsert('artifacts', {
        ...previous,
        status: 'superseded',
        updatedAt: now,
      });
    }
    const activated: ImprovementArtifact = {
      ...artifact,
      status: 'active',
      activatedAt: now,
      rolledBackAt: null,
      updatedAt: now,
    };
    await this.store.upsert('artifacts', activated);
    const activation: ActivationRecord = {
      id: uuidv7(),
      scope: this.scope,
      targetId: artifact.targetId,
      artifactId: artifact.id,
      artifactVersion: artifact.version,
      previousArtifactId: previous?.id ?? null,
      action: 'activate',
      activatedBy: approvedBy ?? (options.allowAuto || options.allowAutoB ? 'policy:auto' : null),
      reason: options.reason ?? `Activated version ${artifact.version} for ${artifact.targetId}`,
      consumers: [...target.runtimeConsumers],
      at: now,
      checksum: artifact.checksum,
      evaluationId: validation.evaluationId,
    };
    await this.store.upsert('activations', activation);
    return { artifact: activated, previous, activation, idempotent: false };
  }

  /** Restore the artifact that was active before the current one, if any. */
  async rollback(
    targetId: string,
    reason: string,
    rolledBackBy: string | null = null,
  ): Promise<{ rolledBack: ImprovementArtifact; restored: ImprovementArtifact | null; activation: ActivationRecord }> {
    const target = requireImprovementTarget(targetId);
    const active = await this.activeFor(targetId);
    if (!active) throw new Error(`Target "${targetId}" has no active artifact to roll back.`);
    const history = await this.activations(targetId);
    const lastActivation = [...history].reverse().find(
      (row) => row.action === 'activate' && row.artifactId === active.id,
    );
    const previousId = lastActivation?.previousArtifactId ?? null;
    const now = this.now();
    const rolledBack: ImprovementArtifact = {
      ...active,
      status: 'rolled_back',
      rolledBackAt: now,
      updatedAt: now,
    };
    await this.store.upsert('artifacts', rolledBack);

    let restored: ImprovementArtifact | null = null;
    if (previousId) {
      const candidate = await this.get(previousId);
      if (candidate && candidate.status !== 'rejected' && candidate.status !== 'rolled_back') {
        restored = {
          ...candidate,
          status: 'active',
          activatedAt: now,
          rolledBackAt: null,
          updatedAt: now,
        };
        await this.store.upsert('artifacts', restored);
      }
    }
    const activation: ActivationRecord = {
      id: uuidv7(),
      scope: this.scope,
      targetId,
      artifactId: active.id,
      artifactVersion: active.version,
      previousArtifactId: restored?.id ?? null,
      action: 'rollback',
      activatedBy: rolledBackBy,
      reason,
      consumers: [...target.runtimeConsumers],
      at: now,
      checksum: active.checksum,
      evaluationId: active.validation?.evaluationId ?? null,
    };
    await this.store.upsert('activations', activation);
    return { rolledBack, restored, activation };
  }

  async reject(artifactId: string, reason: string): Promise<ImprovementArtifact> {
    const artifact = await this.get(artifactId);
    if (!artifact) throw new Error(`Unknown artifact: ${artifactId}`);
    if (artifact.status === 'active') {
      throw new Error('An active artifact must be rolled back, not rejected.');
    }
    const next: ImprovementArtifact = {
      ...artifact,
      status: 'rejected',
      updatedAt: this.now(),
      note: reason,
    };
    await this.store.upsert('artifacts', next);
    return next;
  }
}
