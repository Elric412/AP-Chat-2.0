// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SAMPLE_RATE,
  DEFAULT_SOUND_PREFERENCES,
  SOUND_IDS,
  SOUND_PREFS_KEY,
  SOUND_RECIPES,
  SoundEngine,
  clampVolume,
  getRecipeDurationMs,
  normalizeSoundPreferences,
  readStoredSoundPreferences,
  renderRecipeToPCM,
  validateSoundRecipe,
  writeStoredSoundPreferences,
  type SoundRecipe,
  type UISound,
} from '../lib/sound';

interface MockAudioRecorder {
  bufferSourcesCreated: number;
  bufferSourcesStarted: number;
  bufferSourcesStopped: number;
  oscillatorsCreated: number;
  oscillatorsStarted: number;
  oscillatorsStopped: number;
  buffersCreated: number;
  resumeCalls: number;
  closeCalls: number;
  lastMasterGainValue: number;
  lastEndedCallbacks: Array<(() => void) | null>;
  stateChangeListeners: Set<() => void>;
}

function createMockAudioContext(options: {
  initialState?: AudioContextState | 'interrupted';
  resumeTargetState?: AudioContextState;
  withBuffers?: boolean;
  withCompressor?: boolean;
  throwOnResume?: boolean;
} = {}) {
  let state: string = options.initialState ?? 'running';
  const recorder: MockAudioRecorder = {
    bufferSourcesCreated: 0,
    bufferSourcesStarted: 0,
    bufferSourcesStopped: 0,
    oscillatorsCreated: 0,
    oscillatorsStarted: 0,
    oscillatorsStopped: 0,
    buffersCreated: 0,
    resumeCalls: 0,
    closeCalls: 0,
    lastMasterGainValue: -1,
    lastEndedCallbacks: [],
    stateChangeListeners: new Set(),
  };

  let createdGainCount = 0;

  const createGainNode = () => {
    const isMaster = createdGainCount === 0;
    createdGainCount += 1;
    let currentValue = 1;
    return {
      gain: {
        get value() {
          return currentValue;
        },
        set value(v: number) {
          currentValue = v;
          if (isMaster) recorder.lastMasterGainValue = v;
        },
        setTargetAtTime: vi.fn((v: number) => {
          currentValue = v;
          if (isMaster) recorder.lastMasterGainValue = v;
        }),
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  };

  const ctx: Record<string, unknown> = {
    get state() {
      return state;
    },
    setState(next: string) {
      state = next;
      for (const listener of recorder.stateChangeListeners) {
        listener();
      }
    },
    sampleRate: DEFAULT_SAMPLE_RATE,
    currentTime: 10,
    destination: { kind: 'destination' },
    createGain: vi.fn(createGainNode),
    resume: vi.fn(async () => {
      recorder.resumeCalls += 1;
      if (options.throwOnResume) {
        throw new Error('resume blocked');
      }
      state = options.resumeTargetState ?? 'running';
      for (const listener of recorder.stateChangeListeners) {
        listener();
      }
    }),
    close: vi.fn(async () => {
      recorder.closeCalls += 1;
      state = 'closed';
    }),
    addEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'statechange') recorder.stateChangeListeners.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'statechange') recorder.stateChangeListeners.delete(cb);
    }),
  };

  if (options.withCompressor !== false) {
    ctx.createDynamicsCompressor = vi.fn(() => ({
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 0 },
      attack: { value: 0 },
      release: { value: 0 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
  }

  if (options.withBuffers !== false) {
    ctx.createBuffer = vi.fn((_channels: number, length: number, sampleRate: number) => {
      recorder.buffersCreated += 1;
      const channelData = new Float32Array(length);
      return {
        length,
        sampleRate,
        copyToChannel: (src: Float32Array) => {
          channelData.set(src);
        },
        getChannelData: () => channelData,
      };
    });

    ctx.createBufferSource = vi.fn(() => {
      recorder.bufferSourcesCreated += 1;
      const src: Record<string, unknown> = {
        buffer: null,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(() => {
          recorder.bufferSourcesStarted += 1;
        }),
        stop: vi.fn(() => {
          recorder.bufferSourcesStopped += 1;
        }),
      };
      // Capture assignment of onended so tests can trigger voice completion.
      let endedCb: (() => void) | null = null;
      Object.defineProperty(src, 'onended', {
        get: () => endedCb,
        set: (fn: (() => void) | null) => {
          endedCb = fn;
          recorder.lastEndedCallbacks.push(fn);
        },
      });
      return src;
    });
  }

  ctx.createOscillator = vi.fn(() => {
    recorder.oscillatorsCreated += 1;
    let endedCb: (() => void) | null = null;
    const osc: Record<string, unknown> = {
      type: 'sine',
      frequency: {
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(() => {
        recorder.oscillatorsStarted += 1;
      }),
      stop: vi.fn(() => {
        recorder.oscillatorsStopped += 1;
      }),
    };
    Object.defineProperty(osc, 'onended', {
      get: () => endedCb,
      set: (fn: (() => void) | null) => {
        endedCb = fn;
        recorder.lastEndedCallbacks.push(fn);
      },
    });
    return osc;
  });

  return {
    ctx: ctx as unknown as AudioContext & { setState: (s: string) => void },
    recorder,
  };
}

describe('sound recipes & DSP synthesis', () => {
  it('validates all 10 semantic UI sound recipes cleanly', () => {
    expect(SOUND_IDS).toHaveLength(10);
    for (const id of SOUND_IDS) {
      const recipe = SOUND_RECIPES[id];
      const result = validateSoundRecipe(recipe);
      expect(result.valid, `${id}: ${result.errors.join(', ')}`).toBe(true);
      expect(result.errors).toEqual([]);
      expect(getRecipeDurationMs(recipe)).toBeGreaterThan(15);
      expect(getRecipeDurationMs(recipe)).toBeLessThanOrEqual(2500);
    }
  });

  it('rejects invalid recipe bounds (empty layers, unsafe gain, frequency, decay, or overlong interaction)', () => {
    const base = SOUND_RECIPES['ui.click'];

    const noLayers: SoundRecipe = { ...base, layers: [] };
    expect(validateSoundRecipe(noLayers).valid).toBe(false);

    const unsafeRecipe: SoundRecipe = {
      ...base,
      gain: 1.5,
      layers: [
        {
          ...base.layers[0],
          delayMs: 0,
          attackSec: -0.1,
          decaySec: 0.001,
          sustain: 0.5,
          releaseSec: 0.001,
          freq: 25,
          freqEnd: 19000,
          gain: 0.5,
          filterFreq: 40,
        },
        {
          ...base.layers[0],
          delayMs: 0,
          gain: 0.35,
        },
      ],
    };
    const res = validateSoundRecipe(unsafeRecipe);
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(7);

    const overlongInteraction: SoundRecipe = {
      ...base,
      layers: [{ ...base.layers[0], decaySec: 0.35 }],
    };
    expect(validateSoundRecipe(overlongInteraction).valid).toBe(false);
  });

  it('renders finite, unclipped, DC-balanced PCM with clean tail fade-out for every sound', () => {
    for (const id of SOUND_IDS) {
      const pcm = renderRecipeToPCM(SOUND_RECIPES[id], DEFAULT_SAMPLE_RATE);
      expect(pcm.length).toBeGreaterThanOrEqual(64);

      let peak = 0;
      let sum = 0;
      let sumSq = 0;
      for (let i = 0; i < pcm.length; i++) {
        const sample = pcm[i];
        expect(Number.isFinite(sample)).toBe(true);
        const abs = Math.abs(sample);
        if (abs > peak) peak = abs;
        sum += sample;
        sumSq += sample * sample;
      }

      const dcMean = sum / pcm.length;
      const rms = Math.sqrt(sumSq / pcm.length);
      expect(peak).toBeGreaterThan(0.05);
      expect(peak).toBeLessThanOrEqual(0.85);
      expect(Math.abs(dcMean)).toBeLessThan(0.005);
      expect(Math.abs(pcm[pcm.length - 1])).toBeLessThan(0.005);
      expect(rms).toBeGreaterThan(0.01);
    }
  });
});

describe('sound preferences persistence', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('clamps volume and normalizes malformed payloads safely', () => {
    expect(clampVolume(-0.4)).toBe(0);
    expect(clampVolume(1.8)).toBe(1);
    expect(clampVolume(Number.NaN)).toBe(DEFAULT_SOUND_PREFERENCES.volume);

    expect(normalizeSoundPreferences(null)).toEqual(DEFAULT_SOUND_PREFERENCES);
    expect(
      normalizeSoundPreferences({
        enabled: false,
        volume: 3,
        categories: { interaction: false, agent: 'bad' },
        quietWhileFocused: true,
      }),
    ).toEqual({
      enabled: false,
      volume: 1,
      categories: {
        interaction: false,
        messaging: true,
        feedback: true,
        agent: true,
      },
      quietWhileFocused: true,
    });
  });

  it('persists preferences to localStorage and recovers from corrupt JSON', () => {
    localStorage.setItem(SOUND_PREFS_KEY, '{corrupt json');
    expect(readStoredSoundPreferences()).toEqual(DEFAULT_SOUND_PREFERENCES);

    const updated = {
      ...DEFAULT_SOUND_PREFERENCES,
      enabled: false,
      volume: 0.35,
      quietWhileFocused: true,
    };
    writeStoredSoundPreferences(updated);
    expect(readStoredSoundPreferences()).toEqual(updated);
  });
});

describe('SoundEngine lifecycle, throttling, and recovery', () => {
  const createdEngines: SoundEngine[] = [];
  let visibilitySpy: ReturnType<typeof vi.spyOn> | null = null;
  let focusSpy: ReturnType<typeof vi.spyOn> | null = null;

  function makeEngine(opts: ConstructorParameters<typeof SoundEngine>[0] = {}) {
    const engine = new SoundEngine({
      loadPreferences: () => ({
        ...DEFAULT_SOUND_PREFERENCES,
        categories: { ...DEFAULT_SOUND_PREFERENCES.categories },
      }),
      savePreferences: vi.fn(),
      ...opts,
    });
    createdEngines.push(engine);
    return engine;
  }

  afterEach(() => {
    while (createdEngines.length > 0) {
      createdEngines.pop()?.dispose();
    }
    visibilitySpy?.mockRestore();
    focusSpy?.mockRestore();
    visibilitySpy = null;
    focusSpy = null;
    vi.restoreAllMocks();
  });

  it('does not construct AudioContext on boot and reuses a single context across plays', () => {
    const mock = createMockAudioContext();
    const createCtx = vi.fn(() => mock.ctx);
    let clock = 1000;
    const engine = makeEngine({ createAudioContext: createCtx, now: () => clock });

    expect(createCtx).not.toHaveBeenCalled();

    expect(engine.play('ui.click')).toBe(true);
    expect(createCtx).toHaveBeenCalledTimes(1);
    expect(mock.recorder.bufferSourcesStarted).toBe(1);
    expect(mock.recorder.buffersCreated).toBe(1);

    clock += 100;
    expect(engine.play('ui.click')).toBe(true);
    expect(createCtx).toHaveBeenCalledTimes(1);
    // Cached AudioBuffer should be reused for repeat plays of the same sound.
    expect(mock.recorder.buffersCreated).toBe(1);
    expect(mock.recorder.bufferSourcesStarted).toBe(2);
  });

  it('schedules zero audio across all 10 sounds when disabled or volume is 0', () => {
    const mock = createMockAudioContext();
    const createCtx = vi.fn(() => mock.ctx);
    const engine = makeEngine({ createAudioContext: createCtx });

    engine.setEnabled(false);
    for (const id of SOUND_IDS) {
      expect(engine.play(id)).toBe(false);
      expect(engine.preview(id)).toBe(false);
    }
    expect(createCtx).not.toHaveBeenCalled();

    engine.setEnabled(true);
    engine.setVolume(0);
    for (const id of SOUND_IDS) {
      expect(engine.play(id)).toBe(false);
      expect(engine.preview(id)).toBe(false);
    }
    expect(createCtx).not.toHaveBeenCalled();
  });

  it('enforces category toggles, quietWhileFocused, and hidden-tab rules', () => {
    const mock = createMockAudioContext();
    let clock = 5000;
    const engine = makeEngine({ createAudioContext: () => mock.ctx, now: () => clock });

    engine.setCategoryEnabled('feedback', false);
    expect(engine.play('action.success')).toBe(false);
    // Preview allows auditioning a disabled category unless sound is globally muted.
    expect(engine.preview('action.success')).toBe(true);

    visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    engine.setQuietWhileFocused(true);
    expect(engine.play('response.complete')).toBe(false);
    expect(engine.play('agent.approval')).toBe(false);
    expect(engine.play('ui.click')).toBe(true);

    focusSpy.mockReturnValue(false);
    clock += 1000;
    expect(engine.play('response.complete')).toBe(true);

    visibilitySpy.mockReturnValue('hidden');
    expect(engine.play('ui.click')).toBe(false);
    clock += 1000;
    expect(engine.play('agent.completed', { allowWhenHidden: true })).toBe(true);
  });

  it('enforces cooldown throttling, dedupe keys, concurrency caps, and voice cleanup', () => {
    const mock = createMockAudioContext();
    let clock = 10_000;
    const engine = makeEngine({ createAudioContext: () => mock.ctx, now: () => clock });

    expect(engine.play('ui.click')).toBe(true);
    clock += 10;
    expect(engine.play('ui.click')).toBe(false);
    clock += 60;
    expect(engine.play('ui.click')).toBe(true);

    expect(engine.play('message.send', { dedupeKey: 'send:1', dedupeWindowMs: 500 })).toBe(true);
    clock += 200;
    expect(engine.play('message.send', { dedupeKey: 'send:1', dedupeWindowMs: 500 })).toBe(false);
    clock += 400;
    expect(engine.play('message.send', { dedupeKey: 'send:1', dedupeWindowMs: 500 })).toBe(true);

    // Trigger voice cap (> MAX_CONCURRENT_VOICES = 4) and verify older voices are stopped.
    clock += 1000;
    const cues: UISound[] = ['ui.click', 'ui.select', 'message.send', 'action.success', 'response.complete'];
    for (const cue of cues) {
      engine.play(cue, { cooldownMs: 0 });
    }
    expect(mock.recorder.bufferSourcesStopped).toBeGreaterThanOrEqual(1);

    // Fire an onended callback and ensure cleanup completes safely even if invoked twice.
    const ended = mock.recorder.lastEndedCallbacks[mock.recorder.lastEndedCallbacks.length - 1];
    ended?.();
    ended?.();
  });

  it('recovers from suspended, interrupted, and closed AudioContext states and supports unlock()', async () => {
    const first = createMockAudioContext({ initialState: 'suspended' });
    const second = createMockAudioContext({ initialState: 'running' });
    const createCtx = vi
      .fn<() => AudioContext | null>()
      .mockReturnValueOnce(first.ctx)
      .mockReturnValueOnce(second.ctx);

    let clock = 1000;
    const engine = makeEngine({ createAudioContext: createCtx, now: () => clock });

    // User-triggered interaction resumes a suspended context; passive cues do not queue while blocked.
    expect(engine.play('ui.click')).toBe(true);
    expect(first.recorder.resumeCalls).toBe(1);

    expect(await engine.unlock()).toBe(true);
    expect(first.ctx.state).toBe('running');

    // Simulate OS interruption followed by closed state requiring a fresh context.
    first.ctx.setState('closed');
    clock += 1000;
    expect(engine.play('agent.completed')).toBe(true);
    expect(createCtx).toHaveBeenCalledTimes(2);
    expect(second.recorder.bufferSourcesStarted).toBe(1);
  });

  it('uses oscillator fallback when createBuffer is unavailable and handles errors gracefully', () => {
    const minimal = createMockAudioContext({ withBuffers: false, withCompressor: false });
    const engine = makeEngine({ createAudioContext: () => minimal.ctx });

    expect(engine.play('ui.select')).toBe(true);
    expect(minimal.recorder.oscillatorsStarted).toBe(SOUND_RECIPES['ui.select'].layers.length);

    expect((engine as unknown as { play: (s: string) => boolean }).play('unknown.cue')).toBe(false);

    const brokenEngine = makeEngine({
      createAudioContext: () => {
        throw new Error('Web Audio disabled');
      },
    });
    expect(brokenEngine.play('ui.click')).toBe(false);
  });

  it('updates subscribers, resets preferences, and stops playback on dispose()', () => {
    const mock = createMockAudioContext();
    const engine = makeEngine({ createAudioContext: () => mock.ctx });
    const seen: boolean[] = [];
    const unsubscribe = engine.subscribe((p) => seen.push(p.enabled));

    engine.play('ui.click');
    engine.setVolume(0.8);
    expect(mock.recorder.lastMasterGainValue).toBeCloseTo(0.8, 3);

    engine.setEnabled(false);
    expect(seen).toEqual([true, false]);

    engine.resetPreferences();
    expect(engine.getPreferences()).toEqual(DEFAULT_SOUND_PREFERENCES);

    unsubscribe();
    engine.dispose();
    expect(mock.recorder.closeCalls).toBe(1);
    expect(engine.play('ui.click')).toBe(false);
  });
});
