/**
 * Token accounting.
 *
 * Every budget in the app estimated `chars / 4`. That is right for English
 * prose and wrong for the material these budgets actually police: JSON tool
 * schemas, source code and non-Latin text. Under-counting a schema builds a
 * request the provider rejects; over-counting CJK discards history that would
 * have fit.
 *
 * This is still an estimator — no tokenizer ships here — but it is
 * content-aware, reserves the answer before deciding what fits, and returns
 * every component so a budget decision can be explained instead of guessed.
 */

export type ContentKind = 'prose' | 'code' | 'json';

/**
 * Characters per token for ASCII text by content kind. Prose matches the
 * historical 4:1. Code and JSON tokenize tighter (identifiers, punctuation and
 * quotes split more often), so the same character count is more tokens.
 */
const ASCII_CHARS_PER_TOKEN: Record<ContentKind, number> = {
  prose: 4,
  code: 3.2,
  json: 3.4,
};

/** Role/formatting overhead per message on the wire. */
export const MESSAGE_OVERHEAD_TOKENS = 4;

function isCjk(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/**
 * Estimate tokens for a string.
 *
 * CJK text is charged ~1 token per character (its real ratio), other non-ASCII
 * (accented Latin, emoji, maths) 2 characters per token, and ASCII by content
 * kind. Empty text is free.
 */
export function estimateTokens(text: string, kind: ContentKind = 'prose'): number {
  if (!text) return 0;
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  // Indexed scan rather than `for (const char of text)`: the iterator plus a
  // per-character `codePointAt` call made this the dominant cost of every
  // context-window build (~5ns/char). Surrogate pairs are still combined so a
  // non-BMP character is classified exactly as before.
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      ascii += 1;
      continue;
    }
    let cp = unit;
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (isCjk(cp)) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(ascii / ASCII_CHARS_PER_TOKEN[kind] + cjk + other / 2));
}

/** Estimate tokens for a value once serialized the way it goes on the wire. */
export function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? '';
  } catch {
    serialized = String(value);
  }
  return estimateTokens(serialized, 'json');
}

/**
 * How much of the window must stay free for the answer.
 *
 * The requested output ceiling is the honest reserve (a `max_tokens` the window
 * cannot hold is an invalid request), capped at half the window so a generous
 * output setting on a small model cannot starve every turn of history.
 */
export function outputReserveFor(maxOutputTokens: number, contextWindow: number): number {
  const ceiling = Math.max(0, Math.floor(maxOutputTokens));
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return ceiling;
  return Math.min(ceiling, Math.floor(contextWindow / 2));
}

export interface ContextAccountInput {
  contextWindow: number;
  maxOutputTokens: number;
  system?: string;
  /** Tool schemas as they go on the wire. */
  tools?: unknown;
  /** Already-accounted conversation tokens (see `estimateMessageTokens`). */
  historyTokens?: number;
  /** Tokens charged for images/audio/PDF parts. */
  attachmentTokens?: number;
  /** The pending user turn. */
  pendingUser?: string;
}

export interface ContextAccount {
  systemTokens: number;
  toolTokens: number;
  historyTokens: number;
  attachmentTokens: number;
  pendingTokens: number;
  inputTokens: number;
  outputReserve: number;
  contextWindow: number;
  /** Input plus reserve fits the window. */
  fits: boolean;
  /** Tokens over the window; 0 when it fits. */
  overflowTokens: number;
  /** Space left for history once everything else is charged. */
  availableForHistory: number;
}

/**
 * Account for everything that shares the context window with history.
 *
 * Compaction that budgets history alone is what produces a request the provider
 * rejects: the system prompt, tool schemas and the pending turn are all in the
 * same window and are charged here first.
 */
export function accountContext(input: ContextAccountInput): ContextAccount {
  const systemTokens = estimateTokens(input.system ?? '');
  const toolTokens = estimateJsonTokens(input.tools);
  const pendingTokens = input.pendingUser ? estimateTokens(input.pendingUser) + MESSAGE_OVERHEAD_TOKENS : 0;
  const attachmentTokens = Math.max(0, Math.floor(input.attachmentTokens ?? 0));
  const historyTokens = Math.max(0, Math.floor(input.historyTokens ?? 0));
  const outputReserve = outputReserveFor(input.maxOutputTokens, input.contextWindow);
  const inputTokens = systemTokens + toolTokens + historyTokens + attachmentTokens + pendingTokens;
  const contextWindow = Math.max(0, Math.floor(input.contextWindow));
  const overflowTokens = Math.max(0, inputTokens + outputReserve - contextWindow);

  return {
    systemTokens,
    toolTokens,
    historyTokens,
    attachmentTokens,
    pendingTokens,
    inputTokens,
    outputReserve,
    contextWindow,
    fits: overflowTokens === 0,
    overflowTokens,
    availableForHistory: Math.max(
      0,
      contextWindow - outputReserve - (inputTokens - historyTokens),
    ),
  };
}
