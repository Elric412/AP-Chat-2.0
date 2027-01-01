/**
 * Conversation context for swarm sub-agents.
 *
 * A sub-agent used to receive only its task string, so it could not know what
 * the user had already said. It now gets a bounded digest of the active branch:
 * the last few turns, labelled by role, truncated on a character budget so the
 * digest can never crowd out the sub-agent's own task.
 *
 * This is a digest, not the transcript: tool payloads and thinking are dropped,
 * and only user/assistant text survives.
 */

import type { MessageNode } from '../types/messages';
import { classifyTaskIntent } from '../context-integrity/intent';
import { planMemoryUse } from '../context-integrity/memory-gate';

/** Roughly 600 tokens of context per sub-agent. */
export const SWARM_CONTEXT_MAX_CHARS = 2_400;

const MAX_TURNS = 6;
const MAX_TURN_CHARS = 600;

const DIGEST_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'about', 'into', 'your', 'you', 'are',
  'was', 'were', 'will', 'would', 'should', 'could', 'please', 'write', 'make', 'create', 'give',
  'what', 'when', 'where', 'which', 'how', 'why', 'can', 'not', 'but', 'our', 'their', 'there',
]);

function digestTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) ?? [];
  const out = new Set<string>();
  for (const token of tokens) {
    if (!DIGEST_STOPWORDS.has(token)) out.add(token.replace(/s$/, ''));
  }
  return out;
}

function turnRelevantToTask(turn: string, taskTokens: Set<string>): boolean {
  if (taskTokens.size === 0) return false;
  for (const token of digestTokens(turn)) {
    if (taskTokens.has(token)) return true;
  }
  return false;
}

function textOf(node: MessageNode): string {
  return node.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ConversationDigestOptions {
  /** Current user request; when supplied, unrelated prior turns are excluded. */
  readonly taskText?: string;
}

/**
 * The last turns of the active branch as a labelled digest, or an empty string
 * when there is nothing worth sending.
 *
 * When `options.taskText` is supplied, task relevance gates the digest: a new
 * creative or standalone task does not inherit unrelated conversation, while a
 * continuation keeps its recent turns. Without `taskText` the digest keeps its
 * original behaviour (last turns, bounded) for callers that opt out.
 */
export function buildConversationDigest(
  messages: readonly MessageNode[],
  maxChars = SWARM_CONTEXT_MAX_CHARS,
  options: ConversationDigestOptions = {},
): string {
  const taskText = options.taskText?.trim();
  let taskTokens: Set<string> | null = null;
  if (taskText) {
    const classification = classifyTaskIntent(taskText);
    const decision = planMemoryUse({ text: taskText, intent: classification });
    if (!decision.allowConversationContinuity) return '';
    if (classification.continuity !== 'continuation') {
      taskTokens = digestTokens(taskText);
    }
  }

  const turns: string[] = [];
  for (let index = messages.length - 1; index >= 0 && turns.length < MAX_TURNS; index -= 1) {
    const node = messages[index];
    if (node.role !== 'user' && node.role !== 'assistant') continue;
    const text = textOf(node);
    if (!text) continue;
    if (taskTokens && !turnRelevantToTask(text, taskTokens)) continue;
    const clipped = text.length > MAX_TURN_CHARS ? `${text.slice(0, MAX_TURN_CHARS)}…` : text;
    turns.unshift(`${node.role === 'user' ? 'User' : 'Assistant'}: ${clipped}`);
  }

  if (turns.length === 0) return '';
  const joined = turns.join('\n');
  if (joined.length <= maxChars) return joined;

  // Keep the most recent material when the budget is exceeded.
  const tail = joined.slice(joined.length - maxChars);
  const firstBreak = tail.indexOf('\n');
  return firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail;
}
