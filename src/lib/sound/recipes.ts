import type { SoundRecipe, SoundValidationResult, UISound } from './types';

// Tonal palette anchored on warm C-major pentatonic / suspended fifths (C4-D6)
// so micro-interactions and completion cues share one acoustic family.
export const SOUND_RECIPES: Record<UISound, SoundRecipe> = {
  'ui.click': {
    id: 'ui.click',
    category: 'interaction',
    label: 'Tactile Tap',
    description: 'Ultra-short soft glass-and-key switch transient.',
    whenItPlays: 'Buttons, toolbar actions, and sidebar navigation.',
    cooldownMs: 45,
    maxConcurrent: 2,
    gain: 0.56,
    reverbMix: 0,
    reverbDecaySec: 0,
    layers: [
      {
        waveform: 'sine',
        freq: 290,
        freqEnd: 690,
        delayMs: 0,
        attackSec: 0.001,
        decaySec: 0.024,
        sustain: 0,
        releaseSec: 0.008,
        gain: 0.24,
        fmRatio: 0.5,
        fmDepth: 48,
        filterType: 'lowpass',
        filterFreq: 2400,
        filterQ: 0.9,
      },
      {
        waveform: 'sine',
        freq: 1450,
        freqEnd: 920,
        delayMs: 0,
        attackSec: 0.0005,
        decaySec: 0.011,
        sustain: 0,
        releaseSec: 0.005,
        gain: 0.08,
        noiseMix: 0.28,
        filterType: 'bandpass',
        filterFreq: 1750,
        filterQ: 1.3,
      },
    ],
  },

  'ui.select': {
    id: 'ui.select',
    category: 'interaction',
    label: 'Crisp Selection',
    description: 'Two-part tactile step for toggles and mode switches.',
    whenItPlays: 'Mode selector, toggles, tabs, and option picks.',
    cooldownMs: 60,
    maxConcurrent: 2,
    gain: 0.66,
    reverbMix: 0,
    reverbDecaySec: 0,
    layers: [
      {
        waveform: 'sine',
        freq: 820,
        freqEnd: 1120,
        delayMs: 0,
        attackSec: 0.001,
        decaySec: 0.022,
        sustain: 0,
        releaseSec: 0.007,
        gain: 0.14,
        fmRatio: 0.5,
        fmDepth: 32,
        filterType: 'lowpass',
        filterFreq: 2600,
        filterQ: 0.8,
      },
      {
        waveform: 'sine',
        freq: 659.25,
        delayMs: 24,
        attackSec: 0.002,
        decaySec: 0.062,
        sustain: 0,
        releaseSec: 0.016,
        gain: 0.2,
        fmRatio: 2.0,
        fmDepth: 52,
        filterType: 'lowpass',
        filterFreq: 2800,
        filterQ: 0.9,
      },
    ],
  },

  'message.send': {
    id: 'message.send',
    category: 'messaging',
    label: 'Message Sent',
    description: 'Warm upward glide with soft mechanical anchor.',
    whenItPlays: 'Once when a prompt is accepted and dispatched.',
    cooldownMs: 140,
    maxConcurrent: 2,
    gain: 0.78,
    reverbMix: 0.07,
    reverbDecaySec: 0.12,
    layers: [
      {
        waveform: 'sine',
        freq: 440,
        freqEnd: 720,
        delayMs: 0,
        attackSec: 0.001,
        decaySec: 0.024,
        sustain: 0,
        releaseSec: 0.008,
        gain: 0.14,
        fmRatio: 0.5,
        fmDepth: 40,
        filterType: 'lowpass',
        filterFreq: 2200,
        filterQ: 0.8,
      },
      {
        waveform: 'sine',
        freq: 261.63,
        freqEnd: 392.0,
        delayMs: 6,
        attackSec: 0.004,
        decaySec: 0.105,
        sustain: 0.08,
        releaseSec: 0.035,
        gain: 0.24,
        fmRatio: 1.5,
        fmDepth: 36,
        filterType: 'lowpass',
        filterFreq: 2100,
        filterQ: 0.85,
      },
      {
        waveform: 'sine',
        freq: 783.99,
        delayMs: 32,
        attackSec: 0.004,
        decaySec: 0.082,
        sustain: 0,
        releaseSec: 0.028,
        gain: 0.1,
        fmRatio: 2.0,
        fmDepth: 30,
        filterType: 'lowpass',
        filterFreq: 2900,
        filterQ: 0.8,
      },
    ],
  },

  'message.received': {
    id: 'message.received',
    category: 'messaging',
    label: 'Incoming Reply',
    description: 'Calm open-fifth harmonic cue when a response begins after wait.',
    whenItPlays: 'When a delayed or background assistant reply starts arriving.',
    cooldownMs: 450,
    maxConcurrent: 1,
    gain: 0.76,
    reverbMix: 0.1,
    reverbDecaySec: 0.14,
    layers: [
      {
        waveform: 'sine',
        freq: 392.0,
        delayMs: 0,
        attackSec: 0.005,
        decaySec: 0.11,
        sustain: 0.08,
        releaseSec: 0.04,
        gain: 0.19,
        fmRatio: 2.0,
        fmDepth: 45,
        filterType: 'lowpass',
        filterFreq: 2400,
        filterQ: 0.9,
      },
      {
        waveform: 'sine',
        freq: 587.33,
        delayMs: 48,
        attackSec: 0.006,
        decaySec: 0.16,
        sustain: 0.05,
        releaseSec: 0.05,
        gain: 0.18,
        fmRatio: 2.0,
        fmDepth: 55,
        filterType: 'lowpass',
        filterFreq: 2700,
        filterQ: 0.9,
      },
    ],
  },

  'response.complete': {
    id: 'response.complete',
    category: 'messaging',
    label: 'Response Complete',
    description: 'Settled ascending fifth chime signaling a finished turn.',
    whenItPlays: 'Once when a chat or research response completes.',
    cooldownMs: 500,
    maxConcurrent: 1,
    gain: 0.78,
    reverbMix: 0.12,
    reverbDecaySec: 0.16,
    layers: [
      {
        waveform: 'sine',
        freq: 523.25,
        delayMs: 0,
        attackSec: 0.006,
        decaySec: 0.15,
        sustain: 0.08,
        releaseSec: 0.05,
        gain: 0.21,
        fmRatio: 1.5,
        fmDepth: 40,
        filterType: 'lowpass',
        filterFreq: 2400,
        filterQ: 0.85,
      },
      {
        waveform: 'sine',
        freq: 783.99,
        delayMs: 65,
        attackSec: 0.007,
        decaySec: 0.23,
        sustain: 0.05,
        releaseSec: 0.08,
        gain: 0.19,
        fmRatio: 2.0,
        fmDepth: 45,
        filterType: 'lowpass',
        filterFreq: 2600,
        filterQ: 0.85,
      },
    ],
  },

  'action.success': {
    id: 'action.success',
    category: 'feedback',
    label: 'Action Confirmed',
    description: 'Crisp ascending fourth confirming a workspace action.',
    whenItPlays: 'Copy to clipboard, file export, and save confirmations.',
    cooldownMs: 250,
    maxConcurrent: 1,
    gain: 0.78,
    reverbMix: 0.09,
    reverbDecaySec: 0.13,
    layers: [
      {
        waveform: 'sine',
        freq: 659.25,
        delayMs: 0,
        attackSec: 0.004,
        decaySec: 0.11,
        sustain: 0.06,
        releaseSec: 0.035,
        gain: 0.2,
        fmRatio: 2.0,
        fmDepth: 48,
        filterType: 'lowpass',
        filterFreq: 3000,
        filterQ: 0.9,
      },
      {
        waveform: 'sine',
        freq: 880.0,
        delayMs: 56,
        attackSec: 0.005,
        decaySec: 0.18,
        sustain: 0.04,
        releaseSec: 0.055,
        gain: 0.19,
        fmRatio: 2.0,
        fmDepth: 42,
        filterType: 'lowpass',
        filterFreq: 3200,
        filterQ: 0.85,
      },
    ],
  },

  'action.error': {
    id: 'action.error',
    category: 'feedback',
    label: 'Soft Error',
    description: 'Muted, non-punishing downward wooden-tone cue.',
    whenItPlays: 'Failed actions, validation issues, or stream disconnects.',
    cooldownMs: 350,
    maxConcurrent: 1,
    gain: 0.78,
    reverbMix: 0.06,
    reverbDecaySec: 0.1,
    layers: [
      {
        waveform: 'triangle',
        freq: 293.66,
        freqEnd: 261.63,
        delayMs: 0,
        attackSec: 0.004,
        decaySec: 0.085,
        sustain: 0,
        releaseSec: 0.025,
        gain: 0.21,
        filterType: 'lowpass',
        filterFreq: 1050,
        filterQ: 0.85,
      },
      {
        waveform: 'triangle',
        freq: 220.0,
        freqEnd: 185.0,
        delayMs: 68,
        attackSec: 0.005,
        decaySec: 0.13,
        sustain: 0,
        releaseSec: 0.04,
        gain: 0.23,
        filterType: 'lowpass',
        filterFreq: 950,
        filterQ: 0.85,
      },
    ],
  },

  'agent.completed': {
    id: 'agent.completed',
    category: 'agent',
    label: 'Agent Task Completed',
    description: 'Three-step warm add9 cadence for finished multi-step runs.',
    whenItPlays: 'Once when an Agent or Swarm run finishes and verifies.',
    cooldownMs: 600,
    maxConcurrent: 1,
    gain: 0.86,
    reverbMix: 0.14,
    reverbDecaySec: 0.18,
    layers: [
      {
        waveform: 'sine',
        freq: 523.25,
        delayMs: 0,
        attackSec: 0.005,
        decaySec: 0.14,
        sustain: 0.1,
        releaseSec: 0.05,
        gain: 0.19,
        fmRatio: 1.5,
        fmDepth: 36,
        filterType: 'lowpass',
        filterFreq: 2600,
        filterQ: 0.85,
      },
      {
        waveform: 'sine',
        freq: 659.25,
        delayMs: 68,
        attackSec: 0.005,
        decaySec: 0.15,
        sustain: 0.1,
        releaseSec: 0.05,
        gain: 0.18,
        fmRatio: 2.0,
        fmDepth: 42,
        filterType: 'lowpass',
        filterFreq: 2800,
        filterQ: 0.85,
      },
      {
        waveform: 'sine',
        freq: 783.99,
        freqEnd: 1046.5,
        delayMs: 138,
        attackSec: 0.008,
        decaySec: 0.28,
        sustain: 0.08,
        releaseSec: 0.09,
        gain: 0.18,
        fmRatio: 2.0,
        fmDepth: 38,
        filterType: 'lowpass',
        filterFreq: 3100,
        filterQ: 0.85,
      },
      {
        waveform: 'sine',
        freq: 1174.66,
        delayMs: 185,
        attackSec: 0.012,
        decaySec: 0.24,
        sustain: 0,
        releaseSec: 0.08,
        gain: 0.08,
        fmRatio: 2.0,
        fmDepth: 20,
        filterType: 'lowpass',
        filterFreq: 3200,
        filterQ: 0.8,
      },
    ],
  },

  'agent.approval': {
    id: 'agent.approval',
    category: 'agent',
    label: 'Approval Required',
    description: 'Poised suspended chime asking for user confirmation.',
    whenItPlays: 'When an agent pauses and requests tool approval.',
    cooldownMs: 600,
    maxConcurrent: 1,
    gain: 0.86,
    reverbMix: 0.13,
    reverbDecaySec: 0.16,
    layers: [
      {
        waveform: 'sine',
        freq: 587.33,
        delayMs: 0,
        attackSec: 0.006,
        decaySec: 0.14,
        sustain: 0.08,
        releaseSec: 0.045,
        gain: 0.2,
        fmRatio: 2.5,
        fmDepth: 58,
        filterType: 'lowpass',
        filterFreq: 2700,
        filterQ: 0.9,
      },
      {
        waveform: 'sine',
        freq: 293.66,
        delayMs: 0,
        attackSec: 0.008,
        decaySec: 0.2,
        sustain: 0.06,
        releaseSec: 0.06,
        gain: 0.12,
        filterType: 'lowpass',
        filterFreq: 1400,
        filterQ: 0.8,
      },
      {
        waveform: 'sine',
        freq: 880.0,
        delayMs: 92,
        attackSec: 0.006,
        decaySec: 0.24,
        sustain: 0.06,
        releaseSec: 0.08,
        gain: 0.19,
        fmRatio: 2.5,
        fmDepth: 52,
        filterType: 'lowpass',
        filterFreq: 2900,
        filterQ: 0.9,
      },
    ],
  },

  'agent.failed': {
    id: 'agent.failed',
    category: 'agent',
    label: 'Agent Blocked or Failed',
    description: 'Measured low minor descent distinguishing agent failures.',
    whenItPlays: 'When an Agent or Swarm run fails or fails verification.',
    cooldownMs: 600,
    maxConcurrent: 1,
    gain: 0.82,
    reverbMix: 0.08,
    reverbDecaySec: 0.12,
    layers: [
      {
        waveform: 'triangle',
        freq: 329.63,
        freqEnd: 293.66,
        delayMs: 0,
        attackSec: 0.005,
        decaySec: 0.11,
        sustain: 0,
        releaseSec: 0.03,
        gain: 0.2,
        filterType: 'lowpass',
        filterFreq: 1050,
        filterQ: 0.85,
      },
      {
        waveform: 'triangle',
        freq: 246.94,
        freqEnd: 220.0,
        delayMs: 88,
        attackSec: 0.006,
        decaySec: 0.19,
        sustain: 0.04,
        releaseSec: 0.06,
        gain: 0.21,
        filterType: 'lowpass',
        filterFreq: 920,
        filterQ: 0.85,
      },
      {
        waveform: 'sine',
        freq: 164.81,
        delayMs: 88,
        attackSec: 0.008,
        decaySec: 0.22,
        sustain: 0,
        releaseSec: 0.07,
        gain: 0.15,
        filterType: 'lowpass',
        filterFreq: 680,
        filterQ: 0.8,
      },
    ],
  },
};

export const SOUND_IDS = Object.keys(SOUND_RECIPES) as UISound[];

export function getRecipeDurationMs(recipe: SoundRecipe): number {
  let maxMs = 0;
  for (const layer of recipe.layers) {
    const activeMs =
      layer.delayMs +
      (layer.attackSec + layer.decaySec + layer.releaseSec) * 1000;
    if (activeMs > maxMs) maxMs = activeMs;
  }
  const reverbTailMs = recipe.reverbMix > 0 ? recipe.reverbDecaySec * 1000 : 0;
  return Math.ceil(maxMs + reverbTailMs);
}

export function validateSoundRecipe(recipe: SoundRecipe): SoundValidationResult {
  const errors: string[] = [];

  if (!recipe.layers || recipe.layers.length === 0) {
    errors.push(`${recipe.id}: must define at least one layer`);
    return { valid: false, errors };
  }

  if (recipe.gain <= 0 || recipe.gain > 1) {
    errors.push(`${recipe.id}: master recipe gain ${recipe.gain} must be in (0, 1]`);
  }

  const totalDurationMs = getRecipeDurationMs(recipe);
  if (totalDurationMs <= 0 || totalDurationMs > 2500) {
    errors.push(`${recipe.id}: total duration ${totalDurationMs}ms exceeds bounded UI cap (2500ms)`);
  }

  if (recipe.category === 'interaction' && totalDurationMs > 200) {
    errors.push(`${recipe.id}: interaction sound duration ${totalDurationMs}ms exceeds 200ms cap`);
  }

  let simultaneousGain = 0;
  for (let i = 0; i < recipe.layers.length; i++) {
    const layer = recipe.layers[i];
    const tag = `${recipe.id}.layers[${i}]`;

    if (layer.decaySec < 0.005) {
      errors.push(`${tag}: decaySec (${layer.decaySec}) must be >= 0.005`);
    }
    if (layer.attackSec < 0) {
      errors.push(`${tag}: attackSec (${layer.attackSec}) must be >= 0`);
    }
    if (layer.sustain < 0 || layer.sustain > 1) {
      errors.push(`${tag}: sustain (${layer.sustain}) must be in [0, 1]`);
    }
    if (layer.sustain > 0 && layer.releaseSec < 0.005) {
      errors.push(`${tag}: sustain > 0 requires releaseSec >= 0.005`);
    }
    if (layer.freq < 60 || layer.freq > 12000) {
      errors.push(`${tag}: freq (${layer.freq}) outside UI range [60, 12000]Hz`);
    }
    if (layer.freqEnd !== undefined && (layer.freqEnd < 60 || layer.freqEnd > 12000)) {
      errors.push(`${tag}: freqEnd (${layer.freqEnd}) outside UI range [60, 12000]Hz`);
    }
    if (layer.gain <= 0 || layer.gain > 0.4) {
      errors.push(`${tag}: gain (${layer.gain}) must be in (0, 0.4]`);
    }
    if (layer.filterFreq !== undefined && (layer.filterFreq < 80 || layer.filterFreq > 16000)) {
      errors.push(`${tag}: filterFreq (${layer.filterFreq}) out of range`);
    }
    if (layer.delayMs === 0) {
      simultaneousGain += layer.gain;
    }
  }

  if (simultaneousGain > 0.6) {
    errors.push(`${recipe.id}: simultaneous onset gain ${simultaneousGain.toFixed(2)} exceeds 0.6`);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
