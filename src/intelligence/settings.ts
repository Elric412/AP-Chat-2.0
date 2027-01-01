/**
 * User-facing intelligence settings.
 *
 * Stored like the app's other preferences (a guarded localStorage key), and
 * read by both surfaces. The server runtime receives its settings from the
 * run config, so a hosted deployment can apply policy centrally instead of
 * trusting a browser value.
 */

/**
 * Autonomy level for RSI-X. The backend enforces this: a mode can never claim
 * more authority than `rsixAutonomyPermissions()` grants.
 */
import { isRsiAutonomyMode } from './rsi/triggers';

export type RsiAutonomyMode = 'observe' | 'suggest' | 'controlled_adaptive' | 'research';

export interface IntelligenceSettings {
  /** Collect experiences and learn lessons/procedures/facts. */
  learning: boolean;
  /** 'auto' decides from measured context pressure; 'always' forces RLM. */
  rlm: 'auto' | 'off' | 'always';
  /** Run diagnosis + candidate evaluation after enough new experience. */
  rsi: boolean;
  /** Learn and inject continual-harness entries (prompts, memories, skills). */
  continual: boolean;
  /** Offer programmatic tool calling: one JS program over the run's tools. */
  ptc: boolean;
  /** Expose the agent roster and messaging tools to delegated agents. */
  orchestration: boolean;
  /** Persist goals, surface heartbeats and report context pressure. */
  longRun: boolean;
  /** Low-risk prompt guidance promotes itself when the held-out test passes. */
  rsiAutoPromoteLowRisk: boolean;
  /** Medium-risk changes (thresholds, retry timing) still need approval. */
  rsiAutoPromoteMediumRisk: boolean;
  /** How much autonomy RSI-X may exercise; enforced in the backend. */
  rsiAutonomyMode: RsiAutonomyMode;
  rlmMaxDepth: number;
  rlmMaxCalls: number;
  rlmMaxModelCalls: number;
  rlmMaxCostUsd: number;
  /** Cells a single ptc_run program may execute. */
  ptcMaxCells: number;
  /** Tool calls a single ptc_run program may make. */
  ptcMaxToolCalls: number;
}

export const DEFAULT_INTELLIGENCE_SETTINGS: IntelligenceSettings = {
  learning: true,
  rlm: 'auto',
  rsi: true,
  continual: true,
  ptc: true,
  orchestration: true,
  longRun: true,
  rsiAutoPromoteLowRisk: true,
  rsiAutoPromoteMediumRisk: false,
  rsiAutonomyMode: 'controlled_adaptive',
  rlmMaxDepth: 2,
  rlmMaxCalls: 16,
  rlmMaxModelCalls: 6,
  rlmMaxCostUsd: 0.5,
  ptcMaxCells: 8,
  ptcMaxToolCalls: 40,
};

const SETTINGS_KEY = 'ap-chat:intelligence-settings';

interface StringStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function storage(): StringStorage | null {
  try {
    return (globalThis as unknown as { localStorage?: StringStorage }).localStorage ?? null;
  } catch {
    return null;
  }
}

export function getIntelligenceSettings(): IntelligenceSettings {
  const store = storage();
  if (!store) return { ...DEFAULT_INTELLIGENCE_SETTINGS };
  try {
    const raw = store.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_INTELLIGENCE_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<IntelligenceSettings>;
    return clampSettings({ ...DEFAULT_INTELLIGENCE_SETTINGS, ...parsed });
  } catch {
    return { ...DEFAULT_INTELLIGENCE_SETTINGS };
  }
}

export function saveIntelligenceSettings(patch: Partial<IntelligenceSettings>): IntelligenceSettings {
  const next = clampSettings({ ...getIntelligenceSettings(), ...patch });
  const store = storage();
  if (store) {
    try {
      store.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      // A failed preference write must not break the app.
    }
  }
  return next;
}

export function clampSettings(settings: IntelligenceSettings): IntelligenceSettings {
  // An unreadable stored value must not silently grant elevated autonomy.
  const mode: RsiAutonomyMode = isRsiAutonomyMode(settings.rsiAutonomyMode)
    ? settings.rsiAutonomyMode
    : 'observe';
  return {
    ...settings,
    rsiAutonomyMode: mode,
    rlmMaxDepth: Math.min(3, Math.max(1, Math.round(settings.rlmMaxDepth))),
    rlmMaxCalls: Math.min(64, Math.max(4, Math.round(settings.rlmMaxCalls))),
    rlmMaxModelCalls: Math.min(16, Math.max(1, Math.round(settings.rlmMaxModelCalls))),
    rlmMaxCostUsd: Math.min(20, Math.max(0, Number(settings.rlmMaxCostUsd) || 0)),
    ptcMaxCells: Math.min(24, Math.max(1, Math.round(settings.ptcMaxCells))),
    ptcMaxToolCalls: Math.min(120, Math.max(2, Math.round(settings.ptcMaxToolCalls))),
  };
}
