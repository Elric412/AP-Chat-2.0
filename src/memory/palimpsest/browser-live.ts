/**
 * Browser adapter for live Palimpsest extraction.
 *
 * The orchestration in `live.ts` knows nothing about providers or storage. This
 * file supplies the two browser-only pieces: a per-user engine persisted to
 * IndexedDB, and an LLM client that reuses the user's own provider key.
 */

import type { ProviderId } from '../../types/models';
import { palimpsestFor } from './browser';
import { isMemoryLearningEnabled } from '../capability';
import { createProviderClient } from './provider-client';
import {
  isPalimpsestLiveEnabled,
  PalimpsestLiveMemory,
  type LiveTurn,
  type LiveTurnReport,
} from './live';

export { PALIMPSEST_LIVE_FLAG, isPalimpsestLiveEnabled } from './live';

const LOCAL_PALIMPSEST_USER = 'local-user';
const LOCAL_PALIMPSEST_SCOPE = 'personal';

const liveByUser = new Map<string, PalimpsestLiveMemory>();

export function localPalimpsestUserId(): string {
  try {
    return localStorage.getItem('byok_user_id')?.trim() || LOCAL_PALIMPSEST_USER;
  } catch {
    return LOCAL_PALIMPSEST_USER;
  }
}

function liveFor(userId: string): PalimpsestLiveMemory {
  const existing = liveByUser.get(userId);
  if (existing) return existing;

  const live = new PalimpsestLiveMemory(
    palimpsestFor(userId),
    createProviderClient,
    { userId, scopeId: LOCAL_PALIMPSEST_SCOPE },
  );
  liveByUser.set(userId, live);
  return live;
}

export interface ChatTurnInput {
  conversationId: string;
  assistantMessageId: string;
  providerId: ProviderId;
  modelId: string;
  userText: string;
  assistantText?: string;
  userOccurredAt: string;
  assistantOccurredAt?: string;
}

/**
 * Queue one finished chat turn for extraction. The caller should not await
 * this on the response path: observation is cheap, but the debounced model
 * call is not.
 */
export function recordChatTurnInPalimpsest(input: ChatTurnInput): Promise<LiveTurnReport> {
  if (!isPalimpsestLiveEnabled() || !isMemoryLearningEnabled()) return Promise.resolve({ status: 'disabled' });

  const live = liveFor(localPalimpsestUserId());
  const turn: LiveTurn = {
    sessionId: input.conversationId,
    turnId: input.assistantMessageId,
    userText: input.userText,
    ...(input.assistantText !== undefined ? { assistantText: input.assistantText } : {}),
    userOccurredAt: input.userOccurredAt,
    ...(input.assistantOccurredAt !== undefined
      ? { assistantOccurredAt: input.assistantOccurredAt }
      : {}),
    model: { providerId: input.providerId, modelId: input.modelId },
  };
  return live.recordTurn(turn);
}

/** Test/reset seam: stop timers and drop cached live engines. */
export function resetPalimpsestLive(): void {
  for (const live of liveByUser.values()) live.dispose();
  liveByUser.clear();
}

