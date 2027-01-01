import { getDB } from './connection';
import { resilientIDB } from '../engine/resilience';
import type { MessageNode } from '../types/messages';

export async function putMessage(message: MessageNode): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    await db.put('messages', message);
  });
}

export async function putMessages(messages: MessageNode[]): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    const tx = db.transaction('messages', 'readwrite');
    for (const msg of messages) {
      await tx.store.put(msg);
    }
    await tx.done;
  });
}

export async function getMessage(id: string): Promise<MessageNode | undefined> {
  return resilientIDB(async () => {
    const db = await getDB();
    return db.get('messages', id);
  }, undefined);
}

export async function getMessagesByConversation(conversationId: string): Promise<MessageNode[]> {
  return resilientIDB(async () => {
    const db = await getDB();
    const messages = await db.getAllFromIndex('messages', 'by-conversationId', conversationId);
    // An index range has no defined order; callers rebuild the tree in
    // timestamp order, so make that order explicit and deterministic.
    return messages.sort((a, b) => a.timestamp - b.timestamp || a._clock - b._clock);
  }, []);
}

/** Remove a conversation's messages and their attachment records for good. */
export async function deleteMessagesByConversation(conversationId: string): Promise<void> {
  await resilientIDB(async () => {
    const db = await getDB();
    const messages = await db.getAllFromIndex('messages', 'by-conversationId', conversationId);
    const tx = db.transaction(['messages', 'attachments'], 'readwrite');
    const messageStore = tx.objectStore('messages');
    const attachmentStore = tx.objectStore('attachments');
    for (const msg of messages) {
      await messageStore.delete(msg.id);
      for (const attachmentId of msg.attachmentIds ?? []) {
        await attachmentStore.delete(attachmentId);
      }
    }
    await tx.done;
  });
}
