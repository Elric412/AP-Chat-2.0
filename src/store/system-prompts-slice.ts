/**
 * System Prompts Slice
 * 
 * Manages global and per-conversation system prompts,
 * plus a template library with CRUD operations.
 */

import type { StateCreator } from 'zustand';
import type {
  SystemPromptTemplate,
  SystemPromptConfig,
  AgentPersonalityConfig,
} from '../types/system-prompts';
import { BUILTIN_TEMPLATES } from '../constants/system-prompt-templates';
import { compilePersonalization } from '../personalization/personalization';
import { uuidv7 } from '../lib/uuid';

export { generatePersonalityDirective } from '../personalization/personalization';

const STORAGE_KEY = 'byok-system-prompts';
const TEMPLATES_KEY = 'byok-custom-templates';
const PERSONALITY_KEY = 'byok-agent-personality';

export const DEFAULT_PERSONALITY_CONFIG: AgentPersonalityConfig = {
  formality: 'balanced',
  creativity: 'balanced',
  verbosity: 'balanced',
  tone: 'friendly',
  preset: 'default',
};

function loadConfig(): SystemPromptConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as SystemPromptConfig;
      }
    }
  } catch { /* noop */ }
  return { globalPrompt: '', conversationPrompts: {} };
}

function saveConfig(config: SystemPromptConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch { /* noop */ }
}

function loadPersonalityConfig(): AgentPersonalityConfig {
  try {
    const raw = localStorage.getItem(PERSONALITY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...DEFAULT_PERSONALITY_CONFIG, ...parsed };
      }
    }
  } catch { /* noop */ }
  return { ...DEFAULT_PERSONALITY_CONFIG };
}

function savePersonalityConfig(config: AgentPersonalityConfig): void {
  try {
    localStorage.setItem(PERSONALITY_KEY, JSON.stringify(config));
  } catch { /* noop */ }
}

function loadCustomTemplates(): SystemPromptTemplate[] {
  try {
    const raw = localStorage.getItem(TEMPLATES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as SystemPromptTemplate[];
    }
  } catch { /* noop */ }
  return [];
}

function saveCustomTemplates(templates: SystemPromptTemplate[]): void {
  try {
    localStorage.setItem(TEMPLATES_KEY, JSON.stringify(templates));
  } catch { /* noop */ }
}

export interface SystemPromptsSlice {
  systemPromptConfig: SystemPromptConfig;
  customTemplates: SystemPromptTemplate[];
  personalityConfig: AgentPersonalityConfig;

  /** Get the effective system prompt for a conversation (including personality traits) */
  getEffectiveSystemPrompt: (conversationId?: string | null) => string;
  /** Set the global default system prompt */
  setGlobalSystemPrompt: (prompt: string) => void;
  /** Set a per-conversation system prompt */
  setConversationSystemPrompt: (conversationId: string, prompt: string) => void;
  /** Clear a per-conversation override (falls back to global) */
  clearConversationSystemPrompt: (conversationId: string) => void;
  /** Set agent personality preferences */
  setPersonalityConfig: (patch: Partial<AgentPersonalityConfig>) => void;
  /** Reset personality traits to default */
  resetPersonalityConfig: () => void;
  /** Get all templates (builtin + custom) */
  getAllTemplates: () => SystemPromptTemplate[];
  /** Add a custom template */
  addTemplate: (name: string, content: string, description: string, category: SystemPromptTemplate['category']) => SystemPromptTemplate;
  /** Delete a custom template */
  deleteTemplate: (id: string) => void;
  /** Update a custom template */
  updateTemplate: (id: string, patch: Partial<Pick<SystemPromptTemplate, 'name' | 'content' | 'description' | 'category'>>) => void;
}

export const createSystemPromptsSlice: StateCreator<
  SystemPromptsSlice,
  [['zustand/immer', never]],
  [],
  SystemPromptsSlice
> = (set, get) => ({
  systemPromptConfig: loadConfig(),
  customTemplates: loadCustomTemplates(),
  personalityConfig: loadPersonalityConfig(),

  getEffectiveSystemPrompt: (conversationId) => {
    const config = get().systemPromptConfig;
    return compilePersonalization({
      personality: get().personalityConfig,
      conversationPrompt: conversationId ? config.conversationPrompts[conversationId] : '',
      globalPrompt: config.globalPrompt,
    }).text;
  },

  setPersonalityConfig: (patch) => {
    set((state) => {
      Object.assign(state.personalityConfig, patch);
    });
    savePersonalityConfig(get().personalityConfig);
  },

  resetPersonalityConfig: () => {
    set((state) => {
      state.personalityConfig = { ...DEFAULT_PERSONALITY_CONFIG };
    });
    savePersonalityConfig(get().personalityConfig);
  },

  setGlobalSystemPrompt: (prompt) => {
    set((state) => {
      state.systemPromptConfig.globalPrompt = prompt;
    });
    saveConfig(get().systemPromptConfig);
  },

  setConversationSystemPrompt: (conversationId, prompt) => {
    set((state) => {
      state.systemPromptConfig.conversationPrompts[conversationId] = prompt;
    });
    saveConfig(get().systemPromptConfig);
  },

  clearConversationSystemPrompt: (conversationId) => {
    set((state) => {
      delete state.systemPromptConfig.conversationPrompts[conversationId];
    });
    saveConfig(get().systemPromptConfig);
  },

  getAllTemplates: () => {
    return [...BUILTIN_TEMPLATES, ...get().customTemplates];
  },

  addTemplate: (name, content, description, category) => {
    const template: SystemPromptTemplate = {
      id: uuidv7(),
      name,
      content,
      description,
      category,
      isBuiltin: false,
      createdAt: Date.now(),
      lastUsedAt: 0,
    };
    set((state) => {
      state.customTemplates.push(template);
    });
    saveCustomTemplates(get().customTemplates);
    return template;
  },

  deleteTemplate: (id) => {
    set((state) => {
      state.customTemplates = state.customTemplates.filter((t) => t.id !== id);
    });
    saveCustomTemplates(get().customTemplates);
  },

  updateTemplate: (id, patch) => {
    set((state) => {
      const tmpl = state.customTemplates.find((t) => t.id === id);
      if (tmpl) Object.assign(tmpl, patch);
    });
    saveCustomTemplates(get().customTemplates);
  },
});
