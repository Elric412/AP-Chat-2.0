/**
 * Context Engine
 * 
 * Manages sliding-window context construction, message summarization,
 * pinning, and token budget tracking for optimal prompt construction.
 * 
 * Strategies:
 * - sliding_window: Keep most recent N messages within token budget
 * - summarize: Compress older messages into a summary prefix
 * - semantic: (future) Retrieve semantically relevant past messages
 */

import type { MessageNode, ContentPart } from '../types/messages';
import type { ModelEntry } from '../types/models';
import { estimateTokens, MESSAGE_OVERHEAD_TOKENS } from '../lib/token-accounting';
import { FALLBACK_CONTEXT_WINDOW, FALLBACK_MAX_OUTPUT_TOKENS } from '../context/limits';

/** Extract text from content parts */
function extractText(content: ContentPart[] | undefined): string {
  return (content ?? [])
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

/** Estimate tokens for a single message node */
export function estimateMessageTokens(node: MessageNode): number {
  const textTokens = estimateTokens(extractText(node.content));
  const thinkingTokens = node.thinkingContent ? estimateTokens(node.thinkingContent) : 0;
  // Arguments are JSON on the wire; charging them as prose under-counts them.
  const toolCallTokens = (node.toolCalls ?? []).reduce(
    (sum, tc) => sum + estimateTokens(JSON.stringify(tc.arguments), 'json'),
    0
  );
  // Tool output is often the largest thing in the transcript. Omitting it made
  // budgeting under-count the exact turns that fill the window fastest.
  const toolResultTokens = (node.toolResults ?? []).reduce((sum, result) => {
    const body = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
    return sum + estimateTokens(body ?? '');
  }, 0);
  // Images/audio/files carry no text here but still consume real tokens. A flat
  // conservative charge keeps the budget from pretending they are free.
  const mediaParts = (node.content ?? []).filter((part) => part.type !== 'text' && part.type !== 'citation').length;
  return textTokens + thinkingTokens + toolCallTokens + toolResultTokens + mediaParts * 1_000 + MESSAGE_OVERHEAD_TOKENS;
}

export type ContextStrategy = 'sliding_window' | 'summarize' | 'semantic';

export interface ContextConfig {
  strategy: ContextStrategy;
  /** Reserve tokens for system prompt */
  systemReserve: number;
  /** Reserve tokens for model output */
  outputReserve: number;
  /** Maximum summary length in tokens */
  maxSummaryTokens: number;
  /** Enable message pinning (pinned messages always included) */
  enablePinning: boolean;
}

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  strategy: 'sliding_window',
  systemReserve: 500,
  outputReserve: 4096,
  maxSummaryTokens: 1024,
  enablePinning: true,
};

export interface ContextWindow {
  /** Messages included in the context (in order) */
  messages: MessageNode[];
  /** Summary of excluded older messages (if summarize strategy) */
  summary: string | null;
  /** Token budget breakdown */
  budget: TokenBudget;
  /** IDs of messages that were excluded */
  excludedIds: string[];
  /** IDs of pinned messages that were force-included */
  pinnedIds: string[];
}

/** The only model facts context budgeting needs. */
export interface ContextWindowLimits {
  contextWindow: number;
  maxOutputTokens: number;
}

/**
 * Conservative window for a model the registry doesn't describe. It comes from
 * the one limits module so the engine and accounting cannot disagree about the
 * same unknown model.
 */
export const DEFAULT_CONTEXT_LIMITS: ContextWindowLimits = {
  contextWindow: FALLBACK_CONTEXT_WINDOW,
  maxOutputTokens: FALLBACK_MAX_OUTPUT_TOKENS,
};

export interface TokenBudget {
  /** Total model context window */
  total: number;
  /** Tokens reserved for system prompt */
  systemReserve: number;
  /** Tokens reserved for output */
  outputReserve: number;
  /** Available tokens for conversation history */
  available: number;
  /** Tokens actually used by included messages */
  used: number;
  /** Tokens used by summary prefix */
  summaryUsed: number;
  /** Remaining tokens */
  remaining: number;
  /** Usage percentage */
  usagePercent: number;
}

/**
 * Build a context window from a branch of messages.
 * 
 * Uses a reverse scan: starts from the most recent messages and
 * works backward, adding messages until the token budget is exhausted.
 * Pinned messages are always included regardless of position.
 */
export function buildContextWindow(
  branchMessages: MessageNode[],
  model: ContextWindowLimits,
  config: ContextConfig = DEFAULT_CONTEXT_CONFIG,
  systemPromptTokens: number = 0
): ContextWindow {
  const totalBudget = model.contextWindow;
  const outputReserve = Math.min(config.outputReserve, model.maxOutputTokens);
  const systemReserve = config.systemReserve + systemPromptTokens;
  const available = totalBudget - systemReserve - outputReserve;

  // Estimate each node once. This used to estimate the same messages three
  // times (pinned, window scan, final total), re-serialising every tool
  // argument and result on each pass, and it runs on every streamed frame for
  // the live context bar.
  const tokenCache = new Map<MessageNode, number>();
  const tokensOf = (msg: MessageNode): number => {
    let tokens = tokenCache.get(msg);
    if (tokens === undefined) {
      tokens = estimateMessageTokens(msg);
      tokenCache.set(msg, tokens);
    }
    return tokens;
  };

  // Separate pinned and unpinned messages
  const pinnedMessages: MessageNode[] = [];
  const regularMessages: MessageNode[] = [];

  for (const msg of branchMessages) {
    if (config.enablePinning && msg.metadata?.pinned) {
      pinnedMessages.push(msg);
    } else {
      regularMessages.push(msg);
    }
  }

  // Calculate pinned token cost
  let pinnedTokens = 0;
  for (const msg of pinnedMessages) pinnedTokens += tokensOf(msg);

  // Remaining budget for regular messages
  let remainingBudget = available - pinnedTokens;
  const includedRegular: MessageNode[] = [];
  // Index of the first (oldest-excluded) message kept out of the window.
  let firstExcludedIndex = -1;

  // Scan from most recent to oldest
  for (let i = regularMessages.length - 1; i >= 0; i--) {
    const msg = regularMessages[i];
    const msgTokens = tokensOf(msg);

    if (msgTokens <= remainingBudget) {
      includedRegular.push(msg);
      remainingBudget -= msgTokens;
    } else {
      // Once one message no longer fits, every older message is excluded too.
      firstExcludedIndex = i;
      break;
    }
  }

  // Everything kept out of the window is a contiguous prefix of the regular
  // messages. Slicing it is linear; the previous `excludedIds.includes(id)`
  // filter was quadratic in the number of dropped messages.
  const excludedMessages =
    firstExcludedIndex >= 0 ? regularMessages.slice(0, firstExcludedIndex + 1) : [];
  const excludedIds = excludedMessages.map((msg) => msg.id).reverse();

  // Build summary of excluded messages if using summarize strategy
  let summary: string | null = null;
  let summaryTokens = 0;

  if (config.strategy === 'summarize' && excludedMessages.length > 0) {
    summary = buildSummary(excludedMessages, config.maxSummaryTokens);
    summaryTokens = estimateTokens(summary);
  }

  // The reverse scan collected these newest-first; restore chronological order
  // so a stable timestamp sort keeps the original relative order on ties.
  includedRegular.reverse();

  // Merge pinned and regular messages in chronological order
  const allIncluded = [...pinnedMessages, ...includedRegular];
  allIncluded.sort((a, b) => a.timestamp - b.timestamp);

  let usedTokens = summaryTokens;
  for (const msg of allIncluded) usedTokens += tokensOf(msg);

  const budget: TokenBudget = {
    total: totalBudget,
    systemReserve,
    outputReserve,
    available,
    used: usedTokens,
    summaryUsed: summaryTokens,
    remaining: available - usedTokens,
    usagePercent: available > 0 ? (usedTokens / available) * 100 : 0,
  };

  return {
    messages: allIncluded,
    summary,
    budget,
    excludedIds,
    pinnedIds: pinnedMessages.map((m) => m.id),
  };
}

/**
 * Build a compressed summary of excluded messages.
 *
 * Heuristic, but it keeps the two things a later turn actually needs from a
 * dropped exchange: what the user asked for and what the tools returned. The
 * excerpt is split head+tail because the decisive line in code or tool output
 * is as often at the end (an error) as at the beginning.
 */
function buildSummary(messages: MessageNode[], maxTokens: number): string {
  const summaryParts: string[] = [];
  const targetChars = maxTokens * 4; // Rough char limit
  let currentChars = 0;

  const header = '[Earlier conversation summary]';
  summaryParts.push(header);
  currentChars += header.length;

  const budgetForMessages = Math.max(0, targetChars - currentChars);
  const perMessage = Math.max(
    120,
    Math.min(600, Math.floor(budgetForMessages / Math.max(1, messages.length))),
  );

  const excerpt = (text: string): string => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= perMessage) return clean;
    const head = Math.max(40, perMessage - 80);
    return `${clean.slice(0, head)} … ${clean.slice(-40)}`;
  };

  for (const msg of messages) {
    const text = extractText(msg.content);
    const toolOutcomes = (msg.toolResults ?? []).map((result) => {
      const body = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
      return `${result.isError ? 'error' : 'ok'} ${excerpt(body ?? '')}`;
    });
    const called = (msg.toolCalls ?? []).map((call) => call.toolName);
    if (!text.trim() && toolOutcomes.length === 0 && called.length === 0) continue;

    const roleLabel = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : msg.role;
    const pieces = [
      text.trim() ? excerpt(text) : '',
      called.length > 0 ? `[called: ${[...new Set(called)].join(', ')}]` : '',
      toolOutcomes.length > 0 ? `[tool results: ${toolOutcomes.join('; ')}]` : '',
    ].filter(Boolean);
    const line = `${roleLabel}: ${pieces.join(' ')}`;

    if (currentChars + line.length > targetChars) break;

    summaryParts.push(line);
    currentChars += line.length;
  }

  return summaryParts.join('\n');
}

/**
 * Drop the oldest history entries that no longer fit the model's window.
 * Callers that send history to a provider use this before building the prompt.
 */
export function fitMessagesToContext(
  branchMessages: MessageNode[],
  model: ContextWindowLimits | undefined,
  systemPromptTokens: number = 0
): MessageNode[] {
  if (branchMessages.length === 0) return [];
  const limits = model ?? DEFAULT_CONTEXT_LIMITS;
  return buildContextWindow(
    branchMessages,
    limits,
    { ...DEFAULT_CONTEXT_CONFIG, enablePinning: false },
    systemPromptTokens
  ).messages;
}

/**
 * Calculate live token usage for the current conversation state.
 * Used by the TokenBudgetBar component for real-time display.
 */
export function calculateLiveTokenUsage(
  branchMessages: MessageNode[],
  model: ModelEntry,
  config: ContextConfig = DEFAULT_CONTEXT_CONFIG
): TokenBudget {
  const context = buildContextWindow(branchMessages, model, config);
  return context.budget;
}

/**
 * Toggle pin status on a message node.
 * Returns the updated metadata.
 */
export function togglePinned(node: MessageNode): boolean {
  return !node.metadata.pinned;
}

/**
 * Estimate total conversation token usage (all messages, no windowing).
 */
export function estimateConversationTokens(messages: MessageNode[]): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}
