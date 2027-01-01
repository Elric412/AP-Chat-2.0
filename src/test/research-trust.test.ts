import { describe, expect, it } from 'vitest';
import { trustAdjustment, trustTierFor } from '../research/trust';

describe('source trust tiers', () => {
  it('treats official documentation and public institutions as primary', () => {
    expect(trustTierFor('docs.python.org')).toBe(2);
    expect(trustTierFor('https://www.nodejs.org/api')).toBe(2);
    expect(trustTierFor('nasa.gov')).toBe(2);
    expect(trustTierFor('developer.mozilla.org')).toBe(2);
  });

  it('treats aggregators and social posts as the weakest tier', () => {
    expect(trustTierFor('medium.com')).toBe(0);
    expect(trustTierFor('www.reddit.com')).toBe(0);
    expect(trustTierFor('x.com')).toBe(0);
  });

  it('leaves an ordinary blog at the neutral tier', () => {
    expect(trustTierFor('example.com')).toBe(1);
    expect(trustTierFor(undefined)).toBe(1);
    expect(trustTierFor('')).toBe(1);
  });

  it('nudges confidence by a small amount in the right direction', () => {
    expect(trustAdjustment('docs.python.org')).toBeGreaterThan(0);
    expect(trustAdjustment('medium.com')).toBeLessThan(0);
    expect(trustAdjustment('example.com')).toBe(0);
    // A prior, not a verdict: the adjustment cannot dominate corroboration.
    expect(Math.abs(trustAdjustment('docs.python.org'))).toBeLessThan(0.15);
  });
});
