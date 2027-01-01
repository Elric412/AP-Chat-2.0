/**
 * Small deterministic primitives shared by the APNI-X engines.
 *
 * Everything here is pure and time-injected by the caller: the engines must be
 * reproducible in tests (a fixed clock and a seeded generator produce the same
 * policy), and no learning rule may depend on `Date.now()` or `Math.random()`.
 */

export const APNI_VERSION = 'apni-x/1';

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** FNV-1a over UTF-16 code units. Stable, tiny, collision-tolerant enough for ids. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const counters = new Map<string, number>();

/** Deterministic per-process id. The counter makes collisions impossible in one run. */
export function newId(prefix: string, seed = ''): string {
  const key = seed || prefix;
  const next = (counters.get(key) ?? 0) + 1;
  counters.set(key, next);
  return `${prefix}_${hashText(`${prefix}:${seed}:${next}`)}${next.toString(36)}`;
}

/** Deterministic id from content, so re-recording the same fact is idempotent. */
export function contentId(prefix: string, ...parts: readonly string[]): string {
  return `${prefix}_${hashText(parts.join('\u0000'))}`;
}

/**
 * Wilson score lower bound for a binomial proportion.
 *
 * A component with 5/5 successes must not look like one with 400/400: the
 * lower bound with a small sample stays near zero, which is exactly the
 * "unknown competence" signal the self-model has to expose.
 */
export function wilsonLower(successes: number, total: number, z = 1.96): number {
  if (total <= 0) return 0;
  const p = clamp01(successes / total);
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = p + z2 / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return clamp01((centre - spread) / denominator);
}

export function wilsonUpper(successes: number, total: number, z = 1.96): number {
  if (total <= 0) return 1;
  const p = clamp01(successes / total);
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = p + z2 / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return clamp01((centre + spread) / denominator);
}

/** Beta posterior mean. `alpha`/`beta` are evidence counts plus the prior. */
export function betaMean(alpha: number, beta: number): number {
  const total = alpha + beta;
  return total <= 0 ? 0.5 : clamp01(alpha / total);
}

/** Mulberry32: small, seeded, good enough to sample a bandit policy in tests. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Box-Muller-free normal sample via the sum of uniforms; sufficient for a bandit. */
export function normalSample(random: () => number, mean = 0, deviation = 1): number {
  let total = 0;
  for (let index = 0; index < 12; index += 1) total += random();
  return mean + (total - 6) * deviation;
}

export function daysBetween(from: number, to: number): number {
  return Math.max(0, to - from) / 86_400_000;
}

/** Recency weight with a documented half-life. */
export function decay(ageMs: number, halfLifeDays: number): number {
  if (ageMs <= 0) return 1;
  return clamp01(0.5 ** (ageMs / (halfLifeDays * 86_400_000)));
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
