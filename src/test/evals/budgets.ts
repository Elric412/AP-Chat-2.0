/**
 * Offline eval budgets.
 *
 * These are the numbers that fail CI. They are ceilings for the fixed part of
 * a request (system prompt + tool schemas + turn context), measured in the same
 * approximate tokens the app uses. A deliberate change updates the number here
 * in the same PR; an accidental regression fails the eval run.
 */

export interface ModeBudget {
  /** Approximate tokens for the fixed prompt of a turn. */
  fixedPromptTokens: number;
  /** Local overhead budget before the first provider byte. */
  localOverheadMs: number;
}

// Measured 2026-12-24 after integrating the canonical core prompt v1.0.0
// (ap-chat-core, authored in src/prompts/core/v1.ts, composed by
// src/agent/system-prompt.ts): chat 2,542, chat-search 4,229, agent 7,518.
// The previous ceilings (1,200 / 2,250 / 6,000) covered a ~1,000-token core;
// the complete v1.0 behavioural specification adds ~1,900 fixed tokens. That
// cost is deliberate and bounded: the prompt prefix is byte-stable, so
// providers with prefix caching pay it once per conversation, and small
// context windows use compact mode (measured 1,702 for a full agent turn).
// Ceilings sit ~10% above measurement to catch regressions, not to hide growth.
export const EVAL_BUDGETS: Record<'chat' | 'chat-search' | 'agent', ModeBudget> = {
  // Chat without tools carries the smallest fixed prompt.
  chat: { fixedPromptTokens: 2_850, localOverheadMs: 400 },
  // Chat with web tools: web_search + web_open + web_find (~1,700 tokens).
  'chat-search': { fixedPromptTokens: 4_700, localOverheadMs: 400 },
  // Agent carries the sandbox catalog, skill tools, memory and the plan tool.
  agent: { fixedPromptTokens: 8_300, localOverheadMs: 400 },
};

/** A 10% regression is a failure; below that is noise. */
export const TOKEN_REGRESSION_TOLERANCE = 0.1;

export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
