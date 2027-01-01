import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@/lib/uuid';

describe('uuidv7', () => {
  it('returns UUID with v7 version and RFC variant bits', () => {
    const value = uuidv7();
    const parts = value.split('-');

    expect(parts).toHaveLength(5);
    expect(parts[2][0]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(parts[3][0]);
  });

  it('sorts in creation order within a single millisecond', () => {
    // Same-millisecond ids used to differ only by their random tail, so
    // sorting by id did not reproduce creation order.
    const ids = Array.from({ length: 500 }, () => uuidv7());

    expect([...ids].sort()).toEqual(ids);
  });
});
