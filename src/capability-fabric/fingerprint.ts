/**
 * Deterministic, browser-safe fingerprints for capability-fabric identities.
 *
 * These are 128-bit non-cryptographic FNV-1a digests used for cache keys and
 * environment identities. They are never used for authorization or secrets.
 */

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}

const SEEDS = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35] as const;

/** 32 hex characters derived from canonical JSON. Stable across runtimes. */
export function fabricFingerprint(value: unknown): string {
  const text = canonicalize(value);
  let out = '';
  for (const seed of SEEDS) {
    let hash = seed >>> 0;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= text.length;
    out += hash.toString(16).padStart(8, '0');
  }
  return out;
}

export function shortFingerprint(value: unknown, length = 12): string {
  return fabricFingerprint(value).slice(0, Math.max(4, length));
}

export function canonicalJson(value: unknown): string {
  return canonicalize(value);
}
