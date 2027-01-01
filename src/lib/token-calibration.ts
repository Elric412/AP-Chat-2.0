/**
 * Token-estimate calibration.
 *
 * `estimateTokens` is a heuristic. Providers report the truth: every completed
 * request returns `inputTokens`, and that number includes serialization the
 * estimator cannot see. Keeping the ratio between the two per provider/model
 * turns budgeting from "roughly right" into "right for this model", and stops a
 * long conversation from drifting into an overflow the estimator did not
 * predict.
 *
 * A single sample proves nothing — the first turn of a conversation carries a
 * different prompt shape from the tenth — so the ratio is ignored until a few
 * runs agree, and clamped so one pathological request cannot shrink every
 * future budget.
 */

import { estimateTokens } from './token-accounting';

/** Samples required before a measured ratio is trusted. */
export const MIN_CALIBRATION_SAMPLES = 3;

/** Ratio bounds: an estimate may be corrected by 40% either way, no further. */
export const MIN_CALIBRATION_RATIO = 0.6;
export const MAX_CALIBRATION_RATIO = 1.8;

/** Weight for a new sample once the ratio is established. */
const ALPHA = 0.25;

export interface CalibrationSample {
  providerId: string;
  model: string;
  /** Tokens this app estimated for the request input. */
  estimated: number;
  /** `inputTokens` the provider reported for it. */
  actual: number;
}

export interface CalibrationRecord {
  key: string;
  /** Measured actual/estimate ratio, already clamped. */
  ratio: number;
  samples: number;
  updatedAt: number;
}

export function calibrationKey(providerId: string, model: string): string {
  return `${providerId}:${model}`;
}

/** The ratio to apply, or 1 while the sample count is too low to trust. */
export function calibrationRatio(record: CalibrationRecord | null | undefined): number {
  if (!record || record.samples < MIN_CALIBRATION_SAMPLES) return 1;
  return Math.min(MAX_CALIBRATION_RATIO, Math.max(MIN_CALIBRATION_RATIO, record.ratio));
}

/** Scale an estimate by the measured ratio. */
export function applyCalibration(tokens: number, record: CalibrationRecord | null | undefined): number {
  if (tokens <= 0) return 0;
  return Math.ceil(tokens * calibrationRatio(record));
}

/** Fold one observation into a record. Invalid samples leave it untouched. */
export function updateCalibration(
  record: CalibrationRecord | null | undefined,
  sample: CalibrationSample,
  now: number,
): CalibrationRecord {
  const key = calibrationKey(sample.providerId, sample.model);
  const ratio = sample.estimated > 0 && sample.actual > 0 ? sample.actual / sample.estimated : 0;
  if (ratio === 0 || !Number.isFinite(ratio)) {
    return record ?? { key, ratio: 1, samples: 0, updatedAt: now };
  }

  const clamped = Math.min(MAX_CALIBRATION_RATIO, Math.max(MIN_CALIBRATION_RATIO, ratio));
  if (!record || record.key !== key) {
    return { key, ratio: clamped, samples: 1, updatedAt: now };
  }
  // The first samples are the noisiest, so they move the ratio fastest.
  const alpha = record.samples < MIN_CALIBRATION_SAMPLES ? 0.5 : ALPHA;
  return {
    key,
    ratio: record.ratio + (clamped - record.ratio) * alpha,
    samples: record.samples + 1,
    updatedAt: now,
  };
}

/**
 * Per-process calibration table.
 *
 * Deliberately process-local: the ratio describes provider serialization, not a
 * user, so it carries no personal data and is cheap to relearn after a restart.
 */
export class TokenCalibration {
  private readonly records = new Map<string, CalibrationRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  get(providerId: string, model: string): CalibrationRecord | null {
    return this.records.get(calibrationKey(providerId, model)) ?? null;
  }

  observe(sample: CalibrationSample): CalibrationRecord {
    const key = calibrationKey(sample.providerId, sample.model);
    const next = updateCalibration(this.records.get(key), sample, this.now());
    this.records.set(key, next);
    return next;
  }

  /** Record a request whose input was estimated from its parts. */
  observeText(sample: {
    providerId: string;
    model: string;
    estimatedText: string;
    actualInputTokens: number;
  }): CalibrationRecord {
    return this.observe({
      providerId: sample.providerId,
      model: sample.model,
      estimated: estimateTokens(sample.estimatedText),
      actual: sample.actualInputTokens,
    });
  }

  snapshot(): CalibrationRecord[] {
    return [...this.records.values()];
  }

  reset(): void {
    this.records.clear();
  }
}

/** The table the run server uses. */
export const serverTokenCalibration = new TokenCalibration();
