export type {
  PlayOptions,
  SoundCategory,
  SoundCategoryPreferences,
  SoundDescriptor,
  SoundFilterType,
  SoundLayerSpec,
  SoundManager,
  SoundPreferences,
  SoundRecipe,
  SoundValidationResult,
  SoundWaveform,
  UISound,
} from './types';

export {
  SOUND_IDS,
  SOUND_RECIPES,
  getRecipeDurationMs,
  validateSoundRecipe,
} from './recipes';

export {
  DEFAULT_SAMPLE_RATE,
  renderRecipeToPCM,
} from './synthesizer';

export {
  DEFAULT_SOUND_CATEGORIES,
  DEFAULT_SOUND_PREFERENCES,
  SOUND_PREFS_KEY,
  clampVolume,
  normalizeSoundPreferences,
  readStoredSoundPreferences,
  writeStoredSoundPreferences,
} from './preferences';

export {
  SoundEngine,
  soundManager,
  type SoundEngineOptions,
} from './manager';
