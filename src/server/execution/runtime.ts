/**
 * Server-owned execution host.
 *
 * One process owns the SQLite database and the host lease. It recovers before
 * accepting work, then pumps the transactional outbox. Closing the UI has no
 * effect on it; stopping the process preserves committed progress because every
 * transition is already durable.
 */

import path from 'node:path';
import { CapabilityRegistry } from '../../execution/capabilities';
import { compileTask } from '../../execution/compiler';
import { ExecutionKernel } from '../../execution/kernel';
import { ExecutionStore } from '../../execution/store';
import { ToolRegistry } from '../../execution/tools';
import { VerifierRegistry } from '../../execution/verification';
import { recordExecutionExperience } from '../../execution/experience';
import { OperationalStore } from '../../execution/operational-store';
import { diagnoseAndPersistRun } from '../../execution/failure-diagnosis';
import { memoryTagFor } from '../../memory/engine';
import { serverIntelligenceStore } from '../agent/intelligence-store';
import { createServerApx } from '../apx/runtime';
import { resolveExecutionDataDir } from '../storage/paths';
import { StartupRecovery, isLeaseConflict, startupRecoveryRetryMs } from './startup-recovery';
import { ContentObjectStore } from './object-store';
import { WorkspaceChangeService } from './change-set-service';
import { ContextObservatoryService, setContextObservatory } from './observatory';
import { createServerModelObserver } from './model-observer';
import { addModelRequestObserver } from '../../agent/model-observation';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import type { ApxRuntime } from '../../apx/runtime';
import type { PermissionEnvelope } from '../../execution/types';

class ExecutionRuntime {
  /** The identity this process claims the host lease with. */
  public readonly hostId = `execution-host-${process.pid}`;
  public readonly store: ExecutionStore;
  public readonly kernel: ExecutionKernel;
  public readonly tools: ToolRegistry;
  public readonly verifiers: VerifierRegistry;
  public readonly capabilities: CapabilityRegistry;
  public readonly apx: ApxRuntime;
  public readonly dataDir: string;
  public readonly operational: OperationalStore;
  public readonly blobs: ContentObjectStore;
  public readonly observatory: ContextObservatoryService;
  public readonly changes: WorkspaceChangeService;
  private operationalRecovered = false;
  private readonly stopModelObservation: () => void;
  private scheduler: ReturnType<typeof setInterval> | null = null;
  private recovery: StartupRecovery | null = null;
  private startPromise: Promise<{ recovered: boolean; problem?: string }> | null = null;
  public recoveryState: 'pending' | 'ready' | 'failed' = 'pending';
  public recoveryProblem: string | null = null;

  constructor() {
    this.dataDir = resolveExecutionDataDir();
    this.tools = new ToolRegistry();
    this.verifiers = new VerifierRegistry();
    this.capabilities = new CapabilityRegistry();
    this.store = new ExecutionStore(path.join(this.dataDir, 'kernel.db'));
    this.operational = new OperationalStore(this.store);
    this.operational.ensureSchema();
    this.blobs = new ContentObjectStore(this.dataDir);
    this.changes = new WorkspaceChangeService(this.operational, this.blobs);
    this.observatory = new ContextObservatoryService(this.operational);
    setContextObservatory(this.observatory);
    this.stopModelObservation = addModelRequestObserver(createServerModelObserver(this.observatory));
    serverSandbox.setChangeRecorder(this.changes);
    this.kernel = new ExecutionKernel({
      store: this.store,
      tools: this.tools,
      verifiers: this.verifiers,
      dataDir: this.dataDir,
      hostId: this.hostId,
      childCompiler: (input) => this.compileChild(input),
      workspaceChanges: this.changes,
      onRunFinalized: (runId) => {
        void this.recordExperience(runId)
          .catch((error) => {
            console.warn('[Execution] experience recording failed:', error);
          })
          .finally(() => {
            this.recoverOperational();
            try {
              diagnoseAndPersistRun(this.store, this.operational, runId);
            } catch (error) {
              console.warn('[FailureIntelligence] diagnosis persistence failed:', error);
            }
          });
      },
    });
    this.apx = createServerApx(this.kernel);
  }

  /**
   * The host advances queued work on its own. The timer is unref'd so it never
   * keeps a short-lived process alive, and it can be disabled for tests or
   * single-shot deployments with AP_EXECUTION_SCHEDULER=off.
   */
  private startScheduler(): void {
    if (this.scheduler) return;
    if (process.env.AP_EXECUTION_SCHEDULER === 'off') return;
    const tickMs = Number(process.env.AP_EXECUTION_TICK_MS ?? 4_000);
    if (!Number.isFinite(tickMs) || tickMs < 1_000) return;
    this.scheduler = setInterval(() => {
      this.kernel.renewHost();
      void this.kernel.pump('scheduler', { maxSteps: 25 }).catch((error) => {
        console.warn('[Execution] scheduled pump failed:', error);
      });
    }, tickMs);
    this.scheduler.unref?.();
  }

  /** Reconcile interrupted workspace transactions once per process. */
  private recoverOperational(): void {
    if (this.operationalRecovered) return;
    this.operationalRecovered = true;
    try {
      const outcomes = this.changes.recover();
      for (const outcome of outcomes) {
        console.warn(`[WorkspaceChanges] ${outcome.changeSetId}: ${outcome.action}`);
      }
      this.operational.pruneContextRequests();
    } catch (error) {
      console.warn('[WorkspaceChanges] recovery failed:', error);
    }
  }

  private async recordExperience(runId: string): Promise<void> {
    if (process.env.AP_INTELLIGENCE === 'off') return;
    const run = this.kernel.getRun(runId);
    if (!run) return;
    await recordExecutionExperience({
      store: this.store,
      runId,
      intelligenceStore: serverIntelligenceStore,
      scope: memoryTagFor(run.userId),
    });
  }

  /**
   * A delegated child is compiled from a structured request and an already
   * attenuated envelope. If the request does not compile, the child simply does
   * not run — the parent's delegation node fails closed.
   */
  private compileChild(input: {
    objective: string;
    request: string;
    permissions: PermissionEnvelope;
    parentRunId: string;
    parentNodeId: string;
  }) {
    const parent = this.store.getRun(input.parentRunId);
    let request = input.request;
    let deliverables: Array<{ path: string; content: string; criterion?: string }> | undefined;
    try {
      const parsed = JSON.parse(input.request) as {
        request?: unknown;
        deliverables?: Array<{ path?: unknown; content?: unknown; criterion?: unknown }>;
      };
      if (typeof parsed.request === 'string') request = parsed.request;
      if (Array.isArray(parsed.deliverables)) {
        deliverables = parsed.deliverables
          .filter(
            (item): item is { path: string; content: string; criterion?: string } =>
              typeof item?.path === 'string' && typeof item?.content === 'string',
          )
          .map((item) => ({
            path: item.path,
            content: item.content,
            ...(typeof item.criterion === 'string' ? { criterion: item.criterion } : {}),
          }));
      }
    } catch {
      // Not JSON: compile the objective text only. Without explicit deliverables
      // the compiler will ask for clarification rather than invent content.
    }
    return compileTask({
      userId: parent?.userId ?? 'unknown',
      request: { request, deliverables },
      tools: this.tools.descriptors(),
      capabilities: this.capabilities,
      permissions: input.permissions,
      budget: parent?.spec.budget,
    });
  }

  public start(): Promise<{ recovered: boolean; problem?: string }> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      // APX restores its providers before kernel recovery so a dispatched APX
      // attempt can be reconciled against the implementation it pinned.
      try {
        const apx = await this.apx.recover();
        if (!apx.ok) console.warn('[APX] recovery reported problems:', apx.reasons);
      } catch (error) {
        console.warn('[APX] recovery failed:', error);
      }
      // A lease held by a process that died is temporary: `claimHost` treats an
      // expired lease as claimable, so retry until it expires instead of giving
      // up at boot. The first attempt still runs now, and boot is not blocked.
      this.recovery = new StartupRecovery(
        async () => {
          const report = await this.kernel.recover('startup');
          return {
            recovered: report.ok,
            problem: report.ok
              ? undefined
              : report.problems.join('; ') || 'recovery could not acquire the host lease',
          };
        },
        startupRecoveryRetryMs(),
        async () => {
          // The recovery controller is the authoritative owner of the ready
          // transition: a successful retry (immediate or delayed) lands here.
          this.recoveryState = 'ready';
          this.recoveryProblem = null;
          // The scheduler must not pump recovered work before reconciliation
          // finished; start it only now.
          this.recoverOperational();
          this.startScheduler();
          await this.kernel.pump('startup');
        },
        (problem) => console.warn('[Execution] startup recovery incomplete:', problem),
      );
      const result = await this.recovery.run();
      if (result.recovered) {
        this.recoverOperational();
        this.recoveryState = 'ready';
        this.recoveryProblem = null;
      } else if (isLeaseConflict(result.problem)) {
        // A lease conflict is transient: the controller has scheduled a retry,
        // so the runtime stays non-ready but not terminally failed. The state
        // becomes 'ready' when that retry succeeds via onRecovered.
        this.recoveryState = 'pending';
        this.recoveryProblem = result.problem ?? null;
      } else {
        this.recoveryState = 'failed';
        this.recoveryProblem = result.problem ?? null;
      }
      return result;
    })();
    return this.startPromise;
  }

  public close(): void {
    if (this.scheduler) {
      clearInterval(this.scheduler);
      this.scheduler = null;
    }
    this.recovery?.stop();
    this.recovery = null;
    this.startPromise = null;
    this.kernel.releaseHost();
    serverSandbox.setChangeRecorder(null);
    setContextObservatory(null);
    this.stopModelObservation();
    this.store.close();
  }
}

let runtime: ExecutionRuntime | null = null;

export function ensureExecutionReady(res: { status: (code: number) => { json: (body: Record<string, string>) => void } }): boolean {
  const runtime = getExecutionRuntime();
  if (runtime.recoveryState === 'ready') return true;
  // The process can answer health checks, but it must not accept work that
  // depends on recovered durable state until reconciliation has finished.
  res.status(503).json({
    code: 'EXECUTION_NOT_READY',
    message: runtime.recoveryProblem ?? 'Execution recovery is still running. Try again shortly.',
  });
  return false;
}

export function getExecutionRuntime(): ExecutionRuntime {
  if (!runtime) {
    runtime = new ExecutionRuntime();
    void runtime.start().catch((error) => {
      console.error('[Execution] startup recovery failed:', error);
    });
  }
  return runtime;
}

export type { ExecutionRuntime };
