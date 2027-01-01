/**
 * Small, dependency-free statistics for evaluation decisions.
 *
 * The evaluator previously compared two proportions with a point estimate and a
 * fixed 10-point threshold. With four runs per arm that is not a decision, it is
 * a coin flip dressed as one: 1.0 versus 0.75 could be a real improvement, a
 * real regression, or nothing at all. These helpers put an interval on the
 * difference so the engine can say "not yet known" instead of guessing.
 *
 * Only closed-form methods are used, because an evaluation must be reproducible
 * from a stored record on any machine:
 *
 *  - Wilson score interval for a single proportion (good at small n).
 *  - Newcombe's hybrid score interval for the difference of two independent
 *    proportions — the interval the evaluation actually needs.
 *
 * Both assume independent runs. Canary runs are not perfectly independent (same
 * model, same workspace), so the interval is an aid to judgement, not a proof;
 * the evaluator still requires minimum arm sizes and still refuses to promote
 * without separation.
 */

/** Two-sided 95% quantile. */
export const Z_95 = 1.96;

/**
 * Wilson score interval for `successes` out of `n`.
 * Returns [0, 0] for an empty sample: absence of evidence is not 0%.
 */
export function wilsonInterval(successes: number, n: number, z = Z_95): [number, number] {
  if (n <= 0) return [0, 0];
  const p = Math.min(1, Math.max(0, successes / n));
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return [round(clamp01(centre - margin)), round(clamp01(centre + margin))];
}

/**
 * Newcombe's method 10 interval for `p1 - p2`.
 * `k1/n1` and `k2/n2` are the two arms; the result is the 95% interval for the
 * difference, oriented as treated minus control.
 */
export function differenceInterval(
  treatedSuccess: number,
  treatedTotal: number,
  controlSuccess: number,
  controlTotal: number,
  z = Z_95,
): [number, number] {
  if (treatedTotal <= 0 || controlTotal <= 0) return [-1, 1];
  const p1 = clamp01(treatedSuccess / treatedTotal);
  const p2 = clamp01(controlSuccess / controlTotal);
  const [l1, u1] = wilsonInterval(treatedSuccess, treatedTotal, z);
  const [l2, u2] = wilsonInterval(controlSuccess, controlTotal, z);
  const difference = p1 - p2;
  const lower = difference - Math.sqrt((p1 - l1) ** 2 + (u2 - p2) ** 2);
  const upper = difference + Math.sqrt((u1 - p1) ** 2 + (p2 - l2) ** 2);
  return [round(Math.max(-1, lower)), round(Math.min(1, upper))];
}

/**
 * Does an interval clear a threshold?
 * `increase`: the whole interval is at or above the threshold (confident rise).
 * `decrease`: the whole interval is at or below the threshold (confident fall).
 */
export function intervalClears(
  interval: [number, number],
  threshold: number,
  direction: 'increase' | 'decrease' = 'increase',
): boolean {
  return direction === 'increase' ? interval[0] >= threshold : interval[1] <= threshold;
}

export function intervalExcludes(interval: [number, number], value: number): boolean {
  return interval[0] > value || interval[1] < value;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round(value: number): number {
  return Number(value.toFixed(4));
}
