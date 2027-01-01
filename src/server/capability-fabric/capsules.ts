/**
 * Environment capsule and workflow memory persistence.
 *
 * Storage is a local JSON file alongside other server data. Writes are atomic
 * (temp file + rename). A capsule is never promoted to prepared/verified by
 * self-report: callers must supply the verifier and evidence reference, and
 * the store keeps the previous verified capsule when a new run fails.
 *
 * Replay planning never executes anything. Non-idempotent side-effect steps
 * require fresh authorization at replay time.
 */

import fs from 'node:fs';
import path from 'node:path';

export const CAPSULE_STORE_VERSION = 'apchat.capsules/1' as const;

export type CapsuleReadiness = 'planned' | 'prepared' | 'verified' | 'failed';

export interface CapsuleLayerRecord {
  readonly name: string;
  readonly fingerprint: string;
  readonly cacheable: boolean;
  readonly mutable: boolean;
}

export interface CapsuleRecord {
  readonly capsuleId: string;
  readonly workspaceId: string;
  readonly skillId: string;
  readonly workflowId: string;
  readonly environmentFingerprint: string;
  readonly adapter: string;
  readonly adapters: readonly string[];
  readonly runtime: string;
  readonly layers: readonly CapsuleLayerRecord[];
  readonly grants: readonly string[];
  readonly mountedResources: readonly string[];
  readonly inputsFingerprint: string;
  readonly artifacts: readonly string[];
  readonly readiness: CapsuleReadiness;
  readonly evidence: readonly string[];
  readonly verifiedBy?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReplayStep {
  readonly id: string;
  readonly kind: 'command' | 'tool' | 'install' | 'verify' | 'artifact';
  readonly description: string;
  readonly command?: string;
  readonly sideEffect: boolean;
  readonly idempotent: boolean;
  readonly requiresAuthorization: boolean;
}

export interface ReplayPlan {
  readonly capsuleId: string;
  readonly workflowId: string;
  readonly canAutoReplay: boolean;
  readonly steps: readonly ReplayStep[];
  readonly blockers: readonly string[];
}

export interface WorkflowMemoryRecord {
  readonly workflowKey: string;
  readonly skillId: string;
  readonly workflowId: string;
  readonly taskClass: string;
  readonly environmentFingerprint: string;
  readonly capsuleId?: string;
  readonly successCount: number;
  readonly failureCount: number;
  readonly lastOutcome: 'success' | 'failure';
  readonly lastDurationMs?: number;
  readonly verification: readonly string[];
  readonly updatedAt: string;
}

interface StoreFile {
  readonly version: typeof CAPSULE_STORE_VERSION;
  readonly capsules: readonly CapsuleRecord[];
  readonly workflows: readonly WorkflowMemoryRecord[];
}

export interface RecordCapsuleInput {
  readonly capsuleId: string;
  readonly workspaceId: string;
  readonly skillId: string;
  readonly workflowId: string;
  readonly environmentFingerprint: string;
  readonly adapter: string;
  readonly adapters: readonly string[];
  readonly runtime: string;
  readonly layers?: readonly CapsuleLayerRecord[];
  readonly grants?: readonly string[];
  readonly mountedResources?: readonly string[];
  readonly inputsFingerprint?: string;
  readonly artifacts?: readonly string[];
  readonly readiness: CapsuleReadiness;
  readonly evidence?: readonly string[];
  readonly verifiedBy?: string;
}

const MAX_CAPSULES = 200;
const MAX_WORKFLOWS = 400;

function nowIso(): string {
  return new Date().toISOString();
}

function safeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 160);
}

export class CapsuleStore {
  constructor(private readonly filePath: string) {}

  private read(): StoreFile {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { version: CAPSULE_STORE_VERSION, capsules: [], workflows: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoreFile>;
      return {
        version: CAPSULE_STORE_VERSION,
        capsules: Array.isArray(parsed.capsules) ? parsed.capsules : [],
        workflows: Array.isArray(parsed.workflows) ? parsed.workflows : [],
      };
    } catch {
      return { version: CAPSULE_STORE_VERSION, capsules: [], workflows: [] };
    }
  }

  private write(data: StoreFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const bounded: StoreFile = {
      version: CAPSULE_STORE_VERSION,
      capsules: data.capsules.slice(-MAX_CAPSULES),
      workflows: data.workflows.slice(-MAX_WORKFLOWS),
    };
    fs.writeFileSync(temp, JSON.stringify(bounded, null, 2), 'utf8');
    fs.renameSync(temp, this.filePath);
  }

  listCapsules(filter: { workflowId?: string; skillId?: string; workspaceId?: string } = {}): CapsuleRecord[] {
    return this.read().capsules.filter((capsule) =>
      (!filter.workflowId || capsule.workflowId === filter.workflowId)
      && (!filter.skillId || capsule.skillId === filter.skillId)
      && (!filter.workspaceId || capsule.workspaceId === filter.workspaceId));
  }

  getCapsule(capsuleId: string): CapsuleRecord | undefined {
    return this.read().capsules.find((capsule) => capsule.capsuleId === capsuleId);
  }

  /**
   * Store capsule metadata. Prepared/verified records need an actual verifier
   * and at least one evidence entry; without them the capsule is downgraded to
   * planned and the caller receives that stored record.
   */
  recordCapsule(input: RecordCapsuleInput): CapsuleRecord {
    if (!input.capsuleId || !input.environmentFingerprint || !input.workflowId) {
      throw new Error('capsuleId, workflowId and environmentFingerprint are required');
    }
    const evidence = (input.evidence ?? []).map((entry) => entry.trim()).filter(Boolean);
    const verifiedBy = input.verifiedBy?.trim();
    let readiness: CapsuleReadiness = input.readiness;
    const evidenceOut = [...evidence];
    if ((readiness === 'prepared' || readiness === 'verified' || readiness === 'failed') && (!verifiedBy || evidence.length === 0)) {
      readiness = 'planned';
      evidenceOut.push('Downgraded to planned: missing verifier or observable evidence.');
    }
    if (readiness === 'planned' && evidenceOut.length === 0) {
      evidenceOut.push('Planned only: no environment has been built and no command has run.');
    }

    const data = this.read();
    const existing = data.capsules.find((capsule) => capsule.capsuleId === input.capsuleId);
    if (existing?.readiness === 'verified' && readiness !== 'verified') {
      throw new Error(`Capsule "${input.capsuleId}" is already verified; record a new capsule for a failed or planned run so the working version stays rollback-safe.`);
    }
    const now = nowIso();
    const record: CapsuleRecord = {
      capsuleId: safeId(input.capsuleId),
      workspaceId: input.workspaceId,
      skillId: input.skillId,
      workflowId: input.workflowId,
      environmentFingerprint: input.environmentFingerprint,
      adapter: input.adapter,
      adapters: input.adapters,
      runtime: input.runtime,
      layers: input.layers ?? [],
      grants: input.grants ?? [],
      mountedResources: input.mountedResources ?? [],
      inputsFingerprint: input.inputsFingerprint ?? input.environmentFingerprint,
      artifacts: input.artifacts ?? [],
      readiness,
      evidence: evidenceOut,
      ...(verifiedBy ? { verifiedBy } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const capsules = [...data.capsules.filter((capsule) => capsule.capsuleId !== record.capsuleId), record];
    this.write({ ...data, capsules });
    return record;
  }

  /**
   * A capsule is reusable only when the workflow/environment identity matches
   * and the resource/input fingerprint is unchanged. Any change returns a
   * non-reusable decision that requires revalidation.
   */
  findReusable(input: {
    skillId: string;
    workflowId: string;
    environmentFingerprint: string;
    inputsFingerprint: string;
  }): { reusable: boolean; capsule?: CapsuleRecord; reason: string } {
    const candidates = this.read().capsules.filter(
      (capsule) => capsule.skillId === input.skillId && capsule.workflowId === input.workflowId,
    );
    if (candidates.length === 0) return { reusable: false, reason: 'No capsule exists for this workflow.' };
    const verified = candidates.filter((capsule) => capsule.readiness === 'verified');
    if (verified.length === 0) {
      return { reusable: false, reason: 'A capsule exists but has not reached verified readiness.' };
    }
    const exact = verified.find(
      (capsule) =>
        capsule.environmentFingerprint === input.environmentFingerprint
        && capsule.inputsFingerprint === input.inputsFingerprint,
    );
    if (exact) return { reusable: true, capsule: exact, reason: 'Verified environment and input fingerprints match.' };
    const envMatches = verified.find((capsule) => capsule.environmentFingerprint === input.environmentFingerprint);
    if (envMatches) {
      return {
        reusable: false,
        reason: 'Environment fingerprint matches but inputs/models/resources changed; revalidate before reuse.',
      };
    }
    return { reusable: false, reason: 'Environment fingerprint changed; rebuild or revalidate compatibility.' };
  }

  recordWorkflowOutcome(input: {
    skillId: string;
    workflowId: string;
    taskClass: string;
    environmentFingerprint: string;
    capsuleId?: string;
    outcome: 'success' | 'failure';
    durationMs?: number;
    verification?: readonly string[];
  }): WorkflowMemoryRecord {
    const data = this.read();
    const workflowKey = `${input.skillId}:${input.workflowId}:${input.taskClass}`;
    const existing = data.workflows.find((entry) => entry.workflowKey === workflowKey);
    const record: WorkflowMemoryRecord = {
      workflowKey,
      skillId: input.skillId,
      workflowId: input.workflowId,
      taskClass: input.taskClass,
      environmentFingerprint: input.environmentFingerprint,
      ...(input.capsuleId ? { capsuleId: input.capsuleId } : {}),
      successCount: (existing?.successCount ?? 0) + (input.outcome === 'success' ? 1 : 0),
      failureCount: (existing?.failureCount ?? 0) + (input.outcome === 'failure' ? 1 : 0),
      lastOutcome: input.outcome,
      ...(input.durationMs !== undefined ? { lastDurationMs: input.durationMs } : {}),
      verification: [...new Set([...(existing?.verification ?? []), ...(input.verification ?? [])])].slice(-20),
      updatedAt: nowIso(),
    };
    const workflows = [...data.workflows.filter((entry) => entry.workflowKey !== workflowKey), record];
    this.write({ ...data, workflows });
    return record;
  }

  listWorkflowMemory(skillId?: string): WorkflowMemoryRecord[] {
    return this.read().workflows.filter((entry) => !skillId || entry.skillId === skillId);
  }
}

/**
 * Build a replay plan from recorded steps. Non-idempotent side-effect steps are
 * blocked unless the caller passes explicit fresh authorization. This function
 * never executes a step.
 */
export function buildReplayPlan(input: {
  capsuleId: string;
  workflowId: string;
  steps: readonly Omit<ReplayStep, 'requiresAuthorization'>[];
  freshAuthorization: boolean;
  checkpointStepId?: string;
}): ReplayPlan {
  const startIndex = input.checkpointStepId
    ? Math.max(0, input.steps.findIndex((step) => step.id === input.checkpointStepId))
    : 0;
  const selected = input.steps.slice(startIndex);
  const blockers: string[] = [];
  const steps: ReplayStep[] = selected.map((step) => {
    const needsAuthorization = step.sideEffect && !step.idempotent;
    if (needsAuthorization && !input.freshAuthorization) {
      blockers.push(`Step "${step.id}" has a non-idempotent external side effect and needs fresh authorization.`);
    }
    return { ...step, requiresAuthorization: needsAuthorization };
  });
  return {
    capsuleId: input.capsuleId,
    workflowId: input.workflowId,
    canAutoReplay: blockers.length === 0 && steps.every((step) => !step.requiresAuthorization || input.freshAuthorization),
    steps,
    blockers,
  };
}

export function createCapsuleStore(dataDir: string): CapsuleStore {
  return new CapsuleStore(path.join(dataDir, 'capability-capsules.json'));
}
