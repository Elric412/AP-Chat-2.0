/**
 * Context integrity & response intelligence.
 *
 * Typed context provenance, task-intent classification, proportional routing,
 * task-aware output contracts, memory gating, control-plane isolation,
 * verification semantics and deterministic response-quality evaluation.
 */

export * from './types';
export {
  classifyTaskIntent,
  classifyTask,
  recommendExecutionStrategy,
  buildRoutingTrace,
  isContinuationRequest,
  isDefaultDirectClassification,
} from './intent';
export type { RoutingOptions } from './intent';
export {
  extractExplicitCommand,
  extractExplicitSkillRefs,
  extractSkillCliInvocation,
  isExplicitCommandRequest,
  buildExplicitTaskDirective,
} from '../lib/explicit-request';
export type { ExplicitCommandRequest, SkillCliInvocation } from '../lib/explicit-request';
export {
  evaluateExecutionFidelity,
  commandExecutionStages,
  findUnverifiedExecutionClaim,
  buildCommandExecutionContract,
} from './execution-fidelity';
export type {
  CommandExecutionEvidence,
  CommandExecutionRequest,
  CommandExecutionStage,
  ExecutionFidelityResult,
} from './execution-fidelity';
export {
  finalizeUserFacingResponse,
} from './response-finalizer';
export type {
  FinalizeUserFacingResponseInput,
  FinalizedUserFacingResponse,
} from './response-finalizer';
export {
  outputContractFor,
  contractForClassification,
  allowsDiagnosticsFooter,
  shouldSurfaceDiagnostics,
} from './contracts';
export {
  planMemoryUse,
  filterMemoryBlockForTask,
  frameMemoryBlock,
  prepareMemoryBlock,
} from './memory-gate';
export {
  findControlPlaneTerms,
  findDiagnosticFooterMarkers,
  containsInternalMetadata,
  sanitizePlanningSummary,
  sanitizeAcceptanceCriteria,
  scrubInternalMetadata,
  findLeakageInPrompt,
} from './planning-isolation';
export {
  buildVerifierFeedbackSummary,
  buildDeterministicVerifierFeedback,
  assessVerificationAxes,
  buildMaterialNotice,
} from './verification';
export {
  createContextRecord,
  userInstructionRecord,
  memoryRecord,
  continuityRecord,
  controlRecord,
  generatedRecord,
  resolveContextBundle,
  renderContextBundle,
} from './context-bundle';
export {
  evaluateResponseQuality,
  detectFalseUserAttribution,
  isCleanReport,
} from './quality';
export {
  FROZEN_SCENARIOS,
  scenarioById,
} from './scenarios';
export {
  evaluateFrozenScenario,
  evaluateFrozenSuite,
  formatMetricsReport,
  estimateContextTokens,
} from './evaluation';
export type { ScenarioEvaluation, FrozenSuiteMetrics } from './evaluation';
