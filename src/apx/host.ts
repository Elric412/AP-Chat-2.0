/**
 * APX host — the only entry point through which an invocation reaches a
 * provider.
 *
 * It compiles a declarative workflow (or a single capability) into the kernel's
 * `CompileResult`, journals the execution snapshot in the run-creation
 * transaction, and pumps the existing durable kernel. There is no APX scheduler,
 * no APX attempt table and no APX result store.
 */

import type { ExecutionKernel } from '../execution/kernel';
import type { CompileResult } from '../execution/compiler';
import { NODE_TERMINAL, RUN_TERMINAL } from '../execution/types';
import type { RunStatus } from '../execution/types';
import { invocationStatusForAttempt } from './lifecycle';
import { buildApxSnapshot, readApxSnapshot } from './execution';
import type { ApxSupervisor } from './supervisor';
import { compileDeclarativeWorkflow, type WorkflowCompileResult } from './workflow';
import type {
  ApxExecutionSnapshot,
  ApxInvocationResult,
  DeclarativeWorkflow,
  InvocationStatus,
  ProfileId,
  ResolvedProvider,
  ScopeRef,
} from './types';

export interface ApxHostOptions {
  supervisor: ApxSupervisor;
  kernel: ExecutionKernel;
  now?: () => number;
}

export interface InvokeWorkflowInput {
  userId: string;
  scope: ScopeRef;
  profile: ProfileId;
  /** Declarative plugin instance that owns the workflow. */
  instanceId: string;
  input?: Record<string, unknown>;
  preferredProviderId?: string | null;
}

export interface InvokeCapabilityInput {
  userId: string;
  scope: ScopeRef;
  profile: ProfileId;
  capabilityId: string;
  capabilityVersion?: string;
  input: Record<string, unknown>;
  preferredProviderId?: string | null;
}

export interface ResumeResult {
  ok: boolean;
  paused: boolean;
  runId: string;
  status: RunStatus | null;
  missing: Array<{ capabilityId: string; providerId: string; kernelToolId: string }>;
  reasons: string[];
  result?: ApxInvocationResult;
}

export class ApxHost {
  public readonly supervisor: ApxSupervisor;
  public readonly kernel: ExecutionKernel;
  private readonly now: () => number;

  constructor(options: ApxHostOptions) {
    this.supervisor = options.supervisor;
    this.kernel = options.kernel;
    this.now = options.now ?? Date.now;
  }

  /** Compile without executing; used by the composition factory and diagnostics. */
  public previewWorkflow(input: {
    userId: string;
    scope: ScopeRef;
    profile: ProfileId;
    workflow: DeclarativeWorkflow;
    input?: Record<string, unknown>;
    allowMissingInputs?: boolean;
    preferredProviderId?: string | null;
  }): WorkflowCompileResult {
    return compileDeclarativeWorkflow({
      ...input,
      registry: this.supervisor.registry,
      grants: this.supervisor.grants,
      now: this.now(),
    });
  }

  /**
   * Create the durable run without executing it. Pausing/approving/resuming is
   * then the caller's decision; this is the seam recovery tests and the UI use.
   */
  public async startWorkflowRun(input: InvokeWorkflowInput): Promise<{
    ok: boolean;
    runId: string | null;
    snapshot: ApxExecutionSnapshot | null;
    problems: string[];
  }> {
    const owned = this.supervisor.getWorkflowByInstance(input.instanceId);
    if (!owned) {
      return { ok: false, runId: null, snapshot: null, problems: [`workflow instance ${input.instanceId} is not active`] };
    }
    if (owned.instance.profile !== input.profile) {
      return {
        ok: false,
        runId: null,
        snapshot: null,
        problems: [`workflow is active in profile ${owned.instance.profile}, not ${input.profile}`],
      };
    }
    if (!owned.workflow.profiles.includes(input.profile)) {
      return {
        ok: false,
        runId: null,
        snapshot: null,
        problems: [`workflow ${owned.workflow.id} is not available in profile ${input.profile}`],
      };
    }
    const permission = this.supervisor.grants.evaluate({
      instanceId: input.instanceId,
      scope: input.scope,
      profile: input.profile,
      required: ['capability.invoke'],
    });
    if (!permission.allowed) {
      return {
        ok: false,
        runId: null,
        snapshot: null,
        problems: [
          `workflow contribution is not authorised: ${permission.reasons.join('; ') || permission.missing.join(', ')}`,
        ],
      };
    }
    const compiled = this.previewWorkflow({
      userId: input.userId,
      scope: input.scope,
      profile: input.profile,
      workflow: owned.workflow,
      input: input.input,
      preferredProviderId: input.preferredProviderId ?? null,
    });
    if (!compiled.ok) {
      return { ok: false, runId: null, snapshot: null, problems: compiled.problems };
    }
    const created = this.createRunFor(compiled.compiled, compiled.providers, {
      userId: input.userId,
      scope: input.scope,
      profile: input.profile,
      workflow: {
        id: owned.workflow.id,
        version: owned.workflow.version,
        artifactDigest: owned.artifact.digest,
      },
      workflowInstance: {
        instanceId: owned.instance.id,
        pluginId: owned.instance.pluginId,
        version: owned.instance.version,
        artifactDigest: owned.artifact.digest,
        configHash: owned.instance.configHash,
        runtime: owned.artifact.manifest.runtime,
      },
      extraGrantInstanceIds: [input.instanceId],
    });
    if (!created.ok) {
      return { ok: false, runId: null, snapshot: null, problems: [created.error] };
    }
    return { ok: true, runId: created.runId, snapshot: created.snapshot, problems: [] };
  }

  public async invokeWorkflow(input: InvokeWorkflowInput): Promise<ApxInvocationResult> {
    const started = await this.startWorkflowRun(input);
    if (!started.ok || !started.runId || !started.snapshot) {
      return failure(started.problems.join('; '));
    }
    await this.pumpUntilSettled(started.runId);
    const result = this.resultFor(started.runId, started.snapshot);
    this.supervisor.releaseUnusedRetained();
    return result;
  }

  /**
   * Run a composition that has not been installed. Still a real kernel run with
   * a real snapshot; the composition is simply not part of the registry.
   */
  public async invokeAdHocWorkflow(input: {
    userId: string;
    scope: ScopeRef;
    profile: ProfileId;
    workflow: DeclarativeWorkflow;
    input?: Record<string, unknown>;
    preferredProviderId?: string | null;
    workflowDigest?: string;
  }): Promise<ApxInvocationResult> {
    const compiled = this.previewWorkflow(input);
    if (!compiled.ok) return failure(compiled.problems.join('; '), compiled.considered);
    return this.executeCompiled(compiled.compiled, compiled.providers, {
      userId: input.userId,
      scope: input.scope,
      profile: input.profile,
      workflow: {
        id: input.workflow.id,
        version: input.workflow.version,
        artifactDigest: input.workflowDigest ?? 'ephemeral',
      },
      workflowInstance: null,
      extraGrantInstanceIds: [],
    });
  }

  /** Single governed capability invocation, compiled as a one-step workflow. */
  public async invokeCapability(input: InvokeCapabilityInput): Promise<ApxInvocationResult> {
    const workflow: DeclarativeWorkflow = {
      id: `capability.${input.capabilityId}`,
      version: '1.0.0',
      description: `Direct invocation of ${input.capabilityId}`,
      inputs: [],
      steps: [
        {
          id: 'invoke',
          title: `Invoke ${input.capabilityId}`,
          capability: { id: input.capabilityId, ...(input.capabilityVersion ? { version: input.capabilityVersion } : {}) },
          input: input.input,
          dependsOn: [],
          acceptance: { description: `${input.capabilityId} executed successfully` },
        },
      ],
      // The profile ceiling is enforced by resolution and graph validation.
      profiles: [input.profile],
      maxSideEffect: 'destructive',
      verification: 'execution_result',
    };
    const compiled = this.previewWorkflow({
      userId: input.userId,
      scope: input.scope,
      profile: input.profile,
      workflow,
      preferredProviderId: input.preferredProviderId ?? null,
    });
    if (!compiled.ok) return failure(compiled.problems.join('; '), compiled.considered);
    return this.executeCompiled(compiled.compiled, compiled.providers, {
      userId: input.userId,
      scope: input.scope,
      profile: input.profile,
      workflow: null,
      workflowInstance: null,
      extraGrantInstanceIds: [],
    });
  }

  private createRunFor(
    compiled: CompileResult,
    providers: readonly ResolvedProvider[],
    options: {
      userId: string;
      scope: ScopeRef;
      profile: ProfileId;
      workflow: { id: string; version: string; artifactDigest: string } | null;
      workflowInstance: ApxExecutionSnapshot['plugins'][number] | null;
      extraGrantInstanceIds: string[];
    },
  ): { ok: true; runId: string; snapshot: ApxExecutionSnapshot } | { ok: false; error: string } {
    if (compiled.status !== 'compiled' || !compiled.graph) {
      return { ok: false, error: compiled.problems.join('; ') || `compilation ended as ${compiled.status}` };
    }
    const generation = this.supervisor.registry.activeGeneration();
    if (!generation) return { ok: false, error: 'no APX registry generation is active' };

    const grants = new Map<string, ReturnType<ApxSupervisor['grants']['snapshotFor']>[number]>();
    for (const provider of providers) {
      const required: import('./types').PermissionId[] = [
        'capability.invoke',
        ...provider.contract.requiredPermissions,
      ];
      for (const grant of this.supervisor.grants.snapshotFor({
        instanceId: provider.instanceId,
        scope: options.scope,
        permissionIds: required,
      })) {
        grants.set(grant.grantId, grant);
      }
    }
    for (const instanceId of options.extraGrantInstanceIds) {
      for (const grant of this.supervisor.grants.snapshotFor({
        instanceId,
        scope: options.scope,
        permissionIds: ['capability.invoke'],
      })) {
        grants.set(grant.grantId, grant);
      }
    }

    const snapshot = buildApxSnapshot({
      runId: compiled.graph.runId,
      generation,
      profile: options.profile,
      scope: options.scope,
      workflow: options.workflow,
      workflowInstance: options.workflowInstance,
      providers,
      grants: [...grants.values()],
    });

    try {
      const created = this.kernel.createRun(compiled, { apxSnapshot: snapshot });
      return { ok: true, runId: created.runId, snapshot };
    } catch (error) {
      return { ok: false, error: `run creation failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async executeCompiled(
    compiled: CompileResult,
    providers: readonly ResolvedProvider[],
    options: {
      userId: string;
      scope: ScopeRef;
      profile: ProfileId;
      workflow: { id: string; version: string; artifactDigest: string } | null;
      workflowInstance: ApxExecutionSnapshot['plugins'][number] | null;
      extraGrantInstanceIds: string[];
    },
  ): Promise<ApxInvocationResult> {
    const created = this.createRunFor(compiled, providers, options);
    if (!created.ok) return failure(created.error);
    await this.pumpUntilSettled(created.runId);
    const result = this.resultFor(created.runId, created.snapshot);
    this.supervisor.releaseUnusedRetained();
    return result;
  }

  private async pumpUntilSettled(runId: string): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      const run = this.kernel.getRun(runId);
      if (!run || RUN_TERMINAL.includes(run.status)) return;
      if (run.status === 'WAITING' || run.status === 'NEEDS_ATTENTION' || run.status === 'SUSPENDED') return;
      await this.kernel.pump('apx-host', { maxSteps: 50, maxConcurrent: 2 });
    }
  }

  private resultFor(runId: string, snapshot: ApxExecutionSnapshot): ApxInvocationResult {
    const run = this.kernel.getRun(runId);
    if (!run) return failure('run disappeared after creation');
    const attempts = this.kernel.store.listAttempts(runId);
    const last = attempts[attempts.length - 1] ?? null;
    const approvals = this.kernel.store.listApprovals(runId);
    const approved = last?.approvalRef
      ? approvals.find((approval) => approval.id === last.approvalRef)?.decision === 'approved'
      : true;
    const unknown = attempts.some(
      (attempt) => attempt.status === 'OUTCOME_UNKNOWN' || attempt.status === 'RECONCILING',
    );
    let status: InvocationStatus;
    switch (run.status) {
      case 'SUCCEEDED':
        status = 'COMPLETED';
        break;
      case 'FAILED':
        status = 'FAILED';
        break;
      case 'CANCELLED':
        status = 'CANCELLED';
        break;
      case 'WAITING':
        status = 'AWAITING_APPROVAL';
        break;
      case 'NEEDS_ATTENTION':
        status = unknown ? 'OUTCOME_UNKNOWN' : 'FAILED';
        break;
      case 'SUSPENDED':
        status = last
          ? invocationStatusForAttempt(last.status, {
              approved,
              succeeded: last.result.state === 'committed',
            })
          : 'QUEUED';
        break;
      default:
        status = last
          ? invocationStatusForAttempt(last.status, {
              approved,
              succeeded: last.result.state === 'committed',
            })
          : 'RUNNING';
        break;
    }
    return {
      ok: run.status === 'SUCCEEDED',
      runId,
      invocationId: last?.id ?? null,
      status,
      verdict: run.verdict,
      output: last?.result.output ?? null,
      reasons: run.error ? [run.error] : [],
      snapshot,
    };
  }

  /**
   * Resume only after proving every pinned provider is still available at the
   * exact pinned version. Otherwise the run stays suspended and the missing
   * dependency is reported — it is never silently replaced.
   */
  public async resumeRun(runId: string): Promise<ResumeResult> {
    const run = this.kernel.getRun(runId);
    if (!run) {
      return { ok: false, paused: false, runId, status: null, missing: [], reasons: ['unknown run'] };
    }
    if (RUN_TERMINAL.includes(run.status)) {
      return {
        ok: true,
        paused: false,
        runId,
        status: run.status,
        missing: [],
        reasons: ['run is already terminal'],
        result: this.resultFor(runId, readApxSnapshot(this.kernel.store, runId) ?? fallbackSnapshot(runId)),
      };
    }
    const snapshot = readApxSnapshot(this.kernel.store, runId);
    if (!snapshot) {
      return {
        ok: false,
        paused: true,
        runId,
        status: run.status,
        missing: [],
        reasons: ['run has no APX execution snapshot; refusing to resume without a pin'],
      };
    }
    const missing: ResumeResult['missing'] = [];
    for (const provider of snapshot.providers) {
      const tool = this.kernel.tools.get(provider.kernelToolId);
      if (!tool) {
        missing.push({
          capabilityId: provider.capabilityId,
          providerId: provider.providerId,
          kernelToolId: provider.kernelToolId,
        });
        continue;
      }
      if (tool.descriptor.version !== provider.providerVersion) {
        missing.push({
          capabilityId: provider.capabilityId,
          providerId: provider.providerId,
          kernelToolId: provider.kernelToolId,
        });
      }
    }
    if (missing.length > 0) {
      return {
        ok: false,
        paused: true,
        runId,
        status: run.status,
        missing,
        reasons: missing.map(
          (entry) =>
            `pinned provider ${entry.providerId} (${entry.kernelToolId}) is unavailable; run stays paused`,
        ),
      };
    }
    if (run.status === 'SUSPENDED') {
      this.kernel.resume(runId);
    }
    await this.pumpUntilSettled(runId);
    this.supervisor.releaseUnusedRetained();
    return {
      ok: true,
      paused: false,
      runId,
      status: this.kernel.getRun(runId)?.status ?? run.status,
      missing: [],
      reasons: ['resumed with the pinned implementation'],
      result: this.resultFor(runId, snapshot),
    };
  }

  /** Node-level progress for UI/diagnostics; reading never executes anything. */
  public progress(runId: string): Array<{ nodeId: string; status: string; terminal: boolean }> {
    const run = this.kernel.getRun(runId);
    const revision = this.kernel.store.latestRevision(runId);
    if (!run || !revision) return [];
    const states = this.kernel.store.getNodeStates(runId, revision.revision.id);
    return revision.graph.nodes.map((node) => ({
      nodeId: node.id,
      status: states.get(node.id) ?? 'BLOCKED',
      terminal: NODE_TERMINAL.includes(states.get(node.id) ?? 'BLOCKED'),
    }));
  }
}

function failure(
  reason: string,
  considered: Array<{ providerId: string; kernelToolId: string; eligible: boolean; reason: string }> = [],
): ApxInvocationResult {
  return {
    ok: false,
    runId: null,
    invocationId: null,
    status: 'FAILED',
    verdict: null,
    output: null,
    reasons: [
      reason,
      ...considered.filter((entry) => !entry.eligible).map((entry) => `${entry.providerId}: ${entry.reason}`),
    ],
    snapshot: null,
  };
}

function fallbackSnapshot(runId: string): ApxExecutionSnapshot {
  return {
    snapshotVersion: 1,
    apxRuntimeVersion: 'unknown',
    policyVersion: 'unknown',
    runId,
    generationId: 'unknown',
    profile: 'chat',
    scopePath: '/',
    workflow: null,
    plugins: [],
    capabilities: [],
    providers: [],
    grants: [],
    toolSchemaFingerprints: {},
  };
}
