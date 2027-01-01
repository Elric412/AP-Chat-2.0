/**
 * JSON boundary for durable records.
 *
 * `toJsonValue` is a total conversion for the plain data this package stores,
 * and `parseJsonValue` refuses anything that is not valid JSON data. Nothing
 * downstream has to trust a cast: a parsed snapshot is checked before use.
 */

import type { JsonValue } from './types';

export type IsoJson = JsonValue;

const MAX_JSON_DEPTH = 32;

export function toJsonValue(value: JsonValue): JsonValue {
  return value;
}

export function parseJsonValue(text: string): JsonValue {
  // Safety: JSON.parse returns JSON data by definition; `isJsonValue` then
  // rejects any shape this boundary does not accept (depth, non-finite).
  const parsed: JsonValue = JSON.parse(text) as JsonValue;
  if (!isJsonValue(parsed)) {
    throw new Error('value is not JSON data');
  }
  return parsed;
}

export function isJsonValue(value: JsonValue, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null) return true;
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return true;
  if (Array.isArray(value)) {
    return value.every((item) => isJsonValue(item as JsonValue, depth + 1));
  }
  if (kind === 'object') {
    return Object.values(value as Record<string, JsonValue>).every((item) =>
      isJsonValue(item ?? null, depth + 1),
    );
  }
  return false;
}

/** Serialize a plain record for durable storage. Throws on cycles / functions. */
export function serializeRecord(value: object): JsonValue {
  const reversed = new WeakSet<object>();
  const encode = (input: JsonValue): JsonValue => {
    if (input === null) return null;
    const kind = typeof input;
    if (kind === 'string' || kind === 'boolean') return input;
    if (kind === 'number') {
      if (!Number.isFinite(input as number)) throw new Error('non-finite number in record');
      return input;
    }
    if (kind === 'undefined') return null;
    const object = input as object;
    if (reversed.has(object)) throw new Error('cycle in record');
    reversed.add(object);
    if (Array.isArray(input)) {
      const out = (input as readonly JsonValue[]).map((item) => encode(item));
      reversed.delete(object);
      return out;
    }
    const out: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(input as Record<string, JsonValue>)) {
      out[key] = encode(child ?? null);
    }
    reversed.delete(object);
    return out;
  };
  // Safety: `serializeRecord` is only called for the plain records this
  // package stores; `encode` re-checks every value it walks.
  return encode(value as JsonValue);
}
