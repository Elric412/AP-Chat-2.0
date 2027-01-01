/**
 * Server composition for the Intelligence OS.
 *
 * Mission orchestration state lives in the execution kernel's SQLite database,
 * in the same transaction boundary as the runs it dispatches. The JSON durable
 * store keeps owning conversations and legacy runs; it is imported once and is
 * no longer authoritative for missions.
 *
 * Nothing here invents a result: dispatch starts a real kernel run, and
 * progression is derived from that run's durable status and verdict.
 */

import { IntelligenceOS } from '../../intelligence-os/orchestrator';
import { createPorts, hashText } from '../../intelligence-os/util';
import type { Authorizer } from '../../intelligence-os/proof';
import { compileTask } from '../../execution/compiler';
import { durableStore, type DurableStore } from '../storage/durable-store';
import { DurableIntelligenceStore } from './store';
import { getExecutionRuntime } from '../execution/runtime';
import { dispatchObjective, reconcileMissions, type DispatchResult, type StartRun, type StartRunResult } from './dispatch';
import { ServerSandboxRunner } from './sandbox';
import { ServerExperimentRunner, type ExperimentCaseEvaluator } from './experiment-runner';
import { SqliteIntelligenceStore } from './sqlite-store';
import { MissionOrchestrator, type TickReport } from './orchestrator';
import { createAutomaticMission, missionSummaries, routeAndMaybeCreateMission } from './intent-service';
import { recordKernelMissionOutcome, submitApniImprovementsToEvolutionLab } from './apni-evolution';
import type { IntentContext, MissionIntentDecision } from '../../intelligence-os/intent';
import { decideMissionIntent } from '../../intelligence-os/intent';
import type { Mission } from '../../intelligence-os/types';
import { beginServerApniTurn } from '../../apni/chat-bridge';
import { apniAdaptationForContract } from '../../apni/execution-adaptation';
import { deserializeContract, resolveExecutionContract, serializeContract } from '../../execution/contract';
import { finalizeContractEffectiveness } from '../../execution/effectiveness';
import { serverIntelligenceStore } from '../agent/intelligence-store';
import { memoryTagFor } from '../../memory/engine';
import { ExecutionStore } from '../../execution/store';

/**
 * The run kernel executes compiled tasks, not ad-hoc ActionEngine calls. An
 * action outside that path is refused rather than silently authorized.
 */
const dispatchOnlyAuthorizer: Authorizer = {
  authorize: () => ({
    allowed: false,
    reason: 'the server dispatches compiled runs; ad-hoc actions are not authorized here',
  }),
};

const serverExperiments = new ServerExperimentRunner(null);

export interface IntentRouteResult {
  readonly decision: MissionIntentDecision;
  readonly mission: Mission | null;
  readonly created: boolean;
  readonly detail: string;
}

export interface AutomaticMissionReadiness {
  readonly ready: boolean;
  readonly state: 'starting' | 'recovering' | 'ready' | 'degraded' | 'failed';
  readonly problem: string | null;
}

export interface ServerIntelligence {
  readonly os: IntelligenceOS;
  readonly store: SqliteIntelligenceStore;
  readonly orchestrator: MissionOrchestrator;
  /** Honest sandbox verdict for the workspace banner. */
  isolation(): import('../../intelligence-os/types').IsolationVerdict;
  /** Start a real kernel run for a ready objective and link it. */
  dispatch(
    missionId: string,
    tenantId: string,
    objectiveId: string,
    deliverables?: ReadonlyArray<{ readonly path: string; readonly content: string; readonly criterion?: string }>,
  ): Promise<DispatchResult>;
  /** Route a conversation turn and, when eligible, create its mission. */
  intent(context: IntentContext): IntentRouteResult;
  /** Advanced by the host scheduler and by manual requests. */
  tick(tenantId?: string): Promise<TickReport>;
  /** Start the durable orchestration loop. Idempotent. */
  start(): void;
  /** Stop accepting new orchestration work and release the loop. */
  close(): void;
  /** Move missions with no live run into reconciliation. */
  reconcile(tenantId: string): Array<{ missionId: string; detail: string }>;
  /** Inspect and recover incomplete dispatches, experiments and missions. */
  recover(tenantId: string): { missions: Array<{ missionId: string; detail: string }>; experiments: string[] };
  /** Register a host-provided evaluator; null clears it. */
  registerExperimentEvaluator(evaluator: ExperimentCaseEvaluator | null): void;
  /** Basic operational metrics for observability. */
  metrics(tenantId: string): Record<string, number | null>;
  /** Finalize APNI episodes for mission runs that reached a terminal durable state. */
  syncApniOutcomes(tenantId: string): { recorded: number; pending: number };
  /** Submit evidence-backed APNI weakness hypotheses to the existing EvolutionLab. */
  proposeApniImprovements(userId: string): { created: string[]; refused: { id: string; code: string; detail: string }[] };
  readiness(): AutomaticMissionReadiness;
  migration(): ReturnType<SqliteIntelligenceStore['migrationState']>;
}

function startKernelRunFactory(store: SqliteIntelligenceStore): StartRun {
  return async (input): Promise<StartRunResult> => {
    try {
      const runtime = getExecutionRuntime();
      const toolDescriptors = runtime.tools.descriptors();
      const availableTools = toolDescriptors.map((descriptor) => descriptor.id);
      const missionMemoryBaseline = 3_000;
      const apniTurn = beginServerApniTurn({
        userId: input.userId,
        tenantId: input.tenantId,
        conversationId: `mission:${input.missionId}`,
        projectId: null,
        missionId: input.missionId,
        surface: 'mission',
        surfaceIdentity: 'intelligence-os-mission',
        category: 'orchestrate',
        complexity: 'high',
        stage: 'plan',
        prompt: input.request,
        modelId: null,
        providerId: null,
        profileId: null,
        availableTools,
        candidateModelIds: [],
        baseMemoryBudgetChars: missionMemoryBaseline,
        authorizationCeiling: 'workspace_write',
        memoryConsent: false,
      });
      const executionContract = resolveExecutionContract({
        identity: {
          tenantId: input.tenantId,
          userId: input.userId,
          workspaceId: `mission:${input.missionId}`,
          conversationId: `mission:${input.missionId}`,
          sessionId: input.missionId,
          runId: input.runId ?? `mission:${input.missionId}:${input.objectiveId}`,
          agentId: input.objectiveId,
          surface: 'server',
          mode: 'agent',
          policyVersion: 'execution-policy/1',
          workspaceRevision: '0',
          correlationId: input.correlationId ?? input.objectiveId,
        },
        mode: 'agent',
        surface: 'mission',
        target: 'server',
        memoryEnabled: false,
        webSearchEnabled: availableTools.includes('web_search'),
        sandboxEnabled: true,
        offeredTools: availableTools.map((name) => ({
          name,
          capability: name === 'web_search' ? 'web_search' : name,
          requiresApproval: false,
        })),
        memoryBudgetChars: missionMemoryBaseline,
        apni: apniAdaptationForContract(apniTurn, {
          baselineMemoryBudgetChars: missionMemoryBaseline,
          currentModelId: null,
          allowModelRecommendation: false,
          surface: 'mission',
          rlmSupported: false,
          memoryBudgetSupported: false,
          contextAdviceSupported: false,
          skillsSupported: false,
        }),
      });
      const request = executionContract.apni.directive.length > 0
        ? `${input.request}\n\n${executionContract.apni.directive}`
        : input.request;
      const authorizedToolDescriptors = toolDescriptors.filter((descriptor) => executionContract.capabilities.tools.includes(descriptor.id));
      const compiled = compileTask({
        userId: input.userId,
        request: {
          request,
          deliverables: input.deliverables?.map((item) => ({ ...item })),
        },
        tools: authorizedToolDescriptors,
        capabilities: runtime.capabilities,
      });
      if (!compiled.graph || !compiled.revision) {
        return {
          ok: false,
          code: `compile_${compiled.status}`,
          detail: compiled.problems.join('; ') || `the compiler returned ${compiled.status}`,
        };
      }
      if (input.runId) {
        // Deterministic id: a retried dispatch intent reuses this run instead of
        // creating a second one. createRun's primary key rejects a duplicate.
        compiled.graph.runId = input.runId;
        compiled.revision.runId = input.runId;
      }
      const created = runtime.kernel.createRun(compiled, {
        apxSnapshot: { contract: serializeContract(executionContract), fingerprint: executionContract.fingerprint },
      });
      if (typeof durableStore.putContractSnapshot === 'function') {
        durableStore.putContractSnapshot(created.runId, serializeContract(executionContract));
      }
      if (apniTurn.enabled && apniTurn.policyId !== null) {
        store.putApniCorrelation({
          runId: created.runId,
          missionId: input.missionId,
          objectiveId: input.objectiveId,
          tenantId: input.tenantId,
          userId: input.userId,
          policyId: apniTurn.policyId,
          startedAt: Date.now(),
          promptDigest: hashText(input.request).slice(0, 32),
          availableTools,
          recordedAt: null,
        });
      }
      await runtime.kernel.pump(`intelligence-${created.runId.slice(-6)}`);
      return { ok: true, runId: created.runId };
    } catch (error) {
      return {
        ok: false,
        code: 'dispatch_failed',
        detail: error instanceof Error ? error.message.slice(0, 400) : 'the execution kernel refused the run',
      };
    }
  };
}

export function createServerIntelligence(
  durable: DurableStore = durableStore,
  kernelStore: ExecutionStore = getExecutionRuntime().store,
): ServerIntelligence {
  const store = new SqliteIntelligenceStore(kernelStore.durableHandle());
  const ports = createPorts();
  const sandbox = new ServerSandboxRunner();
  const os = new IntelligenceOS({
    store,
    ports,
    authorizer: dispatchOnlyAuthorizer,
    sandbox,
    experimentRunner: serverExperiments,
    evaluatorDigest: 'server-sandbox/1',
  });
  const startRun = startKernelRunFactory(store);
  const kernel = {
    getRun: (runId: string) => {
      const run = kernelStore.getRun(runId);
      if (!run) return null;
      return { id: run.id, status: run.status, verdict: run.verdict, error: run.error };
    },
  };
  const finalizeMissionEffectiveness = async (
    correlation: ReturnType<typeof store.listApniCorrelations>[number],
    run: NonNullable<ReturnType<typeof kernelStore.getRun>>,
  ): Promise<void> => {
    try {
      const snapshot = typeof durableStore.getContractSnapshot === 'function'
        ? durableStore.getContractSnapshot(run.id, correlation.userId)
        : null;
      const contract = snapshot ? deserializeContract(snapshot) : null;
      const verified = run.status === 'SUCCEEDED' && run.verdict === 'VERIFIED';
      await finalizeContractEffectiveness({
        store: serverIntelligenceStore,
        scope: memoryTagFor(correlation.userId),
        contract,
        surface: 'mission',
        surfaceIdentity: 'intelligence-os-mission',
        runId: run.id,
        logicalRunId: `mission:${correlation.missionId}`,
        category: 'ops',
        outcome: run.status === 'CANCELLED' ? 'aborted' : run.status === 'SUCCEEDED' ? (verified ? 'verified' : 'completed') : 'failed',
        verificationPassed: verified,
        toolSequence: [],
        elapsedMs: Math.max(0, run.updatedAt - correlation.startedAt),
        tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      });
    } catch (error) {
      console.warn('[mission] effectiveness finalization failed', error);
    }
  };

  const orchestrator = new MissionOrchestrator({
    os,
    store,
    kernel,
    startRun,
    hostId: `mission-host-${process.pid}`,
    inventory: () => {
      try {
        const runtime = getExecutionRuntime();
        return {
          tools: runtime.tools.descriptors().map((descriptor) => descriptor.id),
          apxCapabilities: [],
          skills: [],
          mcpIntegrations: [],
          projectSymbols: [],
        };
      } catch {
        return { tools: [], apxCapabilities: [], skills: [], mcpIntegrations: [], projectSymbols: [] };
      }
    },
    onApniOutcome: ({ runId }) => {
      const correlation = store.listApniCorrelations({ pendingOnly: true, limit: 500 }).find((item) => item.runId === runId);
      if (!correlation) return;
      const run = kernelStore.getRun(runId);
      if (!run) return;
      if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status)) return;
      const recorded = recordKernelMissionOutcome(correlation, {
        status: run.status,
        verdict: run.verdict,
        error: run.error,
        startedAt: correlation.startedAt,
        endedAt: run.updatedAt,
      });
      if (recorded) {
        store.markApniCorrelationRecorded(runId, Date.now());
        void finalizeMissionEffectiveness(correlation, run);
      }
    },
  });

  // Import legacy JSON missions exactly once, additively. The source snapshot is
  // never deleted; this store becomes authoritative for missions only after the
  // import transaction commits.
  if (store.migrationState().migratedAt === null) {
    try {
      const legacy = new DurableIntelligenceStore(durable).snapshot();
      const digest = hashText(JSON.stringify(legacy.collections.missions ?? []));
      store.importLegacy(legacy, digest);
    } catch (error) {
      console.warn('[Intelligence] legacy mission import skipped:', error instanceof Error ? error.message : String(error));
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const start = (): void => {
    if (timer) return;
    const tickMs = Number(process.env.AP_MISSION_TICK_MS ?? 5_000);
    if (!Number.isFinite(tickMs) || tickMs < 1_000 || process.env.AP_MISSION_ORCHESTRATOR === 'off') return;
    timer = setInterval(() => {
      if (running) return;
      running = true;
      void orchestrator
        .tick()
        .catch((error) => console.warn('[Mission] orchestration tick failed:', error))
        .finally(() => {
          running = false;
        });
    }, tickMs);
    timer.unref?.();
  };

  const syncApniOutcomes = (tenantId: string): { recorded: number; pending: number } => {
    let recorded = 0;
    let pending = 0;
    for (const correlation of store.listApniCorrelations({ tenantId, pendingOnly: true, limit: 200 })) {
      const run = kernelStore.getRun(correlation.runId);
      if (!run || !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status)) {
        pending += 1;
        continue;
      }
      const ok = recordKernelMissionOutcome(correlation, {
        status: run.status,
        verdict: run.verdict,
        error: run.error,
        startedAt: correlation.startedAt,
        endedAt: run.updatedAt,
      });
      if (ok) {
        store.markApniCorrelationRecorded(correlation.runId, Date.now());
        void finalizeMissionEffectiveness(correlation, run);
        recorded += 1;
      } else {
        pending += 1;
      }
    }
    return { recorded, pending };
  };

  return {
    os,
    store,
    orchestrator,
    isolation: () => sandbox.isolation(),
    intent: (context) =>
      routeAndMaybeCreateMission({
        store,
        ports,
        context,
        identity: { ownerId: context.userId, tenantId: context.tenantId },
      }),
    dispatch: async (missionId, tenantId, objectiveId, deliverables) => {
      const result = await dispatchObjective(os, startRun, { missionId, tenantId, objectiveId, deliverables });
      await orchestrator.tick(tenantId);
      return result;
    },
    tick: (tenantId) => orchestrator.tick(tenantId),
    start,
    close: () => {
      if (timer) clearInterval(timer);
      timer = null;
      orchestrator.stop();
    },
    reconcile: (tenantId) => reconcileMissions(os, tenantId, (runId) => kernelStore.getRun(runId) !== null),
    recover: (tenantId) => {
      const missions = reconcileMissions(os, tenantId, (runId) => kernelStore.getRun(runId) !== null);
      syncApniOutcomes(tenantId);
      const evaluating = os.evolution.list().filter((item) => item.state === 'evaluating').map((item) => item.hypothesis.id);
      return { missions, experiments: evaluating };
    },
    syncApniOutcomes,
    proposeApniImprovements: (userId) => submitApniImprovementsToEvolutionLab(os.evolution, userId, Date.now()),
    registerExperimentEvaluator: (evaluator) => {
      serverExperiments.setEvaluator(evaluator);
    },
    metrics: (tenantId) => {
      syncApniOutcomes(tenantId);
      return orchestrator.metrics(tenantId);
    },
    readiness: () => {
      try {
        const runtime = getExecutionRuntime();
        if (runtime.recoveryState === 'failed') {
          return { ready: false, state: 'failed', problem: runtime.recoveryProblem };
        }
        if (runtime.recoveryState === 'pending') {
          return { ready: false, state: 'recovering', problem: runtime.recoveryProblem };
        }
        const lease = orchestrator.schedulerState();
        if (lease.owner === null) {
          return { ready: true, state: 'degraded', problem: 'orchestration lease not currently held' };
        }
        return { ready: true, state: 'ready', problem: null };
      } catch (error) {
        return { ready: false, state: 'starting', problem: error instanceof Error ? error.message : 'execution host is starting' };
      }
    },
    migration: () => store.migrationState(),
  };
}

let cached: ServerIntelligence | null = null;

/** One composition per process, so the journal sequence is not duplicated. */
export function getServerIntelligence(): ServerIntelligence {
  if (!cached) cached = createServerIntelligence();
  return cached;
}

export { missionSummaries, createAutomaticMission, decideMissionIntent };
