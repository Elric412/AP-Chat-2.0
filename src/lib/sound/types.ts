export type UISound =
  | 'ui.click'
  | 'ui.select'
  | 'message.send'
  | 'message.received'
  | 'response.complete'
  | 'action.success'
  | 'action.error'
  | 'agent.completed'
  | 'agent.approval'
  | 'agent.failed';

export type SoundCategory = 'interaction' | 'messaging' | 'feedback' | 'agent';

export type SoundWaveform = 'sine' | 'triangle';

export type SoundFilterType = 'lowpass' | 'bandpass';

export interface SoundLayerSpec {
  waveform: SoundWaveform;
  freq: number;
  freqEnd?: number;
  delayMs: number;
  attackSec: number;
  decaySec: number;
  sustain: number;
  releaseSec: number;
  gain: number;
  fmRatio?: number;
  fmDepth?: number;
  filterType?: SoundFilterType;
  filterFreq?: number;
  filterQ?: number;
  noiseMix?: number;
}

export interface SoundRecipe {
  id: UISound;
  category: SoundCategory;
  label: string;
  description: string;
  whenItPlays: string;
  cooldownMs: number;
  maxConcurrent: number;
  gain: number;
  reverbMix: number;
  reverbDecaySec: number;
  layers: SoundLayerSpec[];
}

export interface SoundValidationResult {
  valid: boolean;
  errors: string[];
}

export type SoundCategoryPreferences = Record<SoundCategory, boolean>;

export interface SoundPreferences {
  enabled: boolean;
  volume: number;
  categories: SoundCategoryPreferences;
  /** Suppresses passive completion and incoming cues while the tab is actively focused. */
  quietWhileFocused: boolean;
}

export interface PlayOptions {
  /** Prevents duplicate triggers for the same logical lifecycle event within dedupeWindowMs. */
  dedupeKey?: string;
  dedupeWindowMs?: number;
  /** Overrides default category cooldown when caller needs tighter or looser pacing. */
  cooldownMs?: number;
  /** Allows background-eligible cues (completions, approvals) to play while hidden. */
  allowWhenHidden?: boolean;
}

export interface SoundDescriptor {
  id: UISound;
  category: SoundCategory;
  label: string;
  description: string;
  whenItPlays: string;
  durationMs: number;
}

export interface SoundManager {
  play(sound: UISound, options?: PlayOptions): boolean;
  preview(sound: UISound): boolean;
  setEnabled(enabled: boolean): void;
  setVolume(volume: number): void;
  setCategoryEnabled(category: SoundCategory, enabled: boolean): void;
  setQuietWhileFocused(enabled: boolean): void;
  getPreferences(): SoundPreferences;
  getDescriptors(): SoundDescriptor[];
  subscribe(listener: (prefs: SoundPreferences) => void): () => void;
  unlock(): Promise<boolean>;
  dispose(): void;
}
