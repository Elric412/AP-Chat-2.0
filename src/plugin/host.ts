/**
 * Plugin host — owns the root context and the lifecycle of every mounted
 * plugin.
 *
 * A plugin is a named `apply(ctx, config)`. Whatever it registers is an effect,
 * so unmounting removes exactly what it added. A plugin that declares `inject`
 * stays parked until every named service exists, then activates on the
 * service-change channel; if one disappears it parks again rather than running
 * against a service that is no longer there.
 *
 * Activation is a small state machine:
 *
 *   pending -> activating -> active
 *                    \-> failed
 *   active  -> pending (a required service disappeared)
 *
 * Synchronous `apply` settles inline. Asynchronous `apply` keeps the plugin in
 * `activating` until its promise resolves, so callers never observe a plugin
 * as active (or `mounted`) before its registrations exist. Each activation
 * carries a token: a completion that arrives after unmount, service loss, or a
 * newer activation is disposed without touching live host state.
 */

import { PluginContext, type Disposer } from './context';

export type PluginHostErrorCode =
  | 'already-mounted'
  | 'not-mounted'
  | 'activation-failed';

/** Typed failure for host-level plugin operations. */
export class PluginHostError extends Error {
  constructor(
    readonly code: PluginHostErrorCode,
    message: string,
    readonly pluginName?: string,
  ) {
    super(message);
    this.name = 'PluginHostError';
  }
}

export interface PluginDefinition<TConfig = unknown> {
  /** Unique, stable name. Mounting the same name twice throws. */
  name: string;
  /** Services this plugin requires. It stays pending until all of them exist. */
  inject?: readonly string[];
  /** May return a disposer (sync or async), which the host registers as an effect. */
  apply(ctx: PluginContext, config?: TConfig): void | Disposer | Promise<void | Disposer>;
}

export type Plugin = PluginDefinition;

export type HostedPluginState = 'pending' | 'activating' | 'active' | 'failed';

/**
 * Plugin lifecycle: parked -> activating -> active / failed; an active plugin
 * parks again if a required service disappears. `failed` is not terminal at
 * the state-machine level, but a failed activation is removed from the host
 * and must be mounted again, which rebuilds its context and service waits.
 */
export const VALID_PLUGIN_STATE_TRANSITIONS: Record<
  HostedPluginState,
  readonly HostedPluginState[]
> = {
  pending: ['activating', 'active', 'failed'],
  activating: ['active', 'failed', 'pending'],
  active: ['pending', 'failed'],
  failed: ['pending'],
};

export function canTransitionPluginState(
  from: HostedPluginState,
  to: HostedPluginState,
): boolean {
  if (from === to) return true;
  const allowed = VALID_PLUGIN_STATE_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionPluginState(
  record: { state: HostedPluginState },
  to: HostedPluginState,
): boolean {
  if (!canTransitionPluginState(record.state, to)) return false;
  record.state = to;
  return true;
}

export interface PluginInspection {
  name: string;
  state: HostedPluginState;
  /** Services still missing while pending. */
  waitingFor: string[];
  error: string | null;
  effects: number;
  services: string[];
  activatedAt: number | null;
}

export interface PluginHostEvent {
  type: 'mounted' | 'pending' | 'activating' | 'failed' | 'unmounted';
  name: string;
  error?: string;
}

interface PluginRecord {
  definition: PluginDefinition<unknown>;
  config: unknown;
  context: PluginContext | null;
  state: HostedPluginState;
  waitingFor: string[];
  error: string | null;
  activatedAt: number | null;
  /** Incremented on every activation attempt and invalidation. */
  activationToken: number;
  /** Resolves when the current activation leaves `activating`. */
  settleWaiters: Array<(state: HostedPluginState | null) => void>;
}

function isThenable(value: unknown): value is Promise<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === 'function';
}

function safeDispose(disposer: unknown): void {
  if (typeof disposer !== 'function') return;
  try {
    (disposer as Disposer)();
  } catch (error) {
    console.error('[plugin] late disposer threw', error);
  }
}

export class PluginHost {
  readonly root: PluginContext;
  private readonly records = new Map<string, PluginRecord>();
  private readonly failures: Array<{ name: string; message: string; at: number }> = [];
  /** Records currently inside their synchronous `apply()` call. */
  private readonly applying = new Set<PluginRecord>();
  private rechecking = false;

  constructor() {
    this.root = new PluginContext(undefined, () => this.recheckPending());
  }

  mount<TConfig>(definition: PluginDefinition<TConfig>, config?: TConfig): void {
    if (this.records.has(definition.name)) {
      throw new PluginHostError(
        'already-mounted',
        `Plugin "${definition.name}" is already mounted`,
        definition.name,
      );
    }
    const record: PluginRecord = {
      definition: definition as PluginDefinition<unknown>,
      config,
      context: null,
      state: 'pending',
      waitingFor: [],
      error: null,
      activatedAt: null,
      activationToken: 0,
      settleWaiters: [],
    };
    this.records.set(definition.name, record);
    this.activate(record, true);
  }

  /**
   * Wait for an in-flight asynchronous activation to settle.
   *
   * Resolves with `active`, `failed`, or `pending` (service loss parked the
   * plugin), or `null` when the plugin is unmounted before settling. For a
   * plugin that is already settled this resolves immediately with its state
   * (`null` when unknown).
   */
  whenSettled(name: string): Promise<HostedPluginState | null> {
    const record = this.records.get(name);
    if (!record) return Promise.resolve(null);
    if (record.state !== 'activating') return Promise.resolve(record.state);
    return new Promise((resolve) => {
      record.settleWaiters.push(resolve);
    });
  }

  /** No-op for an unknown name: teardown should be idempotent. */
  unmount(name: string): void {
    const record = this.records.get(name);
    if (!record) return;
    this.records.delete(name);
    this.invalidateActivation(record);
    record.state = 'pending';
    record.context?.dispose();
    record.context = null;
    this.resolveWaiters(record, null);
    this.announce({ type: 'unmounted', name });
  }

  /** Unmount and mount again with the same config, as one observable step. */
  reload(name: string): void {
    const record = this.records.get(name);
    if (!record) {
      throw new PluginHostError('not-mounted', `Plugin "${name}" is not mounted`, name);
    }
    const { definition, config } = record;
    this.unmount(name);
    this.mount(definition, config);
  }

  isMounted(name: string): boolean {
    return this.records.has(name);
  }

  isActive(name: string): boolean {
    return this.records.get(name)?.state === 'active';
  }

  stateOf(name: string): HostedPluginState | null {
    return this.records.get(name)?.state ?? null;
  }

  mountedPlugins(): string[] {
    return [...this.records.keys()];
  }

  activePlugins(): string[] {
    return [...this.records.entries()]
      .filter(([, record]) => record.state === 'active')
      .map(([name]) => name);
  }

  inspect(): PluginInspection[] {
    return [...this.records.entries()].map(([name, record]) => ({
      name,
      state: record.state,
      waitingFor: [...record.waitingFor],
      error: record.error,
      effects: record.context?.effectCount ?? 0,
      services: record.context?.serviceNames() ?? [],
      activatedAt: record.activatedAt,
    }));
  }

  /** Failures are retained after rollback so the UI can explain what happened. */
  failureLog(): ReadonlyArray<{ name: string; message: string; at: number }> {
    return [...this.failures];
  }

  addDisposable(disposer: Disposer): Disposer {
    return this.root.effect(() => disposer);
  }

  /** Unmount everything, most recently mounted first. */
  dispose(): void {
    for (const name of [...this.records.keys()].reverse()) this.unmount(name);
    this.root.dispose();
  }

  private activate(record: PluginRecord, throwOnFailure: boolean): void {
    const missing = (record.definition.inject ?? []).filter((service) => !this.root.has(service));
    if (missing.length > 0) {
      transitionPluginState(record, 'pending');
      record.waitingFor = missing;
      this.announce({ type: 'pending', name: record.definition.name });
      return;
    }

    const token = ++record.activationToken;
    record.waitingFor = [];
    record.activatedAt = null;
    record.error = null;

    try {
      const context = this.root.createChild();
      record.context = context;
      // A plugin often provides a service during `apply()`. That emits a
      // service change re-entrantly, so the host must not mistake the record
      // that is still applying for a parked plugin and activate it again.
      this.applying.add(record);
      let outcome: void | Disposer | Promise<void | Disposer>;
      try {
        outcome = record.definition.apply(context, record.config);
      } finally {
        this.applying.delete(record);
      }
      if (isThenable(outcome)) {
        transitionPluginState(record, 'activating');
        this.announce({ type: 'activating', name: record.definition.name });
        void Promise.resolve(outcome).then(
          (disposer) => this.completeAsyncActivation(record, context, token, disposer),
          (error: unknown) => {
            if (!this.isCurrentActivation(record, token)) return;
            this.fail(record, error);
          },
        );
        return;
      }

      if (typeof outcome === 'function') {
        context.effect(() => outcome);
      }
      this.completeSyncActivation(record);
    } catch (error) {
      this.fail(record, error);
      if (throwOnFailure) throw error;
    }
  }

  private isCurrentActivation(record: PluginRecord, token: number): boolean {
    return (
      this.records.get(record.definition.name) === record &&
      record.activationToken === token &&
      record.context !== null &&
      !record.context.isDisposed
    );
  }

  private completeSyncActivation(record: PluginRecord): void {
    transitionPluginState(record, 'active');
    record.activatedAt = Date.now();
    record.error = null;
    this.resolveWaiters(record, 'active');
    this.announce({ type: 'mounted', name: record.definition.name });
  }

  private completeAsyncActivation(
    record: PluginRecord,
    context: PluginContext,
    token: number,
    disposer: unknown,
  ): void {
    if (!this.isCurrentActivation(record, token)) {
      safeDispose(disposer);
      return;
    }
    try {
      if (typeof disposer === 'function') {
        const cleanup = disposer as Disposer;
        context.effect(() => cleanup);
      }
      if (!this.isCurrentActivation(record, token)) {
        safeDispose(disposer);
        return;
      }
      this.completeSyncActivation(record);
    } catch (error) {
      this.fail(record, error);
    }
  }

  /** Invalidate an in-flight activation so its eventual completion is ignored. */
  private invalidateActivation(record: PluginRecord): void {
    record.activationToken += 1;
  }

  private resolveWaiters(record: PluginRecord, state: HostedPluginState | null): void {
    if (record.settleWaiters.length === 0) return;
    const waiters = record.settleWaiters;
    record.settleWaiters = [];
    for (const resolve of waiters) resolve(state);
  }

  private fail(record: PluginRecord, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const name = record.definition.name;
    this.invalidateActivation(record);
    this.records.delete(name);
    record.context?.dispose();
    record.context = null;
    record.error = message;
    transitionPluginState(record, 'failed');
    this.failures.push({ name, message, at: Date.now() });
    if (this.failures.length > 50) this.failures.shift();
    this.resolveWaiters(record, 'failed');
    this.announce({ type: 'failed', name, error: message });
  }

  private recheckPending(): void {
    if (this.rechecking) return;
    this.rechecking = true;
    try {
      let changed = true;
      while (changed) {
        changed = false;
        for (const record of [...this.records.values()]) {
          if (this.applying.has(record)) continue;
          if (record.state === 'pending' && record.waitingFor.every((service) => this.root.has(service))) {
            this.activate(record, false);
            changed = true;
          } else if (
            (record.state === 'active' || record.state === 'activating') &&
            (record.definition.inject ?? []).some((service) => !this.root.has(service))
          ) {
            this.invalidateActivation(record);
            record.context?.dispose();
            record.context = null;
            transitionPluginState(record, 'pending');
            record.waitingFor = (record.definition.inject ?? []).filter((service) => !this.root.has(service));
            this.resolveWaiters(record, 'pending');
            this.announce({ type: 'pending', name: record.definition.name });
            changed = true;
          }
        }
      }
    } finally {
      this.rechecking = false;
    }
  }

  private announce(event: PluginHostEvent): void {
    this.root.emit('internal/plugin', event);
  }
}
