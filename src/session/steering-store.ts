/**
 * Browser steering queues, one per conversation.
 *
 * The queue is persisted in the existing `steering_queues` store, so a message
 * typed while a run is streaming survives a reload. Delivery is exactly-once:
 * an item leaves `queued` once, and the runner drains only at a turn boundary.
 */

import { indexedDbQueuePersistence } from '../profiles/repo';
import {
  SteeringQueue,
  type Delivery,
  type QueueItem,
  type QueueKind,
  type QueueStatus,
  type TurnBoundary,
} from './steering';

export interface LiveRunStatusSnapshot {
  readonly runId?: string | null;
  readonly mode: 'local' | 'server';
  readonly phase: string;
  readonly modelName: string;
  readonly profileName?: string | null;
  readonly startedAt: number;
  readonly toolCalls: ReadonlyArray<{ toolName: string; status: string }>;
  readonly planSteps?: ReadonlyArray<{ title: string; status: string }>;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface ActiveRunBridge {
  readonly token: string;
  readonly runId?: string | null;
  readonly mode: 'local' | 'server';
  readonly steerServer?: (item: QueueItem) => Promise<boolean>;
  readonly cancelServer?: (itemId: string) => Promise<boolean>;
  readonly getStatusSnapshot?: () => LiveRunStatusSnapshot;
}

const persistence = indexedDbQueuePersistence();
const queues = new Map<string, SteeringQueue>();
const loads = new Map<string, Promise<SteeringQueue>>();
const listeners = new Map<string, Set<() => void>>();
const activeRuns = new Map<string, ActiveRunBridge>();
const runListeners = new Map<string, Set<() => void>>();

function emit(sessionId: string): void {
  for (const listener of listeners.get(sessionId) ?? []) {
    try {
      listener();
    } catch {
      // A UI listener must not break delivery.
    }
  }
}

function emitRunChange(sessionId: string): void {
  for (const listener of runListeners.get(sessionId) ?? []) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors from execution.
    }
  }
}

export function steeringSnapshot(sessionId: string): readonly QueueItem[] {
  return queues.get(sessionId)?.all() ?? [];
}

export function registerActiveRun(sessionId: string, bridge: ActiveRunBridge): () => void {
  activeRuns.set(sessionId, bridge);
  emitRunChange(sessionId);
  return () => {
    if (activeRuns.get(sessionId)?.token === bridge.token) {
      activeRuns.delete(sessionId);
      emitRunChange(sessionId);
    }
  };
}

export function getActiveRunBridge(sessionId: string): ActiveRunBridge | null {
  return activeRuns.get(sessionId) ?? null;
}

export function getActiveRunStatus(sessionId: string): LiveRunStatusSnapshot | null {
  return activeRuns.get(sessionId)?.getStatusSnapshot?.() ?? null;
}

export function subscribeActiveRun(sessionId: string, listener: () => void): () => void {
  const set = runListeners.get(sessionId) ?? new Set<() => void>();
  set.add(listener);
  runListeners.set(sessionId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) runListeners.delete(sessionId);
  };
}

export async function steerQueueFor(sessionId: string): Promise<SteeringQueue> {
  const existing = queues.get(sessionId);
  if (existing) return existing;
  const pending = loads.get(sessionId);
  if (pending) return pending;
  const load = persistence
    .load(sessionId)
    .then((items) => {
      const queue = new SteeringQueue();
      queue.restore(items);
      queues.set(sessionId, queue);
      emit(sessionId);
      return queue;
    })
    .catch(() => {
      const queue = new SteeringQueue();
      queues.set(sessionId, queue);
      return queue;
    })
    .finally(() => loads.delete(sessionId));
  loads.set(sessionId, load);
  return load;
}

function mintSteeringId(): string {
  return `steer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function enqueueSteering(
  sessionId: string,
  input: { kind: QueueKind; text: string },
): Promise<QueueItem> {
  const queue = await steerQueueFor(sessionId);
  const item = queue.enqueue({
    id: mintSteeringId(),
    kind: input.kind,
    text: input.text,
  });
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);

  const bridge = activeRuns.get(sessionId);
  if (item.kind === 'steer' && bridge?.mode === 'server' && bridge.steerServer) {
    void bridge.steerServer(item).catch(() => false);
  }
  return item;
}

export async function updateSteering(
  sessionId: string,
  itemId: string,
  patch: { text?: string; kind?: QueueKind },
): Promise<QueueItem | null> {
  const queue = await steerQueueFor(sessionId);
  const previous = queue.all().find((entry) => entry.id === itemId);
  const updated = queue.update(itemId, patch);
  if (!updated) return null;
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);

  const bridge = activeRuns.get(sessionId);
  if (bridge?.mode === 'server') {
    if (previous?.kind === 'steer' && bridge.cancelServer) {
      await bridge.cancelServer(itemId).catch(() => false);
    }
    if (updated.kind === 'steer' && bridge.steerServer) {
      void bridge.steerServer(updated).catch(() => false);
    }
  }
  return updated;
}

export async function moveSteering(
  sessionId: string,
  itemId: string,
  direction: -1 | 1,
): Promise<boolean> {
  const queue = await steerQueueFor(sessionId);
  if (!queue.move(itemId, direction)) return false;
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);
  return true;
}

export async function cancelSteering(sessionId: string, itemId: string): Promise<void> {
  const queue = await steerQueueFor(sessionId);
  const target = queue.all().find((entry) => entry.id === itemId);
  if (!queue.cancel(itemId)) return;
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);

  const bridge = activeRuns.get(sessionId);
  if (target?.kind === 'steer' && bridge?.mode === 'server' && bridge.cancelServer) {
    void bridge.cancelServer(itemId).catch(() => false);
  }
}

export async function clearPendingSteering(sessionId: string, kind?: QueueKind): Promise<void> {
  const queue = await steerQueueFor(sessionId);
  const cancelled = queue.clearPending(kind);
  if (cancelled.length === 0) return;
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);

  const bridge = activeRuns.get(sessionId);
  if (bridge?.mode === 'server' && bridge.cancelServer) {
    for (const item of cancelled) {
      if (item.kind === 'steer') {
        void bridge.cancelServer(item.id).catch(() => false);
      }
    }
  }
}

/** Format a read-only answer to an aside status question from live run state. */
export function buildAsideAnswer(question: string, snapshot: LiveRunStatusSnapshot | null): string {
  if (!snapshot) {
    return 'No run is active right now. Any queued instructions will apply on your next turn.';
  }
  const q = question.toLowerCase();
  const elapsedSec = Math.max(0, Math.round((Date.now() - snapshot.startedAt) / 1000));
  const phaseLabel = snapshot.phase.replace(/_/g, ' ');
  const activeStep = snapshot.planSteps?.find((step) => step.status === 'running' || step.status === 'active');
  const completedSteps = snapshot.planSteps?.filter((step) => step.status === 'completed' || step.status === 'done').length ?? 0;
  const totalSteps = snapshot.planSteps?.length ?? 0;
  const executingTools = snapshot.toolCalls.filter((tc) => tc.status === 'executing' || tc.status === 'pending_approval');
  const recentTools = snapshot.toolCalls.slice(-4).map((tc) => `${tc.toolName} (${tc.status})`);

  if (/\b(model|provider|profile)\b/.test(q)) {
    const profilePart = snapshot.profileName ? ` with the ${snapshot.profileName} profile` : '';
    return `Running on ${snapshot.modelName}${profilePart} (${snapshot.mode} route, ${elapsedSec}s elapsed, phase: ${phaseLabel}).`;
  }
  if (/\b(tool|command|search|file|running)\b/.test(q)) {
    if (executingTools.length > 0) {
      return `Currently running ${executingTools.map((tc) => tc.toolName).join(', ')} (${snapshot.toolCalls.length} total tool call${snapshot.toolCalls.length === 1 ? '' : 's'}, ${elapsedSec}s elapsed).`;
    }
    if (recentTools.length > 0) {
      return `Phase: ${phaseLabel}. Recent tools: ${recentTools.join(', ')}.`;
    }
    return `Phase: ${phaseLabel}; no tools have run yet (${elapsedSec}s elapsed).`;
  }
  if (/\b(token|usage|cost)\b/.test(q)) {
    const inTok = snapshot.inputTokens ?? 0;
    const outTok = snapshot.outputTokens ?? 0;
    return inTok + outTok > 0
      ? `Usage so far: ${inTok.toLocaleString('en-US')} input / ${outTok.toLocaleString('en-US')} output tokens on ${snapshot.modelName} (${elapsedSec}s elapsed).`
      : `Phase: ${phaseLabel} on ${snapshot.modelName}; token usage is reported once the current request settles.`;
  }

  const parts = [`Phase: ${phaseLabel} on ${snapshot.modelName} (${elapsedSec}s elapsed)`];
  if (activeStep) {
    parts.push(`step: "${activeStep.title}" (${completedSteps}/${totalSteps} done)`);
  } else if (totalSteps > 0) {
    parts.push(`${completedSteps}/${totalSteps} plan steps done`);
  }
  if (executingTools.length > 0) {
    parts.push(`active tool: ${executingTools.map((tc) => tc.toolName).join(', ')}`);
  } else if (snapshot.toolCalls.length > 0) {
    parts.push(`${snapshot.toolCalls.length} tool call${snapshot.toolCalls.length === 1 ? '' : 's'} so far`);
  }
  return `${parts.join(' · ')}.`;
}

/**
 * Answer a read-only aside immediately without interrupting or altering the run.
 */
export async function submitAside(
  sessionId: string,
  text: string,
): Promise<{ item: QueueItem; answer: string }> {
  const queue = await steerQueueFor(sessionId);
  const item = queue.enqueue({
    id: mintSteeringId(),
    kind: 'aside',
    text,
  });
  queue.drain({ atSafeBoundary: false, sideEffectInFlight: false, settled: false, canAnswerAside: true });
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);
  const answer = buildAsideAnswer(item.text, getActiveRunStatus(sessionId));
  return { item, answer };
}

/**
 * Drain at a turn boundary. Only steer and follow-up items are consumed here;
 * an aside is answered by the UI without changing the objective.
 */
export async function takeSteeringForBoundary(
  sessionId: string,
  boundary: TurnBoundary = { atSafeBoundary: true, sideEffectInFlight: false, settled: true, canAnswerAside: false },
): Promise<Delivery[]> {
  const queue = await steerQueueFor(sessionId);
  const beforeDeferred = queue
    .pending()
    .filter((item) => item.status === 'deferred')
    .map((item) => item.id)
    .join(',');
  const deliveries = queue
    .drain({ ...boundary, canAnswerAside: false })
    .filter((delivery) => delivery.item.kind !== 'aside');
  const afterDeferred = queue
    .pending()
    .filter((item) => item.status === 'deferred')
    .map((item) => item.id)
    .join(',');
  if (deliveries.length > 0 || beforeDeferred !== afterDeferred) {
    await persistence.save(sessionId, queue.snapshot());
    emit(sessionId);
  }
  return deliveries;
}

/**
 * Drain items waiting for the current objective to settle cleanly.
 * Consumes follow-ups plus any steer that arrived after the final turn completed.
 */
export async function takeSettledSteering(sessionId: string): Promise<Delivery[]> {
  return takeSteeringForBoundary(sessionId, {
    atSafeBoundary: true,
    sideEffectInFlight: false,
    settled: true,
    canAnswerAside: false,
  });
}

export async function peekPendingSteering(
  sessionId: string,
  kind?: QueueKind,
): Promise<readonly QueueItem[]> {
  const queue = await steerQueueFor(sessionId);
  return queue.pending(kind);
}

/** Reconcile a remote server run's steering status into the local persisted queue. */
export async function syncRemoteSteeringStatus(
  sessionId: string,
  itemId: string,
  status: QueueStatus,
  note?: string,
): Promise<QueueItem | null> {
  const queue = await steerQueueFor(sessionId);
  const updated = queue.markStatus(itemId, status, note);
  if (!updated) return null;
  await persistence.save(sessionId, queue.snapshot());
  emit(sessionId);
  return updated;
}

export function subscribeSteering(sessionId: string, listener: () => void): () => void {
  const set = listeners.get(sessionId) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(sessionId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(sessionId);
  };
}
