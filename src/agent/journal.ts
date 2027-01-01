/**
 * Session journal.
 *
 * An append-only record of everything that happened in a run: model requests,
 * tool calls and their results (paired by stable id), steering, compactions,
 * child-agent events. Compaction and replay read from this instead of guessing
 * from the message list.
 */

export type JournalKind =
  | "run.started"
  | "run.completed"
  | "model.request"
  | "model.response"
  | "tool.call"
  | "tool.result"
  | "steering"
  | "compaction"
  | "child.spawned"
  | "child.message"
  | "budget";

export interface JournalRecord<TPayload = unknown> {
  readonly id: string;
  readonly runId: string;
  readonly kind: JournalKind;
  readonly seq: number;
  readonly timestamp: string;
  readonly payload: TPayload;
  readonly pairedWith?: string;
  readonly correlationId?: string;
}

export interface JournalInput<TPayload = unknown> {
  runId: string;
  kind: JournalKind;
  payload?: TPayload;
  pairedWith?: string;
  correlationId?: string;
  id?: string;
  timestamp?: string;
}

export class SessionJournal {
  private records: JournalRecord[] = [];
  private seq = 0;

  append<TPayload = unknown>(input: JournalInput<TPayload>): JournalRecord<TPayload> {
    this.seq += 1;
    const record: JournalRecord<TPayload> = {
      id: input.id ?? `jr_${this.seq}`,
      runId: input.runId,
      kind: input.kind,
      seq: this.seq,
      timestamp: input.timestamp ?? new Date().toISOString(),
      payload: (input.payload ?? null) as TPayload,
      pairedWith: input.pairedWith,
      correlationId: input.correlationId,
    };
    this.records.push(record as JournalRecord);
    return record;
  }

  list(): readonly JournalRecord[] {
    return this.records;
  }

  byKind(kind: JournalKind): readonly JournalRecord[] {
    return this.records.filter((r) => r.kind === kind);
  }

  paired(callId: string): { call?: JournalRecord; result?: JournalRecord } {
    const call = this.records.find((r) => r.kind === "tool.call" && r.id === callId);
    const result = this.records.find((r) => r.kind === "tool.result" && r.pairedWith === callId);
    return { call, result };
  }

  clear(): void {
    this.records = [];
    this.seq = 0;
  }

  size(): number {
    return this.records.length;
  }
}