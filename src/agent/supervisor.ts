/**
 * Supervisor / watcher.
 *
 * Watches registered runs and decides whether to restart a failed or stalled
 * one. Pure decision logic; the actual restart is performed by the caller.
 */

export interface RunHealth {
  runId: string;
  alive: boolean;
  lastHeartbeatMs: number;
  failed: boolean;
}

export interface SupervisorPolicy {
  heartbeatTimeoutMs: number;
  maxRestarts: number;
}

export class Supervisor {
  private restarts = new Map<string, number>();

  constructor(private policy: SupervisorPolicy) {}

  shouldRestart(health: RunHealth, nowMs: number = Date.now()): boolean {
    if (health.alive && nowMs - health.lastHeartbeatMs <= this.policy.heartbeatTimeoutMs) {
      return false;
    }
    if (!health.failed && health.alive) return false;
    const count = this.restarts.get(health.runId) ?? 0;
    return count < this.policy.maxRestarts;
  }

  recordRestart(runId: string): void {
    this.restarts.set(runId, (this.restarts.get(runId) ?? 0) + 1);
  }

  restartCount(runId: string): number {
    return this.restarts.get(runId) ?? 0;
  }
}