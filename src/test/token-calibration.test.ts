/**
 * Token calibration.
 *
 * Budgets should learn from what providers actually charge, but a single
 * request must not be allowed to rewrite them: the ratio is ignored until a few
 * observations agree, then follows an EWMA inside hard bounds.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_CALIBRATION_RATIO,
  MIN_CALIBRATION_RATIO,
  MIN_CALIBRATION_SAMPLES,
  TokenCalibration,
  applyCalibration,
  calibrationRatio,
  updateCalibration,
} from '../lib/token-calibration';

const sample = (estimated: number, actual: number) => ({
  providerId: 'anthropic',
  model: 'claude-sonnet-5.5',
  estimated,
  actual,
});

describe('updateCalibration', () => {
  it('starts a record from the first sample', () => {
    const record = updateCalibration(null, sample(1000, 1200), 1);

    expect(record.samples).toBe(1);
    expect(record.ratio).toBe(1.2);
    expect(record.key).toBe('anthropic:claude-sonnet-5.5');
  });

  it('moves the ratio gradually once established', () => {
    let record = updateCalibration(null, sample(1000, 1000), 1);
    for (let i = 0; i < MIN_CALIBRATION_SAMPLES; i += 1) {
      record = updateCalibration(record, sample(1000, 1000), i + 2);
    }
    const before = record.ratio;
    record = updateCalibration(record, sample(1000, 1600), 10);

    expect(record.ratio).toBeGreaterThan(before);
    expect(record.ratio).toBeLessThan(1.6);
    expect(record.samples).toBe(MIN_CALIBRATION_SAMPLES + 2);
  });

  it('clamps a pathological sample', () => {
    const high = updateCalibration(null, sample(100, 100_000), 1);
    const low = updateCalibration(null, sample(100_000, 1), 1);

    expect(high.ratio).toBe(MAX_CALIBRATION_RATIO);
    expect(low.ratio).toBe(MIN_CALIBRATION_RATIO);
  });

  it('ignores a sample with no measurable tokens', () => {
    const record = updateCalibration(null, sample(0, 0), 1);
    expect(record.samples).toBe(0);

    const seeded = updateCalibration(null, sample(1000, 1100), 1);
    expect(updateCalibration(seeded, sample(0, 500), 2).ratio).toBe(seeded.ratio);
  });

  it('keeps providers and models apart', () => {
    const anthropic = updateCalibration(null, sample(1000, 2000), 1);
    const other = updateCalibration(anthropic, {
      providerId: 'openai',
      model: 'gpt-5.2',
      estimated: 1000,
      actual: 1000,
    }, 2);

    expect(other.key).toBe('openai:gpt-5.2');
    expect(other.ratio).toBe(1);
  });
});

describe('applyCalibration', () => {
  it('does nothing until the ratio is trusted', () => {
    const record = updateCalibration(null, sample(1000, 1500), 1);
    expect(calibrationRatio(record)).toBe(1);
    expect(applyCalibration(800, record)).toBe(800);
  });

  it('scales an estimate once enough samples agree', () => {
    let record = updateCalibration(null, sample(1000, 1300), 1);
    record = updateCalibration(record, sample(1000, 1300), 2);
    record = updateCalibration(record, sample(1000, 1300), 3);

    expect(calibrationRatio(record)).toBeCloseTo(1.3, 5);
    expect(applyCalibration(1000, record)).toBe(1300);
  });

  it('treats a missing record as uncalibrated', () => {
    expect(applyCalibration(500, null)).toBe(500);
    expect(applyCalibration(0, null)).toBe(0);
  });
});

describe('TokenCalibration table', () => {
  it('records observations per provider and model and can be reset', () => {
    const table = new TokenCalibration(() => 42);
    table.observe(sample(1000, 1100));
    table.observeText({ providerId: 'openai', model: 'gpt-5.2', estimatedText: 'x'.repeat(400), actualInputTokens: 120 });

    expect(table.get('anthropic', 'claude-sonnet-5.5')).toMatchObject({ samples: 1, updatedAt: 42 });
    expect(table.get('openai', 'gpt-5.2')).toMatchObject({ samples: 1 });
    expect(table.snapshot()).toHaveLength(2);

    table.reset();
    expect(table.snapshot()).toHaveLength(0);
    expect(table.get('anthropic', 'claude-sonnet-5.5')).toBeNull();
  });
});
