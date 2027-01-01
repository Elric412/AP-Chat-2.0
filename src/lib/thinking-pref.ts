import type { InferenceParameters } from '../types/parameters';
import type { ThinkingLevel } from './models';

export const THINKING_STORAGE_KEY = 'composer-thinking';
export const COMPOSER_GATES_EVENT = 'whirl:composer-gates';
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'low';

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'none',
  'low',
  'medium',
  'high',
  'x-high',
];

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

let cachedThinking: ThinkingLevel | null = null;

export function invalidateThinkingCache(): void {
  cachedThinking = null;
}

export function readStoredThinkingLevel(): ThinkingLevel {
  if (cachedThinking !== null) return cachedThinking;
  try {
    const stored = localStorage.getItem(THINKING_STORAGE_KEY);
    cachedThinking = stored !== null && isThinkingLevel(stored) ? stored : DEFAULT_THINKING_LEVEL;
  } catch {
    cachedThinking = DEFAULT_THINKING_LEVEL;
  }
  return cachedThinking;
}

export function writeStoredThinkingLevel(level: ThinkingLevel): void {
  cachedThinking = level;
  try {
    localStorage.setItem(THINKING_STORAGE_KEY, level);
  } catch {
    // Ignore storage quota or private-mode failures.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(COMPOSER_GATES_EVENT));
  }
}

export function thinkingLevelToInference(
  level: ThinkingLevel,
): Pick<InferenceParameters, 'thinkingEnabled' | 'thinkingLevel'> {
  return level === 'none'
    ? { thinkingEnabled: false, thinkingLevel: 'medium' }
    : { thinkingEnabled: true, thinkingLevel: level };
}

export function inferenceToThinkingLevel(
  params: Partial<InferenceParameters>,
): ThinkingLevel | null {
  if (params.thinkingEnabled === false) return 'none';
  if (params.thinkingEnabled === true) {
    if (params.thinkingLevel === 'auto' || !params.thinkingLevel) return 'medium';
    return params.thinkingLevel;
  }
  if (params.thinkingLevel && params.thinkingLevel !== 'auto') {
    return params.thinkingLevel;
  }
  return null;
}

// Non-composer send paths (EmptyState, Regenerate, Comparison) can run before
// Composer submits; fill missing thinking fields from the persisted gate while
// preserving explicit overrides such as thinkingEnabled: false.
export function resolveEffectiveInferenceParams(
  params: Partial<InferenceParameters>,
): Partial<InferenceParameters> {
  if (params.thinkingEnabled !== undefined) return params;
  return {
    ...thinkingLevelToInference(readStoredThinkingLevel()),
    ...params,
  };
}
