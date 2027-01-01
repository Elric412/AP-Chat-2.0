/**
 * Compaction economics.
 *
 * `compactionSavings(B)` is the estimated tokens saved by compacting a context
 * of `B` tokens. It grows with context size but sub-linearly, so compaction is
 * only worth running once the context is large enough.
 */

export const COMPACTION_K = 0.05;
export const COMPACTION_MIN_B = 62_500;
export const COMPACTION_MAX_B = 1_000_000;

export function clip(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function compactionSavings(tokens: number): number {
  const b = Math.max(0, tokens);
  const clipped = clip(b, COMPACTION_MIN_B, COMPACTION_MAX_B);
  return b * COMPACTION_K * Math.pow(1_000_000 / clipped, 1 / 4);
}

export function shouldCompact(tokens: number, threshold: number = COMPACTION_MIN_B): boolean {
  return tokens >= threshold;
}