/**
 * One authoritative memory policy snapshot for a logical run.
 *
 * `memoryEnabled === false` wins over every adaptive-intelligence setting, so
 * all automatic memory access and collection is disabled together.
 *
 * User memory preferences (auto-learn, profile injection, deep learning,
 * Dream) are validated into this snapshot. When a caller supplies no explicit
 * snapshot, the conservative defaults apply so a server execution never
 * silently falls back to permissive behaviour.
 */

import { isMemoryLearningEnabled } from './capability';

export interface MemoryPreferences {
  /** Master memory switch. */
  enabled: boolean;
  /** Learn from conversation automatically. */
  autoLearn: boolean;
  /** Let a model propose richer claims in addition to the deterministic detector. */
  deepLearning: boolean;
  /** Inject the user profile alongside task-relevant memory. */
  injectProfile: boolean;
  /** Run consolidation cycles. */
  dreamEnabled: boolean;
  /** Let Dream write higher-order pattern memories. */
  dreamSynthesis: boolean;
  /** Let the user's configured model propose pattern wording. */
  dreamModelSynthesis: boolean;
}

/**
 * Fail-closed default for an execution with no explicit preference snapshot.
 * Read, tool and consent gating still come from `memoryEnabled`; every optional
 * learning/injection/Dream capability stays off until the user grants it.
 */
export const CONSERVATIVE_MEMORY_PREFERENCES: MemoryPreferences = Object.freeze({
  enabled: true,
  autoLearn: false,
  deepLearning: false,
  injectProfile: false,
  dreamEnabled: false,
  dreamSynthesis: false,
  dreamModelSynthesis: false,
});

function readBoolean(value: unknown, fallback: boolean): boolean {
  return value === true ? true : value === false ? false : fallback;
}

/**
 * Validate untrusted preference input and clamp it into a coherent snapshot.
 *
 * Unknown or malformed values fall back to the conservative default. Dependent
 * capabilities can never be enabled above their prerequisites: deep learning
 * needs auto-learn; profile injection needs memory; Dream synthesis needs Dream,
 * which needs memory.
 */
export function sanitizeMemoryPreferences(
  input: unknown,
  fallback: MemoryPreferences = CONSERVATIVE_MEMORY_PREFERENCES,
): MemoryPreferences {
  const record = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const enabled = readBoolean(record.enabled, fallback.enabled);
  const autoLearn = enabled && readBoolean(record.autoLearn, fallback.autoLearn);
  const deepLearning = enabled && autoLearn && readBoolean(record.deepLearning, fallback.deepLearning);
  const injectProfile = enabled && readBoolean(record.injectProfile, fallback.injectProfile);
  const dreamEnabled = enabled && readBoolean(record.dreamEnabled, fallback.dreamEnabled);
  const dreamSynthesis = enabled && dreamEnabled && readBoolean(record.dreamSynthesis, fallback.dreamSynthesis);
  const dreamModelSynthesis = enabled && dreamEnabled && dreamSynthesis
    && readBoolean(record.dreamModelSynthesis, fallback.dreamModelSynthesis);
  return {
    enabled,
    autoLearn,
    deepLearning,
    injectProfile,
    dreamEnabled,
    dreamSynthesis,
    dreamModelSynthesis,
  };
}

/**
 * Versioned, immutable snapshot of effective user memory preferences.
 *
 * Travels from the authoritative source (browser store or explicit caller)
 * through durable run creation, execution contracts, child attenuation, and
 * server enforcement. Unknown or malformed inputs fail closed to
 * `CONSERVATIVE_MEMORY_PREFERENCES` instead of silently enabling learning,
 * profile injection, or Dream.
 */
export const MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION = 1;
export const MEMORY_POLICY_VERSION = 'memory-policy/1';

export type MemoryPolicySource =
  | 'browser-store'
  | 'explicit'
  | 'server-default'
  | 'migrated-legacy'
  | 'attenuated';

export interface MemoryPolicySnapshot extends MemoryPreferences {
  readonly schemaVersion: typeof MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION;
  readonly policyVersion: typeof MEMORY_POLICY_VERSION;
  readonly source: MemoryPolicySource;
  readonly capturedAt: number;
}

const VALID_POLICY_SOURCES: ReadonlySet<string> = new Set<MemoryPolicySource>([
  'browser-store',
  'explicit',
  'server-default',
  'migrated-legacy',
  'attenuated',
]);

export const DISABLED_MEMORY_PREFERENCES: MemoryPreferences = Object.freeze({
  enabled: false,
  autoLearn: false,
  deepLearning: false,
  injectProfile: false,
  dreamEnabled: false,
  dreamSynthesis: false,
  dreamModelSynthesis: false,
});

export function isMemoryPolicySnapshot(value: unknown): value is MemoryPolicySnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION
    && r.policyVersion === MEMORY_POLICY_VERSION
    && typeof r.source === 'string'
    && VALID_POLICY_SOURCES.has(r.source)
    && typeof r.capturedAt === 'number'
    && Number.isFinite(r.capturedAt)
    && typeof r.enabled === 'boolean'
    && typeof r.autoLearn === 'boolean'
    && typeof r.deepLearning === 'boolean'
    && typeof r.injectProfile === 'boolean'
    && typeof r.dreamEnabled === 'boolean'
    && typeof r.dreamSynthesis === 'boolean'
    && typeof r.dreamModelSynthesis === 'boolean'
  );
}

export function memoryPreferencesFromSnapshot(snapshot: MemoryPolicySnapshot): MemoryPreferences {
  return {
    enabled: snapshot.enabled,
    autoLearn: snapshot.autoLearn,
    deepLearning: snapshot.deepLearning,
    injectProfile: snapshot.injectProfile,
    dreamEnabled: snapshot.dreamEnabled,
    dreamSynthesis: snapshot.dreamSynthesis,
    dreamModelSynthesis: snapshot.dreamModelSynthesis,
  };
}

export function createMemoryPolicySnapshot(
  input?: unknown,
  options?: {
    source?: MemoryPolicySource;
    capturedAt?: number;
    fallback?: MemoryPreferences;
    masterEnabled?: boolean;
  },
): MemoryPolicySnapshot {
  const fallback = options?.fallback ?? CONSERVATIVE_MEMORY_PREFERENCES;
  const sanitized = options?.masterEnabled === false
    ? DISABLED_MEMORY_PREFERENCES
    : sanitizeMemoryPreferences(input, fallback);
  const effective: MemoryPreferences = sanitized.enabled
    ? sanitized
    : DISABLED_MEMORY_PREFERENCES;
  const capturedAt = typeof options?.capturedAt === 'number' && Number.isFinite(options.capturedAt)
    ? options.capturedAt
    : Date.now();
  return Object.freeze({
    schemaVersion: MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION,
    policyVersion: MEMORY_POLICY_VERSION,
    source: options?.source ?? 'explicit',
    capturedAt,
    enabled: effective.enabled,
    autoLearn: effective.autoLearn,
    deepLearning: effective.deepLearning,
    injectProfile: effective.injectProfile,
    dreamEnabled: effective.dreamEnabled,
    dreamSynthesis: effective.dreamSynthesis,
    dreamModelSynthesis: effective.dreamModelSynthesis,
  });
}

export function parseMemoryPolicySnapshot(
  raw: unknown,
  options?: {
    masterEnabled?: boolean;
    fallback?: MemoryPreferences;
    capturedAt?: number;
  },
): MemoryPolicySnapshot {
  const masterEnabled = options?.masterEnabled;
  const fallback = options?.fallback ?? CONSERVATIVE_MEMORY_PREFERENCES;
  const capturedAt = typeof options?.capturedAt === 'number' && Number.isFinite(options.capturedAt)
    ? options.capturedAt
    : Date.now();

  if (masterEnabled === false) {
    return createMemoryPolicySnapshot(DISABLED_MEMORY_PREFERENCES, {
      source: isMemoryPolicySnapshot(raw) ? raw.source : raw && typeof raw === 'object' ? 'migrated-legacy' : 'server-default',
      capturedAt: isMemoryPolicySnapshot(raw) ? raw.capturedAt : capturedAt,
      masterEnabled: false,
    });
  }

  if (isMemoryPolicySnapshot(raw)) {
    return createMemoryPolicySnapshot(raw, {
      source: raw.source,
      capturedAt: raw.capturedAt,
      fallback,
      masterEnabled,
    });
  }

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if ('schemaVersion' in rec && rec.schemaVersion !== MEMORY_POLICY_SNAPSHOT_SCHEMA_VERSION) {
      return createMemoryPolicySnapshot(CONSERVATIVE_MEMORY_PREFERENCES, {
        source: 'server-default',
        capturedAt,
        fallback: CONSERVATIVE_MEMORY_PREFERENCES,
        masterEnabled,
      });
    }
    return createMemoryPolicySnapshot(raw, {
      source: 'migrated-legacy',
      capturedAt,
      fallback,
      masterEnabled,
    });
  }

  return createMemoryPolicySnapshot(fallback, {
    source: 'server-default',
    capturedAt,
    fallback,
    masterEnabled,
  });
}

export function captureBrowserMemoryPolicySnapshot(
  store: {
    memoryEnabled?: boolean;
    memoryAutoLearn?: boolean;
    memoryDeepLearning?: boolean;
    memoryInjectProfile?: boolean;
    memoryDreamEnabled?: boolean;
    memoryDreamSynthesis?: boolean;
    memoryDreamModelSynthesis?: boolean;
  },
  capturedAt = Date.now(),
  userId?: string,
): MemoryPolicySnapshot {
  const enabled = store.memoryEnabled !== false && isMemoryLearningEnabled(userId);
  const autoLearn = enabled && store.memoryAutoLearn !== false;
  const deepLearning = enabled && autoLearn && store.memoryDeepLearning === true;
  const injectProfile = enabled && store.memoryInjectProfile !== false;
  const dreamEnabled = enabled && store.memoryDreamEnabled !== false;
  const dreamSynthesis = enabled && dreamEnabled && store.memoryDreamSynthesis !== false;
  const dreamModelSynthesis = enabled && dreamEnabled && dreamSynthesis && store.memoryDreamModelSynthesis === true;
  return createMemoryPolicySnapshot(
    {
      enabled,
      autoLearn,
      deepLearning,
      injectProfile,
      dreamEnabled,
      dreamSynthesis,
      dreamModelSynthesis,
    },
    { source: 'browser-store', capturedAt, masterEnabled: enabled },
  );
}

export function attenuateMemoryPolicySnapshot(
  parent: MemoryPolicySnapshot,
  child?: Partial<MemoryPreferences>,
  capturedAt = Date.now(),
): MemoryPolicySnapshot {
  if (!child) {
    return createMemoryPolicySnapshot(parent, {
      source: 'attenuated',
      capturedAt,
      masterEnabled: parent.enabled,
    });
  }
  const enabled = parent.enabled && (child.enabled !== false);
  const autoLearn = enabled && parent.autoLearn && (child.autoLearn ?? parent.autoLearn);
  const deepLearning = enabled && autoLearn && parent.deepLearning && (child.deepLearning ?? parent.deepLearning);
  const injectProfile = enabled && parent.injectProfile && (child.injectProfile ?? parent.injectProfile);
  const dreamEnabled = enabled && parent.dreamEnabled && (child.dreamEnabled ?? parent.dreamEnabled);
  const dreamSynthesis = enabled && dreamEnabled && parent.dreamSynthesis && (child.dreamSynthesis ?? parent.dreamSynthesis);
  const dreamModelSynthesis = enabled && dreamEnabled && dreamSynthesis && parent.dreamModelSynthesis
    && (child.dreamModelSynthesis ?? parent.dreamModelSynthesis);
  return createMemoryPolicySnapshot(
    {
      enabled,
      autoLearn,
      deepLearning,
      injectProfile,
      dreamEnabled,
      dreamSynthesis,
      dreamModelSynthesis,
    },
    { source: 'attenuated', capturedAt, masterEnabled: enabled },
  );
}

export interface MemoryPolicy {
  recallAllowed: boolean;
  contextInjectionAllowed: boolean;
  memoryToolsAllowed: boolean;
  writesAllowed: boolean;
  compactionWritesAllowed: boolean;
  learnedMemoryAllowed: boolean;
  experienceCollectionAllowed: boolean;
  lessonExtractionAllowed: boolean;
  personalizedRsiAllowed: boolean;
  /** Automatic turn learning (user setting). */
  autoLearnAllowed: boolean;
  /** Profile injection alongside recalled memories (user setting). */
  profileInjectionAllowed: boolean;
  /** Model-assisted deep extraction (user setting, requires auto-learn). */
  deepLearningAllowed: boolean;
  /** Dream consolidation (user setting). */
  dreamAllowed: boolean;
  /** Dream higher-order synthesis (user setting, requires Dream). */
  dreamSynthesisAllowed: boolean;
  /** Model-assisted Dream wording (user setting, requires synthesis). */
  dreamModelSynthesisAllowed: boolean;
}

export function resolveMemoryEnabled(value: unknown, fallback = true): boolean {
  if (value === true) return true;
  if (value === false) return false;
  return fallback;
}

export function memoryPolicyFor(
  memoryEnabled: boolean | undefined,
  preferences?: unknown,
  userId?: string,
): MemoryPolicy {
  const masterEnabled = resolveMemoryEnabled(memoryEnabled, true) && isMemoryLearningEnabled(userId);
  const snapshot = parseMemoryPolicySnapshot(preferences, {
    masterEnabled,
    fallback: CONSERVATIVE_MEMORY_PREFERENCES,
  });
  const enabled = masterEnabled && snapshot.enabled;
  const autoLearn = enabled && snapshot.autoLearn;
  const injectProfile = enabled && snapshot.injectProfile;
  const deepLearning = enabled && autoLearn && snapshot.deepLearning;
  const dream = enabled && snapshot.dreamEnabled;
  const dreamSynthesis = dream && snapshot.dreamSynthesis;
  const dreamModelSynthesis = dreamSynthesis && snapshot.dreamModelSynthesis;
  return {
    recallAllowed: enabled,
    contextInjectionAllowed: enabled,
    memoryToolsAllowed: enabled,
    writesAllowed: enabled,
    compactionWritesAllowed: enabled,
    learnedMemoryAllowed: enabled,
    experienceCollectionAllowed: enabled,
    lessonExtractionAllowed: enabled,
    personalizedRsiAllowed: enabled,
    autoLearnAllowed: autoLearn,
    profileInjectionAllowed: injectProfile,
    deepLearningAllowed: deepLearning,
    dreamAllowed: dream,
    dreamSynthesisAllowed: dreamSynthesis,
    dreamModelSynthesisAllowed: dreamModelSynthesis,
  };
}

export function memoryPolicyFromRunConfig(config: {
  memoryEnabled?: unknown;
  adaptiveIntelligenceEnabled?: unknown;
  memoryPreferences?: unknown;
  memoryPolicySnapshot?: unknown;
}, userId?: string): MemoryPolicy {
  const memoryEnabled = resolveMemoryEnabled(config.memoryEnabled, true) && isMemoryLearningEnabled(userId);
  const adaptiveEnabled = resolveMemoryEnabled(config.adaptiveIntelligenceEnabled, true);
  const source = config.memoryPolicySnapshot !== undefined
    ? config.memoryPolicySnapshot
    : config.memoryPreferences;
  const base = memoryPolicyFor(memoryEnabled, source);
  const learned = base.recallAllowed && adaptiveEnabled;
  return {
    ...base,
    learnedMemoryAllowed: learned,
    experienceCollectionAllowed: learned,
    lessonExtractionAllowed: learned,
    personalizedRsiAllowed: learned,
  };
}

/** Structural settings shape accepted by MemoryService. */
export interface MemorySettingsFromPolicy {
  enabled: boolean;
  autoLearn: boolean;
  deepLearning: boolean;
  injectProfile: boolean;
  dreamEnabled: boolean;
  dreamSynthesis: boolean;
  dreamModelSynthesis: boolean;
}

/** Project one validated policy snapshot onto the memory service settings. */
export function memorySettingsFromPolicy(policy: MemoryPolicy): MemorySettingsFromPolicy {
  return {
    enabled: policy.recallAllowed,
    autoLearn: policy.autoLearnAllowed,
    deepLearning: policy.deepLearningAllowed,
    injectProfile: policy.profileInjectionAllowed,
    dreamEnabled: policy.dreamAllowed,
    dreamSynthesis: policy.dreamSynthesisAllowed,
    dreamModelSynthesis: policy.dreamModelSynthesisAllowed,
  };
}
