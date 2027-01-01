/**
 * Semantic retrieval contracts.
 *
 * This layer is an optional *provider* behind Project Brain. Project Brain
 * still owns project identity, ownership and the workspace root; this module
 * only describes what a managed retrieval service can be asked to do and what
 * it must hand back. An unavailable provider is a normal state, never an error
 * that breaks the structural index.
 */

export const SEMANTIC_PROVIDER_ID = 'ap-chat-semantic-lens';

/** The version this host was built and tested against. Never a floating range. */
export const SEMANTIC_PINNED_VERSION = '0.3.1';
export const SEMANTIC_SUPPORTED_RANGE = '>=0.3.1 <0.4.0';

/** Local model that the upstream guide recommends for a first code index. */
export const DEFAULT_EMBEDDING_MODEL = 'local/potion-code-16m-v2';

export const EMBEDDING_MODEL_CHOICES: readonly { id: string; label: string; kind: 'local' | 'remote'; note: string }[] = [
  { id: 'local/potion-code-16m-v2', label: 'Potion Code 16M v2', kind: 'local', note: 'Fast first index for code. 1,024-token input.' },
  { id: 'local/potion-retrieval-32m', label: 'Potion Retrieval 32M', kind: 'local', note: 'Fast English document retrieval.' },
  { id: 'local/potion-multilingual-128m', label: 'Potion Multilingual 128M', kind: 'local', note: 'Compact multilingual document retrieval.' },
  { id: 'local/jina-embeddings-v2-base-code', label: 'Jina Embeddings v2 Base Code', kind: 'local', note: 'Long-context code model.' },
  { id: 'local/embeddinggemma-300m', label: 'EmbeddingGemma 300M', kind: 'local', note: 'Broad language coverage.' },
];

export type SemanticAvailability =
  | 'available'
  | 'not_configured'
  | 'unsupported'
  | 'not_installed'
  | 'incompatible'
  | 'failed';

export interface SemanticRuntimeInfo {
  availability: SemanticAvailability;
  reason: string | null;
  executable: string | null;
  version: string | null;
  pinnedVersion: string;
  supportedRange: string;
  protocolEra: 'modern' | 'legacy' | null;
  protocolVersion: string | null;
  connection: 'idle' | 'connecting' | 'connected' | 'degraded' | 'unavailable';
  tools: string[];
  searchTool: string | null;
  hostManaged: boolean;
  platform: string;
  checkedAt: number;
}

export type SemanticIndexPhase =
  | 'absent'
  | 'awaiting_consent'
  | 'queued'
  | 'indexing'
  | 'ready'
  | 'stale'
  | 'failed'
  | 'cancelled';

export const VALID_SEMANTIC_INDEX_PHASE_TRANSITIONS: Readonly<Record<SemanticIndexPhase, readonly SemanticIndexPhase[]>> = {
  absent: ['awaiting_consent', 'queued', 'failed'],
  awaiting_consent: ['queued', 'cancelled', 'absent'],
  queued: ['indexing', 'ready', 'failed', 'cancelled'],
  indexing: ['ready', 'failed', 'cancelled'],
  ready: ['stale', 'queued', 'failed', 'absent'],
  stale: ['queued', 'ready', 'failed', 'absent'],
  failed: ['queued', 'awaiting_consent', 'absent'],
  cancelled: ['queued', 'awaiting_consent', 'absent'],
};

export function canTransitionSemanticIndexPhase(from: SemanticIndexPhase, to: SemanticIndexPhase): boolean {
  if (from === to) return true;
  return VALID_SEMANTIC_INDEX_PHASE_TRANSITIONS[from]?.includes(to) ?? false;
}

export type ConsentDecision = 'unknown' | 'granted' | 'declined';

export interface SemanticIndexState {
  projectId: string;
  phase: SemanticIndexPhase;
  consent: ConsentDecision;
  /** Whether the chosen model runs on this host or at a remote provider. */
  embeddingMode: 'local' | 'remote' | null;
  model: string | null;
  /** Workspace revision the index request was made against. */
  sourceRevision: string | null;
  jobId: string | null;
  progress: { phase: string; processed: number; total: number } | null;
  indexedFiles: number | null;
  skippedFiles: number | null;
  storageBytes: number | null;
  startedAt: number | null;
  updatedAt: number | null;
  /** A completed build, before a search has proved the index answers. */
  verified: boolean;
  completedAt: number | null;
  error: string | null;
  /** Remote embedding is a separate grant from index creation. */
  remoteConsent: ConsentDecision;
  lastSearchAt: number | null;
}

export interface SemanticEvidence {
  /** Workspace-relative path, normalized and verified to stay inside the root. */
  path: string;
  startLine: number;
  endLine: number;
  matchedStartLine: number | null;
  excerpt: string | null;
  score: number | null;
  rank: number;
  matchedBy: string;
  symbol: string | null;
  freshness: 'fresh' | 'possibly_stale';
  routes: string[];
}

export interface SemanticSearchOutput {
  hits: SemanticEvidence[];
  freshness: 'fresh' | 'possibly_stale';
  durationMs: number;
  truncated: boolean;
  /** Non-fatal notes such as a dropped malformed result. */
  notes: string[];
}

export interface SemanticQueryRequest {
  /** Canonical workspace root, resolved by the caller from the project record. */
  root: string;
  query: string;
  limit: number;
  /** Known exact anchors used as supplemental lexical routes. */
  anchors?: readonly string[];
  /** True only when the user already approved sending content to a remote model. */
  remoteEmbeddingAuthorized?: boolean;
  signal?: AbortSignal;
}

export type SemanticJobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export const VALID_SEMANTIC_JOB_STATE_TRANSITIONS: Readonly<Record<SemanticJobState, readonly SemanticJobState[]>> = {
  queued: ['running', 'failed', 'cancelled'],
  running: ['succeeded', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function canTransitionSemanticJobState(from: SemanticJobState, to: SemanticJobState): boolean {
  if (from === to) return true;
  return VALID_SEMANTIC_JOB_STATE_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface SemanticIndexJob {
  jobId: string;
  state: SemanticJobState;
  error: string | null;
  exitCode: number | null;
  lastLine: string | null;
}

export interface SemanticIndexRequest {
  root: string;
  model: string;
  embeddingMode: 'local' | 'remote';
  rebuild: boolean;
  /** True only when the user approved sending workspace content off the host. */
  remoteEmbeddingConsent: boolean;
}

export interface SemanticProvider {
  runtime(): Promise<SemanticRuntimeInfo>;
  search(request: SemanticQueryRequest): Promise<SemanticSearchOutput>;
  startIndex(request: SemanticIndexRequest): SemanticIndexJob;
  indexJob(jobId: string): SemanticIndexJob | null;
  cancelIndex(jobId: string): boolean;
  dropIndex(root: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * The hook Project Brain calls while it builds a context package. The
 * implementing service resolves the project again, so the root is never taken
 * from a model or from a query string.
 */
export interface SemanticEvidenceSource {
  evidenceFor(input: {
    projectId: string;
    ownerId: string;
    query: string;
    limit: number;
    signal?: AbortSignal;
  }): Promise<{ mode: RetrievalMode; hits: SemanticEvidence[]; notes: string[] } | null>;
  /** Best-effort cleanup when the owning project is deleted. */
  forgetProject?(projectId: string, ownerId: string): Promise<void>;
}

export type RetrievalMode = 'exact' | 'semantic' | 'mixed';

export interface SemanticStatusView {
  projectId: string;
  sourceKind: string;
  supported: boolean;
  unsupportedReason: string | null;
  workspaceRoot: string | null;
  runtime: SemanticRuntimeInfo;
  index: SemanticIndexState;
  consistency: { structuralRevision: string | null; semanticRevision: string | null; aligned: boolean; note: string | null };
  models: typeof EMBEDDING_MODEL_CHOICES;
  defaults: { model: string; pinnedVersion: string; supportedRange: string };
}
