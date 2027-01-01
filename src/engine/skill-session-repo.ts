/**
 * Per-conversation live skill routing selection store.
 * Keeps browser-runner and server-stream skill status in sync without
 * leaking selections across conversations.
 */

import { getSessionStorage } from '../lib/safe-storage';

export interface StoredSkillEntry {
  id: string;
  name: string;
  phase: string;
  score: number;
  confidence?: number;
  matchKind?: string;
  matchedCues?: string[];
  reasons?: string[];
  explicit?: boolean;
  tokens?: number;
  hash?: string;
}

export interface StoredSkillConflict {
  skillIds: [string, string];
  topic: string;
  resolution: string;
  keptBoth: boolean;
}

export interface StoredSkillOmission {
  id: string;
  name: string;
  reason: string;
  score: number;
}

export interface StoredSkillSelection {
  mode: 'progressive' | 'inline';
  selected: StoredSkillEntry[];
  conflicts?: StoredSkillConflict[];
  omitted?: StoredSkillOmission[];
  rejected?: Array<{ id: string; reason: string }>;
  sharedResources?: string[];
  tokenEstimate?: number;
  tokenBudget?: number;
  reasoning?: string;
  updatedAt: number;
}

const PREFIX = 'ap-chat-skill-selection:';

function emit(conversationId: string, detail: StoredSkillSelection | null): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('ap-chat:skills-resolved', {
      detail: { conversationId, selection: detail },
    }),
  );
}

export function rememberSkillSelection(
  conversationId: string,
  selection: StoredSkillSelection | null,
): void {
  const storage = getSessionStorage();
  if (storage) {
    try {
      if (!selection) {
        storage.removeItem(`${PREFIX}${conversationId}`);
      } else {
        storage.setItem(`${PREFIX}${conversationId}`, JSON.stringify(selection));
      }
    } catch {
      // Storage is best-effort; live UI still receives the event.
    }
  }
  emit(conversationId, selection);
}

export function getSkillSelection(conversationId: string): StoredSkillSelection | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${PREFIX}${conversationId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSkillSelection>;
    if (!Array.isArray(parsed.selected)) return null;
    return {
      mode: parsed.mode === 'inline' ? 'inline' : 'progressive',
      selected: parsed.selected.filter(
        (entry): entry is StoredSkillEntry =>
          Boolean(entry && typeof entry.id === 'string' && typeof entry.name === 'string'),
      ),
      ...(Array.isArray(parsed.conflicts) ? { conflicts: parsed.conflicts } : {}),
      ...(Array.isArray(parsed.omitted) ? { omitted: parsed.omitted } : {}),
      ...(Array.isArray(parsed.rejected) ? { rejected: parsed.rejected } : {}),
      ...(Array.isArray(parsed.sharedResources) ? { sharedResources: parsed.sharedResources } : {}),
      ...(typeof parsed.tokenEstimate === 'number' ? { tokenEstimate: parsed.tokenEstimate } : {}),
      ...(typeof parsed.tokenBudget === 'number' ? { tokenBudget: parsed.tokenBudget } : {}),
      ...(typeof parsed.reasoning === 'string' ? { reasoning: parsed.reasoning } : {}),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearSkillSelection(conversationId: string): void {
  rememberSkillSelection(conversationId, null);
}
