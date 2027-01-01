/**
 * Research engine — shared contracts.
 *
 * Research is reducing uncertainty through systematic investigation, not
 * collecting links. These types are the persistent artifacts that make that
 * possible: a contract that states what the investigation must establish, two
 * graphs (what to find, what was found), and an append-only event log that the
 * UI renders as real execution state.
 *
 * Everything here is provider independent. A model may help compile a plan or
 * phrase a summary, but it never owns the investigation state.
 */

import type { NormalizedError } from '../diagnostics/types';

export type ResearchProfile = 'normal' | 'deep';

/** Specialist capability that can own an investigation task. */
export type ResearchWorkerRole =
  | 'lead'
  | 'web'
  | 'academic'
  | 'technical'
  | 'evidence'
  | 'contradiction'
  | 'auditor'
  | 'synthesizer';

export type ResearchStage =
  | 'created'
  | 'compiling'
  | 'planning'
  | 'awaiting_approval'
  | 'researching'
  | 'analyzing'
  | 'verifying'
  | 'synthesizing'
  | 'auditing'
  | 'completed'
  | 'paused'
  | 'cancelled'
  | 'failed'
  | 'recovering';

export const TERMINAL_RESEARCH_STAGES = new Set<ResearchStage>([
  'completed',
  'cancelled',
  'failed',
]);

/**
 * Stage rules for a research run.
 *
 * `recovering` is the one deliberate reopen edge: a saved checkpoint may be
 * resumed from any stage, terminal included, but only through it. Without that
 * edge a finished report could be relabelled as paused or cancelled, and a
 * stage that never produced a dossier could claim `completed`.
 */
export function canTransitionResearchStage(
  current?: ResearchStage,
  next?: ResearchStage,
): boolean {
  if (!next) return false;
  if (!current) return true;
  if (current === next) return true;
  if (next === 'recovering') return true;
  if (TERMINAL_RESEARCH_STAGES.has(current)) return false;
  if (next === 'completed') {
    return current === 'synthesizing' || current === 'auditing';
  }
  return true;
}

export type ResearchTrustTier = 'official' | 'primary' | 'reputable' | 'unknown' | 'low';

export type SourceKind =
  | 'primary'
  | 'official'
  | 'academic'
  | 'technical'
  | 'news'
  | 'reference'
  | 'any';

/** What a source *is*, judged independently of how authoritative it looks. */
export type SourceCategory = SourceKind;

export interface ResearchQuestion {
  id: string;
  question: string;
  /** Why this question matters to the objective. */
  rationale: string;
  /** 0..1 — how central the question is to the final answer. */
  importance: number;
  /** Named evidence that would answer it, e.g. "dated benchmark table". */
  evidenceRequirements: string[];
  /** Question ids that must be answered first. */
  dependsOn: string[];
  status: 'pending' | 'running' | 'completed' | 'unresolved' | 'cancelled';
}

export interface ResearchBudget {
  maxInvestigations: number;
  maxSearches: number;
  maxOpens: number;
  maxSources: number;
  maxModelCalls: number;
  maxWallMs: number;
  maxWorkers: number;
}

export interface SourceRequirement {
  kind: SourceKind;
  minimum: number;
  description: string;
}

export interface DeliverableRequirement {
  format: 'answer' | 'brief' | 'dossier';
  sections: string[];
  requireCitations: boolean;
  maxWords: number;
}

export type VerificationKind =
  | 'claim_support'
  | 'independent_corroboration'
  | 'accessibility'
  | 'temporal'
  | 'contradiction';

export interface VerificationRequirement {
  kind: VerificationKind;
  /** Evidence items the requirement needs (1 for support, 2+ for corroboration). */
  minimumEvidence: number;
  appliesTo: 'critical' | 'all_claims';
}

export type CompletionKind = 'coverage' | 'evidence' | 'verification' | 'adversarial';

export interface CompletionCriterion {
  id: string;
  description: string;
  kind: CompletionKind;
  /** 0..1 for coverage, an absolute count otherwise. */
  threshold: number;
}

export interface ResearchContract {
  id: string;
  objective: string;
  primaryQuestion: string;
  subQuestions: ResearchQuestion[];
  scope: {
    included: string[];
    excluded: string[];
    temporalBoundary?: string;
    geographicBoundary?: string;
  };
  sourceRequirements: SourceRequirement[];
  deliverableRequirements: DeliverableRequirement;
  verificationRequirements: VerificationRequirement[];
  executionProfile: ResearchProfile;
  budget: ResearchBudget;
  completionCriteria: CompletionCriterion[];
  assumptions: string[];
  createdAt: string;
  version: number;
}

/* ── Investigation graph ────────────────────────────────────────────────── */

export type InvestigationStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type InvestigationNodeKind =
  | 'question'
  | 'task'
  | 'hypothesis'
  | 'requirement'
  | 'adversarial'
  | 'change_check';

export type InvestigationEdgeKind =
  | 'depends_on'
  | 'investigates'
  | 'derived_from'
  | 'resolves'
  | 'blocks'
  | 'supersedes';

export interface InvestigationNode {
  id: string;
  question: string;
  objective: string;
  kind: InvestigationNodeKind;
  /** Question this node serves, when it is a task rather than a question. */
  questionId: string;
  status: InvestigationStatus;
  priority: number;
  /** 0..1 — how much the final answer depends on this node. */
  importance: number;
  dependencies: string[];
  evidenceRequirements: string[];
  /** Specialist capability that owns this node. */
  worker: ResearchWorkerRole;
  /** Query seeds generated by the scheduler, not by the model. */
  querySeeds: string[];
  /** Restrict discovery to these domains (academic/technical investigations). */
  domainHints: string[];
  /** Claim an adversarial or revalidation investigation is testing. */
  targetClaimId?: string;
  assignedWorker?: string;
  attempts: number;
  lastOutcome?: string;
  createdAt: string;
  updatedAt: string;
}

export interface InvestigationEdge {
  id: string;
  from: string;
  to: string;
  kind: InvestigationEdgeKind;
}

export interface InvestigationGraphState {
  nodes: InvestigationNode[];
  edges: InvestigationEdge[];
}

/* ── Evidence graph ─────────────────────────────────────────────────────── */

export type Independence = 'independent' | 'shared_origin' | 'unknown';

export type PeerReviewStatus = 'peer_reviewed' | 'preprint' | 'unknown';
export type ResearchSourceType = 'primary_research' | 'primary' | 'secondary' | 'aggregator' | 'unknown';
export type ResearchFinalizationState =
  | 'complete'
  | 'incomplete_informative'
  | 'inconclusive'
  | 'blocked'
  | 'failed';
export type EvidenceType =
  | 'direct_experimental'
  | 'observational'
  | 'computational'
  | 'preprint'
  | 'theoretical'
  | 'review'
  | 'replication'
  | 'clinical'
  | 'unknown';
export type EvidenceStrength = 'strong' | 'moderate' | 'weak' | 'none';

export interface EvidenceProfile {
  readonly domain: 'bci' | 'general';
  readonly criteria: readonly string[];
  readonly metrics: Readonly<Record<string, string | number>>;
  readonly modality?: string;
  readonly invasive?: 'invasive' | 'noninvasive' | 'unknown';
  readonly cohort?: string;
  readonly clinicalApplicability?: string;
  readonly limitations: readonly string[];
}

export interface ConfidenceBasis {
  /** Named, deterministic inputs to the number; not a calibrated probability. */
  readonly method: 'evidence_strength_v1';
  readonly passageSupport: number;
  readonly independentOrigins: number;
  readonly sourceAccessible: boolean;
  readonly peerReviewStatus: PeerReviewStatus;
  readonly relevance: number;
  readonly explanation: string;
}

export interface ResearchSource {
  id: string;
  url: string;
  canonicalUrl: string;
  domain: string;
  title: string;
  category: SourceCategory;
  trust: ResearchTrustTier;
  publishedAt?: string;
  updatedAt?: string;
  submittedAt?: string;
  authors?: string[];
  venue?: string;
  doi?: string;
  peerReviewStatus?: PeerReviewStatus;
  sourceType?: ResearchSourceType;
  aggregator?: boolean;
  fullTextRetrieved?: boolean;
  accessType?: 'metadata' | 'abstract' | 'full_text';
  familyKey?: string;
  claimIds?: string[];
  runId?: string;
  projectId?: string;
  fetchedAt: number;
  accessible: boolean;
  /** Stable hash of the extracted text; duplicates share it. */
  contentHash: string;
  /** Sources derived from the same original publication share this key. */
  originKey: string;
  independence: Independence;
  /** Human-readable reasons for the assessment. */
  assessment: string[];
  extractionQuality: number;
  /** A source can be authoritative about its own claims without confirming them. */
  selfInterested: boolean;
}

export interface ResearchPassage {
  id: string;
  sourceId: string;
  chunkId: string;
  charRange: [number, number];
  text: string;
}

export type ClaimStatus =
  | 'proposed'
  | 'supported'
  | 'verified'
  | 'contested'
  | 'refuted'
  | 'unresolved'
  | 'stale'
  | 'superseded';

export interface ResearchClaim {
  id: string;
  statement: string;
  questionId: string;
  sourceId: string;
  passageId: string;
  /** Character range inside the source's extracted text. */
  charRange: [number, number];
  scope?: string;
  temporalContext?: string;
  status: ClaimStatus;
  supportingEvidenceIds: string[];
  contradictingEvidenceIds: string[];
  qualifyingEvidenceIds: string[];
  qualifications: string[];
  /** Independent origins that corroborate this claim (never raw link count). */
  corroboratedBySourceIds: string[];
  confidence: number;
  /** Methodology and inputs behind `confidence`; absent until evaluated. */
  confidenceBasis?: ConfidenceBasis;
  evidenceType?: EvidenceType;
  evidenceStrength?: EvidenceStrength;
  limitations?: string[];
  excerpt?: string;
  evidenceProfile?: EvidenceProfile;
  runId?: string;
  projectId?: string;
  /** True when the claim carries a number, date or named comparison. */
  critical: boolean;
  createdAt: string;
  updatedAt: string;
}

export type EvidenceEdgeKind =
  | 'SUPPORTS'
  | 'REFUTES'
  | 'QUALIFIES'
  | 'CONTRADICTS'
  | 'DERIVED_FROM'
  | 'CITES'
  | 'SUPERSEDES'
  | 'CORROBORATES';

export interface EvidenceEdge {
  id: string;
  from: string;
  to: string;
  kind: EvidenceEdgeKind;
  note?: string;
}

export type ContradictionKind =
  | 'numeric'
  | 'polarity'
  | 'negation'
  | 'temporal'
  | 'qualitative';

export interface ContradictionRecord {
  id: string;
  claimIds: [string, string];
  kind: ContradictionKind;
  description: string;
  /** Investigation that was scheduled (or ran) to resolve it. */
  investigationId?: string;
  resolved: boolean;
  resolution?: string;
}

export interface EvidenceGraphState {
  sources: ResearchSource[];
  passages: ResearchPassage[];
  claims: ResearchClaim[];
  edges: EvidenceEdge[];
  contradictions: ContradictionRecord[];
}

/* ── Adversarial verification ───────────────────────────────────────────── */

export interface AdversarialChallenge {
  id: string;
  claimId: string;
  question: string;
  kind:
    | 'counterevidence'
    | 'assumption'
    | 'alternative_explanation'
    | 'independence'
    | 'methodology'
    | 'recency'
    | 'scope';
  status: 'open' | 'investigated' | 'resolved';
  finding?: string;
  createdAt: string;
}

/* ── Reporting ──────────────────────────────────────────────────────────── */

export interface DossierFinding {
  claimId: string;
  statement: string;
  questionId: string;
  sourceIds: string[];
  sources: Array<{ title: string; url: string; domain: string }>;
  corroboration: number;
  independence: Independence;
  status: ClaimStatus;
  confidence: number;
  confidenceBasis?: ConfidenceBasis;
  evidenceType?: EvidenceType;
  evidenceStrength?: EvidenceStrength;
  limitations?: string[];
  excerpt?: string;
  evidenceProfile?: EvidenceProfile;
  /** True when the run did not meet its completion criteria. */
  preliminary?: boolean;
  contradictions: string[];
}

export interface DossierSection {
  questionId: string;
  question: string;
  findings: DossierFinding[];
  unresolved: string | null;
}

export interface DossierActivity {
  at: number;
  type: ResearchEventType;
  message: string;
}

export interface ResearchDossier {
  runId: string;
  projectId: string;
  title: string;
  profile: ResearchProfile;
  executiveSummary: string;
  scopeAndMethod: string[];
  keyFindings: DossierFinding[];
  sections: DossierSection[];
  contradictions: Array<{
    description: string;
    kind: ContradictionKind;
    resolved: boolean;
    resolution?: string;
    claimIds: [string, string];
  }>;
  alternativeExplanations: string[];
  unresolvedQuestions: Array<{ question: string; reason: string }>;
  limitations: string[];
  /** Explicit run outcome; synthesis must respect it. */
  finalization?: ResearchFinalizationState;
  preliminary?: boolean;
  evidenceProfiles?: EvidenceProfile[];
  comparisonNote?: string;
  sources: Array<{
    id: string;
    title: string;
    url: string;
    domain: string;
    category: SourceCategory;
    trust: ResearchTrustTier;
    independence: Independence;
    publishedAt?: string;
    updatedAt?: string;
    authors?: string[];
    venue?: string;
    peerReviewStatus?: PeerReviewStatus;
    sourceType?: ResearchSourceType;
    fullTextRetrieved?: boolean;
  }>;
  activity: DossierActivity[];
  metrics: {
    searches: number;
    sourcesOpened: number;
    investigations: number;
    claims: number;
    /**
     * For dossiers written with `metricsVersion: 2`: independently verified
     * claims only. Legacy dossiers (no `metricsVersion`) stored supported +
     * verified here; read them through `dossierEvidenceBreakdown()` so a
     * historical aggregate is never reinterpreted as independent verification.
     */
    verifiedClaims: number;
    /** Present from the corrected metric definitions onward. */
    metricsVersion?: 2;
    /** Claims whose passage supports them but that did not meet independent verification. */
    supportedClaims?: number;
    /** Claims independently corroborated to the contract's verification bar. */
    independentlyVerifiedClaims?: number;
    contestedClaims?: number;
    unresolvedClaims?: number;
    refutedClaims?: number;
    staleClaims?: number;
    independentOrigins: number;
    contradictions: number;
    seconds: number;
    modelCalls: number;
  };
  generatedAt: string;
}

/* ── Runtime state and events ───────────────────────────────────────────── */

export type ResearchEventType =
  | 'RESEARCH_CREATED'
  | 'CONTRACT_COMPILED'
  | 'PLAN_CREATED'
  | 'PLAN_UPDATED'
  | 'INVESTIGATION_NODE_CREATED'
  | 'WORKER_SCHEDULED'
  | 'WORKER_STARTED'
  | 'INVESTIGATION_COMPLETED'
  | 'INVESTIGATION_FAILED'
  | 'QUERY_EXECUTED'
  | 'SOURCE_DISCOVERED'
  | 'SOURCE_INSPECTED'
  | 'EVIDENCE_EXTRACTED'
  | 'CLAIM_CREATED'
  | 'CLAIM_VERIFIED'
  | 'CONFLICT_DETECTED'
  | 'FRONTIER_UPDATED'
  | 'ADVERSARIAL_CHALLENGE'
  | 'VERIFICATION_COMPLETED'
  | 'CHECKPOINT_SAVED'
  | 'REPORT_GENERATED'
  | 'STAGE_CHANGED'
  | 'RESEARCH_PAUSED'
  |   'RESEARCH_CANCELLED'
  | 'CONTEXT_COMPACTED'
  | 'RESEARCH_COMPLETED'
  | 'RESEARCH_FAILED'
  | 'INTENT_DETECTED'
  | 'ROUTE_SELECTED'
  | 'PROVIDER_SELECTED'
  | 'SEARCH_COMPLETED'
  | 'CACHE_HIT'
  | 'BUDGET_WARNING'
  | 'RECOVERY_STARTED'
  | 'RECOVERY_COMPLETED'
  | 'SOURCE_BLOCKED'
  | 'COMPLETION_EVALUATED'
  | 'DOSSIER_GENERATED';

export interface ResearchEvent {
  id: string;
  runId: string;
  seq: number;
  type: ResearchEventType;
  at: number;
  /** Short, user-facing statement. Never private chain-of-thought. */
  message: string;
  /** The run stage this event was recorded in, so transports can show progress. */
  stage?: ResearchStage;
  data?: Record<string, unknown>;
}

export interface ResearchUsage {
  /** Search queries attempted; a query is not a provider response. */
  searches: number;
  /** Search batches that returned a successful provider response. */
  searchResponses?: number;
  /** Search batches where every provider failed or was unavailable. */
  searchFailures?: number;
  /** Raw hits returned by successful search responses (before filtering). */
  searchResultHits?: number;
  /** Successful page opens only; failed attempts live in `openFailures`. */
  opens: number;
  /** Opens that were attempted and failed; counted against the open budget. */
  openFailures?: number;
  investigations: number;
  modelCalls: number;
  startedAt: number;
  finishedAt?: number;
}

export interface ResearchPriorArt {
  runId: string;
  contractId: string;
  objective: string;
  completedAt: string;
  claimCount: number;
  sourceCount: number;
}

export interface ResearchRunState {
  runId: string;
  projectId: string;
  conversationId?: string;
  profile: ResearchProfile;
  stage: ResearchStage;
  contract: ResearchContract;
  investigation: InvestigationGraphState;
  evidence: EvidenceGraphState;
  challenges: AdversarialChallenge[];
  dossier?: ResearchDossier;
  /** Latest structured context projection; the evidence graph remains the authority. */
  contextCompaction?: {
    summary: import('../context/compaction').CompactionSummary;
    note: string;
    archiveIds: string[];
    integrityOk: boolean;
    updatedAt: number;
  };
  /** Explicit stopping decision, so a report is never mistaken for completeness. */
  completion?: { complete: boolean; gaps: string[]; state?: ResearchFinalizationState };
  /** Finalization state with a reason and continuation path when incomplete. */
  finalization?: { state: ResearchFinalizationState; reason: string; gaps: string[]; continuation?: string };
  events: ResearchEvent[];
  usage: ResearchUsage;
  warnings: string[];
  steering: string[];
  /** Monotonic checkpoint counter, persisted with every durable transition. */
  checkpoint: number;
  /** Incremented when a plan is revised, so old work stays attributable. */
  version: number;
  priorRuns: ResearchPriorArt[];
  error?: string;
  /** Structured failure envelope from the last fatal failure, when available. */
  lastFailure?: NormalizedError;
  /** Set when the search backend itself cannot load; no search can succeed. */
  backendError?: string;
  createdAt: number;
  updatedAt: number;
  userId?: string;
}

export interface ResearchProject {
  projectId: string;
  title: string;
  objective: string;
  latestRunId: string;
  runIds: string[];
  createdAt: number;
  updatedAt: number;
  userId?: string;
}

/* ── Ports (injected; no provider or network code lives in the engine) ──── */

export interface ResearchSearchHit {
  title: string;
  url: string;
  snippet: string;
  published?: string;
  trust: ResearchTrustTier;
  source: string;
  handle?: string;
  provider?: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  journal?: string;
  authors?: string[];
  publicationTypes?: string[];
  fullTextUrl?: string;
  accessType?: 'metadata' | 'abstract' | 'full_text';
}

export interface ResearchSearchResult {
  query: string;
  hits: ResearchSearchHit[];
  warnings: string[];
}

export interface ResearchDocument {
  url: string;
  finalUrl: string;
  title: string;
  domain: string;
  publishedAt?: string;
  updatedAt?: string;
  authors?: string[];
  venue?: string;
  doi?: string;
  publicationTypes?: string[];
  accessType?: 'metadata' | 'abstract' | 'full_text';
  fetchedAt: number;
  trust: ResearchTrustTier;
  text: string;
  passages: Array<{ chunkId: string; text: string; charRange: [number, number] }>;
  accessible: boolean;
  handle?: string;
}

export interface ResearchSearchFailureContext {
  provider?: string;
  operation?: 'search' | 'open' | 'extract';
  httpStatus?: number;
  providerCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  attempts?: number;
  fallbackAttempted?: boolean;
  budgetRemaining?: number;
}

export type ResearchPortResult<T> =
  | { ok: true; value: T; warnings: string[] }
  | {
      ok: false;
      code: string;
      message: string;
      warnings: string[];
      failure?: ResearchSearchFailureContext;
    };

/** Parent research context that survives query generation into retrieval. */
export interface ResearchSearchContext {
  objective: string;
  subQuestion?: string;
  researchIntent?: string;
  domain?: string;
  academic?: boolean;
  sourceTypes?: string[];
  freshness?: 'day' | 'week' | 'month' | 'year';
  exclusions?: string[];
  depth?: 'quick' | 'normal' | 'deep';
}

export interface ResearchSearchOptions {
  queries: string[];
  freshness?: 'day' | 'week' | 'month' | 'year';
  domains?: { allow?: string[]; deny?: string[] };
  maxResults?: number;
  /** Original research context; subqueries retain its source requirements. */
  context?: ResearchSearchContext;
}

export interface ResearchToolPort {
  search(input: ResearchSearchOptions, signal?: AbortSignal): Promise<ResearchPortResult<ResearchSearchResult>>;
  open(input: { url?: string; handle?: string }, signal?: AbortSignal): Promise<ResearchPortResult<ResearchDocument>>;
}

export interface ResearchModelRequest {
  system: string;
  prompt: string;
  maxTokens?: number;
  signal?: AbortSignal;
}

/** A single, non-streaming completion. Optional: every step has a fallback. */
export interface ResearchModel {
  id?: string;
  complete(request: ResearchModelRequest): Promise<string>;
}

export interface ResearchRunStore {
  save(state: ResearchRunState): Promise<void>;
  load(runId: string): Promise<ResearchRunState | undefined>;
  list(filter?: { conversationId?: string; projectId?: string }): Promise<ResearchRunState[]>;
  saveProject(project: ResearchProject): Promise<void>;
  listProjects(): Promise<ResearchProject[]>;
}

export interface ResearchStartRequest {
  objective: string;
  profile: ResearchProfile;
  /**
   * Budgeted user memory (goals, domain, constraints) for plan compilation.
   * Background context only: it may shape scope, never add findings or sources.
   */
  context?: string;
  /** Server-owned runs reuse the durable run id so reconnects can find the checkpoint. */
  runId?: string;
  conversationId?: string;
  projectId?: string;
  questions?: string[];
  constraints?: string[];
  temporalBoundary?: string;
  geographicBoundary?: string;
  steer?: string;
  userId?: string;
  /** Compile and persist the plan, then stop before investigation begins. */
  requireApproval?: boolean;
}

export interface ResearchInspection {
  runId: string;
  projectId: string;
  /** The chat conversation that owns this run, when it was started there. */
  conversationId?: string;
  stage: ResearchStage;
  profile: ResearchProfile;
  contract: ResearchContract;
  investigation: InvestigationGraphState;
  claims: ResearchClaim[];
  sources: ResearchSource[];
  contradictions: ContradictionRecord[];
  challenges: AdversarialChallenge[];
  dossier?: ResearchDossier;
  usage: ResearchUsage;
  budget: ResearchBudget;
  warnings: string[];
  events: ResearchEvent[];
  updatedAt?: number;
  version?: number;
}
