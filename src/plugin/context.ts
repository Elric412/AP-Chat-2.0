/**
 * Plugin kernel — the slice of Cordis this app needs.
 *
 * The contract stays small:
 *
 *  1. A context owns services. `provide()` publishes under a stable name and a
 *     child inherits from its parent. A duplicate name throws: a silent shadow
 *     would make "which registry am I talking to?" unanswerable.
 *  2. Registrations are effects. `effect()` runs now and returns a disposer, so
 *     unmounting a plugin withdraws exactly what it added, in reverse order.
 *  3. Hooks, not callbacks. `waterfall` threads a value through listeners that
 *     must explicitly continue; `bail` takes the first answer; `serial` and
 *     `parallel` run every listener.
 *
 * A context also reports service changes up its own chain, which is what lets
 * the host park a plugin until its declared services exist.
 */

export type Disposer = () => void;
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type PluginContextErrorCode =
  | 'context-disposed'
  | 'service-exists'
  | 'service-missing';

/** Typed failure from a plugin context operation. */
export class PluginContextError extends Error {
  constructor(
    readonly code: PluginContextErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PluginContextError';
  }
}

type AnyListener = (...args: unknown[]) => unknown;

export interface ListenerOptions {
  /** Run before ordinary registrations. Use when a listener must own a decision. */
  prepend?: boolean;
}

let nextContextId = 1;

export class PluginContext {
  readonly id: number;
  private disposers: Disposer[] = [];
  private services = new Map<string, unknown>();
  private listeners = new Map<string, AnyListener[]>();
  private disposed = false;

  constructor(
    private readonly parent?: PluginContext,
    private readonly onServiceChange?: (name: string) => void,
  ) {
    this.id = nextContextId++;
  }

  /** A child context inherits services, listeners and the service-change channel. */
  createChild(): PluginContext {
    if (this.disposed) throw new PluginContextError('context-disposed', 'Plugin context is already disposed');
    return new PluginContext(this, this.onServiceChange);
  }

  /**
   * Register a disposable side effect. Cleanup runs when the returned disposer
   * is called or when the owning plugin is disposed, whichever comes first,
   * and only once.
   */
  effect(run: () => Disposer | void): Disposer {
    if (this.disposed) throw new PluginContextError('context-disposed', 'Plugin context is already disposed');
    const cleanup = run();
    const dispose = typeof cleanup === 'function' ? cleanup : () => {};
    let released = false;
    const disposer: Disposer = () => {
      if (released) return;
      released = true;
      const index = this.disposers.indexOf(disposer);
      if (index >= 0) this.disposers.splice(index, 1);
      dispose();
    };
    this.disposers.push(disposer);
    return disposer;
  }

  /**
   * Publish a service. Throws rather than shadowing another registration.
   *
   * The registration lands on the root context, not just this one: a service
   * offered by a plugin has to be resolvable by its siblings, which is what
   * makes `inject` a load-order contract rather than a private one.
   */
  provide<T>(name: string, value: T): void {
    if (this.disposed) throw new PluginContextError('context-disposed', 'Plugin context is already disposed');
    if (this.has(name)) throw new PluginContextError('service-exists', `Service "${name}" is already provided`);
    const owner = this.owner();
    owner.services.set(name, value);
    this.effect(() => () => {
      if (owner.services.get(name) !== value) return;
      owner.services.delete(name);
      owner.emit('internal/service', name, false);
      this.onServiceChange?.(name);
    });
    owner.emit('internal/service', name, true);
    this.onServiceChange?.(name);
  }

  /** Resolve a service, falling back to ancestors. Throws when truly absent. */
  get<T>(name: string): T {
    if (this.services.has(name)) return this.services.get(name) as T;
    if (this.parent) return this.parent.get<T>(name);
    throw new PluginContextError('service-missing', `Service "${name}" is not available`);
  }

  has(name: string): boolean {
    if (this.services.has(name)) return true;
    return this.parent?.has(name) ?? false;
  }

  /** Service names visible from here, nearest registration first. */
  serviceNames(): string[] {
    const names = new Set(this.services.keys());
    for (const name of this.parent?.serviceNames() ?? []) names.add(name);
    return [...names];
  }

  /** Subscribe to an event. Returns a disposer, and registers one for unmount. */
  on<P extends unknown[]>(
    event: string,
    listener: (...payload: P) => void,
    options: ListenerOptions = {},
  ): Disposer {
    if (this.disposed) throw new PluginContextError('context-disposed', 'Plugin context is already disposed');
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = [];
      this.listeners.set(event, bucket);
    }
    const entry = listener as unknown as AnyListener;
    if (options.prepend) bucket.unshift(entry);
    else bucket.push(entry);
    const off = () => {
      const current = this.listeners.get(event);
      if (!current) return;
      const index = current.indexOf(entry);
      if (index >= 0) current.splice(index, 1);
    };
    this.disposers.push(off);
    return off;
  }

  /** Fire an event to every listener, ancestors first. */
  emit<P extends unknown[]>(event: string, ...payload: P): void {
    for (const listener of this.listenersFor(event)) {
      listener(...(payload as unknown[]));
    }
  }

  /** Fan out to every listener and wait for all of them. */
  async parallel<P extends unknown[]>(event: string, ...payload: P): Promise<void> {
    await Promise.all(
      this.listenersFor(event).map((listener) => Promise.resolve().then(() => listener(...payload))),
    );
  }

  /**
   * Waterfall: each listener receives `(value, next)`. Calling `next(v)`
   * continues the chain with `v`; returning without calling it stops the
   * chain and that listener's return value becomes the result.
   *
   * Ancestors run first, then registration order, so each plugin refines what
   * the previous one produced rather than pre-empting it.
   */
  async waterfall<T>(event: string, value: T): Promise<T> {
    const chain = this.listenersFor(event) as Array<
      (current: T, next: (replacement?: T) => Promise<T>) => T | Promise<T>
    >;
    const run = async (index: number, current: T): Promise<T> => {
      if (index >= chain.length) return current;
      return chain[index](current, (replacement) =>
        run(index + 1, replacement === undefined ? current : replacement),
      );
    };
    return run(0, value);
  }

  /** Bail: the first listener that returns a defined value wins. */
  async bail<T>(event: string, ...args: unknown[]): Promise<T | undefined> {
    for (const listener of this.listenersFor(event)) {
      const result = await listener(...args);
      if (result !== undefined) return result as T;
    }
    return undefined;
  }

  /** Serial: run every listener in order, discarding return values. */
  async serial(event: string, ...args: unknown[]): Promise<void> {
    for (const listener of this.listenersFor(event)) {
      await listener(...args);
    }
  }

  listenerCount(event: string): number {
    return this.listenersFor(event).length;
  }

  get effectCount(): number {
    return this.disposers.length;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Diagnostics for a plugin's own logger; never routed through a service. */
  log(level: LogLevel, message: string, detail?: unknown): void {
    const sink = level === 'debug' ? console.debug : level === 'info' ? console.info : level === 'warn' ? console.warn : console.error;
    if (detail === undefined) sink(`[plugin:${this.id}] ${message}`);
    else sink(`[plugin:${this.id}] ${message}`, detail);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Detach the list first: a disposer is allowed to dispose itself, and
    // splicing during the reverse walk would skip or duplicate entries.
    const pending = this.disposers;
    this.disposers = [];
    for (let index = pending.length - 1; index >= 0; index--) {
      try {
        pending[index]();
      } catch (error) {
        // One failing disposer must not strand the rest of the teardown.
        console.error('[plugin] disposer threw', error);
      }
    }
    this.listeners.clear();
    this.services.clear();
  }

  private owner(): PluginContext {
    return this.parent ? this.parent.owner() : this;
  }

  private listenersFor(event: string): AnyListener[] {
    const own = this.listeners.get(event) ?? [];
    return this.parent ? [...this.parent.listenersFor(event), ...own] : [...own];
  }
}
