/**
 * AP-Neuroplastic Intelligence X — public surface.
 *
 * APNI-X is the adaptive intelligence layer: it learns a contextual model of
 * the user, an empirical model of the system's own competence, and a typed
 * relationship network over task, project, model, skill, tool and strategy. It
 * compiles that into an immutable behaviour policy per run, records outcomes,
 * and proposes — never silently applies — durable changes.
 *
 * It is not a second memory engine (Palimpsest owns memory), not a second
 * capability fabric (APX owns capabilities) and not a second planner (the
 * Cognitive Architecture Compiler owns execution topology).
 */

export * from './types';
export { ApniEngine, APNI_DEFAULT_POLICY, beliefApplies, canonicalPreference, formatRatio } from './engine';
export type {
  ApniEngineOptions,
  ApniOverview,
  BeginTurnInput,
  BeginTurnResult,
  CompleteTurnInput,
  CompleteTurnResult,
  CompleteTurnRlmInput,
  UserIntelligenceView,
} from './engine';
export { MemoryApniStore, LocalStorageApniStore, APNI_STORAGE_KEY, emptyState, frozenSnapshot, reviveState } from './store';
export type { KeyValueStorage } from './store';
export {
  applyBeliefEvidence,
  beliefKey,
  correctBelief,
  detectCorrection,
  detectDrift,
  effectiveConfidence,
  extractDriftObservations,
  extractExplicitPreferences,
  findConflicts,
  matchScope,
  newBelief,
  normalizePreferenceValue,
  resolvePreference,
  resolvePreferences,
  retractBelief,
} from './preferences';
export type { BeliefEvidence, BeliefUpdate, DriftSignal, ExtractedPreference, Observation, PreferenceConflict, PreferenceResolutionTable, ScopeMatchResult } from './preferences';
export {
  competenceKey,
  componentPrior,
  estimateCompetence,
  rankComponents,
  recordCompetenceOutcome,
  summariseComponent,
  verificationReliability,
} from './self-model';
export type { ComponentSummary, RankedComponent, OutcomeObservation, VerificationReliability } from './self-model';
export {
  activateRelationships,
  candidateRelationsForEpisode,
  effectiveRelationshipStrength,
  factorizedScore,
  inhibitRelationship,
  newRelationship,
  node,
  observeRelationship,
  relationshipKey,
  supersedeRelationship,
  PLASTICITY_RATES,
} from './relationships';
export type { ActiveRelationship, CandidateRelation, RelationshipObservation } from './relationships';
export {
  consolidate,
  consolidationDue,
  evaluateProposal,
  mayDriveRuntime,
  narrowScope,
  observeImplicitSignals,
  scopeForTurn,
} from './plasticity';
export type { ProposalDraft, ProposalEvaluationInput, SlowPathResult } from './plasticity';
export {
  banditKey,
  banditState,
  evaluateActions,
  evaluateMetaPolicies,
  selectMetaAction,
  selectMetaActionLearned,
  updateBandit,
} from './meta-controller';
export type { LearnedSelectionInput, MetaContext, MetaPolicyReport, MetaTrial } from './meta-controller';
export {
  compileBehaviourPolicy,
  describePolicy,
  diffPolicies,
  isPolicyFresh,
  policyDirectiveText,
  policyScope,
  retractPolicy,
  STATIC_DEFAULTS,
} from './compile';
export type { CompileConstraints, CompileInput, PolicyDiff, PolicyLeverDelta } from './compile';
export {
  detectFriction,
  frictionProposals,
  frictionTrends,
} from './friction';
export type { FrictionProposalDraft, FrictionInput } from './friction';
export { admitSuggestions, dismissSuggestion, markSuggestionShown } from './proactive';
export type { AdmissionResult, ProactiveCandidateInput } from './proactive';
export {
  canTransitionRecipe,
  capabilityGapPlan,
  capabilityGapProposalId,
  evaluateRecipe,
  recipeCandidatesFromEpisodes,
  recipeFit,
  transitionRecipe,
} from './recipes';
export type { CapabilityGapStep, RecipeDraft, RecipeEvaluation, RecipeFit } from './recipes';
export { createBrowserApni, browserApni, resetBrowserApni, APNI_LOCAL_IDENTITY } from './browser';
export type { BrowserApni } from './browser';
export { runAdaptationBenchmark, adaptationLift, SCENARIOS } from './evaluation';
export type { BaselineMetrics, BaselineName, EvaluationReport, ScenarioResult, SimScenario, SimTurn } from './evaluation';
export {
  applyExperiential,
  applyExperientialOutcome,
  draftExperiential,
  experientialKind,
  experientialQueryFor,
  experientialSignature,
  promptDigestOf,
  reconcileContradictingLesson,
  retireExperiential,
  retrieveExperiential,
} from './experiential';
export type { CounterfactualInput, ExperientialDraft, ExperientialQuery } from './experiential';
export {
  assessRlmActivation,
  dedupeRlmOutcomes,
  draftRlmOutcome,
  learnedRlmOffset,
  rlmStrategyStats,
  structuralRlmStrategy,
  taskCategoryFor,
} from './rlm-intel';
export type { RlmActivationInput, RlmActivationRecommendation, RlmStrategyStats } from './rlm-intel';
export {
  DEFAULT_CONTEXT_PRIORITY,
  NEUTRAL_CONTEXT_ADVICE,
  applyContextAdaptation,
  contextRetrievalRecommendation,
  contextSourceKindOf,
  contextSourcesFromSnapshot,
  contextUtilitySummary,
  recordContextFeedback,
} from './context-intel';
export type { ContextAdaptedCandidate, ContextFeedbackInput, ContextRetrievalRecommendation, ContextUtilitySummary } from './context-intel';
export {
  createContinualLearningBridge,
  createRecordingContinualPort,
  isLearnableEpisode,
  toCollectExperienceInput,
} from './continual';
export type { ContinualCaptureMeta, ContinualLearningPort, ContinualSlowReport } from './continual';
export { draftChildOutcome, normalizeSurfaceOutcome, recordSurfaceOutcome } from './surfaces';
export type { ChildAgentInput, SurfaceOutcomeInput, SurfaceOutcomeStatus, SurfaceRecordResult, SurfaceRlmReport } from './surfaces';
export {
  APNI_EXPORTABLE_COLLECTIONS,
  deleteOwnerData,
  derivedItemId,
  exportOwnerData,
  learningQuality,
  withdrawDerivedItem,
} from './governance';
export type { ApniExport, ApniLearningQuality } from './governance';
export { detectWeaknesses, proposeImprovements, toImprovementHypothesis } from './rsi-bridge';
export type { ApniImprovementProposal, ApniWeakness, WeaknessKind } from './rsi-bridge';
export {
  ABLATION_CONFIGURATIONS,
  ABLATION_SCENARIOS,
  CONFIGURATIONS,
  runAblationBenchmark,
} from './ablation';
export type {
  AblationConfigReport,
  AblationConfiguration,
  AblationFeatures,
  AblationMetrics,
  AblationReport,
  AblationScenario,
  AblationScenarioResult,
  AblationStep,
} from './ablation';
export {
  beginBrowserApniTurn,
  beginServerApniTurn,
  configureServerApniContinual,
  configureServerApniStore,
  existingServerApniEngine,
  getOrCreateServerApniEngine,
  finishBrowserApniTurn,
  finishServerApniTurn,
  noteBrowserCorrection,
  noteServerCorrection,
  resetServerApni,
  APNI_GLOBAL_SCOPE,
} from './chat-bridge';
export type { ApniBridgeTurn, ApniOutcomeInput, ApniTurnInput } from './chat-bridge';
export { resolveApniSurface } from './chat-bridge';
export { apniAdaptationForContract, surfaceForApniTurn } from './execution-adaptation';
export type { ApniContractAdaptationOptions } from './execution-adaptation';
