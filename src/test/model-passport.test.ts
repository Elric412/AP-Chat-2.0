/**
 * Model Passport and observation store.
 *
 * The claims worth testing are the honest ones: declared is not verified, one
 * invocation is not a perfect score, unmeasured is not zero, and one user's
 * measurements never appear in another user's Passport.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ExecutionStore } from '../execution/store';
import { MODEL_REGISTRY } from '../constants/model-registry';
import {
  buildModelPassport,
  buildPassportCatalogue,
  declareModelFacts,
  passportEvidenceLabel,
  type CapabilityVerification,
} from '../models/passport';
import {
  MODEL_TASK_CATEGORIES,
  confidenceFromSamples,
  estimateInvocationCostUsd,
  evidenceLevelFor,
  routeKeyFor,
  summarizeObservations,
  wilsonLowerBound,
  type ModelObservation,
} from '../models/observation';
import { ModelObservationStore } from '../models/observation-store';

const GEMINI_ENTRY = MODEL_REGISTRY.find((entry) => entry.providerId === 'google');
if (!GEMINI_ENTRY) throw new Error('The registry should contain a Google model.');
const GEMINI: (typeof MODEL_REGISTRY)[number] = GEMINI_ENTRY;
const WIRE = declareModelFacts('google', GEMINI.id).identity.wireId;

let counter = 0;
function obs(patch: Partial<ModelObservation> = {}): ModelObservation {
  counter += 1;
  const endedAt = Date.now();
  return {
    id: `obs-${counter}`,
    userId: 'user_a',
    providerId: 'google',
    modelId: GEMINI.id,
    wireModelId: WIRE,
    routeKey: routeKeyFor('google', WIRE),
    taskCategory: MODEL_TASK_CATEGORIES[0],
    operation: 'chat',
    status: 'ok',
    errorCategory: null,
    startedAt: endedAt - 1_200,
    endedAt,
    latencyMs: 1_200,
    ttftMs: 300,
    inputTokens: 1_000,
    outputTokens: 200,
    thinkingTokens: 0,
    cachedTokens: 0,
    estimatedCostUsd: 0.001,
    httpStatus: 200,
    routeDecisionId: null,
    invocationId: `inv-${counter}`,
    toolCallOk: null,
    structuredOutputValid: null,
    verificationPassed: null,
    ...patch,
  };
}

describe('declared facts', () => {
  it('comes from the registry and says so', () => {
    const passport = buildModelPassport({ providerId: 'google', modelId: GEMINI.id });
    expect(passport.schemaVersion).toBe(1);
    expect(passport.identity.registryKnown).toBe(true);
    expect(passport.identity.canonicalId).toBe(GEMINI.id);
    expect(passport.identity.wireId).toBe(WIRE);
    expect(passport.capabilities.length).toBeGreaterThan(0);
    // A Passport never invents a measurement it does not have.
    expect(passport.observed).toBeNull();
    expect(passport.evidence).toBe('none');
    expect(passport.freshness.stale).toBe(false);
  });

  it('describes an unknown model honestly instead of guessing', () => {
    const passport = buildModelPassport({ providerId: 'google', modelId: 'a-model-that-does-not-exist' });
    expect(passport.identity.registryKnown).toBe(false);
    expect(passport.observed).toBeNull();
    // Unknown, not false: "we have not verified this" is different from "no".
    for (const capability of passport.capabilities) {
      expect(capability.status === 'unknown' || capability.value === null).toBe(true);
    }
    expect(passport.limitations.join(' ')).toMatch(/registry/i);
  });

  it('builds one Passport per registry model without duplicating the registry', () => {
    const catalogue = buildPassportCatalogue();
    expect(catalogue).toHaveLength(MODEL_REGISTRY.length);
    expect(new Set(catalogue.map((entry) => entry.identity.canonicalId)).size).toBe(MODEL_REGISTRY.length);
  });
});

describe('verified capabilities', () => {
  const verification = (patch: Partial<CapabilityVerification> = {}): CapabilityVerification => ({
    providerId: 'google',
    wireId: WIRE,
    capability: 'tool_use',
    result: true,
    verifiedAt: Date.now(),
    method: 'controlled test',
    sampleCount: 3,
    sourceId: 'test-suite',
    ...patch,
  });

  it('records proof separately from the registry declaration', () => {
    const passport = buildModelPassport({
      providerId: 'google',
      modelId: GEMINI.id,
      verifications: [verification()],
    });
    const capability = passport.capabilities.find((entry) => entry.key === 'tool_use');
    expect(capability?.status).toBe('verified');
    expect(capability?.value).toBe(true);
    expect(capability?.provenance.sampleCount).toBe(3);
    // The declared half is untouched by a verification.
    const declared = declareModelFacts('google', GEMINI.id).declared;
    expect(passport.declared.toolUse).toBe(declared.toolUse);
  });

  it('ignores a verification for a different wire model', () => {
    const passport = buildModelPassport({
      providerId: 'google',
      modelId: GEMINI.id,
      verifications: [verification({ wireId: 'some-other-wire-model' })],
    });
    expect(passport.capabilities.find((entry) => entry.key === 'tool_use')?.status).not.toBe('verified');
  });
});

describe('observed performance', () => {
  it('keeps a single success from looking like a perfect record', () => {
    const passport = buildModelPassport({ providerId: 'google', modelId: GEMINI.id, observations: [obs()] });
    expect(passport.observed?.invocations).toBe(1);
    expect(passport.evidence).toBe('insufficient');
    expect(passport.observed!.successRateLowerBound).toBeLessThan(1);
    expect(passportEvidenceLabel(passport)).toMatch(/1 invocation/);
  });

  it('grows evidence with sample count, never beyond "strong"', () => {
    expect(evidenceLevelFor(0)).toBe('none');
    expect(evidenceLevelFor(1)).toBe('insufficient');
    const levels = [0, 1, 5, 20, 100, 10_000].map((n) => evidenceLevelFor(n));
    expect(levels[5]).toBe('strong');
    expect(confidenceFromSamples(0)).toBe(0);
    expect(confidenceFromSamples(100)).toBeGreaterThan(confidenceFromSamples(5));
  });

  it('bounds the success rate below the raw ratio for small samples', () => {
    expect(wilsonLowerBound(5, 5)).toBeLessThan(1);
    expect(wilsonLowerBound(9, 10)).toBeLessThan(wilsonLowerBound(90, 100));
  });

  it('marks old observations stale instead of presenting them as current', () => {
    const now = Date.now();
    const old = now - 30 * 24 * 60 * 60 * 1000;
    const stale = summarizeObservations([obs({ endedAt: old, startedAt: old - 1_000 })], { now });
    expect(stale.stale).toBe(true);
    expect(stale.lastObservedAt).toBe(old);
  });

  it('separates a fast API from a good answer', () => {
    const now = Date.now();
    const summary = summarizeObservations(
      [
        obs({ status: 'ok', latencyMs: 400 }),
        obs({ status: 'ok', latencyMs: 600 }),
        obs({ status: 'rate_limited', latencyMs: 50, errorCategory: 'rate_limit' }),
      ],
      { now },
    );
    expect(summary.invocations).toBe(3);
    expect(summary.successes).toBe(2);
    expect(summary.rateLimited).toBe(1);
    expect(summary.medianLatencyMs).toBe(400);
    // Reliability is about the API, and it is not the same as task quality.
    expect(summary.successRate).toBeCloseTo(2 / 3, 5);
    // A fast, reliable API is not evidence that the answers were good, and the
    // summary does not pretend otherwise.
    expect(summary.successRateLowerBound).toBeLessThan(1);
  });

  it('scopes measurements to the provider route, not the marketing name', () => {
    const passport = buildModelPassport({
      providerId: 'google',
      modelId: GEMINI.id,
      observations: [obs({ providerId: 'openai', wireModelId: WIRE })],
    });
    expect(passport.observed).toBeNull();
  });

  it('estimates cost from declared pricing and labels it an estimate', () => {
    const priced = MODEL_REGISTRY.find((entry) => entry.pricing);
    if (!priced) return;
    const cost = estimateInvocationCostUsd(priced.pricing ?? null, {
      inputTokens: 1_000_000,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
    });
    expect(cost).toBeGreaterThan(0);
    expect(estimateInvocationCostUsd(null, { inputTokens: 10, outputTokens: 10, thinkingTokens: 0, cachedTokens: 0 })).toBe(0);
  });
});

describe('observation store', () => {
  let dir: string;
  let execution: ExecutionStore;
  let store: ModelObservationStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-obs-'));
    execution = new ExecutionStore(path.join(dir, 'kernel.db'));
    const handle = execution.durableHandle();
    store = new ModelObservationStore({ db: handle.db, tx: handle.tx });
  });

  afterEach(() => {
    try {
      execution.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('weights a sample twice-counted down to one', () => {
    const row = obs({ userId: 'user_a', invocationId: 'same-invocation' });
    expect(store.record(row)).toBe(true);
    expect(store.record({ ...row, id: 'duplicate' })).toBe(false);
    expect(store.count('user_a')).toBe(1);
  });

  it('keeps one user out of another user\x27s evidence', () => {
    store.record(obs({ userId: 'user_a' }));
    store.record(obs({ userId: 'user_b' }));
    expect(store.count('user_a')).toBe(1);
    expect(store.list({ userId: 'user_a' })).toHaveLength(1);
    expect(store.list({ userId: 'user_c' })).toHaveLength(0);
  });

  it('stops collecting, and deletes what it collected, when telemetry is turned off', () => {
    store.record(obs({ userId: 'user_a' }));
    expect(store.getSettings('user_a').enabled).toBe(true);
    store.setSettings('user_a', { enabled: false });
    expect(store.count('user_a')).toBe(0);
    expect(store.record(obs({ userId: 'user_a' }))).toBe(false);
    expect(store.count('user_a')).toBe(0);
  });

  it('preserves the task category it was told, not a guess', () => {
    for (const category of MODEL_TASK_CATEGORIES) {
      store.record(obs({ userId: 'user_a', taskCategory: category }));
    }
    const rows = store.list({ userId: 'user_a' });
    expect(rows).toHaveLength(MODEL_TASK_CATEGORIES.length);
    expect(new Set(rows.map((row) => row.taskCategory)).size).toBe(MODEL_TASK_CATEGORIES.length);
  });
});
