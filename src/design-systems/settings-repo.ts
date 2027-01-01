/**
 * Browser persistence for design-system settings. Server runs use defaults;
 * settings saved here never leave the browser.
 */

import {
  DEFAULT_DESIGN_SYSTEM_SETTINGS,
  type DesignSystemSettings,
} from '../types/design-systems';

const KEY = 'ap-chat-design-systems-v1';

function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))].slice(0, 500);
}

export function loadDesignSystemSettings(): DesignSystemSettings {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_DESIGN_SYSTEM_SETTINGS };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_DESIGN_SYSTEM_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_DESIGN_SYSTEM_SETTINGS };
    }
    const settings = parsed as Partial<DesignSystemSettings>;
    return {
      mode: settings.mode === 'off' ? 'off' : 'auto',
      disabledIds: cleanStringList(settings.disabledIds),
      pinnedId: typeof settings.pinnedId === 'string' && settings.pinnedId ? settings.pinnedId : null,
      projectDefaultId: typeof settings.projectDefaultId === 'string' && settings.projectDefaultId ? settings.projectDefaultId : null,
    };
  } catch {
    return { ...DEFAULT_DESIGN_SYSTEM_SETTINGS };
  }
}

export interface SaveSettingsResult {
  ok: boolean;
  error?: string;
}

export function saveDesignSystemSettings(settings: DesignSystemSettings): SaveSettingsResult {
  if (typeof localStorage === 'undefined') {
    return { ok: false, error: 'Browser storage is unavailable in this environment.' };
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent('ap-chat:design-systems-changed'));
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error && err.message
      ? err.message
      : 'Could not save design-system preferences to browser storage.';
    return { ok: false, error: message };
  }
}

export function subscribeDesignSystemSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => listener();
  window.addEventListener('ap-chat:design-systems-changed', handler);
  window.addEventListener('storage', handler);
  return () => {
    window.removeEventListener('ap-chat:design-systems-changed', handler);
    window.removeEventListener('storage', handler);
  };
}
