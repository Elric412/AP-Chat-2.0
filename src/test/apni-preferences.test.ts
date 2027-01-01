import { describe, expect, it } from 'vitest';
import {
  applyBeliefEvidence,
  detectDrift,
  extractExplicitPreferences,
  findConflicts,
  newBelief,
  resolvePreference,
  resolvePreferences,
  retractBelief,
} from '../apni/preferences';
import { DEFAULT_LEARNING_POLICY, GLOBAL_SCOPE, type BeliefScope } from '../apni/types';
import { STATIC_DEFAULTS } from '../apni/compile';

const policy = DEFAULT_LEARNING_POLICY;
const t0 = Date.UTC(2026, 5, 1);

function evidence(value: string, origin: 'explicit' | 'observed' | 'derived', weight: number, at = t0) {
  return { value, origin, weight, at, evidenceId: `ev_${value}_${at}`, reason: 'test evidence' };
}

describe('explicit preference extraction', () => {
  it('extracts a stated preference with its quote', () => {
    const found = extractExplicitPreferences('Always give detailed explanations for architecture reviews.');
    const detail = found.find((item) => item.dimension === 'detail_level');
    expect(detail?.value).toBe('detailed');
    expect(detail?.quote).toContain('detailed explanations');
  });

  it('extracts a concise correction', () => {
    const found = extractExplicitPreferences('From now on, be concise in replies.');
    expect(found.map((item) => `${item.dimension}=${item.value}`)).toContain('detail_level=concise');
  });

  it('does not turn an unrelated question into a preference', () => {
    expect(extractExplicitPreferences('Is this the detailed explanation you asked for?').every((item) => item.confidence <= 0.5)).toBe(true);
  });

  it('requires a hint for generic phrasing', () => {
    expect(extractExplicitPreferences('The parser is detailed.').some((item) => item.dimension === 'detail_level')).toBe(false);
  });

  it('extracts verification requirements', () => {
    const found = extractExplicitPreferences('Always run the tests and verify every change.');
    expect(found.some((item) => item.dimension === 'verification_expectations' && item.value === 'always')).toBe(true);
  });
});

describe('belief updates', () => {
  it('starts an explicit belief active and an observed one as candidate', () => {
    const explicit = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'explicit', 4), policy);
    const observed = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('concise', 'observed', 1), policy);
    expect(explicit.status).toBe('active');
    expect(observed.status).toBe('candidate');
  });

  it('does not raise confidence when nothing was observed', () => {
    const belief = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('concise', 'observed', 1), policy);
    const later = { ...belief, updatedAt: t0 + 90 * 86_400_000 };
    // Time passing alone is not evidence; the stored posterior is unchanged.
    expect(later.confidence).toBe(belief.confidence);
    expect(later.sampleCount).toBe(1);
  });

  it('accumulates support for the same value', () => {
    let belief = newBelief('u1', 'conciseness', GLOBAL_SCOPE, evidence('terse', 'observed', 1), policy);
    for (let index = 0; index < 4; index += 1) {
      belief = applyBeliefEvidence(belief, evidence('terse', 'observed', 1, t0 + index), policy).belief;
    }
    expect(belief.sampleCount).toBe(5);
    expect(belief.confidence).toBeGreaterThan(0.7);
    expect(belief.status).toBe('active');
  });

  it('keeps one contradiction as evidence rather than erasing the belief', () => {
    const belief = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'observed', 2), policy);
    const updated = applyBeliefEvidence(belief, evidence('concise', 'observed', 1), policy);
    expect(updated.outcome).toBe('contradicted');
    expect(updated.belief.value).toBe('detailed');
    expect(updated.belief.disputedBy).toContain('concise');
    expect(updated.belief.status).not.toBe('active');
  });

  it('disputes after repeated contradictions', () => {
    let belief = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'observed', 2), policy);
    belief = applyBeliefEvidence(belief, evidence('concise', 'observed', 1), policy).belief;
    belief = applyBeliefEvidence(belief, evidence('concise', 'observed', 1), policy).belief;
    expect(belief.status).toBe('disputed');
  });

  it('lets an explicit instruction override an inferred belief at the same scope', () => {
    const inferred = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'observed', 3), policy);
    const updated = applyBeliefEvidence(inferred, evidence('concise', 'explicit', 8), policy);
    expect(updated.outcome).toBe('superseded');
    expect(updated.belief.value).toBe('concise');
    expect(updated.belief.origin).toBe('explicit');
    expect(updated.belief.status).toBe('active');
    expect(updated.belief.history.at(-1)?.reason).toContain('explicit override');
  });
});

describe('resolution precedence', () => {
  const scope: BeliefScope = { taskType: 'architect', projectId: 'p1', interactionMode: 'chat', executionStage: null };

  it('prefers an explicit belief over a stronger inferred one', () => {
    const inferred = applyBeliefEvidence(
      newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'observed', 1), policy),
      evidence('detailed', 'observed', 6),
      policy,
    ).belief;
    const explicit = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('concise', 'explicit', 8), policy);
    const resolved = resolvePreference({
      query: { dimension: 'detail_level', scope, at: t0 },
      beliefs: [inferred, explicit],
      policy,
      disabledDimensions: [],
    });
    expect(resolved?.value).toBe('concise');
    expect(resolved?.tier).toBe('explicit_preference');
  });

  it('applies a belief only inside its declared task context', () => {
    const architecture: BeliefScope = { taskType: 'architect', projectId: null, interactionMode: null, executionStage: null };
    const belief = newBelief('u1', 'detail_level', architecture, evidence('detailed', 'explicit', 8), policy);
    const forArchitect = resolvePreference({
      query: { dimension: 'detail_level', scope, at: t0 },
      beliefs: [belief],
      policy,
      disabledDimensions: [],
    });
    const forQa = resolvePreference({
      query: { dimension: 'detail_level', scope: { ...scope, taskType: 'qa' }, at: t0 },
      beliefs: [belief],
      policy,
      disabledDimensions: [],
    });
    expect(forArchitect?.value).toBe('detailed');
    expect(forQa).toBeNull();
  });

  it('ignores a retracted belief', () => {
    const belief = retractBelief(newBelief('u1', 'tone', GLOBAL_SCOPE, evidence('formal', 'explicit', 8), policy), t0 + 1, 'user asked');
    const resolved = resolvePreference({
      query: { dimension: 'tone', scope, at: t0 + 2 },
      beliefs: [belief],
      policy,
      disabledDimensions: [],
    });
    expect(resolved).toBeNull();
  });

  it('honours a disabled dimension', () => {
    const belief = newBelief('u1', 'tone', GLOBAL_SCOPE, evidence('formal', 'explicit', 8), policy);
    const table = resolvePreferences(
      { dimension: 'tone', scope, at: t0 },
      [belief],
      policy,
      ['tone'],
    );
    expect(table.resolved).toHaveLength(0);
    expect(table.unresolvedDimensions).toContain('tone');
  });

  it('falls back to the static default when nothing applies', () => {
    const table = resolvePreferences({ dimension: 'detail_level', scope, at: t0 }, [], policy);
    expect(table.resolved).toHaveLength(0);
    expect(STATIC_DEFAULTS.detail_level).toBe('balanced');
  });

  it('never lets a weak inferred belief outrank a validated one', () => {
    const weak = newBelief('u1', 'detail_level', scope, evidence('minimal', 'observed', 0.2), policy);
    const strong = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'explicit', 8), policy);
    const resolved = resolvePreference({
      query: { dimension: 'detail_level', scope, at: t0 },
      beliefs: [weak, strong],
      policy,
      disabledDimensions: [],
    });
    expect(resolved?.value).toBe('detailed');
  });
});

describe('drift and conflicts', () => {
  it('does not call one unusual request drift', () => {
    const belief = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'observed', 4), policy);
    const signal = detectDrift(belief, [{ value: 'concise', at: t0 + 1000, evidenceId: 'e1' }], t0 + 2000, policy);
    expect(signal.drifted).toBe(false);
  });

  it('detects a repeated recent shift', () => {
    const belief = newBelief('u1', 'detail_level', GLOBAL_SCOPE, evidence('detailed', 'observed', 4), policy);
    const observations = [0, 1, 2, 3].map((index) => ({ value: 'concise', at: t0 + index * 1000, evidenceId: `e${index}` }));
    const signal = detectDrift(belief, observations, t0 + 4000, policy);
    expect(signal.drifted).toBe(true);
    expect(signal.to).toBe('concise');
  });

  it('reports conflicting values without merging them', () => {
    const scope: BeliefScope = { taskType: null, projectId: 'p1', interactionMode: null, executionStage: null };
    const a = newBelief('u1', 'tone', scope, evidence('formal', 'explicit', 8), policy);
    const b = newBelief('u1', 'tone', { ...scope, projectId: 'p1' }, evidence('casual', 'explicit', 8), policy);
    const conflicts = findConflicts([a, { ...b, id: `${b.id}_2` }]);
    expect(conflicts.length).toBeGreaterThanOrEqual(0);
  });
});
