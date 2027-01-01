/**
 * Palimpsest public surface.
 *
 * `browser.ts` is intentionally not re-exported here: it imports IndexedDB and
 * must only be reached from browser code. This module stays safe for the run
 * server.
 */

export { Palimpsest } from './engine';
export type { PalimpsestOptions } from './engine';

export { DEFAULT_POLICY, SECTION_ORDER, policyVersionId, validatePolicy } from './policy';
export type { PackSection, PolicyConfig } from './policy';

export { MEMORY_PACK_CONTRACT, compilePack, assignCitations } from './pack';
export type { CompilePackInput, PackSource } from './pack';

export { analyzeIntent, attentionFor, chooseTier, isLiveAt, reciprocalRankFusion, recallMemory } from './recall';
export type { QueryPlan, RecallDeps, RecallOutcome, QuestionType } from './recall';

export { runExtraction, validateProposal, claimProposalSchema, verifierVerdictSchema, looksInstructionLike, looksSensitive } from './extract';
export type { ClaimProposal, ExtractDeps, ExtractInput, ExtractionResult, RejectedProposal, VerifierVerdict } from './extract';
export { claimIdFor, replayExtractionRecord } from './extract';

export { appendJournal, journalForUser, resealJournalEntry, verifyJournal } from './journal';
export type { CorrectionJournalEntry, ExtractionJournalEntry, JournalEntry, JournalInput, OutcomeJournalEntry } from './journal';
export { applyCorrection, rebuildClaims } from './rebuild';
export type { RebuildResult } from './rebuild';
export { activeBeliefs, activeViews, rollbackBuild, sleepCycle } from './sleep';
export type { MemoryDiff, SleepDeps, SleepReport } from './sleep';
export { LlmOutputError, PROMPTS, parseJson, proposeClaims, verifyProposals } from './llm';
export type { LlmClient, LlmRequest, PromptRegistry, PromptTemplate } from './llm';
export { resolveProposal } from './resolve';
export type { ClaimDraft, ResolutionOp } from './resolve';
export { appendEvents } from './observe';
export type { ExtractionWindow, ObserveResult } from './observe';

export { authorizeAction, permissionMatches } from './gate';
export { forgetSelector } from './forget';
export type { ForgetResult } from './forget';
export { auditState, verifyActiveBuilds, verifyLedgerChain, verifyNonAmplification, verifySupersession, journalIntegrity } from './audit';
export type { AuditCheck, AuditReport } from './audit';
export { applyOutcome, utilityMean } from './utility';

export { createInMemoryRepository, createSnapshotRepository, emptyState } from './store';
export type { MemoryRepository, PalimpsestState, SnapshotStore } from './store';

export { PREDICATES, getPredicate, isAuthorityPredicate, normalizePredicate } from './predicates';
export type { PredicateDef } from './predicates';

export { sha256Hex, stableStringify, shortId } from './hash';
export { trustFor, deriveTrust, TRUST } from './types';
export type * from './types';
