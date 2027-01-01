/**
 * Runtime Bridge — the control plane over a durable `AgentTaskRuntime`.
 *
 * The control plane is the authority; the runtime is the record. This bridge
 * projects the runtime's current plan and evidence into the engine, so a run
 * can ask the engine what may execute next and whether the objective is met
 * without keeping a second, competing plan on disk.
 *
 * The projection runs at run end and at plan-adoption seams. It is pure reads
 * plus a `TaskController.restore`, so it cannot mutate the runtime's plan or
 * invent state the runtime never recorded.
 */

import type { AgentTaskRuntime, AgentTaskState, AgentTaskStep } from '../task-runtime';
import { TaskController, type ControllerOptions } from './controller';
import { guardPlan, type GuardedPlan } from './plan-guard';
import { schedule, type ScheduleDecision } from './scheduler';
import type {
  PlanRevisionResult,
  TaskCapability,
  TaskContract,
  TaskEvidence,
  TaskStage,
  TaskState,
  VerificationReport,
} from './types';

export interface TaskControlPlaneOptions extends ControllerOptions {
  /** Capabilities the run actually holds; used when validating a proposal. */
  capabilities?: readonly TaskCapability[];
}

export interface NextTask {
  id: string | null;
  reason: string;
  decision: ScheduleDecision | null;
}

function mapStepStage(step: AgentTaskStep): TaskStage {
  switch (step.status) {
    case 'completed':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'skipped':
      return 'skipped';
    case 'running':
      return 'running';
    default:
      return 'pending';
  }
}

function contractForStep(step: AgentTaskStep): TaskContract {
  const criteria = step.requires?.length
    ? [
      ...step.requires.map((capability) => `Use ${capability} to produce the deliverable`),
      'Produce the deliverable',
    ]
    : [step.title];
  return {
    id: step.id,
    title: step.title,
    objective: step.detail || step.title,
    dependsOn: [...(step.dependsOn ?? [])],
    successCriteria: criteria,
  };
}

function stateForStep(step: AgentTaskStep, snapshot: AgentTaskState): TaskState {
  const evidence: TaskEvidence[] = (snapshot.evidence ?? [])
    .filter((entry) => entry.stepId === step.id)
    .map((entry) => ({
      taskId: step.id,
      toolName: entry.toolName,
      kind: entry.kind,
      at: entry.at,
    }));
  return {
    id: step.id,
    status: mapStepStage(step),
    attempts: step.startedAt !== null ? 1 : 0,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
    output: step.result,
    error: step.error,
    evidence,
    revision: snapshot.planRevision,
  };
}

function retiredEntries(snapshot: AgentTaskState): PlanRevisionResult['retired'] {
  return snapshot.retiredSteps
    .filter((entry) => entry.reason === 'retired-unmet')
    .map((entry) => ({ id: entry.id, title: entry.title, reason: 'unmet' as const }));
}

/**
 * A read-only control plane projection of one `AgentTaskRuntime`.
 *
 * `sync()` is idempotent: it reads the runtime every time, so evidence recorded
 * by the runtime is what the engine judges. There is no cached plan to drift.
 */
export class TaskControlPlane {
  private readonly runtime: AgentTaskRuntime;
  private readonly options: TaskControlPlaneOptions;
  private controller: TaskController | null = null;

  constructor(runtime: AgentTaskRuntime, options: TaskControlPlaneOptions = {}) {
    this.runtime = runtime;
    this.options = options;
  }

  /** Validate a proposed model plan with the same compiler the engine uses. */
  validate(raw: unknown): GuardedPlan {
    return guardPlan(raw, { capabilities: this.options.capabilities });
  }

  /** Rebuild the controller from the runtime's current plan and evidence. */
  sync(): TaskController | null {
    const snapshot = this.runtime.snapshot;
    const steps = snapshot.steps.filter((step) => step.origin !== 'runtime');
    if (steps.length === 0) {
      this.controller = null;
      return null;
    }
    const restored = TaskController.restore(
      steps.map(contractForStep),
      {
        revision: snapshot.planRevision,
        tasks: steps.map((step) => stateForStep(step, snapshot)),
        replans: snapshot.planRevision,
        retired: retiredEntries(snapshot),
      },
      { ...this.options, preserveRunning: true },
    );
    this.controller = restored.ok ? restored.controller : null;
    return this.controller;
  }

  /** The task the engine would start next, with the reason it is next. */
  next(): NextTask {
    const controller = this.sync();
    if (!controller) return { id: null, reason: 'The run has no planned tasks.', decision: null };
    const snapshot = this.runtime.snapshot;
    const stages = new Map(
      snapshot.steps
        .filter((step) => step.origin !== 'runtime')
        .map((step) => [step.id, mapStepStage(step)] as const),
    );
    const decision = schedule({
      plan: controller.tasks,
      stages,
      concurrency: this.options.concurrency ?? 1,
    });
    if (!decision.next) {
      return { id: null, reason: 'No task may start right now.', decision };
    }
    return {
      id: decision.next,
      reason: decision.reasons[decision.next] ?? 'All dependencies are satisfied.',
      decision,
    };
  }

  /** The objective-level gate over the runtime's recorded state. */
  verify(finalAnswer: string): VerificationReport {
    const controller = this.sync();
    if (!controller) {
      return {
        passed: true,
        issues: [],
        warnings: [],
        unfinished: [],
        checkedAt: Date.now(),
      };
    }
    return controller.verify(finalAnswer);
  }

  /** Dependency rows for the panel and diagnostics, in plan order. */
  dependencyReport(): Array<{
    id: string;
    title: string;
    status: TaskStage;
    dependsOn: Array<{ id: string; title: string; status: TaskStage }>;
  }> {
    const snapshot = this.runtime.snapshot;
    const byId = new Map(snapshot.steps.map((step) => [step.id, step]));
    return snapshot.steps.map((step) => ({
      id: step.id,
      title: step.title,
      status: mapStepStage(step),
      dependsOn: (step.dependsOn ?? [])
        .map((id) => byId.get(id))
        .filter((dependency): dependency is AgentTaskStep => Boolean(dependency))
        .map((dependency) => ({
          id: dependency.id,
          title: dependency.title,
          status: mapStepStage(dependency),
        })),
    }));
  }
}
