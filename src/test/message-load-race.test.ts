/**
 * Regression test for the conversation-switch race.
 *
 * `loadMessages` awaited IndexedDB and then applied whatever came back. Two
 * quick conversation switches could resolve out of order, so the slower read
 * of the previous conversation landed last and replaced the transcript the
 * user was now looking at. Only the newest read may apply its result.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { pending } = vi.hoisted(() => ({
  pending: new Map<string, (rows: unknown[]) => void>(),
}));

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: (conversationId: string) =>
    new Promise((resolve) => {
      pending.set(conversationId, resolve);
    }),
}));

import { useAppStore } from '../store';

function row(id: string, conversationId: string) {
  return { id, conversationId, parentId: null, _deleted: false };
}

describe('loadMessages ordering', () => {
  beforeEach(() => {
    pending.clear();
    useAppStore.setState({ messageMap: new Map(), messagesLoading: false, activeBranchFocus: null });
  });

  it('ignores an older read that resolves after a newer one', async () => {
    const { loadMessages } = useAppStore.getState();

    const olderRead = loadMessages('conv-a');
    const newerRead = loadMessages('conv-b');

    // The newer conversation loads first, then the older read finishes late.
    pending.get('conv-b')?.([row('b1', 'conv-b')]);
    await newerRead;
    pending.get('conv-a')?.([row('a1', 'conv-a')]);
    await olderRead;

    const conversationIds = new Set(
      Array.from(useAppStore.getState().messageMap.values()).map((node) => node.conversationId),
    );
    expect(conversationIds).toEqual(new Set(['conv-b']));
  });
});
