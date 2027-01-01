/**
 * Per-conversation design selection and per-task exclusions. A selection or
 * exclusion is stored only for the conversation that produced it, so an
 * unrelated task cannot inherit it.
 */

import { getSessionStorage } from '../lib/safe-storage';

export interface StoredDesignVerification {
  verdict: 'pass' | 'needs_changes' | 'skipped';
  findings: number;
  summary: string;
}

export interface StoredSecondaryDesignSystem {
  id: string;
  name: string;
  contentHash: string;
  sections?: string[];
  confidence?: number;
  loadScope?: string;
  matchedAxes?: string[];
}

export interface StoredDesignRecommendation {
  id: string;
  name: string;
  category?: string;
  score: number;
  matchedTerms: string[];
}

export interface StoredDesignSelection {
  id: string;
  contentHash: string;
  name?: string;
  intent?: string;
  sections?: string[];
  tokenEstimate?: number;
  explanation?: string;
  /** Representative palette colours used by the active design-system cue. */
  palette?: string[];
  /** One-line description of the constraints applied for this task. */
  constraintSummary?: string;
  /** Result of the last design verification for this conversation. */
  verification?: StoredDesignVerification | null;
  secondarySystems?: StoredSecondaryDesignSystem[];
  confidence?: number;
  loadScope?: string;
  surface?: string | null;
  secondarySurfaces?: string[];
  reasonCodes?: string[];
  matchedAlias?: string;
  matchedAxes?: string[];
  fuzzyMatch?: boolean;
  needsClarification?: boolean;
  antiTargets?: string[];
  excluded?: Array<{ designSystemId: string; reason: string }>;
  omittedSections?: Record<string, string[]>;
}

/** Non-binding routing snapshot shown when no design system was actively loaded. */
export interface StoredDesignRouteState {
  intent: string;
  surface?: string | null;
  explanation?: string;
  antiTargets?: string[];
  excluded?: Array<{ designSystemId: string; reason: string }>;
  recommendations?: StoredDesignRecommendation[];
  needsClarification?: boolean;
}

const PREFIX = 'ap-chat-design-selection:';
const ROUTE_STATE_PREFIX = 'ap-chat-design-route:';
const EXCLUSIONS_PREFIX = 'ap-chat-design-exclusions:';

function emit(detail: StoredDesignSelection | null): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('ap-chat:design-resolved', { detail }));
}

function emitRouteState(conversationId: string, state: StoredDesignRouteState | null): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('ap-chat:design-route-updated', {
      detail: { conversationId, state },
    }),
  );
}

function sanitizePalette(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const colors = value
    .filter((entry): entry is string => typeof entry === 'string' && /^#(?:[0-9a-f]{3,8})$/i.test(entry.trim()))
    .map((entry) => entry.trim())
    .slice(0, 6);
  return colors.length > 0 ? colors : undefined;
}

function sanitizeVerification(value: unknown): StoredDesignVerification | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.verdict !== 'pass' && raw.verdict !== 'needs_changes' && raw.verdict !== 'skipped') return undefined;
  return {
    verdict: raw.verdict,
    findings: typeof raw.findings === 'number' && Number.isFinite(raw.findings) && raw.findings >= 0 ? raw.findings : 0,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
  };
}

export function rememberDesignSelection(
  conversationId: string,
  selection: StoredDesignSelection | null,
): void {
  const storage = getSessionStorage();
  if (storage) {
    try {
      if (!selection) {
        storage.removeItem(`${PREFIX}${conversationId}`);
      } else {
        storage.setItem(`${PREFIX}${conversationId}`, JSON.stringify(selection));
        storage.removeItem(`${ROUTE_STATE_PREFIX}${conversationId}`);
      }
    } catch {
      // Storage is best-effort; a missing record only means no continuation.
    }
  }
  emit(selection);
  if (selection) emitRouteState(conversationId, null);
}

export function rememberDesignRouteState(
  conversationId: string,
  state: StoredDesignRouteState | null,
): void {
  const storage = getSessionStorage();
  if (storage) {
    try {
      if (!state) {
        storage.removeItem(`${ROUTE_STATE_PREFIX}${conversationId}`);
      } else {
        storage.setItem(`${ROUTE_STATE_PREFIX}${conversationId}`, JSON.stringify(state));
      }
    } catch {
      // Storage is best-effort; live UI still updates via event.
    }
  }
  emitRouteState(conversationId, state);
}

export function getDesignRouteState(conversationId: string): StoredDesignRouteState | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${ROUTE_STATE_PREFIX}${conversationId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDesignRouteState>;
    if (typeof parsed.intent !== 'string') return null;
    return {
      intent: parsed.intent,
      ...(parsed.surface !== undefined ? { surface: parsed.surface } : {}),
      ...(typeof parsed.explanation === 'string' ? { explanation: parsed.explanation } : {}),
      ...(Array.isArray(parsed.antiTargets) ? { antiTargets: parsed.antiTargets } : {}),
      ...(Array.isArray(parsed.excluded) ? { excluded: parsed.excluded } : {}),
      ...(Array.isArray(parsed.recommendations) ? { recommendations: parsed.recommendations } : {}),
      ...(typeof parsed.needsClarification === 'boolean' ? { needsClarification: parsed.needsClarification } : {}),
    };
  } catch {
    return null;
  }
}

export function getProjectDesignSelection(conversationId: string): StoredDesignSelection | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${PREFIX}${conversationId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDesignSelection>;
    if (typeof parsed.id !== 'string' || typeof parsed.contentHash !== 'string') return null;
    const palette = sanitizePalette(parsed.palette);
    const verification = sanitizeVerification(parsed.verification);
    return {
      ...parsed,
      id: parsed.id,
      contentHash: parsed.contentHash,
      ...(Array.isArray(parsed.sections) ? { sections: parsed.sections.filter((entry): entry is string => typeof entry === 'string') } : {}),
      ...(palette ? { palette } : {}),
      ...(typeof parsed.constraintSummary === 'string' ? { constraintSummary: parsed.constraintSummary.slice(0, 240) } : {}),
      ...(verification !== undefined ? { verification } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Attach the latest verification result to the current selection so the UI cue
 * can show whether the design check passed after the run completes.
 */
export function markDesignSelectionVerification(
  conversationId: string,
  verification: StoredDesignVerification | null,
): void {
  const current = getProjectDesignSelection(conversationId);
  if (!current) return;
  const next: StoredDesignSelection = { ...current, verification };
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.setItem(`${PREFIX}${conversationId}`, JSON.stringify(next));
    } catch {
      // Storage is best-effort; the live cue still updates through the event.
    }
  }
  emit(next);
}

export function clearDesignSelection(conversationId: string): void {
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.removeItem(`${PREFIX}${conversationId}`);
    } catch {
      // no-op
    }
  }
  emit(null);
}

/** Systems the developer explicitly excluded for the current task. */
export function getTaskDesignExclusions(conversationId: string): string[] {
  const storage = getSessionStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(`${EXCLUSIONS_PREFIX}${conversationId}`);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))].slice(0, 64)
      : [];
  } catch {
    return [];
  }
}

export function setTaskDesignExclusions(conversationId: string, ids: readonly string[]): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    const clean = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 64);
    if (clean.length === 0) storage.removeItem(`${EXCLUSIONS_PREFIX}${conversationId}`);
    else storage.setItem(`${EXCLUSIONS_PREFIX}${conversationId}`, JSON.stringify(clean));
  } catch {
    // Best-effort; exclusions are per-task, never persisted globally.
  }
}

export function clearTaskDesignExclusions(conversationId: string): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(`${EXCLUSIONS_PREFIX}${conversationId}`);
  } catch {
    // no-op
  }
}
