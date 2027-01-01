import type { AgentId, RunId, TaskId } from './ids';

export type ArtifactType =
  | 'research.findings'
  | 'research.evidence'
  | 'code.patch'
  | 'test.results'
  | 'review.verdict'
  | 'design.decision'
  | 'fact.check'
  | 'unresolved.question'
  | 'general.output';

export type ArtifactValidationState = 'unvalidated' | 'valid' | 'invalid' | 'provisional';

export interface ArtifactCitation {
  title?: string;
  url: string;
  snippet?: string;
}

export interface SwarmArtifact<T = Record<string, unknown> | string> {
  readonly id: string;
  readonly runId: RunId;
  readonly taskId: TaskId;
  readonly agentId: AgentId;
  type: ArtifactType;
  schemaVersion: number;
  payload: T;
  sourceArtifactIds: string[];
  timestamp: number;
  validationState: ArtifactValidationState;
  confidence?: number;
  citations?: ArtifactCitation[];
  metadata?: Record<string, unknown>;
}

export interface SerializedArtifactStore {
  runId: RunId;
  artifacts: SwarmArtifact[];
}

export interface IArtifactStore {
  store(artifact: SwarmArtifact): Promise<string>;
  get(id: string): SwarmArtifact | undefined;
  listByRun(runId: RunId): SwarmArtifact[];
  listByTask(taskId: TaskId): SwarmArtifact[];
  listByType(runId: RunId, type: ArtifactType): SwarmArtifact[];
  updateValidation(id: string, state: ArtifactValidationState): void;
  toJSON(): SerializedArtifactStore;
}
