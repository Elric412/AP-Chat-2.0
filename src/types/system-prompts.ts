/**
 * System Prompt Types
 * 
 * Defines the shape for system prompt templates and
 * per-conversation system prompt configuration.
 */

export interface SystemPromptTemplate {
  id: string;
  name: string;
  content: string;
  description: string;
  category: 'general' | 'coding' | 'writing' | 'analysis' | 'roleplay' | 'custom';
  isBuiltin: boolean;
  createdAt: number;
  lastUsedAt: number;
}

export interface SystemPromptConfig {
  /** Global default system prompt (used when conversation has none) */
  globalPrompt: string;
  /** Per-conversation overrides keyed by conversation ID */
  conversationPrompts: Record<string, string>;
}

export type FormalityTrait = 'formal' | 'balanced' | 'casual';
export type CreativityTrait = 'analytical' | 'balanced' | 'creative';
export type VerbosityTrait = 'concise' | 'balanced' | 'detailed';
export type ToneTrait = 'direct' | 'friendly' | 'academic' | 'humorous';
export type PersonalityPreset = 'default' | 'executive' | 'creative' | 'architect' | 'academic' | 'witty' | 'custom';

export interface AgentPersonalityConfig {
  formality: FormalityTrait;
  creativity: CreativityTrait;
  verbosity: VerbosityTrait;
  tone: ToneTrait;
  preset: PersonalityPreset;
}

