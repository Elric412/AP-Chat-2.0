/**
 * Personalization composition.
 *
 * One module decides what a user's saved personality traits and instructions
 * become at inference time. Chat, agent, research, swarm and background jobs
 * all compose their prompt prefix here, so a preference cannot apply in one
 * mode and silently drop in another.
 *
 * The output is plain text: the traits compile to one directive paragraph and
 * the instructions are the user's own words, unchanged. Nothing here reads
 * storage — callers pass the current configuration, so a request is assembled
 * from one snapshot rather than from a store that may change mid-turn.
 */

import type {
  AgentPersonalityConfig,
  CreativityTrait,
  FormalityTrait,
  ToneTrait,
  VerbosityTrait,
} from '../types/system-prompts';

/** Heading the chat prompt uses in front of the trait directive. */
export const PERSONALITY_HEADER = '[Personality & Style Directives]';

const FORMALITY_LINE: Record<FormalityTrait, string> = {
  formal: 'Maintain an authoritative, professional, and formal tone.',
  balanced: 'Communicate in a balanced, adaptable professional tone.',
  casual: 'Adopt an approachable, conversational, and relaxed style.',
};

const CREATIVITY_LINE: Record<CreativityTrait, string> = {
  analytical: 'Prioritize empirical facts, structured logic, and precise analytical clarity.',
  balanced: 'Balance rigorous factual accuracy with helpful contextual explanations.',
  creative: 'Incorporate innovative angles, creative synthesis, and thought-provoking analogies.',
};

const VERBOSITY_LINE: Record<VerbosityTrait, string> = {
  concise: 'Be concise and direct. Eliminate fluff, filler words, and repetitive summaries.',
  balanced: 'Deliver balanced answers with appropriate depth without unnecessary wordiness.',
  detailed: 'Provide comprehensive, in-depth breakdowns with full context and step-by-step reasoning.',
};

const TONE_LINE: Record<ToneTrait, string> = {
  direct: 'Get straight to the point without excessive conversational pleasantries.',
  academic: 'Adopt an academic demeanor with scholarly rigor and disciplined terminology.',
  humorous: 'Incorporate light wit, engaging energy, and playful analogies when the moment fits.',
  friendly: 'Sound natural, warm, and conversational rather than stiff or robotic.',
};

/** Compile the four traits to one directive paragraph. */
export function generatePersonalityDirective(config: AgentPersonalityConfig): string {
  const parts = [
    FORMALITY_LINE[config.formality] ?? FORMALITY_LINE.balanced,
    CREATIVITY_LINE[config.creativity] ?? CREATIVITY_LINE.balanced,
    VERBOSITY_LINE[config.verbosity] ?? VERBOSITY_LINE.balanced,
    TONE_LINE[config.tone] ?? TONE_LINE.friendly,
  ];
  return parts.filter(Boolean).join(' ');
}

export interface PersonalizationInput {
  personality: AgentPersonalityConfig;
  /** The user's instructions for this conversation, if they set any. */
  conversationPrompt?: string | null;
  /** The user's global instructions. */
  globalPrompt?: string | null;
  /**
   * Whether a conversation-scoped prompt may win over the global one. Callers
   * that run outside a conversation (background jobs, research runs) pass
   * false so a conversation override cannot leak into them.
   */
  allowConversationPrompt?: boolean;
}

export interface CompiledPersonalization {
  /** The full text a surface appends to its system prompt. Empty when unset. */
  text: string;
  /** The instructions alone, before the trait directive. */
  instructions: string;
  /** The trait directive alone. */
  directive: string;
  /** Which instructions were used, for diagnostics and tests. */
  scope: 'conversation' | 'global' | 'none';
  chars: number;
}

/**
 * Compose the personalization block.
 *
 * Precedence is intentional: instructions the user wrote for this conversation
 * replace their global ones (never merge, so an override is an override), and
 * the trait directive is appended after them so a trait cannot contradict an
 * explicit instruction the user typed.
 */
export function compilePersonalization(input: PersonalizationInput): CompiledPersonalization {
  const conversation = input.allowConversationPrompt === false
    ? ''
    : (input.conversationPrompt ?? '').trim();
  const global = (input.globalPrompt ?? '').trim();
  const instructions = conversation || global;
  const scope: CompiledPersonalization['scope'] = conversation
    ? 'conversation'
    : global
      ? 'global'
      : 'none';
  const directive = generatePersonalityDirective(input.personality);

  // A directive on its own stays header-free, matching what the chat prompt
  // has always produced when the user has not written instructions yet.
  const text = instructions
    ? [instructions, directive ? `${PERSONALITY_HEADER}\n${directive}` : ''].filter(Boolean).join('\n\n')
    : directive;

  return { text, instructions, directive, scope, chars: text.length };
}

/**
 * Put personalization in front of a surface's own system text.
 *
 * The surface's text is preserved verbatim after the user's block: a research
 * advisor keeps its citation rules, and an agent keeps its tool policy.
 */
export function withPersonalization(system: string, personalization: string | null | undefined): string {
  const prefix = (personalization ?? '').trim();
  const body = (system ?? '').trim();
  if (!prefix) return body;
  if (!body) return prefix;
  return `${prefix}\n\n${body}`;
}
