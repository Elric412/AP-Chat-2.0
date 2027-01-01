import type { StateCreator } from 'zustand';
import type { ThemeMode, ResolvedTheme, DensityMode } from '../types/ui';
import type { AnimSpeed } from '../lib/motion';
import type { InferenceParameters } from '../types/parameters';
import type { ContextConfig, ContextStrategy } from '../engine/context-engine';
import type { CompactionReport } from '../context/policy';
import { DEFAULT_CONTEXT_CONFIG } from '../engine/context-engine';
import type { ProfileMode } from '../profiles/adaptive/types';
import {
  readInteractionMode,
  writeInteractionMode,
  readResearchDepth,
  writeResearchDepth,
  type InteractionMode,
  type ResearchDepth,
} from '../lib/interaction-modes';
import { DEFAULT_MODEL_ID, findModel } from '../constants/model-registry';
import { AUTOMATIC_TIME_ZONE, isSupportedTimeZone } from '../lib/time-zone';
import {
  inferenceToThinkingLevel,
  readStoredThinkingLevel,
  thinkingLevelToInference,
  writeStoredThinkingLevel,
} from '../lib/thinking-pref';
import {
  isMemoryLearningEnabled,
  setMemoryLearningEnabled,
} from '../memory/capability';

export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface ContextUsageView {
  modelKey: string;
  usableWindow: number;
  totalTokens: number;
  pressure: number;
  byKind: Record<string, number>;
  warnings: readonly string[];
  capturedAt: number;
}

export type WorkspaceView =
  | 'root'
  | 'agent-profile'
  | 'inspect'
  | 'compare'
  | 'swarm'
  | 'parameters'
  | 'memory'
  | 'session-log'
  | 'orbs'
  | 'workspace';

export interface UISlice {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  density: DensityMode;
  animSpeed: AnimSpeed;
  /** IANA zone the greeting follows, or `auto` for the device zone. */
  timeZone: string;
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;
  canvasOpen: boolean;
  /** Composer interaction mode: what the next turn is, not how strong the model is. */
  interactionMode: InteractionMode;
  /** Research turns only: the engine profile the composer requests. */
  researchDepth: ResearchDepth;
  /** Message whose execution inspector (terminal) is expanded, if any. */
  executionTerminalMessageId: string | null;
  focusMode: boolean;
  paramDrawerOpen: boolean;
  selectedModelId: string;
  /** Adaptive task routing vs explicit manual profile selection. */
  profileMode: ProfileMode;
  /** The agent profile chosen for new turns in manual mode. A preference, never a grant. */
  selectedProfileId: string;
  /** Temporary per-conversation profile pins that do not change global adaptive mode. */
  taskProfileOverrides: Record<string, string | null>;
  /** Selected runId in Workspace Inspect, or null for the active/most recent run. */
  selectedInspectRunId: string | null;
  /**
   * ONLY the values the user explicitly chose. Unset keys mean "use the
   * selected model's declared default", so the registry stays authoritative
   * instead of being shadowed by the app's generic defaults.
   */
  inferenceParams: Partial<InferenceParameters>;
  contextConfig: ContextConfig;
  webSearchEnabled: boolean;
  autoSaveStatus: AutoSaveStatus;

  setTheme: (theme: ThemeMode) => void;
  setResolvedTheme: (resolved: ResolvedTheme) => void;
  setDensity: (density: DensityMode) => void;
  setAnimSpeed: (speed: AnimSpeed) => void;
  setTimeZone: (timeZone: string) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleCanvas: () => void;
  setCanvasOpen: (open: boolean) => void;
  setInteractionMode: (mode: InteractionMode) => void;
  setResearchDepth: (depth: ResearchDepth) => void;
  setExecutionTerminalMessageId: (id: string | null) => void;
  toggleFocusMode: () => void;
  setParamDrawerOpen: (open: boolean) => void;
  setSelectedModelId: (id: string) => void;
  setProfileMode: (mode: ProfileMode) => void;
  setSelectedProfileId: (id: string) => void;
  setTaskProfileOverride: (conversationId: string, profileId: string | null) => void;
  clearTaskProfileOverride: (conversationId: string) => void;
  setSelectedInspectRunId: (runId: string | null) => void;
  setInferenceParams: (params: Partial<InferenceParameters>) => void;
  setContextConfig: (config: Partial<ContextConfig>) => void;



  // Phase 1-5 UI states and options
  workspaceOpen: boolean;
  workspaceView: WorkspaceView;
  sessionLogOpen: boolean;
  memoryDrawerOpen: boolean;
  compactionDrawerOpen: boolean;
  spillModalTarget: { id: string; chars: number; toolName?: string } | null;

  memoryEnabled: boolean;
  memoryMaxChars: number;
  /** Learn from conversations automatically (deterministic extraction). */
  memoryAutoLearn: boolean;
  /** Let the model propose richer memories in addition to the detector. */
  memoryDeepLearning: boolean;
  /** Inject the derived user profile with each turn's memory block. */
  memoryInjectProfile: boolean;
  /** Background consolidation: merge, supersede, derive patterns. */
  memoryDreamEnabled: boolean;
  /** Allow Dream to write higher-order pattern memories. */
  memoryDreamSynthesis: boolean;
  /** Let Dream use the configured model to propose pattern wording (validated). */
  memoryDreamModelSynthesis: boolean;
  skillLoadingMode: 'progressive' | 'inline';
  compactionEnabled: boolean;
  compactionMaxSummaryTokens: number;
  /** User focus instructions applied to the next compaction. */
  compactionFocusInstructions: string;
  /** Latest compaction report from a run or the manual compact action. */
  lastCompactionReport: CompactionReport | null;
  /** Latest context usage snapshot from the active run. */
  contextUsage: ContextUsageView | null;
  /** Manual compact request consumed by the next local turn. */
  manualCompactionRequest: { conversationId: string; focusInstructions: string[]; keepRecentMessages?: number; requestedAt: number } | null;
  setCompactionFocusInstructions: (instructions: string) => void;
  setLastCompactionReport: (report: CompactionReport | null) => void;
  setContextUsage: (usage: ContextUsageView | null) => void;
  requestManualCompaction: (request: { conversationId: string; focusInstructions: string[]; keepRecentMessages?: number }) => void;
  clearManualCompaction: () => void;

  setContextStrategy: (strategy: ContextStrategy) => void;
  setWebSearchEnabled: (enabled: boolean) => void;
  toggleWebSearch: () => void;
  setAutoSaveStatus: (status: AutoSaveStatus) => void;

  setWorkspaceOpen: (open: boolean) => void;
  setWorkspaceView: (view: WorkspaceView) => void;
  openWorkspaceView: (view: WorkspaceView) => void;
  setSessionLogOpen: (open: boolean) => void;
  setMemoryDrawerOpen: (open: boolean) => void;
  setCompactionDrawerOpen: (open: boolean) => void;
  setSpillModalTarget: (target: { id: string; chars: number; toolName?: string } | null) => void;
  setMemoryEnabled: (enabled: boolean) => void;
  setMemoryMaxChars: (chars: number) => void;
  setMemoryAutoLearn: (enabled: boolean) => void;
  setMemoryDeepLearning: (enabled: boolean) => void;
  setMemoryInjectProfile: (enabled: boolean) => void;
  setMemoryDreamEnabled: (enabled: boolean) => void;
  setMemoryDreamSynthesis: (enabled: boolean) => void;
  setMemoryDreamModelSynthesis: (enabled: boolean) => void;
  setSkillLoadingMode: (mode: 'progressive' | 'inline') => void;
  setCompactionEnabled: (enabled: boolean) => void;
  setCompactionMaxSummaryTokens: (tokens: number) => void;
  activeStudioProjectId: string | null;
  setActiveStudioProjectId: (id: string | null) => void;
}

const STORAGE_KEYS = {
  theme: 'byok-theme',
  density: 'byok-density',
  animSpeed: 'byok-anim-speed',
  model: 'byok-selected-model',
  profile: 'byok-selected-profile',
  profileMode: 'byok-profile-mode',
  timeZone: 'byok-time-zone',
} as const;

function getStoredProfile(): string {
  try {
    return localStorage.getItem(STORAGE_KEYS.profile) || 'general';
  } catch {
    return 'general';
  }
}

function getStoredProfileMode(): ProfileMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.profileMode);
    if (stored === 'manual' || stored === 'adaptive') return stored;
  } catch { /* noop */ }
  return 'adaptive';
}

function getStoredTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.theme);
    if (stored === 'dark' || stored === 'light' || stored === 'system') return stored;
  } catch { /* noop */ }
  return 'dark';
}

function getStoredDensity(): DensityMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.density);
    if (stored === 'compact' || stored === 'comfortable' || stored === 'spacious') return stored;
  } catch { /* noop */ }
  return 'comfortable';
}

function getStoredAnimSpeed(): AnimSpeed {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.animSpeed);
    if (stored === 'instant' || stored === 'fast' || stored === 'normal' || stored === 'relaxed') return stored;
  } catch { /* noop */ }
  return 'normal';
}

function getStoredTimeZone(): string {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.timeZone);
    if (isSupportedTimeZone(stored)) return stored;
  } catch { /* noop */ }
  return AUTOMATIC_TIME_ZONE;
}

function getStoredModel(): string {
  try {
    const stored =
      localStorage.getItem(STORAGE_KEYS.model) ||
      localStorage.getItem('whirl:model') ||
      localStorage.getItem('composer-model');
    if (stored) {
      if (stored === 'Fast' || stored === 'Auto') return DEFAULT_MODEL_ID;
      if (stored === 'Heavy') return 'gemini-3.1-pro-preview';
      if (stored === 'Max') return 'gemini-4-argon';
      if (stored === 'Image') return 'gemini-nano-banana-2.1';
      // A model can be retired while a conversation still points at it. Loading
      // its id back into the store would make every later send fail, so an
      // unknown id hydrates as the default instead.
      return findModel(stored) ? stored : DEFAULT_MODEL_ID;
    }
  } catch { /* noop */ }
  return DEFAULT_MODEL_ID;
}

function getStoredWebSearchEnabled(): boolean {
  try {
    const stored = localStorage.getItem('byok-web-search-enabled');
    return stored !== null ? stored === 'true' : true;
  } catch {
    return true;
  }
}

export const createUISlice: StateCreator<UISlice, [['zustand/immer', never]], [], UISlice> = (set) => ({
  theme: getStoredTheme(),
  resolvedTheme: getStoredTheme() === 'system' ? 'dark' : (getStoredTheme() as ResolvedTheme),
  density: getStoredDensity(),
  animSpeed: getStoredAnimSpeed(),
  timeZone: getStoredTimeZone(),
  sidebarOpen: true,
  sidebarCollapsed: false,
  canvasOpen: false,
  interactionMode: readInteractionMode(),
  researchDepth: readResearchDepth(),
  executionTerminalMessageId: null,
  focusMode: false,
  paramDrawerOpen: false,
  selectedModelId: getStoredModel(),
  profileMode: getStoredProfileMode(),
  selectedProfileId: getStoredProfile(),
  taskProfileOverrides: {},
  selectedInspectRunId: null,
  inferenceParams: { ...thinkingLevelToInference(readStoredThinkingLevel()) },
  contextConfig: { ...DEFAULT_CONTEXT_CONFIG },
  webSearchEnabled: getStoredWebSearchEnabled(),
  autoSaveStatus: 'idle',

  workspaceOpen: false,
  workspaceView: 'root',
  sessionLogOpen: false,
  memoryDrawerOpen: false,
  compactionDrawerOpen: false,
  spillModalTarget: null,

  memoryEnabled: (() => {
    try {
      const v = localStorage.getItem('byok-memory-enabled');
      const stored = v !== null ? v === 'true' : true;
      return stored && isMemoryLearningEnabled();
    } catch { return isMemoryLearningEnabled(); }
  })(),
  memoryMaxChars: (() => {
    try {
      const v = localStorage.getItem('byok-memory-max-chars');
      return v ? parseInt(v, 10) : 3000;
    } catch { return 3000; }
  })(),
  memoryAutoLearn: (() => {
    try {
      const v = localStorage.getItem('byok-memory-auto-learn');
      return v !== null ? v === 'true' : true;
    } catch { return true; }
  })(),
  memoryDeepLearning: (() => {
    try {
      const v = localStorage.getItem('byok-memory-deep-learning');
      return v !== null ? v === 'true' : false;
    } catch { return false; }
  })(),
  memoryInjectProfile: (() => {
    try {
      const v = localStorage.getItem('byok-memory-inject-profile');
      return v !== null ? v === 'true' : true;
    } catch { return true; }
  })(),
  memoryDreamEnabled: (() => {
    try {
      const v = localStorage.getItem('byok-memory-dream-enabled');
      return v !== null ? v === 'true' : true;
    } catch { return true; }
  })(),
  memoryDreamSynthesis: (() => {
    try {
      const v = localStorage.getItem('byok-memory-dream-synthesis');
      return v !== null ? v === 'true' : true;
    } catch { return true; }
  })(),
  memoryDreamModelSynthesis: (() => {
    try {
      const v = localStorage.getItem('byok-memory-dream-model-synthesis');
      return v !== null ? v === 'true' : false;
    } catch { return false; }
  })(),
  skillLoadingMode: (() => {
    try {
      const v = localStorage.getItem('byok-skill-loading-mode');
      return (v === 'inline' || v === 'progressive') ? v : 'progressive';
    } catch { return 'progressive'; }
  })(),
  compactionEnabled: (() => {
    try {
      const v = localStorage.getItem('byok-compaction-enabled');
      return v !== null ? v === 'true' : true;
    } catch { return true; }
  })(),
  compactionMaxSummaryTokens: (() => {
    try {
      const v = localStorage.getItem('byok-compaction-max-tokens');
      return v ? parseInt(v, 10) : 512;
    } catch { return 512; }
  })(),
  compactionFocusInstructions: (() => {
    try {
      return localStorage.getItem('byok-compaction-focus') ?? '';
    } catch { return ''; }
  })(),
  lastCompactionReport: null,
  contextUsage: null,
  manualCompactionRequest: null,
  activeStudioProjectId: (() => {
    try {
      return localStorage.getItem('byok-studio-project-id') || null;
    } catch { return null; }
  })(),

  setTheme: (theme) => {
    try { localStorage.setItem(STORAGE_KEYS.theme, theme); } catch { /* noop */ }
    set((state) => { state.theme = theme; });
  },
  setResolvedTheme: (resolved) => set((state) => { state.resolvedTheme = resolved; }),
  setDensity: (density) => {
    try { localStorage.setItem(STORAGE_KEYS.density, density); } catch { /* noop */ }
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-density', density);
    }
    set((state) => { state.density = density; });
  },
  setAnimSpeed: (speed) => {
    try { localStorage.setItem(STORAGE_KEYS.animSpeed, speed); } catch { /* noop */ }
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-anim-speed', speed);
    }
    set((state) => { state.animSpeed = speed; });
  },
  setTimeZone: (timeZone) => {
    const next = isSupportedTimeZone(timeZone) ? timeZone : AUTOMATIC_TIME_ZONE;
    try { localStorage.setItem(STORAGE_KEYS.timeZone, next); } catch { /* noop */ }
    set((state) => { state.timeZone = next; });
  },
  toggleSidebar: () => set((state) => { state.sidebarOpen = !state.sidebarOpen; }),
  setSidebarOpen: (open) => set((state) => { state.sidebarOpen = open; }),
  setSidebarCollapsed: (collapsed) => set((state) => { state.sidebarCollapsed = collapsed; }),
  toggleCanvas: () => set((state) => { state.canvasOpen = !state.canvasOpen; }),
  setCanvasOpen: (open) => set((state) => { state.canvasOpen = open; }),
  setInteractionMode: (mode) => {
    // Persisted here as well as in the slice so a reload restores the mode
    // before the store is created (readInteractionMode runs at init).
    writeInteractionMode(mode);
    set((state) => {
      state.interactionMode = mode;
      (state as typeof state & { swarmMode: boolean }).swarmMode = mode === 'swarm';
    });
  },
  setResearchDepth: (depth) => {
    writeResearchDepth(depth);
    set((state) => { state.researchDepth = depth; });
  },
  setExecutionTerminalMessageId: (id) => set((state) => {
    state.executionTerminalMessageId = id;
  }),
  toggleFocusMode: () => set((state) => {
    state.focusMode = !state.focusMode;
    if (state.focusMode) {
      state.sidebarOpen = false;
    }
  }),
  setParamDrawerOpen: (open) => set((state) => { state.paramDrawerOpen = open; }),
  setSelectedModelId: (id) => {
    try { localStorage.setItem(STORAGE_KEYS.model, id); } catch { /* noop */ }
    set((state) => { state.selectedModelId = id; });
  },
  setProfileMode: (mode) => {
    try { localStorage.setItem(STORAGE_KEYS.profileMode, mode); } catch { /* noop */ }
    set((state) => { state.profileMode = mode; });
  },
  setSelectedProfileId: (id) => {
    try { localStorage.setItem(STORAGE_KEYS.profile, id); } catch { /* noop */ }
    set((state) => { state.selectedProfileId = id; });
  },
  setTaskProfileOverride: (conversationId, profileId) => set((state) => {
    if (!conversationId) return;
    if (profileId) {
      state.taskProfileOverrides[conversationId] = profileId;
    } else {
      delete state.taskProfileOverrides[conversationId];
    }
  }),
  clearTaskProfileOverride: (conversationId) => set((state) => {
    if (!conversationId) return;
    delete state.taskProfileOverrides[conversationId];
  }),
  setSelectedInspectRunId: (runId) => set((state) => {
    state.selectedInspectRunId = runId;
  }),
  setInferenceParams: (params) => {
    const syncedLevel = inferenceToThinkingLevel(params);
    if (syncedLevel !== null) {
      writeStoredThinkingLevel(syncedLevel);
    }
    set((state) => { state.inferenceParams = params; });
  },
  setContextConfig: (config) => set((state) => {
    state.contextConfig = { ...state.contextConfig, ...config };
  }),
  setContextStrategy: (strategy) => set((state) => {
    state.contextConfig.strategy = strategy;
  }),
  setWebSearchEnabled: (enabled) => {
    try { localStorage.setItem('byok-web-search-enabled', String(enabled)); } catch { /* noop */ }
    set((state) => { state.webSearchEnabled = enabled; });
  },
  toggleWebSearch: () => set((state) => {
    const next = !state.webSearchEnabled;
    try { localStorage.setItem('byok-web-search-enabled', String(next)); } catch { /* noop */ }
    state.webSearchEnabled = next;
  }),
  setAutoSaveStatus: (status) => set((state) => { state.autoSaveStatus = status; }),

  setWorkspaceOpen: (open) => set((state) => { state.workspaceOpen = open; }),
  setWorkspaceView: (view) => set((state) => { state.workspaceView = view; }),
  openWorkspaceView: (view) => set((state) => {
    state.workspaceView = view;
    state.workspaceOpen = true;
  }),
  setSessionLogOpen: (open) => set((state) => { state.sessionLogOpen = open; }),
  setMemoryDrawerOpen: (open) => set((state) => { state.memoryDrawerOpen = open; }),
  setCompactionDrawerOpen: (open) => set((state) => { state.compactionDrawerOpen = open; }),
  setSpillModalTarget: (target) => set((state) => { state.spillModalTarget = target; }),
  setMemoryEnabled: (enabled) => {
    // One transition path: central controller updates the gate and persists the
    // browser value; the server copy is updated best-effort for background work.
    setMemoryLearningEnabled(enabled);
    set((state) => { state.memoryEnabled = enabled; });
    if (typeof window !== 'undefined') {
      void import('../memory/palimpsest/browser-service')
        .then((mod) => mod.persistMemoryCapabilityToServer(enabled))
        .catch(() => { /* local-only mode */ });
    }
  },
  setMemoryMaxChars: (chars) => {
    try { localStorage.setItem('byok-memory-max-chars', String(chars)); } catch { /* noop */ }
    set((state) => { state.memoryMaxChars = chars; });
  },
  setMemoryAutoLearn: (enabled) => {
    try { localStorage.setItem('byok-memory-auto-learn', String(enabled)); } catch { /* noop */ }
    set((state) => { state.memoryAutoLearn = enabled; });
  },
  setMemoryDeepLearning: (enabled) => {
    try { localStorage.setItem('byok-memory-deep-learning', String(enabled)); } catch { /* noop */ }
    set((state) => { state.memoryDeepLearning = enabled; });
  },
  setMemoryInjectProfile: (enabled) => {
    try { localStorage.setItem('byok-memory-inject-profile', String(enabled)); } catch { /* noop */ }
    set((state) => { state.memoryInjectProfile = enabled; });
  },
  setMemoryDreamEnabled: (enabled) => {
    try { localStorage.setItem('byok-memory-dream-enabled', String(enabled)); } catch { /* noop */ }
    set((state) => { state.memoryDreamEnabled = enabled; });
  },
  setMemoryDreamSynthesis: (enabled) => {
    try { localStorage.setItem('byok-memory-dream-synthesis', String(enabled)); } catch { /* noop */ }
    set((state) => { state.memoryDreamSynthesis = enabled; });
  },
  setMemoryDreamModelSynthesis: (enabled) => {
    try { localStorage.setItem('byok-memory-dream-model-synthesis', String(enabled)); } catch { /* noop */ }
    set((state) => { state.memoryDreamModelSynthesis = enabled; });
  },
  setSkillLoadingMode: (mode) => {
    try { localStorage.setItem('byok-skill-loading-mode', mode); } catch { /* noop */ }
    set((state) => { state.skillLoadingMode = mode; });
  },
  setCompactionEnabled: (enabled) => {
    try { localStorage.setItem('byok-compaction-enabled', String(enabled)); } catch { /* noop */ }
    set((state) => { state.compactionEnabled = enabled; });
  },
  setCompactionMaxSummaryTokens: (tokens) => {
    try { localStorage.setItem('byok-compaction-max-tokens', String(tokens)); } catch { /* noop */ }
    set((state) => { state.compactionMaxSummaryTokens = tokens; });
  },
  setCompactionFocusInstructions: (instructions) => {
    const bounded = instructions.slice(0, 2000);
    try { localStorage.setItem('byok-compaction-focus', bounded); } catch { /* noop */ }
    set((state) => { state.compactionFocusInstructions = bounded; });
  },
  setLastCompactionReport: (report) => set((state) => {
    state.lastCompactionReport = report
      ? {
          ...report,
          ...(report.archivedEntryIds ? { archivedEntryIds: [...report.archivedEntryIds] } : {}),
          ...(report.validationIssues ? { validationIssues: [...report.validationIssues] } : {}),
          ...(report.focusInstructions ? { focusInstructions: [...report.focusInstructions] } : {}),
        }
      : null;
  }),
  setContextUsage: (usage) => set((state) => {
    state.contextUsage = usage ? { ...usage, warnings: [...usage.warnings], byKind: { ...usage.byKind } } : null;
  }),
  requestManualCompaction: (request) => set((state) => {
    state.manualCompactionRequest = { ...request, requestedAt: Date.now() };
  }),
  clearManualCompaction: () => set((state) => { state.manualCompactionRequest = null; }),
  setActiveStudioProjectId: (id) => {
    try {
      if (id) localStorage.setItem('byok-studio-project-id', id);
      else localStorage.removeItem('byok-studio-project-id');
    } catch { /* noop */ }
    set((state) => { state.activeStudioProjectId = id; });
  },
});

