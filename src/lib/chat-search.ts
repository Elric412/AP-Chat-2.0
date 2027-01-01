import type { MessageNode } from "../types/messages";

/**
 * Conversation search.
 *
 * Searches every message the client holds for the conversation — the whole
 * message tree, not only the visible branch — and returns one hit per field.
 * Nothing is indexed or cached: the caller already has the transcript.
 */

export type SearchField = "message" | "thinking" | "tool" | "result";

export interface ChatSearchHit {
  messageId: string;
  role: MessageNode["role"];
  field: SearchField;
  /** One-line excerpt around the match. */
  snippet: string;
  /** Match offset inside `snippet`. */
  matchStart: number;
  matchLength: number;
  timestamp: number;
}

const SNIPPET_RADIUS = 44;

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function fieldText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function fieldsOf(message: MessageNode): Array<{ field: SearchField; text: string }> {
  const out: Array<{ field: SearchField; text: string }> = [];
  const text = (message.content ?? [])
    .filter((part) => part && part.type === "text")
    .map((part) => (part as { type: "text"; text: string }).text)
    .join("\n");
  if (text.trim()) out.push({ field: "message", text });
  if (message.thinkingContent?.trim()) {
    out.push({ field: "thinking", text: message.thinkingContent });
  }
  for (const call of message.toolCalls ?? []) {
    const args = fieldText(call.arguments);
    if (args) out.push({ field: "tool", text: `${call.toolName} ${args}` });
  }
  for (const result of message.toolResults ?? []) {
    const output = fieldText(result.output);
    if (output) out.push({ field: "result", text: output });
  }
  return out;
}

/** Excerpt around one match, with the match position relative to the excerpt. */
export function buildSnippet(
  text: string,
  index: number,
  length: number,
  radius = SNIPPET_RADIUS,
): { snippet: string; matchStart: number; matchLength: number } {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return {
    snippet: `${prefix}${text.slice(start, end)}${suffix}`,
    matchStart: prefix.length + (index - start),
    matchLength: length,
  };
}

export function searchConversation(
  messages: readonly MessageNode[],
  rawQuery: string,
  limit = 100,
): ChatSearchHit[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];

  const hits: ChatSearchHit[] = [];
  const ordered = [...messages].sort(
    (a, b) => a.timestamp - b.timestamp || (a._clock ?? 0) - (b._clock ?? 0),
  );

  for (const message of ordered) {
    for (const { field, text } of fieldsOf(message)) {
      const normalized = normalize(text);
      const index = normalized.toLowerCase().indexOf(query);
      if (index < 0) continue;
      const { snippet, matchStart, matchLength } = buildSnippet(
        normalized,
        index,
        query.length,
      );
      hits.push({
        messageId: message.id,
        role: message.role,
        field,
        snippet,
        matchStart,
        matchLength,
        timestamp: message.timestamp,
      });
      if (hits.length >= limit) return hits;
    }
  }

  return hits;
}

/** Number of messages with at least one hit, for a compact result count. */
export function countMatchingMessages(hits: readonly ChatSearchHit[]): number {
  return new Set(hits.map((hit) => hit.messageId)).size;
}
