/**
 * Unified execution contract.
 *
 * One immutable contract is resolved when a logical run begins and consumed by
 * every execution surface (Chat, Agent, Research, Swarm, background jobs,
 * Intelligence OS missions). It composes the existing authorities rather than
 * replacing them:
 *
 *   - identity        -> HarnessContext (trusted runtime init)
 *   - mode policy     -> ResolvedTurnPolicy (src/lib/mode-runtime)
 *   - personalization -> compilePersonalization (src/personalization)
 *   - memory          -> MemoryPolicy (src/memory/policy)
 *   - capabilities    -> PermissionEnvelope semantics + host/model capabilities
 *   - budget          -> MODE_BUDGETS + RunBudgetPolicy
 *   - learning        -> derived from mode + memory consent
 *   - cancellation    -> scoped group + parent linkage
 *   - verification    -> VerificationPolicy
 *   - APNI adaptation -> constrained, narrowing-only composition of the
 *                        compiled APNI policy snapshot
 *
 * APNI is an adaptation layer, never an authority. Its input is validated and
 * composed here: it can withhold a tool or shrink a budget, never add a tool,
 * raise a budget, bypass approval or widen consent. `off`, `shadow` and
 * `advisory` observe without changing execution authority.
 *
 * The contract is immutable for the life of the logical run. Children receive
 * an attenuated copy; authority only narrows.
 */

import type { HarnessContext } from '../harness/types';
import type { InteractionMode, TurnBudgetCaps, TurnNotice } from '../lib/interaction-modes';
import type { ModeRuntime, ResolvedTurnPolicy, ExecutionTarget, PolicyTool, TurnPolicyIntelligence } from '../lib/mode-runtime';
import type { MemoryPolicy, MemoryPolicySnapshot } from '../memory/policy';
import type { CompiledPersonalization, PersonalizationInput } from '../personalization/personalization';
import type { EffectKind } from '../execution/types';
import type { RunBudgetPolicy, RunKind } from '../server/runtime/run-lifecycle';
import type { VerificationPolicy } from '../agent/gym/types';

export const CONTRACT_SCHEMA_VERSION = 4;
export const CONTRACT_VERSION = 'execution-contract/4';

export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

// ─── Surface identity ───────────────────────────────────────────────────

/**
 * Interaction surface, distinct from mode and from the execution target.
 * `mode` is the runtime profile (chat/agent/research/swarm); `surface` is the
 * user-visible execution entry point (a background job runs the agent runtime
 * on the `job` surface). Target (browser/server) is transport, never surface.
 */
export type ExecutionSurface = 'chat' | 'agent' | 'research' | 'swarm' | 'job' | 'mission';

const EXECUTION_SURFACES: ReadonlySet<string> = new Set(['chat', 'agent', 'research', 'swarm', 'job', 'mission']);

export function isExecutionSurface(value: unknown): value is ExecutionSurface {
  return typeof value === 'string' && EXECUTION_SURFACES.has(value);
}

export function surfaceForMode(mode: InteractionMode): ExecutionSurface {
  return mode;
}

// ─── Personalization snapshot ───────────────────────────────────────────

export interface PersonalizationSnapshot {
  readonly text: string;
  readonly instructions: string;
  readonly directive: string;
  readonly scope: 'conversation' | 'global' | 'none';
  readonly chars: number;
  readonly hash: string;
}

export function hashString(value: string): string {
  // FNV-1a 32-bit, deterministic and dependency-free.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function personalizationSnapshotFrom(compiled: CompiledPersonalization): PersonalizationSnapshot {
  const hash = hashString(`${compiled.scope}\u0000${compiled.text}`);
  return Object.freeze({
    text: compiled.text,
    instructions: compiled.instructions,
    directive: compiled.directive,
    scope: compiled.scope,
    chars: compiled.chars,
    hash,
  });
}

// ─── Capability envelope ────────────────────────────────────────────────

export interface CapabilityEnvelope {
  readonly maxEffect: EffectKind;
  readonly tools: readonly string[];
  readonly resources: readonly string[];
  readonly allowDelegation: boolean;
  readonly maxChildAgents: number;
  readonly maxChildDepth: number;
  readonly maxParallelism: number;
  readonly requireApproval: readonly string[];
  readonly hostCapabilities: readonly string[];
  readonly modelCapabilities: readonly string[];
}

// ─── Execution budget ───────────────────────────────────────────────────

export interface ExecutionBudget {
  readonly maxIterations: number;
  readonly maxToolCalls: number;
  readonly maxTotalTokens: number;
  readonly idleMs: number;
  readonly softMs: number;
  readonly graceMs: number;
  readonly maxParallelism: number;
  readonly maxChildAgents: number;
}

// ─── Learning eligibility ───────────────────────────────────────────────

export interface LearningEligibility {
  readonly observe: boolean;
  readonly retrieve: boolean;
  readonly recordExperience: boolean;
  readonly extractLessons: boolean;
  readonly personalizedRsi: boolean;
}

// ─── Cancellation scope ─────────────────────────────────────────────────

export interface CancellationScope {
  readonly groupId: string;
  readonly parentRunId: string | null;
  readonly childRunIds: readonly string[];
}

// ─── APNI adaptation ────────────────────────────────────────────────────

export type ApniAdaptationMode = 'off' | 'shadow' | 'advisory' | 'adaptive';

export type ApniLeverName =
  | 'directive'
  | 'memory_budget'
  | 'tool_withholding'
  | 'tool_ordering'
  | 'context_retrieval'
  | 'model_route'
  | 'rlm_strategy'
  | 'skills'
  | 'planning'
  | 'verification'
  | 'delegation';

export type ApniLeverDecision = 'applied' | 'advisory' | 'not_applied' | 'not_supported';

export interface ApniAdaptationEntry {
  readonly lever: ApniLeverName;
  readonly decision: ApniLeverDecision;
  readonly detail: string;
}

export interface ApniContextAdaptationSnapshot {
  readonly learned: boolean;
  readonly memoryBudgetMultiplier: number;
  readonly sourcePriority: readonly string[];
  readonly sourceWeights: Readonly<Record<string, number>>;
  readonly memoryUtility: number | null;
  readonly depthCap: 'shallow' | 'standard' | 'deep';
  readonly note: string;
}

export interface ApniRlmAdaptationSnapshot {
  readonly mode: 'off' | 'available' | 'recommended';
  readonly strategy: string;
  readonly reason: string;
  readonly thresholdOffset: number;
}

export interface ApniModelDecision {
  readonly recommendedModelId: string | null;
  readonly decision: ApniLeverDecision;
  readonly reason: string;
}

export interface ApniVerificationAdaptationSnapshot {
  readonly intensity: string;
  readonly preferredMethod: string;
  readonly requireIndependentReview: boolean;
  readonly applied: boolean;
  readonly detail: string;
}

export interface ApniDelegationAdaptationSnapshot {
  readonly recommendation: string;
  readonly applied: boolean;
  readonly detail: string;
}

export interface ApniAdaptationState {
  readonly enabled: boolean;
  readonly mode: ApniAdaptationMode;
  readonly policyId: string | null;
  readonly policyFingerprint: string | null;
  readonly surface: ExecutionSurface;
  readonly surfaceIdentity: string | null;
  readonly taskType: string | null;
  readonly complexity: 'low' | 'medium' | 'high' | null;
  readonly baselineMemoryBudgetChars: number | null;
  readonly memoryBudgetChars: number | null;
  readonly withheldTools: readonly string[];
  readonly recommendedTools: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly directive: string;
  readonly contextAdvice: ApniContextAdaptationSnapshot | null;
  readonly rlm: ApniRlmAdaptationSnapshot | null;
  readonly model: ApniModelDecision;
  readonly planStrategy: string | null;
  readonly verificationAdaptation: ApniVerificationAdaptationSnapshot | null;
  readonly delegation: ApniDelegationAdaptationSnapshot | null;
  readonly adaptations: readonly ApniAdaptationEntry[];
  readonly fingerprint: string;
}

/** Typed adaptation request passed from the APNI bridge into contract resolution. */
export interface ApniAdaptationInput {
  readonly enabled: boolean;
  readonly mode: ApniAdaptationMode;
  readonly policyId: string | null;
  readonly policyFingerprint: string | null;
  readonly surface?: ExecutionSurface;
  readonly surfaceIdentity?: string;
  readonly taskType?: string;
  readonly complexity?: 'low' | 'medium' | 'high';
  readonly directive: string;
  readonly withheldTools: readonly string[];
  readonly recommendedTools: readonly string[];
  readonly recommendedSkills?: readonly string[];
  readonly memoryBudgetChars: number | null;
  /** False when the runtime has no memory-recall path on this surface. */
  readonly memoryBudgetSupported?: boolean;
  /** False when the runtime does not apply context retrieval advice. */
  readonly contextAdviceSupported?: boolean;
  /** False when the runtime has no skill-selection consumer on this surface. */
  readonly skillsSupported?: boolean;
  readonly recommendedModelId: string | null;
  readonly contextAdvice?: {
    readonly learned: boolean;
    readonly memoryBudgetMultiplier: number;
    readonly sourcePriority: readonly string[];
    readonly sourceWeights: Readonly<Record<string, number>>;
    readonly memoryUtility: number | null;
    readonly depthCap: 'shallow' | 'standard' | 'deep';
    readonly note: string;
  } | null;
  readonly rlmRecommendation?: {
    readonly mode: 'off' | 'available' | 'recommended';
    readonly strategy: string;
    readonly reason: string;
    readonly thresholdOffset: number;
  } | null;
  /** True only when the host's existing model-routing policy permits a switch. */
  readonly allowModelRecommendation?: boolean;
  readonly currentModelId?: string | null;
  /** True only when the runtime can consume the RLM strategy recommendation. */
  readonly rlmSupported?: boolean;
  /** Planning workflow selection; applied only in adaptive mode. */
  readonly planStrategy?: string | null;
  /** Preferred verification method; the contract may only raise its policy. */
  readonly verification?: {
    readonly intensity: string;
    readonly preferredMethod: string;
    readonly requireIndependentReview: boolean;
  } | null;
  /** Delegation guidance; the contract may only narrow its ceilings. */
  readonly delegationRecommendation?: string | null;
}

// ─── Resolved execution contract ────────────────────────────────────────

export interface ResolvedExecutionContract {
  readonly schemaVersion: number;
  readonly contractVersion: string;
  readonly policyVersion: string;
  readonly fingerprint: string;
  readonly createdAt: number;
  readonly identity: HarnessContext;
  readonly mode: InteractionMode;
  readonly runtime: ModeRuntime;
  readonly surface: ExecutionSurface;
  readonly target: ExecutionTarget;
  readonly turnPolicy: ResolvedTurnPolicy;
  readonly personalization: PersonalizationSnapshot;
  readonly memory: MemoryPolicy;
  readonly memoryPolicySnapshot: MemoryPolicySnapshot;
  /** Effective character budget for memory recall; null means the caller default. */
  readonly memoryBudgetChars: number | null;
  readonly capabilities: CapabilityEnvelope;
  readonly budget: ExecutionBudget;
  readonly learning: LearningEligibility;
  readonly verification: VerificationPolicy;
  readonly cancellation: CancellationScope;
  readonly apni: ApniAdaptationState;
  readonly notices: readonly TurnNotice[];
}

// ─── Resolution input ───────────────────────────────────────────────────

export interface ResolveExecutionContractInput {
  readonly identity: HarnessContext;
  readonly mode: InteractionMode;
  readonly target: ExecutionTarget;
  /** Explicit interaction surface. Defaults to the mode when omitted. */
  readonly surface?: ExecutionSurface;
  readonly agentMode?: boolean;
  readonly webSearchEnabled?: boolean;
  readonly sandboxEnabled?: boolean;
  readonly memoryEnabled?: boolean;
  /** Versioned immutable snapshot of effective user memory preferences. */
  readonly memoryPolicySnapshot?: MemoryPolicySnapshot;
  /** Validated user memory preferences; conservative defaults when omitted. */
  readonly memoryPreferences?: Partial<import('../memory/policy').MemoryPreferences>;
  readonly intelligence?: TurnPolicyIntelligence;
  readonly offeredTools?: readonly PolicyTool[];
  readonly ptcIsolation?: boolean;
  readonly compiledPersonalization?: CompiledPersonalization;
  readonly personalizationInput?: PersonalizationInput;
  readonly runKind?: RunKind;
  readonly runBudget?: RunBudgetPolicy;
  readonly hostCapabilities?: readonly string[];
  readonly modelCapabilities?: readonly string[];
  readonly maxParallelism?: number;
  readonly maxChildAgents?: number;
  readonly maxChildDepth?: number;
  readonly parentRunId?: string | null;
  readonly groupId?: string;
  readonly maxEffect?: EffectKind;
  readonly resources?: readonly string[];
  readonly requireApproval?: readonly string[];
  /** Baseline memory character budget from user/deployment config. */
  readonly memoryBudgetChars?: number | null;
  /** Constrained APNI adaptation to compose against the baseline. */
  readonly apni?: ApniAdaptationInput | null;
  readonly createdAt?: number;
  readonly policyVersion?: string;
}

// ─── Deep freeze ────────────────────────────────────────────────────────

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const child = record[key];
    if (child && typeof child === 'object' && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && !Object.isFrozen(item)) deepFreeze(item);
    }
  }
  return Object.freeze(value);
}

// ─── Deterministic serialization for fingerprints ───────────────────────

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** Policy-relevant projection used for fingerprinting and integrity checks. */
function fingerprintParts(contract: ResolvedExecutionContract): unknown {
  return {
    schema: contract.schemaVersion,
    contractVersion: contract.contractVersion,
    policyVersion: contract.policyVersion,
    mode: contract.mode,
    runtime: contract.runtime,
    surface: contract.surface,
    target: contract.target,
    identity: {
      tenantId: contract.identity.tenantId,
      userId: contract.identity.userId,
      workspaceId: contract.identity.workspaceId,
      conversationId: contract.identity.conversationId,
      sessionId: contract.identity.sessionId,
      runId: contract.identity.runId,
      agentId: contract.identity.agentId,
      surface: contract.identity.surface,
      mode: contract.identity.mode,
      workspaceRevision: contract.identity.workspaceRevision,
      correlationId: contract.identity.correlationId,
    },
    turnPolicy: {
      execution: contract.turnPolicy.execution,
      intelligence: contract.turnPolicy.intelligence,
      memory: contract.turnPolicy.memory,
      permissions: contract.turnPolicy.permissions,
      budgets: contract.turnPolicy.budgets,
      verification: contract.turnPolicy.verification,
    },
    personalization: contract.personalization.hash,
    memory: contract.memory,
    memoryPolicySnapshot: contract.memoryPolicySnapshot,
    memoryBudgetChars: contract.memoryBudgetChars,
    capabilities: contract.capabilities,
    budget: contract.budget,
    learning: contract.learning,
    verification: contract.verification,
    cancellation: {
      groupId: contract.cancellation.groupId,
      parentRunId: contract.cancellation.parentRunId,
    },
    apni: {
      enabled: contract.apni.enabled,
      mode: contract.apni.mode,
      policyId: contract.apni.policyId,
      policyFingerprint: contract.apni.policyFingerprint,
      surface: contract.apni.surface,
      surfaceIdentity: contract.apni.surfaceIdentity,
      taskType: contract.apni.taskType,
      complexity: contract.apni.complexity,
      baselineMemoryBudgetChars: contract.apni.baselineMemoryBudgetChars,
      memoryBudgetChars: contract.apni.memoryBudgetChars,
      withheldTools: contract.apni.withheldTools,
      recommendedTools: contract.apni.recommendedTools,
      recommendedSkills: contract.apni.recommendedSkills,
      directive: contract.apni.directive,
      contextAdvice: contract.apni.contextAdvice,
      rlm: contract.apni.rlm,
      model: contract.apni.model,
      planStrategy: contract.apni.planStrategy,
      verificationAdaptation: contract.apni.verificationAdaptation,
      delegation: contract.apni.delegation,
      adaptations: contract.apni.adaptations,
      fingerprint: contract.apni.fingerprint,
    },
  };
}

export function contractFingerprint(contract: ResolvedExecutionContract): string {
  return hashString(stableStringify(fingerprintParts(contract)));
}

// ─── Validation ─────────────────────────────────────────────────────────

const MEMORY_FLAGS: readonly (keyof MemoryPolicy)[] = [
  'recallAllowed',
  'contextInjectionAllowed',
  'memoryToolsAllowed',
  'writesAllowed',
  'compactionWritesAllowed',
  'learnedMemoryAllowed',
  'experienceCollectionAllowed',
  'lessonExtractionAllowed',
  'personalizedRsiAllowed',
  'autoLearnAllowed',
  'profileInjectionAllowed',
  'deepLearningAllowed',
  'dreamAllowed',
  'dreamSynthesisAllowed',
  'dreamModelSynthesisAllowed',
];

const LEARNING_FLAGS: readonly (keyof LearningEligibility)[] = [
  'observe',
  'retrieve',
  'recordExperience',
  'extractLessons',
  'personalizedRsi',
];

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new ContractError(`Contract ${field} is required.`);
  return value;
}

function requireNonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ContractError(`Contract ${field} must be a non-negative number.`);
  }
  return value;
}

export function validateExecutionContract(contract: ResolvedExecutionContract): void {
  if (contract.schemaVersion !== CONTRACT_SCHEMA_VERSION) {
    throw new ContractError(`Unsupported contract schema version: ${contract.schemaVersion}`);
  }
  requireString(contract.fingerprint, 'fingerprint');
  if (!contract.identity || !contract.identity.tenantId || !contract.identity.userId || !contract.identity.runId) {
    throw new ContractError('Contract identity is incomplete.');
  }
  if (!isExecutionSurface(contract.surface)) {
    throw new ContractError(`Contract surface is invalid: ${String(contract.surface)}`);
  }
  if (contract.runtime !== contract.turnPolicy.runtime) {
    throw new ContractError('Contract runtime must match turn policy runtime.');
  }
  if (contract.mode !== contract.turnPolicy.mode) {
    throw new ContractError('Contract mode must match turn policy mode.');
  }
  if (contract.target !== contract.turnPolicy.target) {
    throw new ContractError('Contract target must match turn policy target.');
  }
  // Capability monotonicity against the effective turn policy.
  for (const tool of contract.capabilities.tools) {
    if (!contract.turnPolicy.permissions.allowedTools.includes(tool)) {
      throw new ContractError(`Capability tool ${tool} is not allowed by turn policy.`);
    }
    if (contract.apni.withheldTools.includes(tool)) {
      throw new ContractError(`Withheld tool ${tool} cannot be authorized by the contract.`);
    }
  }
  const allowed = new Set(contract.capabilities.tools);
  for (const name of contract.capabilities.requireApproval) {
    if (!allowed.has(name)) throw new ContractError(`Approval-required tool ${name} is not authorized.`);
  }
  for (const name of contract.turnPolicy.permissions.requireApproval) {
    if (!contract.turnPolicy.permissions.allowedTools.includes(name)) {
      throw new ContractError(`${name} requires approval but is not allowed.`);
    }
  }
  for (const resource of contract.capabilities.resources) {
    if (typeof resource !== 'string' || resource.length === 0) throw new ContractError('Capability resources must be non-empty strings.');
  }
  if (contract.apni.recommendedTools.some((tool) => !allowed.has(tool))) {
    throw new ContractError('APNI recommended tools must be a subset of the effective authorized tools.');
  }
  if (contract.apni.recommendedTools.some((tool) => contract.apni.withheldTools.includes(tool))) {
    throw new ContractError('APNI cannot recommend a tool it withheld.');
  }
  requireNonNegative(contract.budget.maxIterations, 'budget.maxIterations');
  requireNonNegative(contract.budget.maxToolCalls, 'budget.maxToolCalls');
  requireNonNegative(contract.budget.maxTotalTokens, 'budget.maxTotalTokens');
  requireNonNegative(contract.budget.maxParallelism, 'budget.maxParallelism');
  requireNonNegative(contract.budget.maxChildAgents, 'budget.maxChildAgents');
  requireNonNegative(contract.budget.idleMs, 'budget.idleMs');
  requireNonNegative(contract.budget.softMs, 'budget.softMs');
  requireNonNegative(contract.budget.graceMs, 'budget.graceMs');
  requireNonNegative(contract.capabilities.maxChildAgents, 'capabilities.maxChildAgents');
  requireNonNegative(contract.capabilities.maxChildDepth, 'capabilities.maxChildDepth');
  requireNonNegative(contract.capabilities.maxParallelism, 'capabilities.maxParallelism');
  // Memory policy snapshot integrity & non-widening invariants.
  if (!isMemoryPolicySnapshot(contract.memoryPolicySnapshot)) {
    throw new ContractError('Contract memoryPolicySnapshot is missing or invalid.');
  }
  if (!contract.memoryPolicySnapshot.enabled && contract.memory.recallAllowed) {
    throw new ContractError('Memory recall cannot be allowed when memoryPolicySnapshot.enabled is false.');
  }
  if (!contract.memoryPolicySnapshot.autoLearn && contract.memory.autoLearnAllowed) {
    throw new ContractError('Auto-learn cannot be allowed when memoryPolicySnapshot.autoLearn is false.');
  }
  if (!contract.memoryPolicySnapshot.deepLearning && contract.memory.deepLearningAllowed) {
    throw new ContractError('Deep learning cannot be allowed when memoryPolicySnapshot.deepLearning is false.');
  }
  if (!contract.memoryPolicySnapshot.injectProfile && contract.memory.profileInjectionAllowed) {
    throw new ContractError('Profile injection cannot be allowed when memoryPolicySnapshot.injectProfile is false.');
  }
  if (!contract.memoryPolicySnapshot.dreamEnabled && contract.memory.dreamAllowed) {
    throw new ContractError('Dream cannot be allowed when memoryPolicySnapshot.dreamEnabled is false.');
  }
  if (!contract.memoryPolicySnapshot.dreamSynthesis && contract.memory.dreamSynthesisAllowed) {
    throw new ContractError('Dream synthesis cannot be allowed when memoryPolicySnapshot.dreamSynthesis is false.');
  }
  if (!contract.memoryPolicySnapshot.dreamModelSynthesis && contract.memory.dreamModelSynthesisAllowed) {
    throw new ContractError('Dream model synthesis cannot be allowed when memoryPolicySnapshot.dreamModelSynthesis is false.');
  }
  // Memory budget invariants: APNI may only narrow the baseline budget.
  if (contract.memoryBudgetChars !== null) {
    requireNonNegative(contract.memoryBudgetChars, 'memoryBudgetChars');
  }
  if (contract.apni.memoryBudgetChars !== null) {
    requireNonNegative(contract.apni.memoryBudgetChars, 'apni.memoryBudgetChars');
    if (contract.memoryBudgetChars === null || contract.apni.memoryBudgetChars > contract.memoryBudgetChars) {
      throw new ContractError('APNI memory budget cannot exceed the effective baseline budget.');
    }
  }
  if (contract.apni.baselineMemoryBudgetChars !== null && contract.memoryBudgetChars !== null) {
    requireNonNegative(contract.apni.baselineMemoryBudgetChars, 'apni.baselineMemoryBudgetChars');
    if (contract.memoryBudgetChars > contract.apni.baselineMemoryBudgetChars) {
      throw new ContractError('Effective memory budget cannot exceed the baseline budget.');
    }
  }
  if (contract.apni.mode !== 'adaptive' && contract.apni.withheldTools.length > 0) {
    throw new ContractError('Only adaptive APNI mode may withhold tools.');
  }
  if (contract.apni.planStrategy !== null) {
    if (contract.apni.mode !== 'adaptive') throw new ContractError('Only adaptive APNI mode may select a planning workflow.');
    if (!VALID_PLAN_STRATEGIES.has(contract.apni.planStrategy)) {
      throw new ContractError(`Contract planning strategy is invalid: ${contract.apni.planStrategy}`);
    }
  }
  if (contract.apni.verificationAdaptation?.applied && contract.apni.mode !== 'adaptive') {
    throw new ContractError('Only adaptive APNI mode may raise verification.');
  }
  if (contract.apni.delegation?.applied) {
    if (contract.apni.mode !== 'adaptive') throw new ContractError('Only adaptive APNI mode may narrow delegation.');
    if (contract.budget.maxParallelism > 1 || contract.budget.maxChildAgents > 1) {
      throw new ContractError('Sequential delegation adaptation must cap parallelism and child agents at one.');
    }
  }
  // Learning implies memory consent.
  if (contract.learning.recordExperience && !contract.memory.writesAllowed) {
    throw new ContractError('Learning cannot be enabled when memory writes are disabled.');
  }
  if (contract.learning.personalizedRsi && !contract.memory.personalizedRsiAllowed) {
    throw new ContractError('Personalized RSI cannot be enabled when memory disallows it.');
  }
  for (const flag of MEMORY_FLAGS) {
    if (typeof contract.memory[flag] !== 'boolean') throw new ContractError(`Contract memory.${flag} must be boolean.`);
  }
  // Memory preferences can never widen above their prerequisites.
  if (contract.memory.autoLearnAllowed && !contract.memory.writesAllowed) {
    throw new ContractError('Automatic learning requires memory writes.');
  }
  if (contract.memory.deepLearningAllowed && !contract.memory.autoLearnAllowed) {
    throw new ContractError('Deep learning requires automatic learning.');
  }
  if (contract.memory.profileInjectionAllowed && !contract.memory.recallAllowed) {
    throw new ContractError('Profile injection requires memory recall.');
  }
  if (contract.memory.dreamAllowed && !contract.memory.recallAllowed) {
    throw new ContractError('Dream requires memory recall.');
  }
  if (contract.memory.dreamSynthesisAllowed && !contract.memory.dreamAllowed) {
    throw new ContractError('Dream synthesis requires Dream.');
  }
  if (contract.memory.dreamModelSynthesisAllowed && !contract.memory.dreamSynthesisAllowed) {
    throw new ContractError('Dream model synthesis requires Dream synthesis.');
  }
  for (const flag of LEARNING_FLAGS) {
    if (typeof contract.learning[flag] !== 'boolean') throw new ContractError(`Contract learning.${flag} must be boolean.`);
  }
  if (!contract.cancellation.groupId) {
    throw new ContractError('Cancellation group id is required.');
  }
  if (contract.cancellation.parentRunId && contract.cancellation.parentRunId === contract.identity.runId) {
    throw new ContractError('Contract parentRunId cannot equal runId.');
  }
  if (!Object.isFrozen(contract)) {
    throw new ContractError('Contract must be frozen.');
  }
}

// ─── Learning derivation ────────────────────────────────────────────────

function deriveLearning(
  mode: InteractionMode,
  memory: MemoryPolicy,
  intelligenceEnabled: boolean,
): LearningEligibility {
  const agentIntelligence = mode === 'agent' && intelligenceEnabled;
  return {
    observe: memory.recallAllowed,
    retrieve: memory.learnedMemoryAllowed,
    recordExperience: memory.experienceCollectionAllowed && agentIntelligence,
    extractLessons: memory.lessonExtractionAllowed && agentIntelligence,
    personalizedRsi: memory.personalizedRsiAllowed && agentIntelligence,
  };
}

// ─── APNI composition ───────────────────────────────────────────────────

function emptyApniState(input: ResolveExecutionContractInput, surface: ExecutionSurface, baselineBudget: number | null): ApniAdaptationState {
  const state = {
    enabled: false,
    mode: 'off' as const,
    policyId: null,
    policyFingerprint: null,
    surface,
    surfaceIdentity: null,
    taskType: null,
    complexity: null,
    baselineMemoryBudgetChars: baselineBudget,
    memoryBudgetChars: null,
    withheldTools: [] as string[],
    recommendedTools: [] as string[],
    recommendedSkills: [] as string[],
    directive: '',
    contextAdvice: null,
    rlm: null,
    model: { recommendedModelId: null, decision: 'not_applied' as ApniLeverDecision, reason: 'APNI is not enabled for this run.' },
    planStrategy: null,
    verificationAdaptation: null,
    delegation: null,
    adaptations: [] as ApniAdaptationEntry[],
  };
  return deepFreeze({ ...state, fingerprint: apniFingerprint(state) });
}

function apniFingerprint(state: Omit<ApniAdaptationState, 'fingerprint'>): string {
  return `apni_${hashString(stableStringify({
    enabled: state.enabled,
    mode: state.mode,
    policyId: state.policyId,
    policyFingerprint: state.policyFingerprint,
    surface: state.surface,
    surfaceIdentity: state.surfaceIdentity,
    taskType: state.taskType,
    complexity: state.complexity,
    baselineMemoryBudgetChars: state.baselineMemoryBudgetChars,
    memoryBudgetChars: state.memoryBudgetChars,
    withheldTools: state.withheldTools,
    recommendedTools: state.recommendedTools,
    recommendedSkills: state.recommendedSkills,
    directive: state.directive,
    contextAdvice: state.contextAdvice,
    rlm: state.rlm,
    model: state.model,
    planStrategy: state.planStrategy,
    verificationAdaptation: state.verificationAdaptation,
    delegation: state.delegation,
    adaptations: state.adaptations,
  }))}`;
}

interface ApniCompositionResult {
  readonly state: ApniAdaptationState;
  readonly allowedTools: readonly string[];
  readonly requireApproval: readonly string[];
  readonly deniedTools: readonly { readonly name: string; readonly reason: string }[];
  readonly memoryBudgetChars: number | null;
  readonly verification: VerificationPolicy;
  readonly maxParallelismCap: number | null;
  readonly maxChildAgentsCap: number | null;
  readonly maxChildDepthCap: number | null;
  readonly turnPolicyChanged: boolean;
}

const VALID_PLAN_STRATEGIES: ReadonlySet<string> = new Set([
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
]);

function composeApni(
  input: ResolveExecutionContractInput,
  turnPolicy: ResolvedTurnPolicy,
  surface: ExecutionSurface,
): ApniCompositionResult {
  const baselineBudget = input.memoryBudgetChars !== undefined ? input.memoryBudgetChars : null;
  const adaptation = input.apni ?? null;
  if (!adaptation || !adaptation.enabled || adaptation.mode === 'off' || adaptation.policyId === null) {
    return {
      state: emptyApniState(input, surface, baselineBudget),
      allowedTools: turnPolicy.permissions.allowedTools,
      requireApproval: turnPolicy.permissions.requireApproval,
      deniedTools: turnPolicy.permissions.deniedTools,
      memoryBudgetChars: baselineBudget,
      verification: turnPolicy.verification,
      maxParallelismCap: null,
      maxChildAgentsCap: null,
      maxChildDepthCap: null,
      turnPolicyChanged: false,
    };
  }

  const adaptations: ApniAdaptationEntry[] = [];
  const learnedActive = adaptation.mode === 'adaptive';
  const baselineAllowed = [...turnPolicy.permissions.allowedTools];
  const effectiveAllowedSet = new Set(baselineAllowed);
  const withheldApplied: string[] = [];
  const extraDenied: { name: string; reason: string }[] = [];
  let allowedChanged = false;

  // Tool withholding: narrow only, adaptive mode only.
  const requestedWithheld = [...new Set(adaptation.withheldTools)];
  if (requestedWithheld.length > 0) {
    if (!learnedActive) {
      adaptations.push({ lever: 'tool_withholding', decision: 'not_applied', detail: `${adaptation.mode} mode observes without changing tool authority.` });
    } else {
      for (const name of requestedWithheld) {
        if (!effectiveAllowedSet.has(name)) continue;
        effectiveAllowedSet.delete(name);
        withheldApplied.push(name);
        extraDenied.push({ name, reason: 'Withheld by APNI adaptation: observed failures for this user narrow this run. It grants nothing.' });
        allowedChanged = true;
      }
      if (withheldApplied.length > 0) {
        adaptations.push({ lever: 'tool_withholding', decision: 'applied', detail: `Withheld from the authorized set: ${withheldApplied.join(', ')}.` });
      } else if (requestedWithheld.length > 0) {
        adaptations.push({ lever: 'tool_withholding', decision: 'not_applied', detail: 'No requested tool was in the baseline authorized set; APNI cannot remove a tool that was not offered.' });
      }
    }
  }

  // Preserve baseline approvals; a withheld tool drops out of both lists.
  const effectiveAllowed = baselineAllowed.filter((name) => effectiveAllowedSet.has(name));
  const requireApproval = [...new Set([
    ...turnPolicy.permissions.requireApproval.filter((name) => effectiveAllowedSet.has(name)),
    ...(input.requireApproval ?? []).filter((name) => effectiveAllowedSet.has(name)),
  ])];
  const deniedTools = [...turnPolicy.permissions.deniedTools, ...extraDenied];

  // Tool ordering: recommendations reorder already-authorized tools only.
  const recommendedTools = learnedActive
    ? [...new Set(adaptation.recommendedTools)].filter((name) => effectiveAllowedSet.has(name))
    : [];
  if (adaptation.recommendedTools.length > 0) {
    if (!learnedActive) {
      adaptations.push({ lever: 'tool_ordering', decision: 'not_applied', detail: `${adaptation.mode} mode observes without reordering tools.` });
    } else if (recommendedTools.length > 0) {
      adaptations.push({ lever: 'tool_ordering', decision: 'applied', detail: `Preferred order within the authorized set: ${recommendedTools.join(', ')}.` });
    } else {
      adaptations.push({ lever: 'tool_ordering', decision: 'not_applied', detail: 'Recommended tools are not in the authorized set; no grant was made.' });
    }
  }

  // Memory budget: may only narrow the baseline.
  let effectiveMemoryBudget = baselineBudget;
  let apniMemoryBudget: number | null = null;
  const requestedMemory = adaptation.memoryBudgetChars;
  if (requestedMemory !== null && Number.isFinite(requestedMemory) && requestedMemory >= 0) {
    if (!learnedActive) {
      adaptations.push({ lever: 'memory_budget', decision: 'not_applied', detail: `${adaptation.mode} mode observes without changing the memory budget.` });
    } else if (adaptation.memoryBudgetSupported === false) {
      adaptations.push({ lever: 'memory_budget', decision: 'not_supported', detail: 'This surface has no memory recall path; the budget recommendation was not applied.' });
    } else {
      const requested = Math.floor(requestedMemory);
      const clamped = baselineBudget !== null ? Math.min(baselineBudget, requested) : requested;
      apniMemoryBudget = clamped;
      effectiveMemoryBudget = clamped;
      adaptations.push({
        lever: 'memory_budget',
        decision: 'applied',
        detail: baselineBudget !== null && requested > baselineBudget
          ? `Requested ${requested} chars; clamped to the baseline budget of ${baselineBudget} chars.`
          : `Memory recall budget narrowed to ${clamped} chars.`,
      });
    }
  }

  // Directive: style guidance only; explicit user preferences survive non-adaptive modes.
  const directive = adaptation.directive.trim();
  adaptations.push({
    lever: 'directive',
    decision: directive.length > 0 ? 'applied' : 'not_applied',
    detail: directive.length > 0 ? 'Working-style directive injected as low-trust runtime state.' : 'No applicable directive.',
  });

  // Context retrieval advice: applied only when learned and adaptive.
  const advice = adaptation.contextAdvice ?? null;
  const contextAdvice: ApniContextAdaptationSnapshot | null = advice === null
    ? null
    : Object.freeze({
      learned: learnedActive && advice.learned,
      memoryBudgetMultiplier: learnedActive ? advice.memoryBudgetMultiplier : 1,
      sourcePriority: Object.freeze([...advice.sourcePriority]),
      sourceWeights: Object.freeze({ ...advice.sourceWeights }),
      memoryUtility: advice.memoryUtility,
      depthCap: learnedActive ? advice.depthCap : 'deep',
      note: learnedActive ? advice.note : `${adaptation.mode} mode: context advice recorded but not applied.`,
    });
  if (advice !== null) {
    if (learnedActive && advice.learned && adaptation.contextAdviceSupported === false) {
      adaptations.push({ lever: 'context_retrieval', decision: 'not_supported', detail: 'This runtime does not apply context retrieval advice; treated as inapplicable.' });
    } else if (learnedActive && advice.learned) {
      adaptations.push({ lever: 'context_retrieval', decision: 'applied', detail: advice.note });
    } else {
      adaptations.push({
        lever: 'context_retrieval',
        decision: 'not_applied',
        detail: !learnedActive ? `${adaptation.mode} mode observes without adapting context.` : 'No verified retrieval signal; static context behaviour applies.',
      });
    }
  }

  // Model recommendation: advisory unless the host routing policy permits a switch.
  const recommendedModelId = learnedActive || adaptation.mode === 'advisory' || adaptation.mode === 'shadow'
    ? adaptation.recommendedModelId
    : null;
  let model: ApniModelDecision;
  if (recommendedModelId === null) {
    model = { recommendedModelId: null, decision: 'not_applied', reason: 'No model recommendation.' };
    adaptations.push({ lever: 'model_route', decision: 'not_applied', detail: model.reason });
  } else if (!learnedActive) {
    model = { recommendedModelId, decision: 'advisory', reason: `${adaptation.mode} mode: recommendation recorded, model unchanged.` };
    adaptations.push({ lever: 'model_route', decision: 'advisory', detail: model.reason });
  } else if (adaptation.allowModelRecommendation === true && adaptation.currentModelId !== recommendedModelId) {
    model = { recommendedModelId, decision: 'applied', reason: 'Host routing policy permits the learned model recommendation.' };
    adaptations.push({ lever: 'model_route', decision: 'applied', detail: model.reason });
  } else {
    model = {
      recommendedModelId,
      decision: 'advisory',
      reason: adaptation.currentModelId === recommendedModelId
        ? 'The current model already matches the recommendation.'
        : 'Model routing is not enabled for this run; the user-selected model is preserved.',
    };
    adaptations.push({ lever: 'model_route', decision: 'advisory', detail: model.reason });
  }

  // RLM recommendation: only when the runtime can actually consume it.
  const rlmInput = adaptation.rlmRecommendation ?? null;
  const rlm: ApniRlmAdaptationSnapshot | null = rlmInput === null
    ? null
    : Object.freeze({
      mode: rlmInput.mode,
      strategy: rlmInput.strategy,
      reason: rlmInput.reason,
      thresholdOffset: learnedActive ? rlmInput.thresholdOffset : 0,
    });
  if (rlmInput !== null) {
    if (rlmInput.mode === 'off') {
      adaptations.push({ lever: 'rlm_strategy', decision: 'not_applied', detail: `RLM recommendation is off: ${rlmInput.reason}` });
    } else if (!learnedActive) {
      adaptations.push({ lever: 'rlm_strategy', decision: 'not_applied', detail: `${adaptation.mode} mode observes without nudging RLM.` });
    } else if (adaptation.rlmSupported !== true) {
      adaptations.push({ lever: 'rlm_strategy', decision: 'not_supported', detail: 'This runtime cannot consume the RLM strategy recommendation; treated as inapplicable.' });
    } else {
      adaptations.push({ lever: 'rlm_strategy', decision: rlmInput.mode === 'recommended' ? 'applied' : 'advisory', detail: `${rlmInput.mode}: ${rlmInput.strategy}. ${rlmInput.reason}` });
    }
  }

  // Skills: recommendations only order already-validated skills; never auto-load.
  const skillsSupported = adaptation.skillsSupported !== false;
  const requestedSkills = [...new Set(adaptation.recommendedSkills ?? [])];
  const recommendedSkills = learnedActive && skillsSupported ? requestedSkills : [];
  if (requestedSkills.length > 0 || (learnedActive && !skillsSupported)) {
    if (!learnedActive) {
      adaptations.push({
        lever: 'skills',
        decision: requestedSkills.length > 0 ? 'not_applied' : 'not_supported',
        detail: requestedSkills.length > 0
          ? `${adaptation.mode} mode observes without recommending skills.`
          : 'This surface has no skill-selection consumer; skill recommendations are not supported here.',
      });
    } else if (!skillsSupported) {
      adaptations.push({
        lever: 'skills',
        decision: 'not_supported',
        detail: 'This surface has no skill-selection consumer; skill recommendations were recorded but not applied.',
      });
    } else if (recommendedSkills.length > 0) {
      adaptations.push({
        lever: 'skills',
        decision: 'advisory',
        detail: 'Recommended skills only reorder skills the existing validator already selected; nothing is auto-loaded.',
      });
    } else {
      adaptations.push({
        lever: 'skills',
        decision: 'not_applied',
        detail: 'No verified skill recommendation for this turn.',
      });
    }
  }

  // Planning workflow: an execution scaffold, applied in adaptive mode only.
  let planStrategy: string | null = null;
  if (adaptation.planStrategy) {
    if (!learnedActive) {
      adaptations.push({ lever: 'planning', decision: 'not_applied', detail: `${adaptation.mode} mode observes without changing the planning workflow.` });
    } else if (!VALID_PLAN_STRATEGIES.has(adaptation.planStrategy)) {
      adaptations.push({ lever: 'planning', decision: 'not_applied', detail: `Unknown planning strategy "${adaptation.planStrategy}"; baseline workflow kept.` });
    } else {
      planStrategy = adaptation.planStrategy;
      adaptations.push({ lever: 'planning', decision: 'applied', detail: `Planning workflow set to ${planStrategy}; the runtime seeds its working-memory plan from it.` });
    }
  }

  // Verification: may only raise the baseline contract policy, never lower it.
  let verificationAdaptation: ApniVerificationAdaptationSnapshot | null = null;
  let effectiveVerification: VerificationPolicy = turnPolicy.verification;
  const verificationRequest = adaptation.verification ?? null;
  if (verificationRequest && verificationRequest.preferredMethod && verificationRequest.preferredMethod !== 'none') {
    if (!learnedActive) {
      adaptations.push({ lever: 'verification', decision: 'not_applied', detail: `${adaptation.mode} mode observes without changing verification policy.` });
    } else {
      const baseline = turnPolicy.verification;
      const wantsAlways = verificationRequest.intensity === 'always'
        || verificationRequest.intensity === 'independent'
        || verificationRequest.requireIndependentReview === true
        || (verificationRequest.preferredMethod === 'tests' && verificationRequest.intensity !== 'changed_only');
      let next: VerificationPolicy = baseline;
      if (wantsAlways) next = 'always';
      else if (baseline === 'off') next = 'when-mutated';
      const raised = next !== baseline;
      effectiveVerification = next;
      const detail = raised
        ? `Verification raised from ${baseline} to ${next}; preferred method ${verificationRequest.preferredMethod}.`
        : `Baseline verification (${baseline}) already meets preferred method ${verificationRequest.preferredMethod}; no lowering or duplicate raise.`;
      verificationAdaptation = {
        intensity: verificationRequest.intensity,
        preferredMethod: verificationRequest.preferredMethod,
        requireIndependentReview: verificationRequest.requireIndependentReview === true,
        applied: raised,
        detail,
      };
      adaptations.push({ lever: 'verification', decision: raised ? 'applied' : 'advisory', detail });
    }
  }

  // Delegation: may only narrow contract ceilings; a swarm surface keeps its mode.
  let delegation: ApniDelegationAdaptationSnapshot | null = null;
  let maxParallelismCap: number | null = null;
  let maxChildAgentsCap: number | null = null;
  let maxChildDepthCap: number | null = null;
  const delegationRequest = adaptation.delegationRecommendation ?? null;
  if (delegationRequest) {
    if (!learnedActive) {
      adaptations.push({ lever: 'delegation', decision: 'not_applied', detail: `${adaptation.mode} mode observes without changing delegation limits.` });
    } else if (delegationRequest === 'sequential') {
      if (surface === 'swarm') {
        delegation = {
          recommendation: delegationRequest,
          applied: false,
          detail: 'Swarm surface preserved: an explicit swarm run is not narrowed to sequential execution.',
        };
        adaptations.push({ lever: 'delegation', decision: 'not_applied', detail: delegation.detail });
      } else {
        maxParallelismCap = 1;
        maxChildAgentsCap = 1;
        maxChildDepthCap = 1;
        delegation = {
          recommendation: delegationRequest,
          applied: true,
          detail: 'Delegation narrowed to sequential single-agent execution (parallelism 1, child agents 1, depth 1).',
        };
        adaptations.push({ lever: 'delegation', decision: 'applied', detail: delegation.detail });
      }
    } else if (delegationRequest === 'parallel_when_independent' || delegationRequest === 'parallel_broad') {
      delegation = {
        recommendation: delegationRequest,
        applied: false,
        detail: 'Delegation preference is advisory; contract ceilings are preserved and never widened.',
      };
      adaptations.push({ lever: 'delegation', decision: 'advisory', detail: delegation.detail });
    } else {
      adaptations.push({ lever: 'delegation', decision: 'not_applied', detail: `Unknown delegation recommendation "${delegationRequest}"; ceilings preserved.` });
    }
  }

  const stateWithoutFingerprint = {
    enabled: true,
    mode: adaptation.mode,
    policyId: adaptation.policyId,
    policyFingerprint: adaptation.policyFingerprint,
    surface,
    surfaceIdentity: adaptation.surfaceIdentity ?? null,
    taskType: adaptation.taskType ?? null,
    complexity: adaptation.complexity ?? null,
    baselineMemoryBudgetChars: baselineBudget,
    memoryBudgetChars: apniMemoryBudget,
    withheldTools: withheldApplied,
    recommendedTools,
    recommendedSkills,
    directive,
    contextAdvice,
    rlm,
    model,
    planStrategy,
    verificationAdaptation,
    delegation,
    adaptations,
  };
  const state: ApniAdaptationState = deepFreeze({
    ...stateWithoutFingerprint,
    fingerprint: apniFingerprint(stateWithoutFingerprint),
  });

  return {
    state,
    allowedTools: effectiveAllowed,
    requireApproval,
    deniedTools,
    memoryBudgetChars: effectiveMemoryBudget,
    verification: effectiveVerification,
    maxParallelismCap,
    maxChildAgentsCap,
    maxChildDepthCap,
    turnPolicyChanged: allowedChanged || deniedTools.length !== turnPolicy.permissions.deniedTools.length,
  };
}

function withEffectivePermissions(
  policy: ResolvedTurnPolicy,
  allowedTools: readonly string[],
  requireApproval: readonly string[],
  deniedTools: readonly { readonly name: string; readonly reason: string }[],
): ResolvedTurnPolicy {
  return Object.freeze({
    ...policy,
    permissions: Object.freeze({
      allowedTools: Object.freeze([...allowedTools]),
      requireApproval: Object.freeze([...requireApproval]),
      deniedTools: Object.freeze(deniedTools.map((entry) => Object.freeze({ ...entry }))),
    }),
  });
}

// ─── Capability derivation ──────────────────────────────────────────────

interface CompositionCaps {
  readonly maxParallelism: number | null;
  readonly maxChildAgents: number | null;
  readonly maxChildDepth: number | null;
}

function capped(value: number, cap: number | null): number {
  return cap === null ? value : Math.min(value, cap);
}

function deriveCapabilities(
  input: ResolveExecutionContractInput,
  turnPolicy: ResolvedTurnPolicy,
  caps: CompositionCaps = { maxParallelism: null, maxChildAgents: null, maxChildDepth: null },
): CapabilityEnvelope {
  const tools = [...turnPolicy.permissions.allowedTools];
  const maxEffect: EffectKind = input.maxEffect ?? (
    input.mode === 'agent' || input.mode === 'swarm' || input.surface === 'job' || input.surface === 'mission'
      ? 'non_idempotent_write'
      : 'read_only'
  );
  const hostCapabilities = [...(input.hostCapabilities ?? [])];
  if (input.ptcIsolation === true && input.target === 'browser') {
    if (!hostCapabilities.includes('browser-ptc')) hostCapabilities.push('browser-ptc');
  }
  if (input.target === 'server') {
    if (!hostCapabilities.includes('server-shell')) hostCapabilities.push('server-shell');
  }
  return Object.freeze({
    maxEffect,
    tools: Object.freeze(tools),
    resources: Object.freeze([...(input.resources ?? [])]),
    allowDelegation: turnPolicy.execution.allowDelegation,
    maxChildAgents: capped(input.maxChildAgents ?? (turnPolicy.execution.allowDelegation ? 4 : 0), caps.maxChildAgents),
    maxChildDepth: capped(input.maxChildDepth ?? (turnPolicy.execution.allowDelegation ? 2 : 0), caps.maxChildDepth),
    maxParallelism: capped(input.maxParallelism ?? (turnPolicy.execution.allowParallelExecution ? 4 : 1), caps.maxParallelism),
    requireApproval: Object.freeze([...new Set([
      ...(input.requireApproval ?? []).filter((name) => tools.includes(name)),
      ...turnPolicy.permissions.requireApproval.filter((name) => tools.includes(name)),
    ])]),
    hostCapabilities: Object.freeze(hostCapabilities),
    modelCapabilities: Object.freeze([...(input.modelCapabilities ?? [])]),
  });
}

// ─── Budget derivation ──────────────────────────────────────────────────

function deriveBudget(
  input: ResolveExecutionContractInput,
  turnPolicy: ResolvedTurnPolicy,
  caps: CompositionCaps = { maxParallelism: null, maxChildAgents: null, maxChildDepth: null },
): ExecutionBudget {
  const modeBudget = turnPolicy.budgets;
  const runBudget = input.runBudget ?? null;
  const idleMs = runBudget?.idleMs ?? 0;
  const softMs = runBudget?.softMs ?? 0;
  const graceMs = runBudget?.graceMs ?? 0;
  return Object.freeze({
    maxIterations: modeBudget.maxIterations,
    maxToolCalls: modeBudget.maxToolCalls,
    maxTotalTokens: modeBudget.maxTotalTokens,
    idleMs,
    softMs,
    graceMs,
    maxParallelism: capped(input.maxParallelism ?? (turnPolicy.execution.allowParallelExecution ? 4 : 1), caps.maxParallelism),
    maxChildAgents: capped(input.maxChildAgents ?? (turnPolicy.execution.allowDelegation ? 4 : 0), caps.maxChildAgents),
  });
}

// ─── Resolver ───────────────────────────────────────────────────────────

import { resolveTurnPolicy } from '../lib/mode-runtime';
import {
  attenuateMemoryPolicySnapshot,
  createMemoryPolicySnapshot,
  isMemoryPolicySnapshot,
  memoryPolicyFromRunConfig,
  parseMemoryPolicySnapshot,
} from '../memory/policy';
import { compilePersonalization } from '../personalization/personalization';

function resolveSurface(input: { surface?: ExecutionSurface; mode: InteractionMode }): ExecutionSurface {
  if (input.surface !== undefined) {
    if (!isExecutionSurface(input.surface)) {
      throw new ContractError(`Unsupported execution surface: ${String(input.surface)}`);
    }
    return input.surface;
  }
  return surfaceForMode(input.mode);
}

export function resolveExecutionContract(input: ResolveExecutionContractInput): ResolvedExecutionContract {
  const surface = resolveSurface(input);
  const baselinePolicy = resolveTurnPolicy({
    mode: input.mode,
    target: input.target,
    agentMode: input.agentMode,
    webSearchEnabled: input.webSearchEnabled,
    sandboxEnabled: input.sandboxEnabled,
    memoryEnabled: input.memoryEnabled,
    intelligence: input.intelligence,
    offeredTools: input.offeredTools,
    ptcIsolation: input.ptcIsolation,
  });

  const composition = composeApni(input, baselinePolicy, surface);
  const turnPolicy = composition.turnPolicyChanged
    ? withEffectivePermissions(baselinePolicy, composition.allowedTools, composition.requireApproval, composition.deniedTools)
    : baselinePolicy;

  const memoryPolicySnapshot = parseMemoryPolicySnapshot(
    input.memoryPolicySnapshot ?? input.memoryPreferences,
    { masterEnabled: input.memoryEnabled !== false, capturedAt: input.createdAt },
  );
  const memory = memoryPolicyFromRunConfig({
    memoryEnabled: input.memoryEnabled,
    adaptiveIntelligenceEnabled: input.intelligence?.rsi,
    memoryPolicySnapshot,
  });

  let compiled: CompiledPersonalization;
  if (input.compiledPersonalization) {
    compiled = input.compiledPersonalization;
  } else if (input.personalizationInput) {
    compiled = compilePersonalization(input.personalizationInput);
  } else {
    compiled = compilePersonalization({ personality: { formality: 'balanced', creativity: 'balanced', verbosity: 'balanced', tone: 'friendly', preset: 'default' } });
  }
  const personalization = personalizationSnapshotFrom(compiled);

  const compositionCaps: CompositionCaps = {
    maxParallelism: composition.maxParallelismCap,
    maxChildAgents: composition.maxChildAgentsCap,
    maxChildDepth: composition.maxChildDepthCap,
  };
  const capabilities = deriveCapabilities({ ...input, requireApproval: composition.requireApproval }, turnPolicy, compositionCaps);
  const budget = deriveBudget(input, turnPolicy, compositionCaps);

  const intelligenceEnabled = turnPolicy.intelligence.rlm || turnPolicy.intelligence.rsi || turnPolicy.intelligence.continualLearning || turnPolicy.intelligence.ptc;
  const learning = deriveLearning(input.mode, memory, intelligenceEnabled);

  const createdAt = input.createdAt ?? Date.now();
  const pv = input.policyVersion ?? 'execution-policy/1';

  const cancellation: CancellationScope = Object.freeze({
    groupId: input.groupId ?? input.identity.runId,
    parentRunId: input.parentRunId ?? null,
    childRunIds: Object.freeze([]),
  });

  const contract: ResolvedExecutionContract = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    contractVersion: CONTRACT_VERSION,
    policyVersion: pv,
    fingerprint: '',
    createdAt,
    identity: input.identity,
    mode: input.mode,
    runtime: turnPolicy.runtime,
    surface,
    target: input.target,
    turnPolicy,
    personalization,
    memory,
    memoryPolicySnapshot,
    memoryBudgetChars: composition.memoryBudgetChars,
    capabilities,
    budget,
    learning,
    verification: composition.verification,
    cancellation,
    apni: composition.state,
    notices: turnPolicy.notices,
  };

  const fp = contractFingerprint({ ...contract, fingerprint: 'x' } as ResolvedExecutionContract);
  const finalContract = deepFreeze({ ...contract, fingerprint: fp }) as ResolvedExecutionContract;
  validateExecutionContract(finalContract);
  return finalContract;
}

/** Narrow the authorized tools to the contract's effective set, preserving order. */
export function isToolAuthorized(contract: ResolvedExecutionContract, name: string): boolean {
  return contract.capabilities.tools.includes(name);
}

/**
 * Authorize one tool invocation against the contract's capability ceiling.
 *
 * An empty capability list authorizes nothing. Missing or malformed contracts
 * fail closed: a dispatch must always name a valid active contract at the
 * boundary where this check is used.
 */
export type ContractToolAuthorization =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code: 'CONTRACT_TOOL_DENIED' | 'CONTRACT_INVALID' };

export function authorizeToolAgainstContract(
  contract: ResolvedExecutionContract | null | undefined,
  toolName: string,
): ContractToolAuthorization {
  if (!contract || typeof contract !== 'object' || !Array.isArray(contract.capabilities?.tools)) {
    return {
      allowed: false,
      code: 'CONTRACT_INVALID',
      reason: `Tool "${toolName}" was refused: no valid execution contract is active for this dispatch.`,
    };
  }
  if (!contract.capabilities.tools.includes(toolName)) {
    return {
      allowed: false,
      code: 'CONTRACT_TOOL_DENIED',
      reason: `Tool "${toolName}" is not authorized by this execution contract.`,
    };
  }
  return { allowed: true };
}

/**
 * Order eligible tools with APNI's recommended tools first.
 * Recommendations only reorder tools already authorized by the contract.
 */
export function orderToolsForContract(contract: ResolvedExecutionContract, names: readonly string[]): string[] {
  const recommended = contract.apni.recommendedTools;
  const rank = (name: string): number => {
    const index = recommended.indexOf(name);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return [...names].sort((left, right) => rank(left) - rank(right));
}

/**
 * Order already-selected skills with APNI's recommended skills first.
 * Recommendations can only reorder validated selections; they never add a skill.
 * Matching accepts either a skill id or a display name, case-insensitively.
 */
export function orderSkillsForContract<T>(
  contract: ResolvedExecutionContract,
  items: readonly T[],
  keys: (item: T) => string | readonly string[],
): T[] {
  const recommended = contract.apni.recommendedSkills.map((skill) => skill.trim().toLowerCase()).filter(Boolean);
  if (recommended.length === 0) return [...items];
  const rank = (item: T): number => {
    const raw = keys(item);
    const candidates = typeof raw === 'string' ? [raw] : raw;
    let best = Number.MAX_SAFE_INTEGER;
    for (const candidate of candidates) {
      const index = recommended.indexOf(candidate.trim().toLowerCase());
      if (index !== -1 && index < best) best = index;
    }
    return best;
  };
  return [...items].sort((left, right) => rank(left) - rank(right));
}

// ─── Attenuation (child ⊆ parent) ───────────────────────────────────────

export interface ContractAttenuationRequest {
  readonly identity: HarnessContext;
  readonly mode: InteractionMode;
  readonly target: ExecutionTarget;
  readonly surface?: ExecutionSurface;
  readonly agentMode?: boolean;
  readonly webSearchEnabled?: boolean;
  readonly sandboxEnabled?: boolean;
  readonly memoryEnabled?: boolean;
  readonly memoryPolicySnapshot?: MemoryPolicySnapshot;
  readonly memoryPreferences?: Partial<import('../memory/policy').MemoryPreferences>;
  readonly intelligence?: TurnPolicyIntelligence;
  readonly offeredTools?: readonly PolicyTool[];
  readonly ptcIsolation?: boolean;
  readonly compiledPersonalization?: CompiledPersonalization;
  readonly personalizationInput?: PersonalizationInput;
  readonly requireApproval?: readonly string[];
  readonly hostCapabilities?: readonly string[];
  readonly modelCapabilities?: readonly string[];
  readonly maxParallelism?: number;
  readonly maxChildAgents?: number;
  readonly maxChildDepth?: number;
  readonly groupId?: string;
  readonly runKind?: RunKind;
  readonly runBudget?: RunBudgetPolicy;
  readonly resources?: readonly string[];
  readonly maxEffect?: EffectKind;
  readonly memoryBudgetChars?: number | null;
  readonly apni?: ApniAdaptationInput | null;
  readonly createdAt?: number;
  readonly policyVersion?: string;
}

function inheritedIntelligence(parent: ResolvedExecutionContract): TurnPolicyIntelligence {
  return {
    learning: parent.turnPolicy.intelligence.continualLearning,
    rlm: parent.turnPolicy.intelligence.rlm ? 'auto' : 'off',
    rsi: parent.turnPolicy.intelligence.rsi,
    ptc: parent.turnPolicy.intelligence.ptc,
  };
}

function assertChildIdentityWithinParent(
  parent: ResolvedExecutionContract,
  child: HarnessContext,
): void {
  if (!child) throw new ContractError('Child identity is required.');
  const same = (field: 'tenantId' | 'userId' | 'workspaceId' | 'conversationId'): boolean =>
    child[field] === parent.identity[field];
  if (!same('tenantId')) throw new ContractError('Child identity escapes the parent tenant boundary.');
  if (!same('userId')) throw new ContractError('Child identity escapes the parent user boundary.');
  if (!same('workspaceId')) throw new ContractError('Child identity escapes the parent workspace boundary.');
  if (!same('conversationId')) throw new ContractError('Child identity escapes the parent conversation boundary.');
  if (child.runId === parent.identity.runId && child.agentId === parent.identity.agentId) {
    // A delegated child must be a distinct execution, not an alias of its parent.
    throw new ContractError('Child identity must differ from the parent execution.');
  }
}

export function attenuateContract(
  parent: ResolvedExecutionContract,
  childInput: ContractAttenuationRequest,
): ResolvedExecutionContract {
  assertChildIdentityWithinParent(parent, childInput.identity);
  // Memory may be inherited or narrowed, never re-enabled.
  if (childInput.memoryEnabled === true && !parent.memory.recallAllowed) {
    throw new ContractError('Child memory exceeds parent.');
  }
  const memoryEnabled = childInput.memoryEnabled !== undefined
    ? childInput.memoryEnabled
    : (parent.memory.recallAllowed || parent.memory.writesAllowed);

  const parentTools = new Set(parent.capabilities.tools);
  const requestedTools = childInput.offeredTools ?? [];
  const widened = requestedTools.find((tool) => !parentTools.has(tool.name));
  if (widened) {
    throw new ContractError(`Child tool ${widened.name} exceeds parent authority.`);
  }
  const offered = [...requestedTools];

  // Sandbox, isolation and PTC inherit as ceilings.
  const sandboxEnabled = childInput.sandboxEnabled !== undefined
    ? childInput.sandboxEnabled && parent.turnPolicy.execution.allowSandbox
    : parent.turnPolicy.execution.allowSandbox;
  const ptcIsolation = childInput.ptcIsolation !== undefined
    ? childInput.ptcIsolation && parent.turnPolicy.intelligence.ptc
    : parent.turnPolicy.intelligence.ptc;

  // Approvals never disappear on delegation for a tool the child still holds.
  const childToolNames = new Set(offered.map((tool) => tool.name));
  const inheritedApprovals = parent.capabilities.requireApproval.filter((name) => childToolNames.has(name));
  if (childInput.requireApproval !== undefined) {
    for (const name of childInput.requireApproval) {
      if (!childToolNames.has(name)) {
        throw new ContractError(`Child approval requirement ${name} is not an authorized tool.`);
      }
    }
  }
  const requireApproval = [...new Set([...inheritedApprovals, ...(childInput.requireApproval ?? [])])];

  // Resources only narrow; absent means inherit the parent's restrictions.
  const resources = childInput.resources !== undefined
    ? childInput.resources.filter((resource) => parent.capabilities.resources.includes(resource))
    : [...parent.capabilities.resources];

  // Memory budget: child can only narrow the parent's effective budget.
  const childBaselineCandidates = [parent.memoryBudgetChars, childInput.memoryBudgetChars ?? null]
    .filter((value): value is number => value !== null);
  const childBudgetBaseline = childBaselineCandidates.length > 0 ? Math.min(...childBaselineCandidates) : null;

  // APNI: inherit withholding through the offered set; child adaptation can only narrow further.
  const childApniInput = childInput.apni ?? null;
  const inheritedApni: ApniAdaptationInput | null = parent.apni.enabled
    ? {
      enabled: true,
      mode: parent.apni.mode,
      policyId: parent.apni.policyId,
      policyFingerprint: parent.apni.policyFingerprint,
      surface: childInput.surface ?? parent.apni.surface,
      surfaceIdentity: parent.apni.surfaceIdentity ?? undefined,
      taskType: parent.apni.taskType ?? undefined,
      complexity: parent.apni.complexity ?? undefined,
      directive: '',
      withheldTools: parent.apni.withheldTools,
      recommendedTools: parent.apni.recommendedTools.filter((name) => childToolNames.has(name)),
      recommendedSkills: parent.apni.recommendedSkills,
      memoryBudgetChars: parent.apni.memoryBudgetChars,
      recommendedModelId: parent.apni.model.recommendedModelId,
      contextAdvice: parent.apni.contextAdvice,
      rlmRecommendation: parent.apni.rlm,
      planStrategy: parent.apni.planStrategy,
      verification: parent.apni.verificationAdaptation
        ? {
          intensity: parent.apni.verificationAdaptation.intensity,
          preferredMethod: parent.apni.verificationAdaptation.preferredMethod,
          requireIndependentReview: parent.apni.verificationAdaptation.requireIndependentReview,
        }
        : null,
      delegationRecommendation: parent.apni.delegation?.applied ? parent.apni.delegation.recommendation : null,
      allowModelRecommendation: false,
      currentModelId: childInput.apni?.currentModelId ?? null,
      memoryBudgetSupported: !parent.apni.adaptations.some((entry) => entry.lever === 'memory_budget' && entry.decision === 'not_supported'),
      contextAdviceSupported: !parent.apni.adaptations.some((entry) => entry.lever === 'context_retrieval' && entry.decision === 'not_supported'),
      skillsSupported: !parent.apni.adaptations.some((entry) => entry.lever === 'skills' && entry.decision === 'not_supported'),
      rlmSupported: parent.apni.adaptations.some((entry) => entry.lever === 'rlm_strategy' && entry.decision === 'applied'),
    }
    : null;
  const mergedApni = childApniInput !== null && inheritedApni !== null
    ? {
      ...childApniInput,
      withheldTools: [...new Set([...inheritedApni.withheldTools, ...childApniInput.withheldTools])],
      recommendedTools: childApniInput.recommendedTools.filter((name) => childToolNames.has(name)),
      recommendedSkills: childApniInput.recommendedSkills ?? inheritedApni.recommendedSkills,
      directive: childApniInput.directive || inheritedApni.directive,
      planStrategy: childApniInput.planStrategy ?? inheritedApni.planStrategy,
      verification: childApniInput.verification ?? inheritedApni.verification,
      delegationRecommendation: childApniInput.delegationRecommendation ?? inheritedApni.delegationRecommendation,
      memoryBudgetChars: childApniInput.memoryBudgetChars === null
        ? inheritedApni.memoryBudgetChars
        : inheritedApni.memoryBudgetChars === null
          ? childApniInput.memoryBudgetChars
          : Math.min(childApniInput.memoryBudgetChars, inheritedApni.memoryBudgetChars),
      memoryBudgetSupported: childApniInput.memoryBudgetSupported ?? inheritedApni.memoryBudgetSupported,
      contextAdviceSupported: childApniInput.contextAdviceSupported ?? inheritedApni.contextAdviceSupported,
      skillsSupported: childApniInput.skillsSupported ?? inheritedApni.skillsSupported,
      rlmSupported: childApniInput.rlmSupported ?? inheritedApni.rlmSupported,
    }
    : (childApniInput ?? inheritedApni);

  const childIntelligence = childInput.intelligence ?? inheritedIntelligence(parent);

  const child = resolveExecutionContract({
    identity: childInput.identity,
    mode: childInput.mode,
    target: childInput.target,
    surface: childInput.surface ?? parent.surface,
    agentMode: childInput.agentMode,
    webSearchEnabled: childInput.webSearchEnabled,
    sandboxEnabled,
    memoryEnabled,
    memoryPolicySnapshot: attenuateMemoryPolicySnapshot(
      parent.memoryPolicySnapshot,
      childInput.memoryPolicySnapshot ?? childInput.memoryPreferences,
      childInput.createdAt,
    ),
    memoryPreferences: childInput.memoryPreferences,
    intelligence: childIntelligence,
    offeredTools: offered,
    ptcIsolation,
    compiledPersonalization: childInput.compiledPersonalization,
    personalizationInput: childInput.personalizationInput,
    runKind: childInput.runKind,
    runBudget: childInput.runBudget,
    hostCapabilities: childInput.hostCapabilities?.filter((capability) => parent.capabilities.hostCapabilities.includes(capability)),
    modelCapabilities: childInput.modelCapabilities,
    maxParallelism: Math.min(childInput.maxParallelism ?? parent.budget.maxParallelism, parent.budget.maxParallelism),
    maxChildAgents: Math.min(childInput.maxChildAgents ?? parent.capabilities.maxChildAgents, parent.capabilities.maxChildAgents),
    maxChildDepth: Math.min(childInput.maxChildDepth ?? parent.capabilities.maxChildDepth, parent.capabilities.maxChildDepth),
    parentRunId: parent.identity.runId,
    groupId: childInput.groupId ?? parent.cancellation.groupId,
    maxEffect: childInput.maxEffect && rankEffect(childInput.maxEffect) <= rankEffect(parent.capabilities.maxEffect)
      ? childInput.maxEffect
      : parent.capabilities.maxEffect,
    resources,
    requireApproval,
    memoryBudgetChars: childBudgetBaseline,
    apni: mergedApni,
    createdAt: childInput.createdAt,
    policyVersion: childInput.policyVersion ?? parent.policyVersion,
  });

  enforceMonotonic(parent, child);
  return child;
}

function rankEffect(effect: EffectKind): number {
  const order: Record<EffectKind, number> = {
    read_only: 0,
    idempotent_write: 1,
    deduplicated_write: 2,
    compensatable: 3,
    non_idempotent_write: 4,
  };
  return order[effect] ?? 4;
}

function enforceMonotonic(parent: ResolvedExecutionContract, child: ResolvedExecutionContract): void {
  for (const tool of child.capabilities.tools) {
    if (!parent.capabilities.tools.includes(tool)) {
      throw new ContractError(`Child capability ${tool} exceeds parent.`);
    }
  }
  for (const resource of child.capabilities.resources) {
    if (!parent.capabilities.resources.includes(resource)) {
      throw new ContractError(`Child resource ${resource} exceeds parent.`);
    }
  }
  for (const required of parent.capabilities.requireApproval) {
    if (child.capabilities.tools.includes(required) && !child.capabilities.requireApproval.includes(required)) {
      throw new ContractError(`Child dropped approval requirement for ${required}.`);
    }
  }
  for (const required of parent.turnPolicy.permissions.requireApproval) {
    if (child.turnPolicy.permissions.allowedTools.includes(required) && !child.turnPolicy.permissions.requireApproval.includes(required)) {
      throw new ContractError(`Child dropped turn-policy approval requirement for ${required}.`);
    }
  }
  if (child.budget.maxIterations > parent.budget.maxIterations) throw new ContractError('Child budget exceeds parent (iterations).');
  if (child.budget.maxToolCalls > parent.budget.maxToolCalls) throw new ContractError('Child budget exceeds parent (toolCalls).');
  if (child.budget.maxTotalTokens > parent.budget.maxTotalTokens) throw new ContractError('Child budget exceeds parent (tokens).');
  if (child.budget.maxParallelism > parent.budget.maxParallelism) throw new ContractError('Child parallelism exceeds parent.');
  if (child.budget.maxChildAgents > parent.budget.maxChildAgents) throw new ContractError('Child agents exceed parent.');
  for (const field of ['idleMs', 'softMs', 'graceMs'] as const) {
    if (parent.budget[field] > 0 && child.budget[field] > parent.budget[field]) {
      throw new ContractError(`Child budget exceeds parent (${field}).`);
    }
  }
  for (const flag of MEMORY_FLAGS) {
    if (child.memory[flag] && !parent.memory[flag]) throw new ContractError(`Child memory.${flag} exceeds parent.`);
  }
  for (const flag of LEARNING_FLAGS) {
    if (child.learning[flag] && !parent.learning[flag]) throw new ContractError(`Child learning.${flag} exceeds parent.`);
  }
  if (rankEffect(child.capabilities.maxEffect) > rankEffect(parent.capabilities.maxEffect)) throw new ContractError('Child effect exceeds parent.');
  if (child.capabilities.allowDelegation && !parent.capabilities.allowDelegation) throw new ContractError('Child delegation exceeds parent.');
  if (child.capabilities.maxChildDepth > parent.capabilities.maxChildDepth) throw new ContractError('Child depth exceeds parent.');
  if (child.capabilities.maxChildAgents > parent.capabilities.maxChildAgents) throw new ContractError('Child agents exceed parent.');
  if (parent.memoryBudgetChars !== null && child.memoryBudgetChars !== null && child.memoryBudgetChars > parent.memoryBudgetChars) {
    throw new ContractError('Child memory budget exceeds parent.');
  }
  if (child.turnPolicy.intelligence.ptc && !parent.turnPolicy.intelligence.ptc) throw new ContractError('Child PTC exceeds parent.');
  if (child.turnPolicy.intelligence.rlm && !parent.turnPolicy.intelligence.rlm) throw new ContractError('Child RLM exceeds parent.');
  if (child.turnPolicy.intelligence.rsi && !parent.turnPolicy.intelligence.rsi) throw new ContractError('Child RSI exceeds parent.');
  if (child.turnPolicy.intelligence.continualLearning && !parent.turnPolicy.intelligence.continualLearning) throw new ContractError('Child learning exceeds parent.');
  if (child.turnPolicy.execution.allowSandbox && !parent.turnPolicy.execution.allowSandbox) throw new ContractError('Child sandbox exceeds parent.');
}

// ─── Serialization (durable, secret-free) ───────────────────────────────

export interface SerializedContract {
  readonly schemaVersion: number;
  readonly contractVersion: string;
  readonly policyVersion: string;
  readonly fingerprint: string;
  readonly createdAt: number;
  readonly identity: HarnessContext;
  readonly mode: InteractionMode;
  readonly runtime: ModeRuntime;
  readonly surface: ExecutionSurface;
  readonly target: ExecutionTarget;
  readonly turnPolicy: ResolvedTurnPolicy;
  readonly personalization: PersonalizationSnapshot;
  readonly memory: MemoryPolicy;
  readonly memoryPolicySnapshot: MemoryPolicySnapshot;
  readonly memoryBudgetChars: number | null;
  readonly capabilities: CapabilityEnvelope;
  readonly budget: ExecutionBudget;
  readonly learning: LearningEligibility;
  readonly verification: VerificationPolicy;
  readonly cancellation: CancellationScope;
  readonly apni: ApniAdaptationState;
  readonly notices: readonly TurnNotice[];
}

const SECRET_KEY = /^(api[_-]?key|secret|password|passwd|authorization|cookie|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret)$/i;

function assertSecretFree(value: unknown, path = 'contract'): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSecretFree(item, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) throw new ContractError(`Refusing to serialize secret-bearing field ${path}.${key}.`);
    assertSecretFree(child, `${path}.${key}`);
  }
}

/** Build an explicit, secret-free snapshot. Only contract fields are copied. */
export function serializeContract(contract: ResolvedExecutionContract): SerializedContract {
  const snapshot: SerializedContract = {
    schemaVersion: contract.schemaVersion,
    contractVersion: contract.contractVersion,
    policyVersion: contract.policyVersion,
    fingerprint: contract.fingerprint,
    createdAt: contract.createdAt,
    identity: {
      tenantId: contract.identity.tenantId,
      userId: contract.identity.userId,
      workspaceId: contract.identity.workspaceId,
      conversationId: contract.identity.conversationId,
      sessionId: contract.identity.sessionId,
      runId: contract.identity.runId,
      agentId: contract.identity.agentId,
      surface: contract.identity.surface,
      mode: contract.identity.mode,
      policyVersion: contract.identity.policyVersion,
      workspaceRevision: contract.identity.workspaceRevision,
      correlationId: contract.identity.correlationId,
    },
    mode: contract.mode,
    runtime: contract.runtime,
    surface: contract.surface,
    target: contract.target,
    turnPolicy: contract.turnPolicy,
    personalization: contract.personalization,
    memory: contract.memory,
    memoryPolicySnapshot: contract.memoryPolicySnapshot,
    memoryBudgetChars: contract.memoryBudgetChars,
    capabilities: contract.capabilities,
    budget: contract.budget,
    learning: contract.learning,
    verification: contract.verification,
    cancellation: contract.cancellation,
    apni: contract.apni,
    notices: contract.notices,
  };
  const cloned = JSON.parse(JSON.stringify(snapshot)) as SerializedContract;
  assertSecretFree(cloned);
  return cloned;
}

type LegacyRecord = Record<string, unknown>;

function asRecord(value: unknown, label: string): LegacyRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ContractError(`Invalid contract ${label}.`);
  return value as LegacyRecord;
}

/** Explicit migration from schema v1 snapshots to the v2 contract shape. */
function migrateV1(payload: LegacyRecord): LegacyRecord {
  const mode = typeof payload.mode === 'string' ? payload.mode as InteractionMode : 'chat';
  const surface = isExecutionSurface(payload.surface) ? payload.surface : surfaceForMode(mode);
  return {
    ...payload,
    schemaVersion: 2,
    contractVersion: 'execution-contract/2',
    surface,
    memoryBudgetChars: payload.memoryBudgetChars === undefined ? null : payload.memoryBudgetChars,
    apni: payload.apni === undefined
      ? emptyApniState({} as ResolveExecutionContractInput, surface, null)
      : payload.apni,
  };
}

/**
 * Explicit migration from schema v2 snapshots to v3: add validated memory
 * preference flags. Persisted v2 snapshots carried no user preference snapshot,
 * so every optional capability starts closed (fail closed).
 */
function migrateV2(payload: LegacyRecord): LegacyRecord {
  const memory = (payload.memory && typeof payload.memory === 'object' && !Array.isArray(payload.memory)
    ? { ...(payload.memory as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  return {
    ...payload,
    schemaVersion: 3,
    contractVersion: 'execution-contract/3',
    memory: {
      ...memory,
      autoLearnAllowed: false,
      profileInjectionAllowed: false,
      deepLearningAllowed: false,
      dreamAllowed: false,
      dreamSynthesisAllowed: false,
      dreamModelSynthesisAllowed: false,
    },
  };
}

/**
 * Explicit migration from schema v3 snapshots to v4: attach a versioned
 * MemoryPolicySnapshot derived fail-closed from the persisted memory policy.
 */
function migrateV3(payload: LegacyRecord): LegacyRecord {
  const memory = (payload.memory && typeof payload.memory === 'object' && !Array.isArray(payload.memory)
    ? payload.memory as Record<string, unknown>
    : {});
  const enabled = memory.recallAllowed === true;
  const createdAt = typeof payload.createdAt === 'number' && Number.isFinite(payload.createdAt)
    ? payload.createdAt
    : 0;
  const memoryPolicySnapshot = createMemoryPolicySnapshot(
    {
      enabled,
      autoLearn: enabled && memory.autoLearnAllowed === true,
      deepLearning: enabled && memory.autoLearnAllowed === true && memory.deepLearningAllowed === true,
      injectProfile: enabled && memory.profileInjectionAllowed === true,
      dreamEnabled: enabled && memory.dreamAllowed === true,
      dreamSynthesis: enabled && memory.dreamAllowed === true && memory.dreamSynthesisAllowed === true,
      dreamModelSynthesis: enabled
        && memory.dreamAllowed === true
        && memory.dreamSynthesisAllowed === true
        && memory.dreamModelSynthesisAllowed === true,
    },
    { source: 'migrated-legacy', capturedAt: createdAt, masterEnabled: enabled },
  );
  return {
    ...payload,
    schemaVersion: 4,
    contractVersion: CONTRACT_VERSION,
    memoryPolicySnapshot,
  };
}

const CONTRACT_MIGRATIONS: Readonly<Record<number, (payload: LegacyRecord) => LegacyRecord>> = {
  1: migrateV1,
  2: migrateV2,
  3: migrateV3,
};

export function deserializeContract(raw: unknown): ResolvedExecutionContract {
  const obj = asRecord(raw, 'payload');
  const incomingVersion = obj.schemaVersion;
  if (typeof incomingVersion !== 'number' || !Number.isInteger(incomingVersion) || incomingVersion < 1) {
    throw new ContractError(`Invalid contract schema version: ${String(incomingVersion)}`);
  }
  if (incomingVersion > CONTRACT_SCHEMA_VERSION) {
    throw new ContractError(`Unsupported contract schema version: ${incomingVersion}`);
  }
  let payload = obj;
  let migrated = incomingVersion !== CONTRACT_SCHEMA_VERSION;
  for (let version = incomingVersion; version < CONTRACT_SCHEMA_VERSION; version += 1) {
    const migrate = CONTRACT_MIGRATIONS[version];
    if (!migrate) throw new ContractError(`No migration registered for contract schema version ${version}.`);
    payload = migrate(payload);
    migrated = true;
  }
  assertSecretFree(payload);
  // Recompute fingerprint for migrated payloads; verify stored fingerprint otherwise.
  const contract = deepFreeze(
    migrated
      ? { ...payload, fingerprint: contractFingerprint({ ...(payload as unknown as ResolvedExecutionContract), fingerprint: 'x' }) }
      : payload,
  ) as unknown as ResolvedExecutionContract;
  validateExecutionContract(contract);
  const recomputed = contractFingerprint(contract);
  if (recomputed !== contract.fingerprint) {
    throw new ContractError('Contract fingerprint mismatch; refusing to trust persisted snapshot.');
  }
  return contract;
}

// ─── Cancellation helpers ───────────────────────────────────────────────

export function createCancellationGroup(parentSignal?: AbortSignal): { controller: AbortController; signal: AbortSignal } {
  const controller = new AbortController();
  if (parentSignal) {
    const onAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return { controller, signal: controller.signal };
}

export function linkCancellation(parent: AbortSignal, child: AbortController): () => void {
  const onAbort = () => child.abort(parent.reason);
  if (parent.aborted) child.abort(parent.reason);
  else parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

// ─── Shared budget accountant ────────────────────────────────────────────

export interface BudgetReservation {
  readonly id: string;
  readonly iterations: number;
  readonly toolCalls: number;
  readonly tokens: number;
}

export class SharedBudgetAccountant {
  private iterations = 0;
  private toolCalls = 0;
  private tokens = 0;
  private readonly reservations = new Map<string, BudgetReservation>();
  private seq = 0;
  constructor(private readonly budget: ExecutionBudget) {}

  remaining(): { iterations: number; toolCalls: number; tokens: number } {
    return {
      iterations: Math.max(0, this.budget.maxIterations - this.iterations),
      toolCalls: Math.max(0, this.budget.maxToolCalls - this.toolCalls),
      tokens: Math.max(0, this.budget.maxTotalTokens - this.tokens),
    };
  }

  reserve(iterations = 0, toolCalls = 0, tokens = 0): BudgetReservation | null {
    if (!Number.isFinite(iterations) || !Number.isFinite(toolCalls) || !Number.isFinite(tokens)) return null;
    if (iterations < 0 || toolCalls < 0 || tokens < 0) return null;
    const rem = this.remaining();
    if (iterations > rem.iterations || toolCalls > rem.toolCalls || tokens > rem.tokens) return null;
    this.seq += 1;
    const reservation: BudgetReservation = { id: `r${this.seq}`, iterations, toolCalls, tokens };
    this.reservations.set(reservation.id, reservation);
    this.iterations += iterations;
    this.toolCalls += toolCalls;
    this.tokens += tokens;
    return reservation;
  }

  consume(reservationId: string, actualIterations: number, actualToolCalls: number, actualTokens: number): void {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) return;
    this.iterations -= reservation.iterations;
    this.toolCalls -= reservation.toolCalls;
    this.tokens -= reservation.tokens;
    this.iterations += Math.max(0, actualIterations);
    this.toolCalls += Math.max(0, actualToolCalls);
    this.tokens += Math.max(0, actualTokens);
    this.reservations.delete(reservationId);
  }

  release(reservationId: string): void {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) return;
    this.iterations -= reservation.iterations;
    this.toolCalls -= reservation.toolCalls;
    this.tokens -= reservation.tokens;
    this.reservations.delete(reservationId);
  }

  isExhausted(): boolean {
    if (this.budget.maxIterations > 0 && this.iterations >= this.budget.maxIterations) return true;
    if (this.budget.maxToolCalls > 0 && this.toolCalls >= this.budget.maxToolCalls) return true;
    if (this.budget.maxTotalTokens > 0 && this.tokens >= this.budget.maxTotalTokens) return true;
    return false;
  }

  softReached(startedAt: number, now = Date.now()): boolean {
    if (this.budget.softMs <= 0) return false;
    return now - startedAt >= this.budget.softMs;
  }

  hardReached(startedAt: number, now = Date.now()): boolean {
    if (this.budget.softMs <= 0) return false;
    return now - startedAt >= this.budget.softMs + this.budget.graceMs;
  }
}

// ─── Re-export types from existing modules for convenience ──────────────
export type { HarnessContext } from '../harness/types';

// ─── Compatibility aliases ───────────────────────────────────────────────
export type ExecutionContract = ResolvedExecutionContract;
export const resolveContract = resolveExecutionContract;
export const attenuate = attenuateContract;
export const narrowContract = attenuateContract;
export const freezeContract = deepFreeze;
export const validateContract = validateExecutionContract;
export const fingerprintContract = contractFingerprint;
export type { MemoryPolicy as MemoryPolicyType } from '../memory/policy';
export type { CompiledPersonalization } from '../personalization/personalization';
export type { PermissionEnvelope } from '../execution/types';
export type { RunBudgetPolicy as RunBudgetPolicyType } from '../server/runtime/run-lifecycle';
export type { InteractionMode };
