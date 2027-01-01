/**
 * Controlled lifecycle hook dispatch.
 *
 * Hooks observe events; they cannot change a security decision or mutate the
 * caller's payload. Each hook runs with a timeout and an explicit failure
 * policy, in deterministic priority order. Native host handlers and
 * declarative plugin hooks use the same dispatcher.
 */

import { uuidv7 } from '../lib/uuid';
import type {
  PluginHookEvent,
  PluginHookFailurePolicy,
} from './types';

export interface PluginHookExecutionContext {
  executeTool?: (
    pluginId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

export interface PluginHookRegistration {
  id: string;
  pluginId: string;
  event: PluginHookEvent;
  priority: number;
  timeoutMs: number;
  failurePolicy: PluginHookFailurePolicy;
  handler: (
    payload: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    context: PluginHookExecutionContext,
  ) => void | Promise<void>;
}

export type PluginHookFailureKind = 'error' | 'timeout';

export interface PluginHookFailure {
  hookId: string;
  pluginId: string;
  event: PluginHookEvent;
  policy: PluginHookFailurePolicy;
  /** Whether the handler threw/rejected or exceeded its deadline. */
  kind: PluginHookFailureKind;
  error: string;
}

export interface HookDispatchReport {
  event: PluginHookEvent;
  /** Freezes the dispatch id for correlated diagnostics. */
  dispatchId: string;
  executed: Array<{ hookId: string; pluginId: string; ok: boolean; durationMs: number }>;
  failures: PluginHookFailure[];
  skipped: Array<{ hookId: string; pluginId: string; reason: string }>;
}

export interface HookDispatchOptions {
  signal?: AbortSignal;
  /**
   * Failure observer. May be async: dispatch awaits it before continuing, so
   * policies such as disabling a plugin are committed before dispatch returns.
   */
  onFailure?: (failure: PluginHookFailure) => unknown;
  executeTool?: PluginHookExecutionContext['executeTool'];
}

function freezePayload(payload: Record<string, unknown>): Readonly<Record<string, unknown>> {
  return Object.freeze({ ...payload });
}

export class PluginHookRuntime {
  private readonly registrations = new Set<PluginHookRegistration>();

  register(registration: PluginHookRegistration): () => void {
    this.registrations.add(registration);
    return () => {
      this.registrations.delete(registration);
    };
  }

  removePlugin(pluginId: string): void {
    for (const registration of [...this.registrations]) {
      if (registration.pluginId === pluginId) this.registrations.delete(registration);
    }
  }

  registrationsFor(event: PluginHookEvent): PluginHookRegistration[] {
    return [...this.registrations]
      .filter((entry) => entry.event === event)
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          a.pluginId.localeCompare(b.pluginId) ||
          a.id.localeCompare(b.id),
      );
  }

  async dispatch(
    event: PluginHookEvent,
    payload: Record<string, unknown>,
    options: HookDispatchOptions = {},
  ): Promise<HookDispatchReport> {
    const dispatchId = `hookdispatch_${uuidv7()}`;
    const frozen = freezePayload(payload);
    const report: HookDispatchReport = {
      event,
      dispatchId,
      executed: [],
      failures: [],
      skipped: [],
    };

    for (const registration of this.registrationsFor(event)) {
      if (options.signal?.aborted) {
        report.skipped.push({
          hookId: registration.id,
          pluginId: registration.pluginId,
          reason: 'dispatch aborted',
        });
        continue;
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const startedAt = Date.now();
      try {
        await Promise.race([
          Promise.resolve().then(() =>
            registration.handler(frozen, controller.signal, { executeTool: options.executeTool }),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              controller.abort();
              reject(new Error(`hook timed out after ${registration.timeoutMs}ms`));
            }, Math.max(1, registration.timeoutMs));
          }),
        ]);
        report.executed.push({
          hookId: registration.id,
          pluginId: registration.pluginId,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        const failure: PluginHookFailure = {
          hookId: registration.id,
          pluginId: registration.pluginId,
          event,
          policy: registration.failurePolicy,
          kind: timedOut ? 'timeout' : 'error',
          error: error instanceof Error ? error.message : String(error),
        };
        report.failures.push(failure);
        report.executed.push({
          hookId: registration.id,
          pluginId: registration.pluginId,
          ok: false,
          durationMs: Date.now() - startedAt,
        });
        if (options.onFailure) {
          try {
            await options.onFailure(failure);
          } catch (observerError) {
            // A failing observer must never mask the original hook failure.
            console.error('[plugin] hook failure observer threw', observerError);
          }
        }
        if (registration.failurePolicy === 'fail') {
          throw new PluginHookError(failure);
        }
      } finally {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      }
    }

    return report;
  }

  clear(): void {
    this.registrations.clear();
  }
}

export class PluginHookError extends Error {
  constructor(readonly failure: PluginHookFailure) {
    super(`plugin hook "${failure.hookId}" failed: ${failure.error}`);
    this.name = 'PluginHookError';
  }
}

export const pluginHookRuntime = new PluginHookRuntime();
