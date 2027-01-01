import {
  getRecipeDurationMs,
  SOUND_IDS,
  SOUND_RECIPES,
  validateSoundRecipe,
} from './recipes';
import {
  clampVolume,
  DEFAULT_SOUND_PREFERENCES,
  readStoredSoundPreferences,
  writeStoredSoundPreferences,
} from './preferences';
import { DEFAULT_SAMPLE_RATE, renderRecipeToPCM } from './synthesizer';
import type {
  PlayOptions,
  SoundCategory,
  SoundDescriptor,
  SoundManager,
  SoundPreferences,
  SoundRecipe,
  UISound,
} from './types';

type AudioContextCtor = typeof AudioContext;

interface ActiveVoice {
  sound: UISound;
  startedAt: number;
  stop: () => void;
}

const MAX_CONCURRENT_VOICES = 4;
const DEFAULT_DEDUPE_WINDOW_MS = 1200;
const PASSIVE_NOTIFICATION_SOUNDS = new Set<UISound>([
  'message.received',
  'response.complete',
  'agent.completed',
  'agent.approval',
  'agent.failed',
]);

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function isDocumentFocused(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.visibilityState === 'hidden') return false;
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
}

export interface SoundEngineOptions {
  createAudioContext?: () => AudioContext | null;
  loadPreferences?: () => SoundPreferences;
  savePreferences?: (prefs: SoundPreferences) => void;
  now?: () => number;
}

export class SoundEngine implements SoundManager {
  private prefs: SoundPreferences;
  private readonly savePrefs: (prefs: SoundPreferences) => void;
  private readonly loadPrefs: () => SoundPreferences;
  private readonly createCtxOverride?: () => AudioContext | null;
  private readonly now: () => number;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private bufferCache = new Map<UISound, AudioBuffer>();
  private activeVoices = new Set<ActiveVoice>();
  private lastPlayedAt = new Map<UISound, number>();
  private dedupeMap = new Map<string, number>();
  private listeners = new Set<(prefs: SoundPreferences) => void>();
  private unlocked = false;
  private gestureListenersBound = false;
  private gestureHandler: (() => void) | null = null;
  private stateChangeHandler: (() => void) | null = null;
  private disposed = false;

  constructor(options: SoundEngineOptions = {}) {
    this.createCtxOverride = options.createAudioContext;
    this.loadPrefs = options.loadPreferences ?? readStoredSoundPreferences;
    this.savePrefs = options.savePreferences ?? writeStoredSoundPreferences;
    this.now = options.now ?? (() => Date.now());
    this.prefs = this.loadPrefs();
    this.bindGestureUnlock();
  }

  private bindGestureUnlock(): void {
    if (this.gestureListenersBound || typeof window === 'undefined') return;
    this.gestureListenersBound = true;
    const onGesture = () => {
      void this.unlock();
    };
    this.gestureHandler = onGesture;
    window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
    window.addEventListener('keydown', onGesture, { capture: true, passive: true });
  }

  private unbindGestureUnlock(): void {
    if (!this.gestureListenersBound || typeof window === 'undefined' || !this.gestureHandler) {
      return;
    }
    window.removeEventListener('pointerdown', this.gestureHandler, { capture: true });
    window.removeEventListener('keydown', this.gestureHandler, { capture: true });
    this.gestureListenersBound = false;
    this.gestureHandler = null;
  }

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;

    if (this.ctx && (this.ctx.state as string) === 'closed') {
      this.teardownContext();
    }

    if (this.ctx) return this.ctx;

    try {
      const ctx = this.createCtxOverride
        ? this.createCtxOverride()
        : (() => {
            const Ctor = resolveAudioContextCtor();
            return Ctor ? new Ctor() : null;
          })();

      if (!ctx) return null;

      this.ctx = ctx;
      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.prefs.enabled ? this.prefs.volume : 0;

      // Safety limiter prevents clipping when consecutive or layered cues overlap.
      if (typeof ctx.createDynamicsCompressor === 'function') {
        try {
          const comp = ctx.createDynamicsCompressor();
          comp.threshold.value = -6;
          comp.knee.value = 12;
          comp.ratio.value = 8;
          comp.attack.value = 0.002;
          comp.release.value = 0.08;
          this.masterGain.connect(comp);
          comp.connect(ctx.destination);
          this.compressor = comp;
        } catch {
          this.masterGain.connect(ctx.destination);
        }
      } else {
        this.masterGain.connect(ctx.destination);
      }

      if (typeof ctx.addEventListener === 'function') {
        this.stateChangeHandler = () => {
          if (this.ctx?.state === 'running') {
            this.unlocked = true;
            this.unbindGestureUnlock();
          } else if ((this.ctx?.state as string) === 'closed') {
            this.teardownContext();
          }
        };
        ctx.addEventListener('statechange', this.stateChangeHandler);
      }

      if (ctx.state === 'running') {
        this.unlocked = true;
        this.unbindGestureUnlock();
      }

      return ctx;
    } catch {
      this.teardownContext();
      return null;
    }
  }

  private teardownContext(): void {
    this.stopAllVoices();
    if (this.ctx && this.stateChangeHandler && typeof this.ctx.removeEventListener === 'function') {
      try {
        this.ctx.removeEventListener('statechange', this.stateChangeHandler);
      } catch {
        // Ignore teardown errors on already-closed contexts
      }
    }
    this.stateChangeHandler = null;
    try {
      this.masterGain?.disconnect();
      this.compressor?.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    this.masterGain = null;
    this.compressor = null;
    this.bufferCache.clear();
    this.ctx = null;
  }

  private syncMasterGain(): void {
    if (!this.ctx || !this.masterGain) return;
    const target = this.prefs.enabled ? this.prefs.volume : 0;
    try {
      if (typeof this.masterGain.gain.setTargetAtTime === 'function') {
        this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.01);
      } else {
        this.masterGain.gain.value = target;
      }
    } catch {
      this.masterGain.gain.value = target;
    }
  }

  private stopAllVoices(): void {
    for (const voice of Array.from(this.activeVoices)) {
      try {
        voice.stop();
      } catch {
        // Ignore already-stopped nodes
      }
    }
    this.activeVoices.clear();
  }

  private notify(): void {
    const snapshot = this.getPreferences();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Listener failures must never break sound state updates
      }
    }
  }

  private updatePreferences(updater: (prev: SoundPreferences) => SoundPreferences): void {
    this.prefs = updater(this.prefs);
    this.savePrefs(this.getPreferences());
    this.syncMasterGain();
    if (!this.prefs.enabled || this.prefs.volume <= 0) {
      this.stopAllVoices();
    }
    this.notify();
  }

  async unlock(): Promise<boolean> {
    if (this.disposed) return false;
    const ctx = this.ensureContext();
    if (!ctx) return false;
    if (ctx.state === 'running') {
      this.unlocked = true;
      this.unbindGestureUnlock();
      return true;
    }
    try {
      if (typeof ctx.resume === 'function') {
        await ctx.resume();
      }
      if ((ctx.state as string) === 'running') {
        this.unlocked = true;
        this.unbindGestureUnlock();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  getPreferences(): SoundPreferences {
    return {
      ...this.prefs,
      categories: { ...this.prefs.categories },
    };
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.prefs.enabled === next) return;
    this.updatePreferences((prev) => ({ ...prev, enabled: next }));
  }

  setVolume(volume: number): void {
    const clamped = clampVolume(volume);
    if (Math.abs(this.prefs.volume - clamped) < 1e-4) return;
    this.updatePreferences((prev) => ({ ...prev, volume: clamped }));
  }

  setCategoryEnabled(category: SoundCategory, enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.prefs.categories[category] === next) return;
    this.updatePreferences((prev) => ({
      ...prev,
      categories: {
        ...prev.categories,
        [category]: next,
      },
    }));
  }

  setQuietWhileFocused(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.prefs.quietWhileFocused === next) return;
    this.updatePreferences((prev) => ({ ...prev, quietWhileFocused: next }));
  }

  subscribe(listener: (prefs: SoundPreferences) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getDescriptors(): SoundDescriptor[] {
    return SOUND_IDS.map((id) => {
      const recipe = SOUND_RECIPES[id];
      return {
        id: recipe.id,
        category: recipe.category,
        label: recipe.label,
        description: recipe.description,
        whenItPlays: recipe.whenItPlays,
        durationMs: getRecipeDurationMs(recipe),
      };
    });
  }

  play(sound: UISound, options: PlayOptions = {}): boolean {
    if (this.disposed) return false;
    const recipe = SOUND_RECIPES[sound];
    if (!recipe) return false;
    if (!this.prefs.enabled || this.prefs.volume <= 0) return false;
    if (!this.prefs.categories[recipe.category]) return false;

    const isPassive = PASSIVE_NOTIFICATION_SOUNDS.has(sound);
    if (!isPassive && isDocumentHidden() && !options.allowWhenHidden) {
      return false;
    }
    if (isPassive && this.prefs.quietWhileFocused && isDocumentFocused()) {
      return false;
    }

    const ts = this.now();

    if (options.dedupeKey) {
      this.pruneDedupe(ts);
      const existingExpiry = this.dedupeMap.get(options.dedupeKey);
      if (existingExpiry !== undefined && ts < existingExpiry) {
        return false;
      }
      const windowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
      this.dedupeMap.set(options.dedupeKey, ts + Math.max(0, windowMs));
    }

    const cooldownMs = options.cooldownMs ?? recipe.cooldownMs;
    const prevPlayed = this.lastPlayedAt.get(sound);
    if (prevPlayed !== undefined && ts - prevPlayed < cooldownMs) {
      return false;
    }

    // Do not queue background cues on a context blocked prior to first user gesture.
    if (isPassive && !this.unlocked && this.ctx && this.ctx.state !== 'running') {
      return false;
    }

    this.lastPlayedAt.set(sound, ts);
    return this.schedulePlayback(recipe, ts, !isPassive);
  }

  preview(sound: UISound): boolean {
    if (this.disposed) return false;
    const recipe = SOUND_RECIPES[sound];
    if (!recipe) return false;
    if (!this.prefs.enabled || this.prefs.volume <= 0) return false;

    return this.schedulePlayback(recipe, this.now(), true);
  }

  private pruneDedupe(ts: number): void {
    if (this.dedupeMap.size < 32) return;
    for (const [key, expiresAt] of this.dedupeMap) {
      if (ts >= expiresAt) {
        this.dedupeMap.delete(key);
      }
    }
  }

  private enforceVoiceCaps(recipe: SoundRecipe): void {
    const sameSoundVoices = Array.from(this.activeVoices).filter((v) => v.sound === recipe.id);
    while (sameSoundVoices.length >= recipe.maxConcurrent) {
      const oldest = sameSoundVoices.shift();
      if (oldest) {
        oldest.stop();
        this.activeVoices.delete(oldest);
      }
    }

    while (this.activeVoices.size >= MAX_CONCURRENT_VOICES) {
      const oldest = this.activeVoices.values().next().value as ActiveVoice | undefined;
      if (!oldest) break;
      oldest.stop();
      this.activeVoices.delete(oldest);
    }
  }

  private schedulePlayback(recipe: SoundRecipe, ts: number, userTriggered: boolean): boolean {
    try {
      const validation = validateSoundRecipe(recipe);
      if (!validation.valid) return false;

      const ctx = this.ensureContext();
      if (!ctx || !this.masterGain) return false;

      if (ctx.state !== 'running') {
        if (typeof ctx.resume === 'function') {
          if (userTriggered) {
            void ctx.resume().then(() => {
              if (ctx.state === 'running') {
                this.unlocked = true;
                this.unbindGestureUnlock();
              }
            }).catch(() => {});
          } else {
            return false;
          }
        } else {
          return false;
        }
      } else {
        this.unlocked = true;
      }

      this.syncMasterGain();
      this.enforceVoiceCaps(recipe);

      if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
        return this.playBuffered(ctx, this.masterGain, recipe, ts);
      }
      if (typeof ctx.createOscillator === 'function') {
        return this.playOscillatorFallback(ctx, this.masterGain, recipe, ts);
      }
      return false;
    } catch {
      return false;
    }
  }

  private getOrCreateBuffer(ctx: AudioContext, recipe: SoundRecipe): AudioBuffer {
    const cached = this.bufferCache.get(recipe.id);
    if (cached) return cached;

    const sampleRate = ctx.sampleRate || DEFAULT_SAMPLE_RATE;
    const pcm = renderRecipeToPCM(recipe, sampleRate);
    const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
    if (typeof buffer.copyToChannel === 'function') {
      const copy = new Float32Array(pcm.length);
      copy.set(pcm);
      buffer.copyToChannel(copy, 0);
    } else if (typeof buffer.getChannelData === 'function') {
      buffer.getChannelData(0).set(pcm);
    }
    this.bufferCache.set(recipe.id, buffer);
    return buffer;
  }

  private playBuffered(
    ctx: AudioContext,
    destination: GainNode,
    recipe: SoundRecipe,
    startedAt: number,
  ): boolean {
    const buffer = this.getOrCreateBuffer(ctx, recipe);
    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const voiceGain = ctx.createGain();
    voiceGain.gain.value = 1;
    source.connect(voiceGain);
    voiceGain.connect(destination);

    let cleaned = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      this.activeVoices.delete(voice);
      try {
        source.disconnect();
        voiceGain.disconnect();
      } catch {
        // Ignore nodes already disconnected during teardown
      }
    };

    const voice: ActiveVoice = {
      sound: recipe.id,
      startedAt,
      stop: () => {
        try {
          source.stop();
        } catch {
          // Ignore if already stopped
        }
        cleanup();
      },
    };

    this.activeVoices.add(voice);
    source.onended = cleanup;

    const durationMs = getRecipeDurationMs(recipe);
    fallbackTimer = setTimeout(cleanup, durationMs + 150);
    source.start(ctx.currentTime);
    return true;
  }

  // Fallback oscillator graph used when a minimal browser or test mock lacks createBuffer.
  private playOscillatorFallback(
    ctx: AudioContext,
    destination: GainNode,
    recipe: SoundRecipe,
    startedAt: number,
  ): boolean {
    const nowTime = ctx.currentTime;
    const nodes: AudioNode[] = [];
    const oscs: OscillatorNode[] = [];
    let cleaned = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      this.activeVoices.delete(voice);
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {
          // Ignore
        }
      }
    };

    const voice: ActiveVoice = {
      sound: recipe.id,
      startedAt,
      stop: () => {
        for (const o of oscs) {
          try {
            o.stop();
          } catch {
            // Ignore
          }
        }
        cleanup();
      },
    };

    this.activeVoices.add(voice);

    let maxEnd = nowTime;
    for (const layer of recipe.layers) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = layer.waveform;

      const t0 = nowTime + layer.delayMs / 1000;
      const tAttack = t0 + Math.max(layer.attackSec, 0.001);
      const tEnd = tAttack + layer.decaySec + Math.max(layer.releaseSec, 0.005);
      if (tEnd > maxEnd) maxEnd = tEnd;

      osc.frequency.setValueAtTime(layer.freq, t0);
      if (layer.freqEnd && layer.freqEnd !== layer.freq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, layer.freqEnd), tEnd);
      }

      const peakGain = Math.min(0.4, layer.gain * recipe.gain);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(peakGain, tAttack);
      gain.gain.exponentialRampToValueAtTime(0.0001, tEnd);

      osc.connect(gain);
      gain.connect(destination);
      nodes.push(osc, gain);
      oscs.push(osc);

      if (oscs.length === 1) {
        osc.onended = cleanup;
      }
      osc.start(t0);
      osc.stop(tEnd + 0.01);
    }

    const durationMs = Math.max(50, Math.ceil((maxEnd - nowTime) * 1000));
    timer = setTimeout(cleanup, durationMs + 120);
    return true;
  }

  reloadPreferences(): void {
    this.prefs = this.loadPrefs();
    this.syncMasterGain();
    this.notify();
  }

  resetPreferences(): void {
    this.updatePreferences(() => ({
      ...DEFAULT_SOUND_PREFERENCES,
      categories: { ...DEFAULT_SOUND_PREFERENCES.categories },
    }));
  }

  dispose(): void {
    this.disposed = true;
    this.unbindGestureUnlock();
    const ctxToClose = this.ctx;
    this.teardownContext();
    if (ctxToClose && typeof ctxToClose.close === 'function' && (ctxToClose.state as string) !== 'closed') {
      try {
        void ctxToClose.close();
      } catch {
        // Ignore close errors
      }
    }
    this.lastPlayedAt.clear();
    this.dedupeMap.clear();
    this.listeners.clear();
  }
}

export const soundManager = new SoundEngine();
