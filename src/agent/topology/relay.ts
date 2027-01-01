/**
 * Tier 1 relay seam.
 *
 * The browser cannot open sockets, spawn POSIX processes or compile Node/Rust/
 * Go. When a request needs that, it is routed here rather than being executed
 * by the local worker and failing with a misleading error. A host that has a
 * microVM relay registers it; this repository ships no vendor implementation,
 * so an unconfigured host reports the requirement instead of pretending.
 */

import { explainMissingRelay, planExecution } from './tiers';
import type {
  ExecutionIntent,
  ExecutionPlan,
  RemoteExecutionRelay,
  RemoteExecutionResult,
} from './types';

let relay: RemoteExecutionRelay | null = null;

export function setRemoteSandboxRelay(next: RemoteExecutionRelay | null): void {
  relay = next;
}

export function getRemoteSandboxRelay(): RemoteExecutionRelay | null {
  return relay;
}

/** Remove the relay (host shutdown, or test isolation). */
export function clearRemoteSandboxRelay(): void {
  relay = null;
}

export type TieredExecution =
  | { plan: ExecutionPlan; local: true }
  | { plan: ExecutionPlan; local: false; refusal: string }
  | { plan: ExecutionPlan; local: false; remote: RemoteExecutionResult };

/**
 * Plan and, when Tier 1 is both required and configured, execute remotely.
 *
 * A local plan is handed back untouched — the caller keeps its existing
 * Pyodide/Worker path. There is no silent downgrade: a remote-only request
 * without a relay returns a refusal the model can reason about.
 */
export async function routeExecution(
  intent: ExecutionIntent,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TieredExecution> {
  const plan = planExecution(intent, { remoteAvailable: relay !== null });
  if (plan.tier === 'local') return { plan, local: true };
  if (!relay) return { plan, local: false, refusal: explainMissingRelay(intent, plan) };

  let remote: RemoteExecutionResult;
  try {
    remote = await relay.execute(intent, {
      timeoutMs: options.timeoutMs ?? 120_000,
      signal: options.signal,
    });
  } catch (error) {
    // A relay/network failure is an observation the model can react to, not a
    // crash in the tool loop. User cancellation still reports as an error.
    const message = error instanceof Error ? error.message : String(error);
    remote = {
      status: 'error',
      stdout: '',
      stderr: '',
      exitCode: -1,
      changedFiles: [],
      durationMs: 0,
      files: [],
      error: `Tier 1 relay failed: ${message}`,
    };
  }
  return { plan, local: false, remote };
}
