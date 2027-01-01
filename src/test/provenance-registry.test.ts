// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';

import { ProvenanceRegistry } from '../web/url-policy';

describe('provenance registry', () => {
  it('keeps search results openable when opened pages flood it with links', () => {
    const registry = new ProvenanceRegistry(4);
    const discovered = 'https://en.wikipedia.org/wiki/Certificate_authority';

    registry.add(discovered, 'search');
    registry.addAll(
      [
        'https://en.wikipedia.org/wiki/A',
        'https://en.wikipedia.org/wiki/B',
        'https://en.wikipedia.org/wiki/C',
        'https://en.wikipedia.org/wiki/D',
      ],
      'document',
    );

    expect(registry.has(discovered)).toBe(true);
    expect(registry.originOf(discovered)).toBe('search');
    expect(registry.size).toBeLessThanOrEqual(4);
  });
});
