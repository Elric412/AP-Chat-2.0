import { describe, expect, it } from 'vitest';
import { getDB } from '@/db/connection';

/** The in-memory fallback accepts partial rows; the later versions do not. */
type LooseDB = {
  put(store: string, value: Record<string, unknown>): Promise<unknown>;
  getAllFromIndex(store: string, index: string, query?: unknown): Promise<unknown[]>;
};

describe('in-memory IndexedDB fallback', () => {
  it('omits rows whose indexed field is missing, like a real index', async () => {
    const db = (await getDB()) as unknown as LooseDB;
    await db.put('messages', { id: 'kept', conversationId: 'c1' });
    await db.put('messages', { id: 'no-field' });
    await db.put('messages', { id: 'other', conversationId: 'c2' });

    const rows = await db.getAllFromIndex('messages', 'by-conversationId', 'c1');

    expect(rows.map((row) => (row as { id: string }).id)).toEqual(['kept']);
  });
});
