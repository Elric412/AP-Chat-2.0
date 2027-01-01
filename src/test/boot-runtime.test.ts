import { describe, expect, it } from 'vitest';
import { assertRuntime, isSupportedNode } from '../server/boot/assert-runtime';

describe('runtime guard', () => {
  it('rejects Node versions without node:sqlite', () => {
    expect(isSupportedNode('20.20.2')).toBe(false);
    expect(isSupportedNode('22.12.9')).toBe(false);
  });

  it('accepts Node 22.13 and newer', () => {
    expect(isSupportedNode('22.13.0')).toBe(true);
    expect(isSupportedNode('24.1.0')).toBe(true);
    expect(isSupportedNode('26.13.1')).toBe(true);
  });

  it('explains the requirement instead of an unknown builtin module', () => {
    expect(() => assertRuntime('20.20.2')).toThrow(/Node >= 22\.13 is required/);
    expect(() => assertRuntime('22.13.0')).not.toThrow();
  });
});
