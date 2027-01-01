/**
 * Guardian process orchestration.
 *
 * The guardian drives the maintenance ledger through verification, activation,
 * health checks and rollback. It never accepts a free-form command: the only
 * verification steps are the fixed allowlist (`typecheck`, `lint`, `test:unit`,
 * `build`), each mapped to a fixed package script. Activation and health
 * checking require injected backends; when no activation backend exists the
 * runner reports the capability as unavailable instead of simulating a deploy.
 * Interrupted activations left by a crashed guardian are reconciled from the
 * ledger rather than assumed healthy.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  VERIFICATION_CHECKS,
  type VerificationCheck,
  type VerificationResult,
} from '../../infrastructure/maintenance';
import type { MaintenanceLedger, MaintenanceOperationRecord } from './maintenance-ledger';

export interface GuardianCapabilities {
  readonly verification: boolean;
  readonly activation: boolean;
  readonly healthCheck: boolean;
  readonly workerDrain: boolean;
}

export interface GuardianActivationPort {
  activate(input: {
    tenantId: string;
    operationId: string;
    candidateRevision: string;
    baseRevision: string;
  }): Promise<{ ok: boolean; detail?: string }>;
  rollback(input: {
    tenantId: string;
    operationId: string;
    restoredRevision: string;
    reason: string;
  }): Promise<{ ok: boolean; detail?: string }>;
}

export interface GuardianRunnerDeps {
  readonly maintenance: MaintenanceLedger;
  readonly verifyCheck?: (check: VerificationCheck, context: { tenantId: string; operationId: string }) => Promise<Omit<VerificationResult, 'check' | 'finishedAt'>>;
  readonly health?: (context: { tenantId: string; operationId: string; candidateRevision: string }) => Promise<{ healthy: boolean; detail: string }>;
  readonly drainWorkers?: (context: { tenantId: string; operationId: string }) => Promise<{ drained: boolean; activeWorkers: number }>;
  readonly activation?: GuardianActivationPort | null;
  readonly now?: () => number;
  readonly projectRoot?: string;
}

export class GuardianError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden' | 'capability_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'GuardianError';
  }
}

const CHECK_TIMEOUT_MS = 5 * 60_000;
const MAX_CAPTURE_BYTES = 16 * 1024;

/** Fixed mapping from allowlisted check to package script; no caller input reaches argv. */
const CHECK_SCRIPTS: Readonly<Record<VerificationCheck, readonly string[]>> = {
  typecheck: ['run', 'typecheck'],
  lint: ['run', 'lint'],
  'test:unit': ['run', 'test'],
  build: ['run', 'build'],
};

export function createAllowlistedVerificationRunner(projectRoot: string): NonNullable<GuardianRunnerDeps['verifyCheck']> {
  return async (check) => {
    const args = CHECK_SCRIPTS[check];
    if (!args) return { passed: false, exitCode: null, detail: 'Check is not in the allowlist.' };
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
      const scriptName = args[1] ?? '';
      if (!pkg.scripts || typeof pkg.scripts[scriptName] !== 'string') {
        return { passed: false, exitCode: null, detail: `Package script "${scriptName}" is not defined.` };
      }
    } catch {
      return { passed: false, exitCode: null, detail: 'Could not read package.json for the verification check.' };
    }
    return new Promise((resolve) => {
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const child = spawn(npm, args, {
        cwd: projectRoot,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      let output = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }, CHECK_TIMEOUT_MS);
      const append = (chunk: Buffer): void => {
        if (output.length >= MAX_CAPTURE_BYTES) return;
        output += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - output.length);
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      child.on('error', () => {
        clearTimeout(timer);
        resolve({ passed: false, exitCode: null, detail: 'Verification command could not start.' });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const passed = !timedOut && code === 0;
        const detail = timedOut
          ? `Check timed out after ${CHECK_TIMEOUT_MS} ms.`
          : passed
            ? 'Check passed.'
            : `Check failed (${signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`}).`;
        resolve({ passed, exitCode: code, detail });
      });
    });
  };
}

export class GuardianRunner {
  private readonly maintenance: MaintenanceLedger;
  private readonly verifyCheck: NonNullable<GuardianRunnerDeps['verifyCheck']>;
  private readonly health?: GuardianRunnerDeps['health'];
  private readonly drainWorkers?: GuardianRunnerDeps['drainWorkers'];
  private readonly activation: GuardianActivationPort | null;
  private readonly now: () => number;

  constructor(deps: GuardianRunnerDeps) {
    this.maintenance = deps.maintenance;
    this.verifyCheck = deps.verifyCheck ?? createAllowlistedVerificationRunner(deps.projectRoot ?? process.cwd());
    this.health = deps.health;
    this.drainWorkers = deps.drainWorkers;
    this.activation = deps.activation ?? null;
    this.now = deps.now ?? (() => Date.now());
  }

  capabilities(): GuardianCapabilities {
    return {
      verification: true,
      activation: this.activation !== null,
      healthCheck: this.health !== undefined,
      workerDrain: this.drainWorkers !== undefined,
    };
  }

  /** Run the operation's allowlisted checks and record the results. */
  async verify(tenantId: string, operationId: string): Promise<MaintenanceOperationRecord> {
    let operation = this.maintenance.getOperation(tenantId, operationId);
    if (!operation) throw new GuardianError('not_found', 'Maintenance operation not found.');
    if (operation.status === 'queued') {
      operation = this.maintenance.beginVerification(tenantId, operationId);
    }
    if (operation.status !== 'verifying') {
      throw new GuardianError('conflict', `Operation is ${operation.status}; verification requires queued or verifying.`);
    }
    const checks = operation.checks.length > 0 ? operation.checks : [...VERIFICATION_CHECKS];
    const results: VerificationResult[] = [];
    for (const check of checks) {
      if (!VERIFICATION_CHECKS.includes(check)) {
        throw new GuardianError('invalid', `Check "${String(check)}" is not allowlisted.`);
      }
      let outcome: Omit<VerificationResult, 'check' | 'finishedAt'>;
      try {
        outcome = await this.verifyCheck(check, { tenantId, operationId });
      } catch {
        outcome = { passed: false, exitCode: null, detail: 'Verification runner failed.' };
      }
      results.push({
        check,
        passed: outcome.passed === true,
        exitCode: typeof outcome.exitCode === 'number' ? outcome.exitCode : null,
        detail: typeof outcome.detail === 'string' ? outcome.detail.slice(0, 2_000) : '',
        finishedAt: this.now(),
      });
    }
    return this.maintenance.recordVerification(tenantId, operationId, results);
  }

  /**
   * Activate an approved operation. Fails closed when no activation backend is
   * configured, drains workers when a drain port exists, verifies health and
   * rolls back through the backend when health fails.
   */
  async activate(tenantId: string, operationId: string, actor: string): Promise<MaintenanceOperationRecord> {
    const operation = this.maintenance.getOperation(tenantId, operationId);
    if (!operation) throw new GuardianError('not_found', 'Maintenance operation not found.');
    if (operation.status === 'activating') return this.reconcileActivation(tenantId, operationId, actor);
    if (!this.activation) {
      throw new GuardianError(
        'capability_unavailable',
        'No activation backend is configured; deployment is unavailable and the operation was not activated.',
      );
    }
    const activating = this.maintenance.beginActivation(tenantId, operationId);
    if (this.drainWorkers) {
      let drained: { drained: boolean; activeWorkers: number };
      try {
        drained = await this.drainWorkers({ tenantId, operationId });
      } catch {
        drained = { drained: false, activeWorkers: -1 };
      }
      if (!drained.drained) {
        return this.maintenance.markFailed(tenantId, operationId, 'Active workers did not drain before activation.');
      }
    }
    let activated: { ok: boolean; detail?: string };
    try {
      activated = await this.activation.activate({
        tenantId,
        operationId,
        candidateRevision: activating.candidateRevision,
        baseRevision: activating.baseRevision,
      });
    } catch {
      activated = { ok: false, detail: 'Activation backend threw an error.' };
    }
    if (!activated.ok) {
      let rolledBack = false;
      try {
        const result = await this.activation.rollback({
          tenantId,
          operationId,
          restoredRevision: activating.baseRevision,
          reason: 'activation_failed',
        });
        rolledBack = result.ok;
      } catch {
        rolledBack = false;
      }
      if (rolledBack) {
        return this.maintenance.rollback(tenantId, operationId, {
          restoredRevision: activating.baseRevision,
          reason: 'activation failed; previous revision restored',
          actor,
        });
      }
      return this.maintenance.markFailed(tenantId, operationId, 'Activation failed and rollback did not succeed.');
    }
    if (!this.health) {
      // Without a health backend the new build cannot be declared healthy.
      return this.rollbackUnhealthy(tenantId, operationId, activating, actor, 'No health check backend is configured.');
    }
    let health: { healthy: boolean; detail: string };
    try {
      health = await this.health({ tenantId, operationId, candidateRevision: activating.candidateRevision });
    } catch {
      health = { healthy: false, detail: 'Health check threw an error.' };
    }
    this.maintenance.recordHealth(tenantId, operationId, {
      healthy: health.healthy,
      detail: typeof health.detail === 'string' ? health.detail : '',
    });
    if (!health.healthy) {
      return this.rollbackUnhealthy(tenantId, operationId, activating, actor, health.detail || 'Health check failed.');
    }
    return this.maintenance.markActive(tenantId, operationId);
  }

  private async rollbackUnhealthy(
    tenantId: string,
    operationId: string,
    operation: MaintenanceOperationRecord,
    actor: string,
    reason: string,
  ): Promise<MaintenanceOperationRecord> {
    if (!this.activation) {
      return this.maintenance.markFailed(tenantId, operationId, `Unhealthy activation and no rollback backend: ${reason}`);
    }
    let restored = false;
    try {
      const result = await this.activation.rollback({
        tenantId,
        operationId,
        restoredRevision: operation.baseRevision,
        reason: 'health_check_failed',
      });
      restored = result.ok;
    } catch {
      restored = false;
    }
    if (!restored) {
      return this.maintenance.markFailed(tenantId, operationId, `Health check failed and rollback did not succeed: ${reason}`);
    }
    return this.maintenance.rollback(tenantId, operationId, {
      restoredRevision: operation.baseRevision,
      reason: `health check failed: ${reason}`,
      actor,
    });
  }

  /** Verify, then activate when policy already approved the operation. */
  async process(tenantId: string, operationId: string, actor: string): Promise<MaintenanceOperationRecord> {
    const current = this.maintenance.getOperation(tenantId, operationId);
    if (!current) throw new GuardianError('not_found', 'Maintenance operation not found.');
    if (current.status === 'queued' || current.status === 'verifying') {
      const verified = await this.verify(tenantId, operationId);
      if (verified.status !== 'approved') return verified;
    }
    const afterVerify = this.maintenance.getOperation(tenantId, operationId)!;
    if (afterVerify.status === 'approved') {
      return this.activate(tenantId, operationId, actor);
    }
    return afterVerify;
  }

  /** Reconcile activations interrupted by a crashed guardian. */
  async recoverInterrupted(tenantId: string, staleBefore: number, actor = 'guardian'): Promise<MaintenanceOperationRecord[]> {
    const stale = this.maintenance.listInterruptedActivations(tenantId, staleBefore);
    const results: MaintenanceOperationRecord[] = [];
    for (const operation of stale) {
      results.push(await this.reconcileActivation(tenantId, operation.id, actor));
    }
    return results;
  }

  private async reconcileActivation(tenantId: string, operationId: string, actor: string): Promise<MaintenanceOperationRecord> {
    const operation = this.maintenance.getOperation(tenantId, operationId);
    if (!operation) throw new GuardianError('not_found', 'Maintenance operation not found.');
    if (operation.status !== 'activating') return operation;
    if (!this.health) {
      return this.rollbackUnhealthy(tenantId, operationId, operation, actor, 'No health check backend is configured for recovery.');
    }
    let health: { healthy: boolean; detail: string };
    try {
      health = await this.health({ tenantId, operationId, candidateRevision: operation.candidateRevision });
    } catch {
      health = { healthy: false, detail: 'Recovery health check threw an error.' };
    }
    this.maintenance.recordHealth(tenantId, operationId, {
      healthy: health.healthy,
      detail: health.detail.slice(0, 2_000),
    });
    if (health.healthy) {
      return this.maintenance.markActive(tenantId, operationId);
    }
    return this.rollbackUnhealthy(tenantId, operationId, operation, actor, health.detail || 'Health check failed during recovery.');
  }
}
