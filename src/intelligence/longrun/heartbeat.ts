/**
 * Agent-owned heartbeats.
 *
 * A heartbeat is a recurring instruction for this agent, used to keep a long
 * task moving: check the build, poll the failing test, continue the migration.
 * It is not a user-facing scheduler, and it never runs on its own — the runtime
 * surfaces due heartbeats at the start of a turn, and the normal loop decides
 * what to do with them.
 */

import type { IntelligenceStore } from '../types';
import type { DeliveryMode } from '../orchestration/types';

export type HeartbeatStatus = 'active' | 'paused';

export interface Heartbeat {
  id: string;
  scope: string;
  label: string;
  instruction: string;
  intervalMs: number;
  deliveryMode: DeliveryMode;
  status: HeartbeatStatus;
  fires: number;
  nextAt: number;
  lastFiredAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const HEARTBEAT_LIMITS = {
  instruction: 600,
  minIntervalMs: 30_000,
  maxIntervalMs: 24 * 60 * 60 * 1_000,
  defaultIntervalMs: 5 * 60 * 1_000,
  perScope: 12,
} as const;

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 60 * 60 * 1_000,
  d: 24 * 60 * 60 * 1_000,
};

/** Parse `30s`, `5m`, `2h`, `1d`, or a raw millisecond count. */
export function parseInterval(value: string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return clampInterval(value);
  }
  if (!value) return HEARTBEAT_LIMITS.defaultIntervalMs;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/i.exec(String(value));
  if (!match) return HEARTBEAT_LIMITS.defaultIntervalMs;
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  return clampInterval(amount * (UNIT_MS[unit] ?? 1_000));
}

function clampInterval(value: number): number {
  if (!Number.isFinite(value)) return HEARTBEAT_LIMITS.defaultIntervalMs;
  return Math.min(HEARTBEAT_LIMITS.maxIntervalMs, Math.max(HEARTBEAT_LIMITS.minIntervalMs, Math.round(value)));
}

let sequence = 0;

export class HeartbeatStore {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async list(includePaused = true): Promise<Heartbeat[]> {
    const rows = await this.store.list<Heartbeat>('heartbeats');
    return rows
      .filter((beat) => beat.scope === this.scope && (includePaused || beat.status === 'active'))
      .sort((left, right) => left.nextAt - right.nextAt);
  }

  async create(input: {
    instruction: string;
    interval?: string | number;
    label?: string;
    deliveryMode?: DeliveryMode;
  }): Promise<{ heartbeat?: Heartbeat; error?: string }> {
    const instruction = input.instruction.trim();
    if (!instruction) return { error: 'heartbeat instruction cannot be empty' };
    const existing = await this.list();
    if (existing.length >= HEARTBEAT_LIMITS.perScope) {
      return { error: `this session already has ${HEARTBEAT_LIMITS.perScope} heartbeats` };
    }
    const now = this.now();
    const intervalMs = parseInterval(input.interval);
    const heartbeat: Heartbeat = {
      id: `heartbeat-${now.toString(36)}-${++sequence}`,
      scope: this.scope,
      label: (input.label?.trim() || instruction.slice(0, 40)).slice(0, 60),
      instruction: instruction.slice(0, HEARTBEAT_LIMITS.instruction),
      intervalMs,
      deliveryMode: input.deliveryMode === 'follow_up' ? 'follow_up' : 'steer',
      status: 'active',
      fires: 0,
      nextAt: now + intervalMs,
      lastFiredAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.upsert('heartbeats', heartbeat);
    return { heartbeat };
  }

  async update(
    id: string,
    patch: Partial<Pick<Heartbeat, 'instruction' | 'intervalMs' | 'label' | 'status' | 'deliveryMode'>>,
  ): Promise<{ heartbeat?: Heartbeat; error?: string }> {
    const existing = (await this.list()).find((beat) => beat.id === id);
    if (!existing) return { error: `no heartbeat with id ${id}` };
    const next: Heartbeat = {
      ...existing,
      ...patch,
      ...(patch.instruction !== undefined ? { instruction: patch.instruction.slice(0, HEARTBEAT_LIMITS.instruction) } : {}),
      ...(patch.intervalMs !== undefined ? { intervalMs: clampInterval(patch.intervalMs) } : {}),
      updatedAt: this.now(),
    };
    await this.store.upsert('heartbeats', next);
    return { heartbeat: next };
  }

  async delete(id: string): Promise<boolean> {
    const existing = (await this.list()).find((beat) => beat.id === id);
    if (!existing) return false;
    await this.store.remove('heartbeats', id);
    return true;
  }

  async due(at = this.now()): Promise<Heartbeat[]> {
    const rows = await this.list(false);
    return rows.filter((beat) => beat.nextAt <= at);
  }

  /** Advance a fired heartbeat. Missed intervals do not stack up. */
  async markFired(id: string, at = this.now()): Promise<void> {
    const existing = (await this.list()).find((beat) => beat.id === id);
    if (!existing) return;
    const next: Heartbeat = {
      ...existing,
      fires: existing.fires + 1,
      lastFiredAt: at,
      nextAt: Math.max(at + existing.intervalMs, existing.nextAt + existing.intervalMs),
      updatedAt: at,
    };
    await this.store.upsert('heartbeats', next);
  }

  block(due: readonly Heartbeat[]): string {
    if (due.length === 0) return '';
    return [
      '<agent_heartbeats>',
      'Recurring checks this agent scheduled for itself:',
      ...due.map((beat) => `- ${beat.label}: ${beat.instruction}`),
      '</agent_heartbeats>',
    ].join('\n');
  }
}

export const HEARTBEAT_DEFAULTS = HEARTBEAT_LIMITS;
