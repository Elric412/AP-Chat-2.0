import type { SoundCategory, SoundCategoryPreferences, SoundPreferences } from './types';

export const SOUND_PREFS_KEY = 'byok-sound';

export const DEFAULT_SOUND_CATEGORIES: SoundCategoryPreferences = {
  interaction: true,
  messaging: true,
  feedback: true,
  agent: true,
};

export const DEFAULT_SOUND_PREFERENCES: SoundPreferences = {
  enabled: true,
  volume: 0.55,
  categories: { ...DEFAULT_SOUND_CATEGORIES },
  quietWhileFocused: false,
};

export function clampVolume(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SOUND_PREFERENCES.volume;
  }
  return Math.min(1, Math.max(0, value));
}

export function normalizeSoundPreferences(raw: unknown): SoundPreferences {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_SOUND_PREFERENCES,
      categories: { ...DEFAULT_SOUND_CATEGORIES },
    };
  }
  const obj = raw as Partial<SoundPreferences> & {
    categories?: Partial<Record<SoundCategory, unknown>>;
  };
  const cats: Partial<Record<SoundCategory, unknown>> =
    obj.categories && typeof obj.categories === 'object' ? obj.categories : {};
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_SOUND_PREFERENCES.enabled,
    volume: typeof obj.volume === 'number' ? clampVolume(obj.volume) : DEFAULT_SOUND_PREFERENCES.volume,
    categories: {
      interaction: typeof cats.interaction === 'boolean' ? cats.interaction : DEFAULT_SOUND_CATEGORIES.interaction,
      messaging: typeof cats.messaging === 'boolean' ? cats.messaging : DEFAULT_SOUND_CATEGORIES.messaging,
      feedback: typeof cats.feedback === 'boolean' ? cats.feedback : DEFAULT_SOUND_CATEGORIES.feedback,
      agent: typeof cats.agent === 'boolean' ? cats.agent : DEFAULT_SOUND_CATEGORIES.agent,
    },
    quietWhileFocused:
      typeof obj.quietWhileFocused === 'boolean'
        ? obj.quietWhileFocused
        : DEFAULT_SOUND_PREFERENCES.quietWhileFocused,
  };
}

export function readStoredSoundPreferences(): SoundPreferences {
  try {
    if (typeof localStorage === 'undefined') {
      return normalizeSoundPreferences(null);
    }
    const raw = localStorage.getItem(SOUND_PREFS_KEY);
    if (!raw) return normalizeSoundPreferences(null);
    return normalizeSoundPreferences(JSON.parse(raw));
  } catch {
    return normalizeSoundPreferences(null);
  }
}

export function writeStoredSoundPreferences(prefs: SoundPreferences): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(SOUND_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}
