/**
 * Tool-output spill.
 *
 * A single `read_file` or `run_shell` can return megabytes, and every one of
 * those characters used to be clamped to 8k in the middle — losing both ends
 * the model might need. Instead the full text is stored and the transcript
 * carries a stub plus `read_spill`, so the model can page through what it
 * actually needs (audit M-04).
 *
 * Spills are disposable: an expired or unknown id is reported, never invented.
 */

import { clampToolOutput } from '../agent/validate';
import { uuidv7 } from '../lib/uuid';

/** Results longer than this are spilled instead of inlined. */
export const SPILL_THRESHOLD_CHARS = 8000;
/** Head and tail line windows kept visible in the transcript. */
export const SPILL_HEAD_LINES = 25;
export const SPILL_TAIL_LINES = 25;
/** Character windows used when the output has too few lines to split by line. */
const PREVIEW_HEAD_CHARS = 1200;
const PREVIEW_TAIL_CHARS = 400;
const READ_DEFAULT_CHARS = 4000;
const READ_MAX_CHARS = 8000;

export interface ToolSpillStore {
  put(id: string, text: string): Promise<void>;
  get(id: string): Promise<string | undefined>;
}

export interface SpillMarker {
  id: string;
  chars: number;
}

const MARKER_RE = /\[spilled: ([A-Za-z0-9_-]+), (\d+) chars/;

let activeStore: ToolSpillStore | null = null;

/** Install the surface's store (the server uses one; the browser uses IDB). */
export function setSpillStore(store: ToolSpillStore | null): void {
  activeStore = store;
}

/** Read the spill marker out of a transcript body, if there is one. */
export function parseSpillMarker(output?: string): SpillMarker | null {
  if (!output) return null;
  const match = MARKER_RE.exec(output);
  if (!match) return null;
  return { id: match[1], chars: Number(match[2]) };
}

async function resolveStore(): Promise<ToolSpillStore | null> {
  if (activeStore) return activeStore;
  // `indexedDB` is absent on the run server and in node: fall back to the
  // clamp behaviour rather than pretending the text is retrievable.
  if (typeof indexedDB === 'undefined') return null;
  const { browserSpillStore } = await import('../db/tool-spills-repo');
  activeStore = browserSpillStore;
  return activeStore;
}

/**
 * Head + tail preview with the byte count and a precise pagination pointer.
 * The middle is omitted rather than the tail: build logs and tracebacks put
 * the actionable failure at the end, which a head-only clamp used to lose.
 */
export function buildSpillPreview(text: string, id: string): string {
  const bytes = new TextEncoder().encode(text).length;
  const lines = text.split('\n');
  const lineWindow = SPILL_HEAD_LINES + SPILL_TAIL_LINES;

  let head: string;
  let tail: string;
  let omitted: string;
  let offset: number;

  if (lines.length > lineWindow) {
    head = lines.slice(0, SPILL_HEAD_LINES).join('\n');
    tail = lines.slice(-SPILL_TAIL_LINES).join('\n');
    offset = head.length + 1;
    omitted = `${lines.length - lineWindow} lines (${text.length - head.length - tail.length} chars) omitted`;
  } else {
    const headChars = Math.max(1, Math.min(Math.floor(text.length * 0.6), PREVIEW_HEAD_CHARS));
    const tailChars = Math.min(PREVIEW_TAIL_CHARS, Math.max(0, text.length - headChars));
    head = text.slice(0, headChars);
    tail = tailChars > 0 ? text.slice(-tailChars) : '';
    offset = headChars;
    omitted = `${text.length - headChars - tailChars} chars omitted`;
  }

  return [
    head,
    `… [${omitted}; full log ${bytes} bytes at /tmp/output_${id}.log] …`,
    tail,
    `[spilled: ${id}, ${text.length} chars — continue with read_spill {"id":"${id}","offset":${offset}}]`,
  ].filter((part) => part.length > 0).join('\n\n');
}

/**
 * Replace an oversized tool result with a head/tail preview + marker, storing
 * the full text and mirroring it to the conversation's sandbox disk. Falls
 * back to the legacy clamp when no store is usable, so a broken store never
 * drops the result entirely.
 */
export async function spillToolOutput(
  text: string,
  options: { conversationId?: string | null } = {},
): Promise<string> {
  if (text.length <= SPILL_THRESHOLD_CHARS) return text;

  let store: ToolSpillStore | null = null;
  try {
    store = await resolveStore();
  } catch {
    store = null;
  }
  if (!store) return clampToolOutput(text);

  const id = uuidv7();
  try {
    await store.put(id, text);
  } catch {
    return clampToolOutput(text);
  }

  if (options.conversationId) {
    try {
      const { sandboxManager } = await import('../sandbox/manager');
      sandboxManager.writeFile(options.conversationId, `/tmp/output_${id}.log`, text, 'text/plain');
    } catch {
      // The VFS is a convenience mirror; the spill store already has the text.
    }
  }

  return buildSpillPreview(text, id);
}

/** Execute `read_spill`. Bounded so one call can never re-create the problem. */
export async function readSpilledOutput(
  args: Record<string, unknown>,
): Promise<{ output: string; isError: boolean }> {
  const id = String(args.id ?? '').trim();
  if (!id) return { output: 'read_spill requires a non-empty "id".', isError: true };

  let store: ToolSpillStore | null = null;
  try {
    store = await resolveStore();
  } catch {
    store = null;
  }
  if (!store) return { output: 'No spill store is available on this surface.', isError: true };

  let text: string | undefined;
  try {
    text = await store.get(id);
  } catch (error) {
    return { output: `Could not read spill "${id}": ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
  if (text === undefined) return { output: `Unknown or expired spill "${id}".`, isError: true };

  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.min(READ_MAX_CHARS, Math.max(1, Math.floor(Number(args.limit) || READ_DEFAULT_CHARS)));
  const slice = text.slice(offset, offset + limit);
  const remaining = text.length - (offset + slice.length);
  const suffix = remaining > 0
    ? `\n\n[… ${remaining} more chars; call read_spill with offset=${offset + slice.length}]`
    : '';
  return { output: `${slice}${suffix}`, isError: false };
}
