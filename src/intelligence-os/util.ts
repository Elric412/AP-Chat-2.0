/**
 * Small deterministic helpers shared by every pillar.
 *
 * Hashing is FNV-1a over a canonical JSON encoding: no crypto dependency, the
 * same input always produces the same digest in browser, node and test runs.
 * It detects drift and dedupes findings; it is not used as a security primitive.
 */

import type { IsoJson } from './json';
import { toJsonValue } from './json';
import type { JsonValue } from './types';

export interface Clock {
  now(): number;
}

export interface Ports {
  readonly clock: Clock;
  /** Stable, unique, sortable id: `<prefix>_<time36>_<counter36>`. */
  nextId(prefix: string): string;
}

export function createPorts(startAt?: number): Ports {
  let counter = 0;
  let last = startAt ?? Date.now();
  return {
    clock: {
      now(): number {
        const t = startAt === undefined ? Date.now() : last;
        if (startAt !== undefined) last = t;
        return t;
      },
    },
    nextId(prefix: string): string {
      counter += 1;
      const t = (startAt === undefined ? Date.now() : startAt).toString(36);
      return `${prefix}_${t}_${counter.toString(36)}`;
    },
  };
}

/** A clock that advances by a fixed step, for deterministic tests. */
export function createStepClock(startAt = 1_700_000_000_000, step = 1_000): Ports {
  let t = startAt;
  let counter = 0;
  return {
    clock: { now: () => t },
    nextId(prefix: string): string {
      counter += 1;
      const id = `${prefix}_${t.toString(36)}_${counter.toString(36)}`;
      t += step;
      return id;
    },
  };
}

export function canonicalize(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  const entries: [string, JsonValue][] = Object.entries(value);
  entries.sort(([left], [right]) => left.localeCompare(right));
  const body = entries
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalize(child ?? null)}`)
    .join(',');
  return `{${body}}`;
}

export function hashJson(value: IsoJson): string {
  const text = canonicalize(toJsonValue(value));
  return hashText(text);
}

export function hashText(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a ^= code;
    a = Math.imul(a, 0x01000193);
    b ^= code + i;
    b = Math.imul(b, 0x85ebca6b);
  }
  return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
}

export function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

export function groupBy<T, K extends string>(values: readonly T[], key: (value: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const value of values) {
    const k = key(value);
    (out[k] ??= []).push(value);
  }
  return out;
}

export interface Refusal {
  readonly ok: false;
  readonly code: string;
  readonly detail: string;
}

export function refusal(code: string, detail: string): Refusal {
  return { ok: false, code, detail };
}

/** Bounded retry helper: stops at the first success or after `attempts`. */
export function attempt<T>(attempts: number, run: (attemptIndex: number) => T, isSuccess: (value: T) => boolean): T[] {
  const results: T[] = [];
  for (let index = 0; index < Math.max(1, attempts); index += 1) {
    const value = run(index);
    results.push(value);
    if (isSuccess(value)) break;
  }
  return results;
}
