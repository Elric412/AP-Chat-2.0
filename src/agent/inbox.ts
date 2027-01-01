/**
 * A gated inbox: an async queue whose drain can wait for a kind of item.
 *
 * Port of the reference runtime's `GatedDeque`/`Await`. One owner drains it;
 * gates hold the drain until a new item of the gate's types arrives (or a
 * session quit), so stale items already queued do not release the gate.
 */

export type AwaitKind = "user" | "failure" | "recovery";

export type RuntimeEventTypeName =
  | "user_message"
  | "agent_message"
  | "system_message"
  | "session_quit"
  | "model_halt"
  | "tool_halt"
  | "session_clear"
  | "session_compact"
  | "session_compact_completed"
  | "model_retry";

export class Await {
  readonly types: readonly RuntimeEventTypeName[];
  readonly passes: readonly RuntimeEventTypeName[];

  constructor(
    types: readonly RuntimeEventTypeName[],
    passes: readonly RuntimeEventTypeName[] = [],
  ) {
    this.types = [...types];
    this.passes = [...passes];
  }

  static user(): Await {
    const types: RuntimeEventTypeName[] = [
      "user_message",
      "agent_message",
      "system_message",
      "session_quit",
    ];
    const passes: RuntimeEventTypeName[] = [
      "model_halt",
      "tool_halt",
      "session_clear",
      "session_compact",
      "session_compact_completed",
    ];
    return new Await(types, passes);
  }

  static failure(): Await {
    const user = Await.user();
    return new Await([...user.types, "model_retry"], user.passes);
  }

  static recovery(): Await {
    const user = Await.user();
    return new Await(
      [
        ...user.types,
        "session_clear",
        "session_compact",
        "model_halt",
        "tool_halt",
      ],
      [],
    );
  }

  matchesType(name: string): boolean {
    return (this.types as readonly string[]).includes(name);
  }

  passesType(name: string): boolean {
    return (this.passes as readonly string[]).includes(name);
  }
}

export interface GatedDequeOptions {
  // optional type-name extractor for gate matching
  typeName?: (item: unknown) => string | undefined;
}

export class GatedDeque<T> {
  private queue: T[] = [];
  private waiters: Array<(value: T) => void> = [];
  awaiting: Await | null = null;
  gateBaseline = 0;
  private typeName: (item: unknown) => string | undefined;

  constructor(options: GatedDequeOptions = {}) {
    this.typeName = options.typeName ?? defaultTypeName;
  }

  get gate_armed(): boolean {
    return this.awaiting !== null;
  }

  get gateArmed(): boolean {
    return this.awaiting !== null;
  }

  empty(): boolean {
    return this.queue.length === 0 && this.waiters.length === 0;
  }

  size(): number {
    return this.queue.length;
  }

  get length(): number {
    return this.queue.length;
  }

  push_back(item: T): void {
    this.pushBack(item);
  }

  pushBack(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.queue.push(item);
  }

  push_front(...args: unknown[]): void {
    this.pushFront(...args);
  }

  pushFront(...args: unknown[]): void {
    const items: T[] = [];
    let gate: Await | null = null;
    for (const a of args) {
      if (a instanceof Await) gate = a;
      else if (Array.isArray(a)) items.push(...(a as T[]));
      else items.push(a as T);
    }
    const old = this.drain_nowait();
    if (gate !== null) {
      this.awaiting = gate;
      this.gateBaseline = old.filter((i) => {
        const n = this.typeName(i);
        return n !== undefined && gate!.types.includes(n as RuntimeEventTypeName) && n !== "session_quit";
      }).length;
    }
    for (const item of [...items, ...old]) this.queue.push(item);
    // reorder: items then old already pushed; but queue currently has old? we drained, so fine
  }

  drain_nowait(): T[] {
    return this.drainNowait();
  }

  drainNowait(): T[] {
    const out = [...this.queue];
    this.queue = [];
    return out;
  }

  async get(): Promise<T> {
    if (this.queue.length > 0) {
      return this.queue.shift() as T;
    }
    return new Promise<T>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  async drain(): Promise<T[]> {
    const first = await this.get();
    let items: T[] = [first, ...this.drainNowait()];
    if (this.awaiting === null) return items;
    const gate = this.awaiting;
    const passes = gate.passes;
    const baseline = this.gateBaseline;
    while (!gateSatisfied(items, gate.types, baseline, this.typeName)) {
      const passing = items.filter((i) => {
        const n = this.typeName(i);
        return n !== undefined && passes.includes(n as RuntimeEventTypeName);
      });
      if (passing.length > 0) {
        for (const item of items) {
          const n = this.typeName(item);
          if (!(n !== undefined && passes.includes(n as RuntimeEventTypeName))) {
            this.queue.push(item);
          }
        }
        return passing;
      }
      const next = await this.get();
      items = [...items, next, ...this.drainNowait()];
    }
    this.awaiting = null;
    return items;
  }

  // aliases
  async drainAsync(): Promise<T[]> {
    return this.drain();
  }
}

function defaultTypeName(item: unknown): string | undefined {
  if (item === null || item === undefined) return undefined;
  if (typeof item === "object") {
    const o = item as Record<string, unknown>;
    if (typeof o.type === "string") return o.type;
    if (typeof o.kind === "string") return o.kind;
    if (typeof o.event === "string") return o.event;
  }
  return undefined;
}

function gateSatisfied(
  items: unknown[],
  types: readonly RuntimeEventTypeName[],
  baseline: number,
  typeName: (item: unknown) => string | undefined,
): boolean {
  if (items.some((i) => typeName(i) === "session_quit")) return true;
  const count = items.filter((i) => {
    const n = typeName(i);
    return n !== undefined && types.includes(n as RuntimeEventTypeName) && n !== "session_quit";
  }).length;
  return count > baseline;
}