/** Public surface of the AP Context Intelligence subsystem. */

export * from './types';
export { stableHash, canonicalJson, fingerprint, deepFreeze } from './hash';
export {
  makeCandidate,
  indexDependencies,
  invalidatedBy,
  isStale,
  registryFingerprint,
  type CandidateInput,
  type DependencyIndex,
} from './registry';
export {
  allocateContextBudget,
  utilityPerToken,
  defaultCategoryCaps,
  type BudgetRequest,
  type UtilitySignals,
} from './budget';
export {
  createWorkingSet,
  applyWorkingSetEvent,
  applyWorkingSetEvents,
  projectWorkingSet,
  serializeWorkingSet,
  parseWorkingSet,
  workingSetSchema,
  WORKING_SET_VERSION,
  type WorkingSet,
  type WorkingSetEvent,
  type WorkingSetProjection,
} from './working-set';
export {
  progressiveRetrieve,
  rankEvidence,
  selectDiverse,
  reciprocalRankFusion,
  lexicalOverlap,
  type RetrievalSource,
  type RetrievalNeed,
  type RetrievedItem,
  type RankedEvidence,
  type RetrievalResult,
  type RetrievalStrategy,
} from './retrieval';
export {
  compress,
  validateCompression,
  compressionRecord,
  MemoryCompressionArchive,
  CompressionFailureLog,
  type CompressionInput,
  type CompressionOutput,
  type CompressionArchive,
  type CompressionValidation,
  type CompressionFailure,
} from './compression';
export {
  VersionedContextCache,
  IncrementalTokenCounter,
  contextCache,
  type CacheEntryMeta,
  type TokenCounter,
} from './cache';
export { planProviderCache, compareCompactionCacheEconomics } from './provider-cache';
export { buildContextSnapshot, verifySnapshot, type SnapshotInput } from './snapshot';
export { describeSnapshot, type SnapshotDiagnostics } from './diagnostics';
export {
  summariseObservations,
  suggestPolicy,
  MemoryContextPolicyStore,
  BASELINE_POLICY,
  ABLATION_VARIANTS,
  type ContextPolicyStore,
  type ContextFailure,
  type ContextFailureClass,
  type PolicyParameters,
  type PolicyVariant,
} from './policy';
export {
  palimpsestRetrievalSource,
  projectBrainRetrievalSource,
  skillRetrievalSource,
  designRetrievalSource,
  collectContext,
  evidenceToCandidates,
  type CollectedContext,
  type MemoryRecallPort,
  type ProjectBrainPort,
  type ProjectBrainHit,
  type SkillCandidateItem,
  type DesignCandidateItem,
} from './adapters';
export {
  workingSetForRun,
  workingSetCandidate,
  missionContractCandidate,
  compressRunCandidates,
  compressToolHistory,
  compressToolText,
  projectChildContext,
  workingSetAfterTool,
  type RunWorkingSetInput,
  type ChildContextProjection,
} from './run-integration';
export {
  MemoryWorkingSetStore,
  BrowserWorkingSetStore,
  serverWorkingSets,
  type WorkingSetStore,
} from './working-set-store';
export {
  compileContext,
  prepareCandidates,
  renderCompiledContext,
  snapshotIdFor,
  utilitySignalsOf,
  type CompileContextInput,
  type CompiledContext,
  type CandidatePreparation,
} from './compiler';
export * from './mode-adapters';
