// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { orbStateForPhase, type OrbPhase } from '../components/orb/ThinkingOrbStatus';
import { presetForSize } from '../components/orb/presets';

describe('orbStateForPhase', () => {
  it('maps every semantic phase to a tuned orb animation', () => {
    const cases: Record<OrbPhase, string> = {
      waiting: 'working',
      reasoning: 'solving',
      searching: 'searching',
      tool: 'working',
      composing: 'composing',
      listening: 'listening',
      connecting: 'connecting',
      weaving: 'weaving',
      breathing: 'breathing',
      shaping: 'shaping',
    };
    for (const [phase, expected] of Object.entries(cases)) {
      expect(orbStateForPhase(phase as OrbPhase)).toBe(expected);
    }
  });

  it('routes reasoning to the solving animation (scramble → click back)', () => {
    // The `solving` orb literally scrambles and resolves — the truest
    // visual metaphor for a model reasoning through a problem.
    expect(orbStateForPhase('reasoning')).toBe('solving');
  });

  it('downscales the 64px preset for mid sizes so orbs stay crisp', () => {
    expect(presetForSize(18)).toBe(20);
    expect(presetForSize(20)).toBe(20);
    expect(presetForSize(32)).toBe(64);
    expect(presetForSize(40)).toBe(64);
  });
});
