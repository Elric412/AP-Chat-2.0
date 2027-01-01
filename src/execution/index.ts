/**
 * Autonomous execution kernel — public surface.
 *
 * Import from here rather than from individual modules so the boundary stays
 * explicit: contracts, deterministic policy/graph/compiler/verification,
 * capability factory, durable kernel/store, replay and health.
 */

export * from './types';
export * from './contract';
export {
  EFFECT_ORDER,
  effectRank,
  effectAtMost,
  maxEffect,
  riskRank,
  riskAtLeast,
  authorizeAction,
  withinResources,
  attenuatePermissions,
  retryDecision,
  checkBudget,
  emptyUsage,
  approvalBindingKey,
  approvalIsUsable,
} from './policy';
export type {
  AuthorizationInput,
  AuthorizationDecision,
  AuthorizationVerdict,
  RetryDecision,
  BudgetUsage,
  ApprovalBinding,
} from './policy';
export {
  stableHash,
  stableStringify,
  hashContent,
  computeGraphHash,
  computeFingerprints,
  validateGraph,
  topologicalOrder,
  readyNodes,
  deriveNodeStatuses,
  diffGraphs,
  summarizeRevisionChange,
} from './graph';
export type { ValidationContext, ValidationResult, GraphDiff, RevisionChangeInput } from './graph';
export {
  compileTask,
  recompileTask,
  validationContext,
  mandatoryCriteria,
  summarizeCompile,
  missingDeliverablePaths,
} from './compiler';
export type { CompileInput, CompileResult, RecompileInput, RecompileResult } from './compiler';
export { compileWithSynthesis, sanitizeSynthesizedDeliverables } from './synthesis';
export type {
  DeliverableSynthesizer,
  SynthesisOptions,
  SynthesisProvenance,
  SynthesisRequest,
} from './synthesis';
export { ReplayMigrationRegistry, replayMigrationRegistry } from './migrations';
export type {
  MigrationApplication,
  ReplayGraphMigration,
  ReplayMigrationContext,
} from './migrations';
export {
  VerifierRegistry,
  BUILTIN_VERIFIERS,
  VERIFIER_VERSION,
  qualifyVerifier,
  qualifyVerifiers,
  evaluateCompletion,
  isStrongEvidence,
  verdictLabel,
} from './verification';
export type {
  VerifierDefinition,
  VerifierQualificationResult,
  QualificationCase,
  EvidenceDraft,
  VerificationContext,
  ArtifactView,
  EvaluateInput,
} from './verification';
export {
  CapabilityRegistry,
  buildCapability,
  capabilityHash,
  capabilityToGraph,
  validateCapability,
  runCapabilityContractTests,
  canTransitionCapability,
} from './capabilities';
export type {
  CapabilityDraft,
  CapabilityValidationContext,
  CapabilityValidationResult,
  DiscoveryResult,
} from './capabilities';
export { ExecutionStore } from './store';
export type { RunRow, OutboxRow, RevisionRow } from './store';
export { ExecutionKernel } from './kernel';
export type { KernelOptions, CreateRunResult, RecoveryReport, KernelSnapshot } from './kernel';
export {
  ToolRegistry,
  BUILTIN_TOOLS,
  FS_WRITE,
  FS_READ,
  FS_LIST,
  TEXT_RENDER,
  EXTERNAL_TICKET,
  safeResolve,
  writeFileDurably,
  ToolError,
} from './tools';
export { reconstructRun, simulateRun, forkRun, renderTimeline } from './replay';
export type { Reconstruction, TimelineEntry, SimulationResult, ForkResult, ReplayCompatibility } from './replay';
export { checkHealth } from './health';
export type { HealthOptions } from './health';

// Unified execution envelope (Phase 2).
export * from './envelope';
// Unified evidence and provenance (Phase 2).
export * from './evidence';
// Execution-to-learning events (Phase 2).
export * from './learning-events';
export { analyzeIntent } from './intent-analysis';
export type { IntentAnalysis } from './intent-analysis';
export {
  deriveVerificationPlan,
  assessGeneratedTestSuite,
} from './verification-plan';
export type {
  VerificationPlan,
  VerificationStep,
  VerificationFamily,
  VerificationExecutor,
  GeneratedTest,
  TestSuiteAssessment,
  TestSuiteFinding,
} from './verification-plan';
export { predictFailure, stepsFromJournal } from './failure-prediction';
export type {
  FailurePrediction,
  FailurePredictionOptions,
  FailureSignal,
  Intervention,
  RiskBand,
  StepSignal,
} from './failure-prediction';
