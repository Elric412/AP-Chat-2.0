import type { LucideIcon } from 'lucide-react';
import {
  Palette,
  SlidersHorizontal,
  Sparkles,
  Bot,
  Brain,
  Puzzle,
  MessageSquare,
  Key,
  Shield,
  Database,
  Info,
  UserCheck,
  Cpu,
  Activity,
  Volume2,
} from 'lucide-react';

export type SettingsTab =
  | 'appearance'
  | 'personality'
  | 'behaviour'
  | 'skills'
  | 'agent'
  | 'memory'
  | 'intelligence'
  | 'plugins'
  | 'chat'
  | 'sound'
  | 'api-keys'
  | 'security'
  | 'data'
  | 'diagnostics'
  | 'about';

export const VALID_TABS: Record<SettingsTab, true> = {
  appearance: true,
  personality: true,
  behaviour: true,
  skills: true,
  agent: true,
  memory: true,
  intelligence: true,
  plugins: true,
  chat: true,
  sound: true,
  'api-keys': true,
  security: true,
  data: true,
  diagnostics: true,
  about: true,
};

export function normalizeTab(raw?: string | null): SettingsTab {
  if (!raw) return 'appearance';
  const clean = raw.toLowerCase().trim().replace(/^\//, '');
  if (clean in VALID_TABS) {
    return clean as SettingsTab;
  }
  if (
    clean === 'vault' ||
    clean === 'keys' ||
    clean === 'key' ||
    clean === 'api' ||
    clean === 'api_keys' ||
    clean === 'apikeys'
  ) {
    return 'api-keys';
  }
  if (clean === 'general' || clean === 'theme' || clean === 'ui' || clean === 'look') {
    return 'appearance';
  }
  if (
    clean === 'personality' ||
    clean === 'persona' ||
    clean === 'traits' ||
    clean === 'character' ||
    clean === 'instructions' ||
    clean === 'system-prompt' ||
    clean === 'system-instructions'
  ) {
    return 'personality';
  }
  if (
    clean === 'models' ||
    clean === 'model' ||
    clean === 'inference' ||
    clean === 'sampling' ||
    clean === 'parameters'
  ) {
    return 'behaviour';
  }
  if (
    clean === 'skills' ||
    clean === 'skill' ||
    clean === 'custom-skills' ||
    clean === 'skill-library'
  ) {
    return 'skills';
  }
  if (
    clean === 'tools' ||
    clean === 'sandbox' ||
    clean === 'agent-tools' ||
    clean === 'runtime'
  ) {
    return 'agent';
  }
  if (
    clean === 'storage' ||
    clean === 'backup' ||
    clean === 'backups' ||
    clean === 'export' ||
    clean === 'database' ||
    clean === 'spills'
  ) {
    return 'data';
  }
  if (clean === 'plugin' || clean === 'extensions') {
    return 'plugins';
  }
  if (clean === 'recall') {
    return 'memory';
  }
  if (
    clean === 'intelligence' ||
    clean === 'learning' ||
    clean === 'rsi' ||
    clean === 'rlm' ||
    clean === 'self-improvement' ||
    clean === 'adaptive'
  ) {
    return 'intelligence';
  }
  if (clean === 'ux') {
    return 'chat';
  }
  if (clean === 'sounds' || clean === 'audio' || clean === 'sfx' || clean === 'sound-effects') {
    return 'sound';
  }
  if (clean === 'vault-security' || clean === 'privacy') {
    return 'security';
  }
  if (
    clean === 'diagnostics' ||
    clean === 'debug' ||
    clean === 'observability' ||
    clean === 'traces' ||
    clean === 'telemetry' ||
    clean === 'error-log' ||
    clean === 'errors' ||
    clean === 'error' ||
    clean === 'logs' ||
    clean === 'log'
  ) {
    return 'diagnostics';
  }
  if (clean === 'info') {
    return 'about';
  }
  return 'appearance';
}

export interface DiagnosticsRouteIntent {
  subView: 'overview' | 'logs' | 'runs' | 'errors' | 'traces';
  errorsFilter?: 'all' | 'browser' | 'incidents';
}

export function inferDiagnosticsIntent(raw?: string | null): DiagnosticsRouteIntent {
  if (!raw) return { subView: 'overview' };
  const clean = raw.toLowerCase().trim().replace(/^\//, '');
  if (clean === 'error-log') {
    return { subView: 'errors', errorsFilter: 'browser' };
  }
  if (clean === 'errors' || clean === 'error') {
    return { subView: 'errors', errorsFilter: 'all' };
  }
  if (clean === 'logs' || clean === 'log') {
    return { subView: 'logs' };
  }
  if (clean === 'traces') {
    return { subView: 'traces' };
  }
  return { subView: 'overview' };
}

export type SettingsTabGroup = 'workspace' | 'assistant' | 'system';

export const TAB_GROUPS: { id: SettingsTabGroup; label: string }[] = [
  { id: 'workspace', label: 'Workspace' },
  { id: 'assistant', label: 'Assistant' },
  { id: 'system', label: 'Keys & data' },
];

export interface TabDefinition {
  id: SettingsTab;
  label: string;
  description: string;
  icon: LucideIcon;
  group: SettingsTabGroup;
  keywords: string[];
}

export const TABS: TabDefinition[] = [
  {
    id: 'appearance',
    label: 'Appearance',
    description: 'Theme, motion, glass',
    icon: Palette,
    group: 'workspace',
    keywords: ['theme', 'dark', 'light', 'color', 'mode', 'density', 'motion', 'speed', 'animation', 'glass', 'glassmorphism', 'font'],
  },
  {
    id: 'chat',
    label: 'Chat behaviour',
    description: 'Input, formatting, alerts',
    icon: MessageSquare,
    group: 'workspace',
    keywords: ['enter', 'send', 'auto-title', 'language', 'locale', 'wrap code', 'syntax', 'markdown', 'compact', 'notification', 'auto-scroll', 'line numbers'],
  },
  {
    id: 'sound',
    label: 'Sound',
    description: 'Volume, cues, and preview',
    icon: Volume2,
    group: 'workspace',
    keywords: ['sound', 'audio', 'sfx', 'volume', 'mute', 'chime', 'click', 'alerts', 'preview'],
  },
  {
    id: 'personality',
    label: 'Personality & instructions',
    description: 'Tone, traits, system instructions',
    icon: UserCheck,
    group: 'assistant',
    keywords: ['personality', 'traits', 'formal', 'creative', 'concise', 'tone', 'persona', 'instructions', 'system prompt', 'demeanor', 'style', 'verbosity'],
  },
  {
    id: 'behaviour',
    label: 'Models & sampling',
    description: 'Default model and parameters',
    icon: SlidersHorizontal,
    group: 'assistant',
    keywords: ['model', 'temperature', 'top p', 'max tokens', 'tokens', 'penalty', 'frequency', 'presence', 'preset', 'stream', 'thinking', 'system prompt', 'instructions'],
  },
  {
    id: 'skills',
    label: 'Skills',
    description: 'Reusable expert instructions',
    icon: Sparkles,
    group: 'assistant',
    keywords: ['skill', 'skills', 'custom', 'instructions', 'expert', 'packs', 'load_skill', 'prompts'],
  },
  {
    id: 'agent',
    label: 'Tools & agent',
    description: 'Code, search, long chats',
    icon: Bot,
    group: 'assistant',
    keywords: ['sandbox', 'python', 'javascript', 'agent', 'tools', 'skills', 'smart routing', 'web search', 'grounding', 'execution', 'compaction', 'spill', 'resilience'],
  },
  {
    id: 'memory',
    label: 'Memory',
    description: 'What the assistant remembers',
    icon: Brain,
    group: 'assistant',
    keywords: ['memory', 'recall', 'durable', 'preferences', 'bm25', 'semantic', 'episodic', 'facts', 'remember', 'forget', 'working'],
  },
  {
    id: 'intelligence',
    label: 'Intelligence',
    description: 'Learned procedures, memory, self-improvement',
    icon: Cpu,
    group: 'assistant',
    keywords: ['intelligence', 'learning', 'continual', 'rsi', 'self-improvement', 'recursive', 'rlm', 'context', 'lessons', 'procedures', 'experience', 'improvement', 'candidate', 'rollback'],
  },
  {
    id: 'plugins',
    label: 'Plugins',
    description: 'Extra tools and extensions',
    icon: Puzzle,
    group: 'assistant',
    keywords: ['plugin', 'kernel', 'tools', 'registry', 'lifecycle', 'rollback', 'extensions', 'spill'],
  },
  {
    id: 'api-keys',
    label: 'API keys',
    description: 'Your provider keys',
    icon: Key,
    group: 'system',
    keywords: ['api', 'key', 'openai', 'anthropic', 'gemini', 'openrouter', 'groq', 'mistral', 'ollama', 'provider', 'token', 'vault'],
  },
  {
    id: 'security',
    label: 'Security',
    description: 'Vault, locks, privacy',
    icon: Shield,
    group: 'system',
    keywords: ['vault', 'lock', 'password', 'timeout', 'clear', 'redact', 'privacy', 'zero-knowledge', 'encryption', 'aes-256'],
  },
  {
    id: 'data',
    label: 'Data & backups',
    description: 'Export, cache, reset',
    icon: Database,
    group: 'system',
    keywords: ['data', 'export', 'backup', 'json', 'clear history', 'delete', 'reset', 'storage', 'indexeddb', 'spills'],
  },
  {
    id: 'diagnostics',
    label: 'Diagnostics',
    description: 'Error log, traces, runs, live logs',
    icon: Activity,
    group: 'system',
    keywords: [
      'diagnostics',
      'observability',
      'traces',
      'spans',
      'runs',
      'incidents',
      'stalls',
      'debug',
      'telemetry',
      'logs',
      'error',
      'errors',
      'crash',
      'failure',
      'stack',
      'exception',
      'troubleshoot',
    ],
  },
  {
    id: 'about',
    label: 'About',
    description: 'Build details and stats',
    icon: Info,
    group: 'system',
    keywords: ['about', 'version', 'system', 'models', 'providers', 'license', 'specs'],
  },
];

export const TAB_HEADINGS: Record<SettingsTab, { title: string; subtitle: string }> = {
  appearance: {
    title: 'Appearance',
    subtitle: 'Choose how the workspace looks and moves.',
  },
  personality: {
    title: 'Personality & instructions',
    subtitle: 'Configure your agent’s persona traits (formality, creativity, conciseness) and custom system instructions.',
  },
  behaviour: {
    title: 'Models & sampling',
    subtitle: 'Pick a default model and fine-tune how it answers. Defaults work well for most chats.',
  },
  skills: {
    title: 'Skills',
    subtitle: 'Save instructions you reuse, or load a ready-made expert. Skills are applied per chat.',
  },
  agent: {
    title: 'Tools & agent',
    subtitle: 'Decide what the assistant can do beyond writing: run code, browse the web, and keep long chats going.',
  },
  memory: {
    title: 'Memory & Long-Term Recall',
    subtitle: 'Let the assistant remember preferences and facts between chats. You can review and delete anything it saves.',
  },
  intelligence: {
    title: 'Adaptive Intelligence',
    subtitle: 'How the harness learns from experience, explores large context, and improves itself — inspect and control all of it.',
  },
  plugins: {
    title: 'Plugin Kernel & Tool Surface',
    subtitle: 'Add extra tools and extensions to the workspace.',
  },
  chat: {
    title: 'Chat behaviour',
    subtitle: 'Tune the input box, formatting, and notifications.',
  },
  sound: {
    title: 'Sound',
    subtitle: 'Control volume, event categories, and preview every audio cue in the workspace.',
  },
  'api-keys': {
    title: 'API Keys & Providers',
    subtitle: 'Add a key for each provider you use. Keys are encrypted on this device and never sent to us.',
  },
  security: {
    title: 'Security',
    subtitle: 'Control the local vault, automatic locking, and what leaves your browser.',
  },
  data: {
    title: 'Data & backups',
    subtitle: 'Export your chats and settings, clear cached tool output, or start over.',
  },
  diagnostics: {
    title: 'Diagnostics & Observability',
    subtitle: 'Browser error log, correlated runs, trace spans, and grouped incidents — redacted and ready to copy for developers.',
  },
  about: {
    title: 'About',
    subtitle: 'Your local workspace at a glance.',
  },
};

export const ANIM_SPEED_KEY = 'byok-anim-speed';
export const GLASS_KEY = 'byok-glassmorphism';
export const VAULT_PROMPT_KEY = 'byok-vault-auto-prompt';
export type AnimSpeed = 'instant' | 'fast' | 'normal' | 'relaxed';
export type GlassLevel = 'off' | 'standard' | 'intense' | 'liquid';

export function getStoredAnimSpeed(): AnimSpeed {
  try {
    const v = localStorage.getItem(ANIM_SPEED_KEY);
    if (v === 'instant' || v === 'fast' || v === 'normal' || v === 'relaxed') return v;
  } catch { /* noop */ }
  return 'normal';
}

export function getStoredGlass(): GlassLevel {
  try {
    const v = localStorage.getItem(GLASS_KEY);
    if (v === 'off' || v === 'standard' || v === 'intense' || v === 'liquid') return v;
    if (v === 'true') return 'standard';
    if (v === 'false') return 'off';
  } catch { /* noop */ }
  return 'standard';
}

export function getStoredVaultPrompt(): boolean {
  try {
    return localStorage.getItem(VAULT_PROMPT_KEY) === 'true';
  } catch { /* noop */ }
  return false;
}

export const BEHAVIOUR_KEY = 'byok-behaviour';
export interface BehaviourPrefs {
  streamResponses: boolean;
  showThinking: boolean;
  autoTitle: boolean;
  codeWrap: boolean;
  codeLineNumbers: boolean;
  markdownRendering: boolean;
  compactMessages: boolean;
  sendWithEnter: boolean;
  codeHighlighting: boolean;
  autoScroll: boolean;
  enableNotifications: boolean;
  locale: string;
  defaultPreset: string;
}

export const defaultBehaviour: BehaviourPrefs = {
  streamResponses: true,
  showThinking: true,
  autoTitle: true,
  codeWrap: false,
  codeLineNumbers: true,
  markdownRendering: true,
  compactMessages: false,
  sendWithEnter: true,
  codeHighlighting: true,
  autoScroll: true,
  enableNotifications: false,
  locale: 'en',
  defaultPreset: 'balanced',
};

export function getStoredBehaviour(): BehaviourPrefs {
  try {
    const v = localStorage.getItem(BEHAVIOUR_KEY);
    if (v) return { ...defaultBehaviour, ...JSON.parse(v) };
  } catch { /* noop */ }
  return defaultBehaviour;
}

export const SECURITY_KEY = 'byok-security';
export interface SecurityPrefs {
  autoLock: boolean;
  autoLockMinutes: number;
  clearOnClose: boolean;
  redactSensitive: boolean;
  disableExternalRequests: boolean;
}

export const defaultSecurity: SecurityPrefs = {
  autoLock: true,
  autoLockMinutes: 15,
  clearOnClose: false,
  redactSensitive: true,
  disableExternalRequests: false,
};

export function getStoredSecurity(): SecurityPrefs {
  try {
    const v = localStorage.getItem(SECURITY_KEY);
    if (v) return { ...defaultSecurity, ...JSON.parse(v) };
  } catch { /* noop */ }
  return defaultSecurity;
}
