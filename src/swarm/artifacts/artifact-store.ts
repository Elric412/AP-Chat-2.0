import type {
  IArtifactStore,
  SwarmArtifact,
  ArtifactType,
  ArtifactValidationState,
  SerializedArtifactStore,
} from '../../types/swarm/artifacts';
import type { RunId, TaskId } from '../../types/swarm/ids';

export type ArtifactListener = (artifact: SwarmArtifact) => void;

function insertSorted(bucket: SwarmArtifact[], artifact: SwarmArtifact): void {
  const existingIdx = bucket.findIndex((a) => a.id === artifact.id);
  if (existingIdx >= 0) bucket.splice(existingIdx, 1);
  let i = bucket.length;
  while (i > 0 && bucket[i - 1]!.timestamp > artifact.timestamp) {
    i -= 1;
  }
  bucket.splice(i, 0, artifact);
}

export class ArtifactStore implements IArtifactStore {
  private readonly artifacts = new Map<string, SwarmArtifact>();
  private readonly byRun = new Map<RunId, SwarmArtifact[]>();
  private readonly byTask = new Map<TaskId, SwarmArtifact[]>();
  private readonly byType = new Map<ArtifactType, SwarmArtifact[]>();
  private readonly byRunType = new Map<string, SwarmArtifact[]>();
  private readonly listeners = new Set<ArtifactListener>();

  constructor(initialArtifacts: SwarmArtifact[] = []) {
    for (const a of initialArtifacts) {
      this.indexArtifact({ ...a });
    }
  }

  private indexArtifact(copy: SwarmArtifact): void {
    const prev = this.artifacts.get(copy.id);
    if (prev && (prev.runId !== copy.runId || prev.taskId !== copy.taskId || prev.type !== copy.type)) {
      this.removeFromBucket(this.byRun.get(prev.runId), prev.id);
      this.removeFromBucket(this.byTask.get(prev.taskId), prev.id);
      this.removeFromBucket(this.byType.get(prev.type), prev.id);
      this.removeFromBucket(this.byRunType.get(`${prev.runId}:${prev.type}`), prev.id);
    }
    this.artifacts.set(copy.id, copy);

    let runBucket = this.byRun.get(copy.runId);
    if (!runBucket) {
      runBucket = [];
      this.byRun.set(copy.runId, runBucket);
    }
    insertSorted(runBucket, copy);

    let taskBucket = this.byTask.get(copy.taskId);
    if (!taskBucket) {
      taskBucket = [];
      this.byTask.set(copy.taskId, taskBucket);
    }
    insertSorted(taskBucket, copy);

    let typeBucket = this.byType.get(copy.type);
    if (!typeBucket) {
      typeBucket = [];
      this.byType.set(copy.type, typeBucket);
    }
    insertSorted(typeBucket, copy);

    const rtKey = `${copy.runId}:${copy.type}`;
    let rtBucket = this.byRunType.get(rtKey);
    if (!rtBucket) {
      rtBucket = [];
      this.byRunType.set(rtKey, rtBucket);
    }
    insertSorted(rtBucket, copy);
  }

  private removeFromBucket(bucket: SwarmArtifact[] | undefined, id: string): void {
    if (!bucket) return;
    const idx = bucket.findIndex((a) => a.id === id);
    if (idx >= 0) bucket.splice(idx, 1);
  }

  subscribe(listener: ArtifactListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async store(artifact: SwarmArtifact): Promise<string> {
    const copy = { ...artifact };
    this.indexArtifact(copy);
    for (const listener of this.listeners) {
      try {
        listener({ ...copy });
      } catch {
        // Keep artifact storage isolated from subscriber errors.
      }
    }
    return copy.id;
  }

  get(id: string): SwarmArtifact | undefined {
    const a = this.artifacts.get(id);
    return a ? { ...a } : undefined;
  }

  listByRun(runId: RunId): SwarmArtifact[] {
    const bucket = this.byRun.get(runId);
    return bucket ? bucket.slice() : [];
  }

  listByTask(taskId: TaskId): SwarmArtifact[] {
    const bucket = this.byTask.get(taskId);
    return bucket ? bucket.slice() : [];
  }

  listByType(runId: RunId, type: ArtifactType): SwarmArtifact[] {
    const bucket = this.byRunType.get(`${runId}:${type}`);
    return bucket ? bucket.slice() : [];
  }

  getArtifactsForRun(runId: RunId): SwarmArtifact[] {
    return this.listByRun(runId);
  }

  getArtifactsForTask(taskId: TaskId): SwarmArtifact[] {
    return this.listByTask(taskId);
  }

  getArtifactsByType(type: ArtifactType): SwarmArtifact[] {
    const bucket = this.byType.get(type);
    return bucket ? bucket.slice() : [];
  }

  updateValidation(id: string, state: ArtifactValidationState): void {
    const existing = this.artifacts.get(id);
    if (existing) {
      existing.validationState = state;
    }
  }

  /** Retrieve all artifacts produced by the specified dependency task IDs. */
  getArtifactsForTasks(taskIds: TaskId[]): SwarmArtifact[] {
    const out: SwarmArtifact[] = [];
    for (const taskId of taskIds) {
      const bucket = this.byTask.get(taskId);
      if (bucket) {
        for (const a of bucket) out.push(a);
      }
    }
    return out.length > 1 ? out.sort((a, b) => a.timestamp - b.timestamp) : out;
  }

  toJSON(): SerializedArtifactStore {
    const list = Array.from(this.artifacts.values());
    const runId = list[0]?.runId ?? ('' as RunId);
    return {
      runId,
      artifacts: list,
    };
  }
}
