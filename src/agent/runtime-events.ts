/**
 * Typed runtime events.
 *
 * A single event shape flows through the inbox, the journal and the
 * observability bus. Every event carries a stable id, a run/session/agent/task
 * context, a monotonic sequence, a timestamp, a typed payload, and correlation
 * data so out-of-order tool results can be paired.
 */

export type RuntimeEventKind =
  | "run.started"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "model.requested"
  | "model.streamed"
  | "model.completed"
  | "tool.requested"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "tool.backgrounded"
  | "tool.woken"
  | "steering.received"
  | "compaction.started"
  | "compaction.completed"
  | "child.spawned"
  | "child.messaged"
  | "budget.updated"
  | "wake.scheduled";

export interface RuntimeEventContext {
  runId: string;
  sessionId: string;
  agentId: string;
  taskId?: string;
  parentRunId?: string;
}

export interface RuntimeEvent<TPayload = unknown> {
  readonly id: string;
  readonly kind: RuntimeEventKind;
  readonly context: RuntimeEventContext;
  readonly seq: number;
  readonly timestamp: string;
  readonly payload: TPayload;
  readonly source: string;
  readonly correlationId?: string;
  readonly causationId?: string;
}

export interface RuntimeEventInput<TPayload = unknown> {
  kind: RuntimeEventKind;
  context: RuntimeEventContext;
  payload?: TPayload;
  source?: string;
  correlationId?: string;
  causationId?: string;
  id?: string;
  seq?: number;
  timestamp?: string;
}

let counter = 0;

export function mintRuntimeEventId(): string {
  counter += 1;
  return `evt_${Date.now().toString(36)}_${counter.toString(36)}`;
}

export function createRuntimeEvent<TPayload = unknown>(
  input: RuntimeEventInput<TPayload>,
  seq: number,
): RuntimeEvent<TPayload> {
  return {
    id: input.id ?? mintRuntimeEventId(),
    kind: input.kind,
    context: input.context,
    seq: input.seq ?? seq,
    timestamp: input.timestamp ?? new Date().toISOString(),
    payload: (input.payload ?? null) as TPayload,
    source: input.source ?? "runtime",
    correlationId: input.correlationId,
    causationId: input.causationId,
  };
}

export class RuntimeEventLog {
  private events: RuntimeEvent[] = [];
  private seq = 0;

  append<TPayload = unknown>(input: RuntimeEventInput<TPayload>): RuntimeEvent<TPayload> {
    this.seq += 1;
    const event = createRuntimeEvent(input, this.seq);
    this.events.push(event as RuntimeEvent);
    return event;
  }

  list(): readonly RuntimeEvent[] {
    return this.events;
  }

  byCorrelation(correlationId: string): readonly RuntimeEvent[] {
    return this.events.filter((e) => e.correlationId === correlationId);
  }

  clear(): void {
    this.events = [];
    this.seq = 0;
  }
}