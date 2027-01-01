/**
 * Shared bounded-text helpers for compaction projections.
 *
 * Tool output often carries actionable details at both ends (a command's
 * starting status and its final exit code or failure summary). Keeping only a
 * head silently removes the tail; keeping both with a single marker format
 * keeps projections predictable and makes the marker recognizable to readers.
 */

export const TOOL_OUTPUT_HEAD_CHARS = 2_000;
export const TOOL_OUTPUT_TAIL_CHARS = 500;
export const TAIL_ALIGN_MAX_BACKWARD_CHARS = 200;

export interface HeadTailOptions {
  headChars?: number;
  tailChars?: number;
  alignTailToLine?: boolean;
  maxBackwardChars?: number;
}

export function formatTruncationMarker(truncatedChars: number): string {
  return `[... ${Math.max(0, Math.trunc(truncatedChars))} more characters truncated]`;
}

/**
 * Keep head and tail text, replacing the middle with one truncation marker.
 * Inputs at or below head + tail are returned unchanged.
 */
export function truncateHeadTail(text: string, options: HeadTailOptions = {}): string {
  const head = Math.max(0, Math.trunc(options.headChars ?? TOOL_OUTPUT_HEAD_CHARS));
  const tail = Math.max(0, Math.trunc(options.tailChars ?? TOOL_OUTPUT_TAIL_CHARS));
  if (text.length <= head + tail) return text;
  let tailStart = text.length - tail;
  if ((options.alignTailToLine ?? true) && tail > 0 && tailStart > 0 && text[tailStart - 1] !== '\n') {
    const maxBackward = Math.max(0, Math.trunc(options.maxBackwardChars ?? TAIL_ALIGN_MAX_BACKWARD_CHARS));
    const lowerBound = Math.max(0, tailStart - maxBackward);
    for (let index = tailStart - 1; index >= lowerBound; index -= 1) {
      if (text[index] === '\n') {
        tailStart = index + 1;
        break;
      }
    }
  }
  if (tailStart <= head) return text;
  const truncatedChars = tailStart - head;
  return `${text.slice(0, head)}\n\n${formatTruncationMarker(truncatedChars)}\n\n${text.slice(tailStart)}`;
}

/** Head-only truncation for callers that only need a bounded prefix. */
export function truncateHead(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.trunc(maxChars));
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n${formatTruncationMarker(text.length - limit)}`;
}
