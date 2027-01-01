import { EventEmitter } from 'events';
import { uuidv7 } from '../../lib/uuid';
import type {
  DurableRun,
  RunEvent,
  RunEventType,
  CreateRunRequest,
  RunStatus,
} from '../types';
import { durableStore } from '../storage/durable-store';
import { memoryPreferencesFromSnapshot, parseMemoryPolicySnapshot } from '../../memory/policy';
import { serverCredentials } from '../security/credentials';
import { isServerMemoryLearningEnabled } from '../memory-capability';
import type { ProviderId } from '../../types/models';
import type { RunLifecycle } from './run-lifecycle';
import {
  canTransitionDurableRunRecord,
  TERMINAL_DURABLE_RUN_STATUSES,
} from './run-state-machine';
import {
  SteeringQueue,
  type Delivery,
  type QueueItem,
  type QueueKind,
  type TurnBoundary,
} from '../../session/steering';

type ApprovalOutcome = 'approved' | 'denied' | 'timeout' | 'aborted' | 'superseded' | 'cancelled' | 'paused';

interface PendingApproval {
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  detach?: () => void;
  runId: string;
  toolCallId: string;
}

class RunManager extends EventEmitter {
  private activeAbortControllers: Map<string, AbortController> = new Map();
  private subscribers: Map<string, Set<(event: RunEvent) => void>> = new Map();
  /** `${runId}:${toolCallId}` → pending human approval. */
  private pendingApprovals: Map<string, PendingApproval> = new Map();
  /**
   * Provider keys supplied by the caller for the lifetime of a run.
   *
   * They are deliberately memory-only: persisting them requires
   * SERVER_ENCRYPTION_SECRET, and a deployment without it used to silently
   * drop the user's BYOK key, so every server-backed run failed with
   * "No API key configured". A restarted run simply asks for the key again.
   */
  private runSecrets: Map<string, { credentials?: Record<string, string>; apiKey?: string }> = new Map();
  private onWake: (() => void) | null = null;
  /** Live soft/idle clocks, so every durable event also resets the idle timer. */
  private lifecycles: Map<string, RunLifecycle> = new Map();
  /** Per-run steering queues for mid-run redirection. */
  private steeringQueues: Map<string, SteeringQueue> = new Map();

  public registerLifecycle(runId: string, lifecycle: RunLifecycle): void {
    this.lifecycles.set(runId, lifecycle);
  }

  public unregisterLifecycle(runId: string): void {
    this.lifecycles.delete(runId);
  }

  public setWakeHandler(handler: (() => void) | null): void {
    this.onWake = handler;
  }

  /**
   * Create and enqueue a durable run
   */
  public createRun(req: CreateRunRequest, explicitUserId?: string): DurableRun {
    const runId = req.id || uuidv7();
    const now = Date.now();
    const userId = explicitUserId || req.userId || 'default-user';

    const mergedCredentials = {
      ...(req.config?.credentials || {}),
      ...(req.credentials || {}),
    };
    const directApiKey = typeof req.config?.apiKey === 'string' && req.config.apiKey.trim()
      ? req.config.apiKey
      : undefined;

    // Keep the caller's key in memory for this run whether or not this process
    // can persist credentials. Persistence is an optimisation, not a prerequisite.
    if (Object.keys(mergedCredentials).length > 0 || directApiKey) {
      this.runSecrets.set(runId, {
        ...(Object.keys(mergedCredentials).length > 0 ? { credentials: mergedCredentials } : {}),
        ...(directApiKey ? { apiKey: directApiKey } : {}),
      });
    }

    if (serverCredentials.isConfigured()) {
      for (const [providerId, key] of Object.entries(mergedCredentials)) {
        if (key) {
          serverCredentials.setKey(userId, providerId as ProviderId, key);
        }
      }
    }

    // Strip plaintext credentials from run config before persisting or broadcasting
    const safeConfig = { ...req.config };
    delete (safeConfig as Record<string, unknown>).credentials;
    delete (safeConfig as Record<string, unknown>).apiKey;
    // The tenant's persisted global switch overrides whatever a caller sends,
    // so a stale or malicious request cannot re-enable memory while it is off.
    const capabilityEnabled = isServerMemoryLearningEnabled(userId);
    if (Object.prototype.hasOwnProperty.call(safeConfig, 'memoryEnabled')) {
      (safeConfig as Record<string, unknown>).memoryEnabled =
        (safeConfig as Record<string, unknown>).memoryEnabled === true && capabilityEnabled;
    } else if (!capabilityEnabled) {
      (safeConfig as Record<string, unknown>).memoryEnabled = false;
    }
    // Validate the user's memory policy snapshot: malformed, missing, or
    // unknown future versions fail closed to conservative defaults, and a
    // disabled master switch closes every dependent capability regardless of
    // what was sent.
    {
      const memoryEnabled = safeConfig.memoryEnabled !== false;
      const cfg = safeConfig as { memoryPolicySnapshot?: unknown; memoryPreferences?: unknown };
      const snapshot = parseMemoryPolicySnapshot(
        cfg.memoryPolicySnapshot !== undefined ? cfg.memoryPolicySnapshot : cfg.memoryPreferences,
        { masterEnabled: memoryEnabled, capturedAt: now },
      );
      (safeConfig as Record<string, unknown>).memoryEnabled = snapshot.enabled;
      (safeConfig as Record<string, unknown>).memoryPolicySnapshot = snapshot;
      (safeConfig as Record<string, unknown>).memoryPreferences = memoryPreferencesFromSnapshot(snapshot);
    }

    const run: DurableRun = {
      id: runId,
      userId,
      conversationId: req.conversationId,
      type: req.type,
      status: 'queued',
      createdAt: now,
      startedAt: null,
      updatedAt: now,
      finishedAt: null,
      leaseExpiresAt: null,
      workerId: null,
      version: 1,
      error: null,
      cancellationRequested: false,
      paused: false,
      config: safeConfig,
      input: req.input,
      output: {},
      tokenUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 0 },
      cost: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    };

    durableStore.putRun(run);

    this.appendEvent(runId, 'run_started', {
      runId,
      status: 'queued',
      type: run.type,
      config: safeConfig,
      createdAt: now,
    });

    this.onWake?.();
    return run;
  }

  /**
   * Attach this process's in-memory caller key to a run before execution.
   * The returned copy is never persisted — durableStore keeps sanitized config.
   */
  public hydrateRun(run: DurableRun): DurableRun {
    const secrets = this.runSecrets.get(run.id);
    if (!secrets) return run;
    return {
      ...run,
      config: {
        ...run.config,
        ...(secrets.credentials ? { credentials: secrets.credentials } : {}),
        ...(secrets.apiKey ? { apiKey: secrets.apiKey } : {}),
      },
    };
  }

  /** Drop a run's in-memory secrets and steering queue once it reaches a terminal state. */
  public clearRunSecrets(runId: string): void {
    this.runSecrets.delete(runId);
    this.steeringQueues.delete(runId);
  }

  /**
   * Get an existing run
   */
  public getRun(runId: string, userId?: string): DurableRun | null {
    return durableStore.getRun(runId, userId);
  }

  /**
   * List runs with filters
   */
  public listRuns(filters?: {
    userId?: string;
    conversationId?: string;
    status?: RunStatus | RunStatus[];
    limit?: number;
  }): DurableRun[] {
    return durableStore.listRuns(filters);
  }

  /**
   * Move a run to `to`, refusing the write when the run's current state does
   * not allow that transition.
   *
   * Executors used to write terminal statuses with a bare `updateRun`, so a run
   * the user had already cancelled (or that a reaper had handed to another
   * worker) could be flipped back to `completed` by the late writer. Every
   * status change now goes through this one gate, and the write is conditional
   * on the version that was validated: losing that race means re-reading and
   * re-validating instead of clobbering the newer state.
   *
   * Returns the updated run, or null when the transition was refused. A refused
   * caller still stores its partial results, just without a status.
   */
  public transitionRun(
    runId: string,
    to: RunStatus,
    updates: Partial<DurableRun> = {},
  ): DurableRun | null {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = durableStore.getRun(runId);
      if (!current || TERMINAL_DURABLE_RUN_STATUSES.has(current.status)) return null;
      // A paused run's lifecycle belongs to the user: only cancelRun() and
      // resumeRun() may move it. An executor finishing after the pause must not
      // turn it into cancelled/failed and throw away its resumability.
      if (current.paused) return null;
      if (!canTransitionDurableRunRecord(current, to)) return null;

      const patch: Partial<DurableRun> = { ...updates, status: to };
      if (TERMINAL_DURABLE_RUN_STATUSES.has(to) && patch.finishedAt == null) {
        patch.finishedAt = Date.now();
      }
      const updated = durableStore.updateRun(runId, patch, current.version);
      if (updated) {
        if (TERMINAL_DURABLE_RUN_STATUSES.has(to)) {
          const outcome: ApprovalOutcome = to === 'cancelled' ? 'cancelled' : 'aborted';
          for (const key of [...this.pendingApprovals.keys()]) {
            if (key.startsWith(`${runId}:`)) this.settleApproval(key, outcome);
          }
          this.steeringQueues.delete(runId);
        }
        return updated;
      }
    }
    return null;
  }

  /**
   * Append a structured event to a run's durable log and notify all active SSE streams
   */
  public appendEvent<K extends RunEventType>(
    runId: string,
    type: K,
    payload: Record<string, unknown>,
  ): RunEvent<K> {
    const event: RunEvent<K> = {
      schemaVersion: 1,
      id: uuidv7(),
      runId,
      sequence: 0,
      type,
      payload: payload as RunEvent<K>['payload'],
      createdAt: Date.now(),
    };

    const sequence = durableStore.appendEvent(event as unknown as RunEvent);
    event.sequence = sequence;
    // Any durable event is a sign of life: a run that is producing progress
    // must not be killed for silence.
    this.lifecycles.get(runId)?.touch();

    // Broadcast to SSE listeners
    const subs = this.subscribers.get(runId);
    if (subs && subs.size > 0) {
      for (const listener of subs) {
        try {
          listener(event as unknown as RunEvent);

        } catch (err) {
          console.error(`[RunManager] Error notifying subscriber for run ${runId}:`, err);
        }
      }
    }

    return event;
  }

  /**
   * Subscribe to live events for a run.
   * If `sinceSequence` is provided, caller should replay historical events first.
   */
  public subscribe(
    runId: string,
    onEvent: (event: RunEvent) => void,
  ): () => void {
    if (!this.subscribers.has(runId)) {
      this.subscribers.set(runId, new Set());
    }
    const set = this.subscribers.get(runId)!;
    set.add(onEvent);

    return () => {
      set.delete(onEvent);
      if (set.size === 0) {
        this.subscribers.delete(runId);
      }
    };
  }

  /**
   * Register an AbortController for a running execution
   */
  public registerAbortController(runId: string, controller: AbortController): void {
    this.activeAbortControllers.set(runId, controller);
  }

  /**
   * Unregister an AbortController
   */
  public unregisterAbortController(runId: string): void {
    this.activeAbortControllers.delete(runId);
  }

  /**
   * Abort every execution this process is running. Used on graceful shutdown
   * so interrupted runs reach a terminal state instead of staying `running`
   * with a lease that no live worker will extend.
   */
  public abortActiveRuns(reason: string): number {
    let aborted = 0;
    for (const controller of this.activeAbortControllers.values()) {
      if (controller.signal.aborted) continue;
      controller.abort(new DOMException(reason, 'AbortError'));
      aborted += 1;
    }
    return aborted;
  }

  /**
   * Ask a trusted host (the UI) to approve one consequential tool call.
   * Resolves false on timeout or when the run is aborted, so a missing answer
   * can never be mistaken for consent.
   */
  public requestApproval(
    runId: string,
    toolCallId: string,
    meta: { toolName: string; reason: string },
    timeoutMs = 300_000,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const key = `${runId}:${toolCallId}`;
    // A repeated request for the same call supersedes the earlier wait.
    this.settleApproval(key, 'superseded');
    if (signal?.aborted) return Promise.resolve(false);

    const expiresAt = Date.now() + timeoutMs;
    this.appendEvent(runId, 'tool_approval_required', {
      runId,
      toolCallId,
      toolName: meta.toolName,
      reason: meta.reason,
      expiresAt,
    });
    this.appendEvent(runId, 'run_progress', {
      runId,
      status: 'waiting_for_approval',
      message: `Waiting for approval to run ${meta.toolName}`,
    } as unknown as Record<string, unknown>);

    return new Promise<boolean>((resolve) => {
      const onAbort = () => this.settleApproval(key, 'aborted');
      const timer = setTimeout(() => this.settleApproval(key, 'timeout'), timeoutMs);
      timer.unref?.();
      const pending: PendingApproval = {
        resolve,
        timer,
        detach: () => signal?.removeEventListener('abort', onAbort),
        runId,
        toolCallId,
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.pendingApprovals.set(key, pending);
    });
  }

  /** Resolve a pending approval. Returns false when nothing was pending. */
  public resolveApproval(runId: string, toolCallId: string, approved: boolean): boolean {
    return this.settleApproval(`${runId}:${toolCallId}`, approved ? 'approved' : 'denied');
  }

  /**
   * Settle one approval wait exactly once and record why it ended. A timeout,
   * abort, cancellation or pause emits a durable `tool_approval_resolved` with
   * `approved: false`, so an unanswered request can never read as consent.
   */
  private settleApproval(key: string, outcome: ApprovalOutcome): boolean {
    const pending = this.pendingApprovals.get(key);
    if (!pending) return false;
    this.pendingApprovals.delete(key);
    clearTimeout(pending.timer);
    pending.detach?.();
    pending.resolve(outcome === 'approved');
    this.appendEvent(pending.runId, 'tool_approval_resolved', {
      runId: pending.runId,
      toolCallId: pending.toolCallId,
      approved: outcome === 'approved',
      outcome,
    });
    return true;
  }

  /**
   * Cancel an active or queued run
   */
  public cancelRun(runId: string, userId?: string): boolean {
    let updated: DurableRun | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const run = durableStore.getRun(runId, userId);
      if (!run) return false;
      if (TERMINAL_DURABLE_RUN_STATUSES.has(run.status)) {
        return true;
      }
      if (!canTransitionDurableRunRecord(run, 'cancelled')) {
        return false;
      }
      updated = durableStore.updateRun(
        runId,
        {
          cancellationRequested: true,
          status: 'cancelled',
          finishedAt: Date.now(),
        },
        run.version,
      );
      if (updated) break;
    }
    if (!updated) return false;

    for (const key of [...this.pendingApprovals.keys()]) {
      if (key.startsWith(`${runId}:`)) this.settleApproval(key, 'cancelled');
    }

    const controller = this.activeAbortControllers.get(runId);
    if (controller) {
      controller.abort();
      this.activeAbortControllers.delete(runId);
    }
    this.clearRunSecrets(runId);

    this.appendEvent(runId, 'run_cancelled', {
      runId,
      cancelledAt: Date.now(),
    });

    return true;
  }

  /**
   * Pause a run
   */
  public pauseRun(runId: string, userId?: string): boolean {
    const run = durableStore.getRun(runId, userId);
    if (!canTransitionDurableRunRecord(run, 'paused') || run?.status !== 'running') return false;

    for (const key of [...this.pendingApprovals.keys()]) {
      if (key.startsWith(`${runId}:`)) this.settleApproval(key, 'paused');
    }

    durableStore.updateRun(runId, {
      paused: true,
      status: 'paused',
    });

    const controller = this.activeAbortControllers.get(runId);
    if (controller) {
      controller.abort();
    }

    this.appendEvent(runId, 'run_paused', {
      runId,
      pausedAt: Date.now(),
    });

    return true;
  }

  /**
   * Resume a paused run
   */
  public resumeRun(runId: string, userId?: string): boolean {
    const run = durableStore.getRun(runId, userId);
    if (!run || run.status !== 'paused') return false;
    if (!canTransitionDurableRunRecord({ ...run, paused: false }, 'queued')) return false;

    durableStore.updateRun(runId, {
      paused: false,
      status: 'queued',
    });

    this.appendEvent(runId, 'run_resumed', {
      runId,
      resumedAt: Date.now(),
    });

    this.onWake?.();
    return true;
  }

  /** Queue a steering or follow-up instruction on a live run. */
  public enqueueRunSteering(
    runId: string,
    input: { id?: string; kind: QueueKind; text: string },
    userId?: string,
  ): QueueItem | null {
    const run = durableStore.getRun(runId, userId);
    if (!run || TERMINAL_DURABLE_RUN_STATUSES.has(run.status)) return null;
    const text = input.text.trim();
    if (!text) return null;
    let queue = this.steeringQueues.get(runId);
    if (!queue) {
      queue = new SteeringQueue();
      this.steeringQueues.set(runId, queue);
    }
    const id = input.id?.trim() || `steer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const existing = queue.all().find((entry) => entry.id === id);
    if (existing) return existing;
    const item = queue.enqueue({ id, kind: input.kind, text });
    this.appendEvent(runId, 'steering_status', {
      runId,
      itemId: item.id,
      kind: item.kind,
      status: item.status,
      text: item.text,
    });
    return item;
  }

  /** Cancel a queued steering item on a run. */
  public cancelRunSteering(runId: string, itemId: string, userId?: string): boolean {
    const run = durableStore.getRun(runId, userId);
    if (!run) return false;
    const queue = this.steeringQueues.get(runId);
    if (!queue) return false;
    const cancelled = queue.cancel(itemId);
    if (!cancelled) return false;
    this.appendEvent(runId, 'steering_status', {
      runId,
      itemId: cancelled.id,
      kind: cancelled.kind,
      status: 'cancelled',
      text: cancelled.text,
    });
    return true;
  }

  /** Drain steering items eligible at the given turn boundary and emit status updates. */
  public drainRunSteering(runId: string, boundary: TurnBoundary): Delivery[] {
    const queue = this.steeringQueues.get(runId);
    if (!queue) return [];
    const previouslyDeferred = new Set(
      queue.pending().filter((item) => item.status === 'deferred').map((item) => item.id),
    );
    const deliveries = queue
      .drain({ ...boundary, canAnswerAside: false })
      .filter((delivery) => delivery.item.kind !== 'aside');

    for (const item of queue.pending()) {
      if (item.status === 'deferred' && !previouslyDeferred.has(item.id)) {
        this.appendEvent(runId, 'steering_status', {
          runId,
          itemId: item.id,
          kind: item.kind,
          status: 'deferred',
          text: item.text,
          ...(item.note ? { note: item.note } : {}),
        });
      }
    }
    for (const delivery of deliveries) {
      this.appendEvent(runId, 'steering_status', {
        runId,
        itemId: delivery.item.id,
        kind: delivery.item.kind,
        status: 'delivered',
        text: delivery.item.text,
        mode: delivery.mode,
      });
    }
    return deliveries;
  }
}

export const runManager = new RunManager();
