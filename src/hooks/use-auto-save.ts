/**
 * Auto-Save Hook
 *
 * Debounced auto-save that syncs conversations to cloud
 * whenever messages or conversations change.
 */

import { useEffect, useRef } from 'react';
import { useAuth } from './use-auth';
import { useCloudSync } from './use-cloud-sync';
import { useAppStore } from '@/store';
import type { AutoSaveStatus } from '../store/ui-slice';

const SAVE_DEBOUNCE_MS = 3000;

export const VALID_AUTO_SAVE_TRANSITIONS: Record<
  AutoSaveStatus,
  readonly AutoSaveStatus[]
> = {
  idle: ['saving'],
  saving: ['saved', 'error', 'idle'],
  saved: ['saving', 'idle'],
  error: ['saving', 'idle'],
};

export function canTransitionAutoSave(
  from: AutoSaveStatus,
  to: AutoSaveStatus,
): boolean {
  if (from === to) return true;
  return VALID_AUTO_SAVE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function useAutoSave() {
  const { user } = useAuth();
  const { syncConversations, syncMessages } = useCloudSync();
  const setAutoSaveStatus = useAppStore((s) => s.setAutoSaveStatus);
  const conversations = useAppStore((s) => s.conversations);
  const messageMap = useAppStore((s) => s.messageMap);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevConvRef = useRef(conversations);
  const prevMsgRef = useRef(messageMap);

  useEffect(() => {
    if (!user) return;

    const convsChanged = conversations !== prevConvRef.current;
    const msgsChanged = messageMap !== prevMsgRef.current;
    prevConvRef.current = conversations;
    prevMsgRef.current = messageMap;

    if (!convsChanged && !msgsChanged) return;

    if (timerRef.current) clearTimeout(timerRef.current);
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);

    const transition = (next: AutoSaveStatus) => {
      const current = useAppStore.getState().autoSaveStatus;
      if (canTransitionAutoSave(current, next)) {
        setAutoSaveStatus(next);
      }
    };

    transition('saving');

    timerRef.current = setTimeout(async () => {
      try {
        await syncConversations();
        if (activeConversationId) {
          await syncMessages(activeConversationId);
        }
        transition('saved');
        resetTimerRef.current = setTimeout(() => {
          transition('idle');
        }, 3000);
      } catch {
        transition('error');
        resetTimerRef.current = setTimeout(() => {
          transition('idle');
        }, 5000);
      }
    }, SAVE_DEBOUNCE_MS);

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, [user, conversations, messageMap, activeConversationId, syncConversations, syncMessages, setAutoSaveStatus]);
}
