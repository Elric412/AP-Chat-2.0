/**
 * Intelligence architecture entry point.
 *
 * Three capabilities, one runtime:
 *   - `rlm/`       inference-time context exploration and recursion
 *   - `learning/`  experience, lessons, multi-layer memory, consolidation
 *   - `rsi/`       diagnosis, candidates, evaluation, promotion, rollback
 */

export * from './types';
export { IntelligenceRuntime, type IntelligenceRuntimeConfig, type IntelligenceTool } from './runtime';
export type { PrepareRunInput, RunPreparation, FinishRunInput, FinishRunReport } from './runtime';
export { MemoryIntelligenceStore, COLLECTION_LIMITS } from './store';
export { LocalStorageIntelligenceStore } from './store-browser';
export { RecursiveContextEnvironment, makeSource } from './rlm/environment';
export { RlmOrchestrator, parseChildResponse, type RlmSubcallModel, type RlmToolName } from './rlm/orchestrator';
export { RLM_TOOL_DEFINITIONS, RLM_TOOL_NAMES } from './rlm/tools';
export { decideRlm, type RlmDecision, type RlmDecisionInput, type RlmMode } from './rlm/policy';
export { RlmBudgetExceeded, RlmResourceLedger } from './rlm/budget';
export { buildExperience, ExperienceLedger, touchedWorkspace } from './learning/collector';
export { LessonEngine, detectObservations, detectCorrectionSignal } from './learning/lessons';
export {
  MemoryRetriever,
  consolidate,
  upsertFact,
  type FactWriteResult,
  type LayerRecall,
  type RecallQuery,
} from './learning/memory';
export { WorkingMemory, isWorkingStateFresh } from './learning/working-memory';
export { RsiEngine, type RsiRunReport } from './rsi/engine';
export { buildDiagnosticDigest, diagnose, knobFor, type DiagnosticDigest } from './rsi/analyzer';
export {
  buildReflectionPrompt,
  parseReflectedProposals,
  synthesizeAlternativeForWeakness,
  type ReflectedProposal,
  type RsiReflector,
} from './rsi/reflector';
export { evaluateCandidate, EVALUATION_SPEC, splitValidation } from './rsi/evaluator';
export {
  classifyOutcome,
  cleanRate,
  describeEvidence,
  isCleanCompletion,
  isFailure,
  isVerifiedSuccess,
  metricFor,
  rateFor,
  verifiedRate,
  evidenceWeight,
  type OutcomeEvidence,
} from './outcome';
export { experimentFrom, datasetFingerprint, verdictFromExperiment } from './rsi/experiment';
export { differenceInterval, intervalClears, intervalExcludes, wilsonInterval } from './rsi/statistics';
export { KNOB_SPECS, resolveHarness, renderHarnessBlock, validatePatch, DEFAULT_HARNESS } from './rsi/catalog';
export { ContinualHarness, HARNESS_LIMITS, selectHarnessEntries, triggerMatches } from './harness/registry';
export { HarnessRefiner, experienceToObservation } from './harness/refine';
export type {
  HarnessEntry,
  HarnessEntryKind,
  HarnessProposal,
  HarnessVersionRecord,
  RefineObservation,
  SubagentSpec,
} from './harness/types';
export { PtcKernel, WorkerPtcRuntime, PtcUnavailableError, createPtcWorker } from './ptc/kernel';
export { createPtcTools, ptcAvailable, PTC_TOOL_DEFINITIONS } from './ptc/tools';
export { DEFAULT_PTC_LIMITS, type PtcLimits, type PtcStatus } from './ptc/types';
export {
  assessConsensus,
  needsConsensus,
  normalizeClaim,
  evaluateJudges,
  type ClaimAssessment,
  type ConsensusResult,
  type ConsensusSignals,
  type EvidenceCheck,
  type JudgeReport,
  type ModelProposal,
  type PairwiseJudgement,
  type ProposalClaim,
} from './consensus';
export { AgentBus, getAgentBus, resetAgentBus } from './orchestration/bus';
export { createAgentTools, ORCHESTRATION_TOOL_DEFINITIONS } from './orchestration/tools';
export { AGENT_MESSAGE_LIMITS, type AgentRoster, type AgentSessionRow } from './orchestration/types';
export { GoalStore, isOpenGoal, type ThreadGoal } from './longrun/goal';
export { HeartbeatStore, parseInterval, type Heartbeat } from './longrun/heartbeat';
export { LongRunController, type ContextSnapshot } from './longrun/controller';
export { createLongRunTools, LONG_RUN_TOOL_DEFINITIONS } from './longrun/tools';
export {
  DEFAULT_INTELLIGENCE_SETTINGS,
  getIntelligenceSettings,
  saveIntelligenceSettings,
  clampSettings,
  type IntelligenceSettings,
  type RsiAutonomyMode,
} from './settings';
export * from './rsi/targets';
export * from './rsi/artifacts';
export * from './rsi/consumers';
export * from './rsi/diagnosis';
export * from './rsi/ledger';
export * from './rsi/pareto';
export * from './rsi/evolution';
export * from './rsi/benchmark-suite';
export * from './rsi/meta';
export * from './rsi/triggers';
export * from './rsi/integrations';
export * from './rsi/validation';
export * from './rsi/synthesis';
