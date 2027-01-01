import { uuidv7 } from '../../lib/uuid';
import type { DurableRun } from '../types';
import { durableStore } from '../storage/durable-store';
import { runManager } from './run-manager';
import { executeChatRun } from '../executors/chat-executor';
import { executeSwarmRun } from '../executors/swarm-executor';
import { executeComparisonRun } from '../executors/comparison-executor';
import { executeResearchRun } from '../executors/research-executor';
import {
  canTransitionDurableRunRecord,
  RUN_LEASE_MS,
  TERMINAL_DURABLE_RUN_STATUSES,
} from './run-state-machine';
import { budgetFor, createRunLifecycle, RunBudgetError, runKindOf } from './run-lifecycle';
import { RunError } from './run-error';
import { finalizeRunApniOutcome } from '../apni-outcome-recovery';

export class ServerExecutionWorker {
  public readonly workerId: string;
  private running = false;
  private currentRunId: string | null = null;

  constructor(workerId = `worker-${uuidv7().slice(0, 8)}`) {
    this.workerId = workerId;
  }

  public isBusy(): boolean {
    return this.running;
  }

  /**
   * Close an aborted run with its real terminal state.
   *
   * pauseRun() and cancelRun() already persist the status and append their own
   * terminal event before aborting. Any other abort still needs a terminal event,
   * otherwise every SSE subscriber waits forever and the client's `isStreaming`
   * flag never clears.
   */
  private finishAbortedRun(runId: string, reason?: unknown): void {
    const current = durableStore.getRun(runId);
    // pauseRun()/cancelRun() persist the real state before aborting. Overwriting
    // it with "failed" loses the pause (so the run cannot be resumed) and reports
    // a user-requested stop as an error.
    if (!current || current.status === 'paused' || TERMINAL_DURABLE_RUN_STATUSES.has(current.status)) return;
    // A reaper may already have handed this run to another worker. A stale
    // worker must not write a terminal state over the new owner's progress.
    if (current.status === 'running' && current.workerId !== this.workerId) return;
    if (!canTransitionDurableRunRecord(current, 'failed')) return;

    const finishedAt = Date.now();
    const budgetError = reason instanceof RunBudgetError ? reason : null;
    // Abort reasons are DOMExceptions as often as Errors, and `instanceof
    // Error` is false for a DOMException — reading `.message` structurally
    // keeps the real shutdown reason instead of a generic fallback.
    const base = (typeof reason === 'string'
      ? reason
      : reason && typeof reason === 'object' && typeof (reason as { message?: unknown }).message === 'string'
        ? String((reason as { message: string }).message)
        : '').trim() || 'Run aborted before completion';
    const error = budgetError
      ? `Stopped: ${base} The work completed so far was saved.`
      : base;
    durableStore.updateRun(runId, {
      status: 'failed',
      error,
      finishedAt,
      ...(budgetError ? { errorCode: budgetError.code } : {}),
    });
    runManager.appendEvent(runId, 'run_failed', { runId, error, finishedAt });
  }

  public async executeRun(run: DurableRun): Promise<void> {
    const latestBeforeClaim = durableStore.getRun(run.id) ?? run;
    if (!canTransitionDurableRunRecord(latestBeforeClaim, 'running')) {
      return;
    }
    this.running = true;
    this.currentRunId = run.id;
    const abortController = new AbortController();
    runManager.registerAbortController(run.id, abortController);

    // Update run as claimed and running with initial lease
    const now = Date.now();
    durableStore.updateRun(run.id, {
      status: 'running',
      workerId: this.workerId,
      startedAt: run.startedAt || now,
      leaseExpiresAt: now + RUN_LEASE_MS,
    });

    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'running',
      workerId: this.workerId,
    });

    // Three clocks instead of one guillotine: silence aborts, the soft
    // deadline asks the executor to wrap up, and only soft + grace aborts.
    const policy = budgetFor(runKindOf(run));
    const lifecycle = createRunLifecycle(policy, abortController, {
      onWrapUp: () => {
        runManager.appendEvent(run.id, 'run_progress', {
          runId: run.id,
          status: 'wrapping_up',
          message: 'Time budget nearly used — finishing with what has been gathered.',
        });
      },
    });
    runManager.registerLifecycle(run.id, lifecycle);

    const heartbeatInterval = setInterval(() => {
      const current = durableStore.getRun(run.id);
      // Losing the lease means another worker now owns this run. Stop spending
      // on it: every further event or tool call would race the new owner.
      if (!current || current.workerId !== this.workerId) {
        if (!abortController.signal.aborted) {
          abortController.abort(new DOMException('Run lease was reclaimed by another worker', 'AbortError'));
        }
        return;
      }
      if (current.status !== 'running') return;
      durableStore.updateRun(run.id, {
        leaseExpiresAt: Date.now() + RUN_LEASE_MS,
      });
    }, Math.floor(RUN_LEASE_MS / 3));
    heartbeatInterval.unref?.();

    try {
      // The durable record never holds credentials; reattach this process's
      // in-memory copy of the caller's key for the duration of the execution.
      const executable = runManager.hydrateRun(run);
      if (run.type === 'chat' || run.type === 'agent') {
        await executeChatRun(executable, abortController.signal, { wrapUp: lifecycle.wrapUp });
      } else if (run.type === 'research') {
        await executeResearchRun(executable, abortController.signal);
      } else if (run.type === 'swarm') {
        await executeSwarmRun(executable, abortController.signal);
      } else if (run.type === 'comparison') {
        await executeComparisonRun(executable, abortController.signal);
      } else {
        await executeChatRun(executable, abortController.signal);
      }

      const currentRecord = durableStore.getRun(run.id);
      if (currentRecord && TERMINAL_DURABLE_RUN_STATUSES.has(currentRecord.status)) {
        return;
      }
      // Fencing: a worker whose lease was taken over must not report success.
      if (currentRecord && currentRecord.status === 'running' && currentRecord.workerId !== this.workerId) {
        return;
      }

      if (abortController.signal.aborted) {
        this.finishAbortedRun(run.id, abortController.signal.reason);
      } else if (canTransitionDurableRunRecord(currentRecord ?? run, 'completed')) {
        const finishedAt = Date.now();
        durableStore.updateRun(run.id, {
          status: 'completed',
          finishedAt,
        });
        runManager.appendEvent(run.id, 'run_completed', {
          runId: run.id,
          finishedAt,
        });
      }
    } catch (err: unknown) {
      const isAbort =
        abortController.signal.aborted ||
        (err instanceof Error && (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted')));

      if (isAbort) {
        this.finishAbortedRun(run.id, abortController.signal.reason ?? err);
      } else if (err instanceof RunError && err.code === 'CREDENTIALS_MISSING') {
        // Paused, not failed: the work is intact and resumable once the user
        // supplies the key. The code lets the client offer exactly that.
        const currentRecord = durableStore.getRun(run.id);
        if (currentRecord && currentRecord.status === 'running' && currentRecord.workerId !== this.workerId) return;
        durableStore.updateRun(run.id, {
          status: 'paused',
          paused: true,
          error: err.message,
          errorCode: err.code,
        });
        runManager.appendEvent(run.id, 'run_paused', { runId: run.id, reason: err.code, message: err.message } as unknown as Record<string, unknown>);
      } else {
        const currentRecord = durableStore.getRun(run.id);
        if (currentRecord && currentRecord.status === 'running' && currentRecord.workerId !== this.workerId) {
          return;
        }
        if (!canTransitionDurableRunRecord(currentRecord ?? run, 'failed')) {
          return;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const finishedAt = Date.now();
        console.error(`[Worker ${this.workerId}] Error executing run ${run.id}:`, err);
        durableStore.updateRun(run.id, {
          status: 'failed',
          error: errMsg,
          finishedAt,
        });
        runManager.appendEvent(run.id, 'run_failed', {
          runId: run.id,
          error: errMsg,
          finishedAt,
        });
      }
    } finally {
      // A terminal run always finalizes exactly one APNI outcome, including
      // failures, cancellations and early error returns. Success paths already
      // recorded theirs, so this is a no-op duplicate check in that case.
      try {
        const terminalRun = durableStore.getRun(run.id);
        if (terminalRun) {
          const apni = finalizeRunApniOutcome(terminalRun);
          if (apni.status === 'recorded') {
            runManager.appendEvent(run.id, 'run_progress', {
              runId: run.id,
              status: 'apni_outcome',
              message: apni.note,
            });
          }
        }
      } catch (error) {
        console.warn('[apni] terminal outcome finalization failed:', error instanceof Error ? error.message : String(error));
      }
      lifecycle.dispose();
      runManager.unregisterLifecycle(run.id);
      clearInterval(heartbeatInterval);
      runManager.unregisterAbortController(run.id);
      // Only the current owner may drop secrets, and only once the run is terminal
      // so paused runs keep their in-memory credentials and steering queue for resume.
      const latestRun = durableStore.getRun(run.id);
      if (
        latestRun
        && latestRun.workerId === this.workerId
        && TERMINAL_DURABLE_RUN_STATUSES.has(latestRun.status)
      ) {
        runManager.clearRunSecrets(run.id);
      }
      this.currentRunId = null;
      this.running = false;
    }
  }
}
