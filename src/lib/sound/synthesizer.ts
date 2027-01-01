import type { SoundFilterType, SoundLayerSpec, SoundRecipe } from './types';

export const DEFAULT_SAMPLE_RATE = 44100;
const MAX_SAFE_PEAK = 0.85;

interface BiquadState {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  z1: number;
  z2: number;
}

function createBiquad(
  type: SoundFilterType,
  freq: number,
  q: number,
  sampleRate: number,
): BiquadState {
  const clampedFreq = Math.min(Math.max(freq, 40), sampleRate * 0.45);
  const clampedQ = Math.max(q, 0.25);
  const omega = (2 * Math.PI * clampedFreq) / sampleRate;
  const sinW = Math.sin(omega);
  const cosW = Math.cos(omega);
  const alpha = sinW / (2 * clampedQ);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  if (type === 'lowpass') {
    b0 = (1 - cosW) / 2;
    b1 = 1 - cosW;
    b2 = (1 - cosW) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  }

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
    z1: 0,
    z2: 0,
  };
}

function stepBiquad(state: BiquadState, x: number): number {
  const y = state.b0 * x + state.z1;
  state.z1 = state.b1 * x - state.a1 * y + state.z2;
  state.z2 = state.b2 * x - state.a2 * y;
  return y;
}

// Band-limited 5-harmonic soft triangle avoids Nyquist aliasing on sweeps.
function evalWaveform(waveform: SoundLayerSpec['waveform'], phase: number): number {
  if (waveform === 'sine') {
    return Math.sin(phase);
  }
  const s1 = Math.sin(phase);
  const s3 = Math.sin(3 * phase) / 9;
  const s5 = Math.sin(5 * phase) / 25;
  return (8 / (Math.PI * Math.PI)) * (s1 - s3 + s5);
}

// Deterministic xorshift32 noise keeps offline PCM and browser buffers identical.
function createNoiseGen(seed: number): () => number {
  let state = seed | 0 || 0x13579bdf;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) / 0xffffffff) * 2 - 1;
  };
}

function renderLayerIntoBuffer(
  target: Float32Array,
  layer: SoundLayerSpec,
  sampleRate: number,
  seed: number,
): void {
  const startSample = Math.max(0, Math.round((layer.delayMs / 1000) * sampleRate));
  const attackSamples = Math.max(1, Math.round(Math.max(layer.attackSec, 0.0005) * sampleRate));
  const decaySamples = Math.max(1, Math.round(layer.decaySec * sampleRate));
  const sustainSamples = layer.sustain > 0 ? Math.round(0.015 * sampleRate) : 0;
  const releaseSamples = Math.max(1, Math.round(Math.max(layer.releaseSec, 0.004) * sampleRate));
  const totalSamples = attackSamples + decaySamples + sustainSamples + releaseSamples;

  const filter = layer.filterType && layer.filterFreq
    ? createBiquad(layer.filterType, layer.filterFreq, layer.filterQ ?? 0.9, sampleRate)
    : null;
  const nextNoise = createNoiseGen(seed);
  const noiseMix = Math.min(Math.max(layer.noiseMix ?? 0, 0), 1);

  let carrierPhase = 0;
  let modPhase = 0;
  const fStart = layer.freq;
  const fEnd = layer.freqEnd ?? layer.freq;
  const bodySamples = Math.max(1, attackSamples + decaySamples + sustainSamples);

  for (let i = 0; i < totalSamples; i++) {
    const outIdx = startSample + i;
    if (outIdx >= target.length) break;

    let env = 0;
    if (i < attackSamples) {
      env = (i + 1) / attackSamples;
    } else if (i < attackSamples + decaySamples) {
      const t = (i - attackSamples) / decaySamples;
      // Exponential-like curve settles smoothly toward sustain floor without abrupt knees.
      const curve = Math.pow(1 - t, 1.85);
      env = layer.sustain + (1 - layer.sustain) * curve;
    } else if (i < attackSamples + decaySamples + sustainSamples) {
      env = layer.sustain;
    } else {
      const relPos = i - (attackSamples + decaySamples + sustainSamples);
      const t = Math.min(1, relPos / releaseSamples);
      const startLevel = layer.sustain > 0 ? layer.sustain : 0.08;
      env = startLevel * (1 - t);
    }

    const sweepRatio = Math.min(1, i / bodySamples);
    const instFreq =
      fStart === fEnd
        ? fStart
        : fStart * Math.pow(fEnd / fStart, sweepRatio);

    let modSignal = 0;
    if (layer.fmRatio && layer.fmDepth) {
      const modFreq = instFreq * layer.fmRatio;
      modPhase += (2 * Math.PI * modFreq) / sampleRate;
      const modEnv = Math.exp(-3.2 * (i / totalSamples));
      modSignal = Math.sin(modPhase) * layer.fmDepth * modEnv;
    }

    carrierPhase += (2 * Math.PI * (instFreq + modSignal)) / sampleRate;
    const toneSample = evalWaveform(layer.waveform, carrierPhase);
    const raw =
      noiseMix > 0
        ? toneSample * (1 - noiseMix) + nextNoise() * noiseMix
        : toneSample;

    const filtered = filter ? stepBiquad(filter, raw) : raw;
    target[outIdx] += filtered * env * layer.gain;
  }
}

// Short multi-tap damped feedback delay imparts frosted-glass depth without tail mud.
function applyMicroReverb(
  dry: Float32Array,
  mix: number,
  decaySec: number,
  sampleRate: number,
): Float32Array {
  if (mix <= 0 || decaySec <= 0) return dry;

  const out = new Float32Array(dry.length);
  const tapsMs = [11, 17, 23, 31];
  const tapDelays = tapsMs.map((ms) => Math.max(1, Math.round((ms / 1000) * sampleRate)));
  const tapGains = [0.36, 0.28, 0.21, 0.15];
  const tapBuffers = tapDelays.map((d) => new Float32Array(d));
  const tapIndices = new Int32Array(tapDelays.length);
  const dampState = new Float32Array(tapDelays.length);

  // Decay factor calibrated so tail attenuates cleanly within decaySec.
  const feedbackBase = Math.min(0.55, Math.pow(0.001, 0.024 / Math.max(0.04, decaySec)));

  for (let i = 0; i < dry.length; i++) {
    const x = dry[i];
    let wetSum = 0;

    for (let t = 0; t < tapDelays.length; t++) {
      const buf = tapBuffers[t];
      const idx = tapIndices[t];
      const delayed = buf[idx];
      // Single-pole lowpass damping removes brittle metallic ringing from early reflections.
      dampState[t] = delayed * 0.65 + dampState[t] * 0.35;
      wetSum += dampState[t] * tapGains[t];
      buf[idx] = x + dampState[t] * feedbackBase;
      tapIndices[t] = (idx + 1) % tapDelays[t];
    }

    out[i] = x * (1 - mix * 0.35) + wetSum * mix;
  }

  return out;
}

function finalizePcm(buffer: Float32Array, recipeGain: number, sampleRate: number): Float32Array {
  // Remove residual DC offset via 18Hz single-pole high-pass blocker.
  const rc = 1 / (2 * Math.PI * 18);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);

  let prevX = 0;
  let prevY = 0;
  let peak = 0;

  for (let i = 0; i < buffer.length; i++) {
    const x = buffer[i] * recipeGain;
    const y = alpha * (prevY + x - prevX);
    prevX = x;
    prevY = y;
    buffer[i] = y;
    const abs = Math.abs(y);
    if (abs > peak) peak = abs;
  }

  if (peak > MAX_SAFE_PEAK) {
    const scale = MAX_SAFE_PEAK / peak;
    for (let i = 0; i < buffer.length; i++) {
      buffer[i] *= scale;
    }
  }

  const fadeSamples = Math.min(buffer.length, Math.round(0.004 * sampleRate));
  const fadeStart = buffer.length - fadeSamples;
  for (let i = 0; i < fadeSamples; i++) {
    buffer[fadeStart + i] *= 1 - (i + 1) / fadeSamples;
  }

  return buffer;
}

export function renderRecipeToPCM(
  recipe: SoundRecipe,
  sampleRate: number = DEFAULT_SAMPLE_RATE,
): Float32Array {
  let maxLayerMs = 0;
  for (const layer of recipe.layers) {
    const sustainMs = layer.sustain > 0 ? 15 : 0;
    const endMs =
      layer.delayMs +
      (Math.max(layer.attackSec, 0.0005) + layer.decaySec + Math.max(layer.releaseSec, 0.004)) * 1000 +
      sustainMs;
    if (endMs > maxLayerMs) maxLayerMs = endMs;
  }
  const reverbTailMs = recipe.reverbMix > 0 ? recipe.reverbDecaySec * 1000 : 0;
  const totalSamples = Math.max(64, Math.ceil(((maxLayerMs + reverbTailMs) / 1000) * sampleRate));

  const dry = new Float32Array(totalSamples);
  for (let i = 0; i < recipe.layers.length; i++) {
    renderLayerIntoBuffer(dry, recipe.layers[i], sampleRate, (i + 1) * 7919 + recipe.id.length * 101);
  }

  const wet = applyMicroReverb(dry, recipe.reverbMix, recipe.reverbDecaySec, sampleRate);
  return finalizePcm(wet, recipe.gain, sampleRate);
}
