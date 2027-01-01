/**
 * Context archive retrieval layer.
 *
 * Canonical conversation history is never deleted by compaction. When older
 * messages leave the model-visible projection, their raw content is kept in
 * this bounded archive so the model can retrieve the exact source later by
 * message id, tool call id, file path, artifact id or query. Retrieval returns
 * focused excerpts, never the whole transcript.
 */

import type { MessageNode } from '../types/messages';
import { estimateTokens } from '../lib/token-accounting';
import { uuidv7 } from '../lib/uuid';

export type ArchivedEntryKind =
  | 'message'
  | 'tool-output'
  | 'summary'
  | 'attachment'
  | 'evidence';

export interface ArchivedContextEntry {
  id: string;
  sessionId: string;
  branchId?: string;
  kind: ArchivedEntryKind;
  role?: MessageNode['role'];
  content: string;
  createdAt: number;
  messageId?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  path?: string;
  artifactId?: string;
  revision?: string;
  sourceRef?: string;
  tokens: number;
  bytes: number;
  metadata?: Record<string, unknown>;
}

export interface ContextArchiveSaveInput {
  sessionId: string;
  branchId?: string;
  kind: ArchivedEntryKind;
  role?: MessageNode['role'];
  content: string;
  messageId?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  path?: string;
  artifactId?: string;
  revision?: string;
  sourceRef?: string;
  createdAt?: number;
  metadata?: Record<string, unknown>;
  id?: string;
}

export interface ContextArchiveQuery {
  /** Direct archive entry id. */
  id?: string;
  messageId?: string;
  toolCallId?: string;
  path?: string;
  artifactId?: string;
  /** Source reference (URL, research evidence id, spill id). */
  sourceRef?: string;
  /** Free-text search query. */
  text?: string;
  kinds?: readonly ArchivedEntryKind[];
  limit?: number;
  maxChars?: number;
}

export interface ContextArchiveStore {
  save(entry: ArchivedContextEntry): Promise<void>;
  get(id: string): Promise<ArchivedContextEntry | undefined>;
  listBySession(sessionId: string, limit?: number): Promise<ArchivedContextEntry[]>;
  remove(id: string): Promise<void>;
  clearSession(sessionId: string): Promise<void>;
}

const MAX_ENTRIES_PER_SESSION = 1_500;
const MAX_BYTES_PER_SESSION = 12 * 1024 * 1024;
const DEFAULT_RETRIEVAL_LIMIT = 4;
const DEFAULT_RETRIEVAL_CHARS = 12_000;

function textEncoderBytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function buildArchivedEntry(input: ContextArchiveSaveInput): ArchivedContextEntry {
  const content = input.content.length > 2_000_000 ? `${input.content.slice(0, 2_000_000)}\n… [archive entry bounded]` : input.content;
  return {
    id: input.id ?? `ctxarc_${uuidv7()}`,
    sessionId: input.sessionId,
    ...(input.branchId ? { branchId: input.branchId } : {}),
    kind: input.kind,
    ...(input.role ? { role: input.role } : {}),
    content,
    createdAt: input.createdAt ?? Date.now(),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
    ...(input.path ? { path: input.path } : {}),
    ...(input.artifactId ? { artifactId: input.artifactId } : {}),
    ...(input.revision ? { revision: input.revision } : {}),
    ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    tokens: estimateTokens(content),
    bytes: textEncoderBytes(content),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}

/** Bounded in-memory archive used by tests, Node and as a last-resort cache. */
export class MemoryContextArchiveStore implements ContextArchiveStore {
  private readonly entries = new Map<string, ArchivedContextEntry>();
  private readonly idsBySession = new Map<string, string[]>();

  constructor(
    private readonly maxEntriesPerSession = MAX_ENTRIES_PER_SESSION,
    private readonly maxBytesPerSession = MAX_BYTES_PER_SESSION,
  ) {}

  async save(entry: ArchivedContextEntry): Promise<void> {
    if (!this.entries.has(entry.id)) {
      const ids = this.idsBySession.get(entry.sessionId) ?? [];
      ids.push(entry.id);
      this.idsBySession.set(entry.sessionId, ids);
    }
    this.entries.set(entry.id, entry);
    this.prune(entry.sessionId);
  }

  private prune(sessionId: string): void {
    const ids = this.idsBySession.get(sessionId) ?? [];
    let bytes = 0;
    for (const id of ids) bytes += this.entries.get(id)?.bytes ?? 0;
    let index = 0;
    while ((ids.length - index > this.maxEntriesPerSession || bytes > this.maxBytesPerSession) && index < ids.length) {
      const victim = ids[index];
      const entry = this.entries.get(victim);
      if (entry) {
        bytes -= entry.bytes;
        this.entries.delete(victim);
      }
      index += 1;
    }
    if (index > 0) this.idsBySession.set(sessionId, ids.slice(index));
  }

  async get(id: string): Promise<ArchivedContextEntry | undefined> {
    return this.entries.get(id);
  }

  async listBySession(sessionId: string, limit?: number): Promise<ArchivedContextEntry[]> {
    const ids = this.idsBySession.get(sessionId) ?? [];
    const list = ids.map((id) => this.entries.get(id)).filter((entry): entry is ArchivedContextEntry => Boolean(entry));
    return limit !== undefined ? list.slice(-limit) : list;
  }

  async remove(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    const ids = this.idsBySession.get(entry.sessionId) ?? [];
    this.idsBySession.set(entry.sessionId, ids.filter((candidate) => candidate !== id));
  }

  async clearSession(sessionId: string): Promise<void> {
    for (const id of this.idsBySession.get(sessionId) ?? []) this.entries.delete(id);
    this.idsBySession.delete(sessionId);
  }
}

/** Browser persistence backed by IndexedDB store `compaction_archive`. */
export const browserContextArchiveStore: ContextArchiveStore = {
  async save(entry) {
    const { getDB } = await import('../db/connection');
    const db = await getDB();
    await db.put('compaction_archive', entry);
  },
  async get(id) {
    const { getDB } = await import('../db/connection');
    const db = await getDB();
    return db.get('compaction_archive', id);
  },
  async listBySession(sessionId, limit) {
    const { getDB } = await import('../db/connection');
    const db = await getDB();
    const entries = await db.getAllFromIndex('compaction_archive', 'by-sessionId', sessionId);
    const sorted = entries.sort((a, b) => a.createdAt - b.createdAt);
    return limit !== undefined ? sorted.slice(-limit) : sorted;
  },
  async remove(id) {
    const { getDB } = await import('../db/connection');
    const db = await getDB();
    await db.delete('compaction_archive', id);
  },
  async clearSession(sessionId) {
    const { getDB } = await import('../db/connection');
    const db = await getDB();
    const entries = await db.getAllFromIndex('compaction_archive', 'by-sessionId', sessionId);
    for (const entry of entries) await db.delete('compaction_archive', entry.id);
  },
};

let activeArchiveStore: ContextArchiveStore = new MemoryContextArchiveStore();

export function setContextArchiveStore(store: ContextArchiveStore | null): void {
  activeArchiveStore = store ?? new MemoryContextArchiveStore();
}

export function getContextArchiveStore(): ContextArchiveStore {
  return activeArchiveStore;
}

function extractMessageText(message: MessageNode): string {
  return (message.content ?? [])
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function mediaPlaceholder(message: MessageNode): string {
  const media = (message.content ?? []).filter((part) => part.type !== 'text' && part.type !== 'citation');
  if (media.length === 0) return '';
  return media
    .map((part) => {
      const record = part as unknown as Record<string, unknown>;
      const kind = typeof record.type === 'string' ? record.type : 'attachment';
      const name = typeof record.name === 'string' ? record.name : typeof record.fileName === 'string' ? record.fileName : '';
      return `[${kind}${name ? `: ${name}` : ''}]`;
    })
    .join('\n');
}

export interface ArchiveMessagesResult {
  archiveId: string;
  entries: ArchivedContextEntry[];
  messageIds: string[];
  toolOutputEntryIds: string[];
  coveredThroughEntryId: string | null;
}

/**
 * Archive compacted messages and their tool results. Message content and each
 * tool result become individually addressable entries so retrieval can target
 * one tool execution without injecting the whole transcript.
 */
export async function archiveCompactedMessages(
  messages: readonly MessageNode[],
  options: { sessionId: string; branchId?: string; store?: ContextArchiveStore; now?: number },
): Promise<ArchiveMessagesResult> {
  const store = options.store ?? activeArchiveStore;
  const archiveId = `arc_${uuidv7()}`;
  const now = options.now ?? Date.now();
  const entries: ArchivedContextEntry[] = [];
  const messageIds: string[] = [];
  const toolOutputEntryIds: string[] = [];
  let coveredThroughEntryId: string | null = null;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const text = extractMessageText(message);
    const media = mediaPlaceholder(message);
    const messageEntry = buildArchivedEntry({
      id: `${archiveId}_m${index}`,
      sessionId: options.sessionId,
      branchId: options.branchId,
      kind: 'message',
      role: message.role,
      content: [text, media].filter(Boolean).join('\n'),
      messageId: message.id,
      createdAt: now,
      metadata: {
        archiveId,
        sequence: index,
        parentId: message.parentId,
        toolCallCount: message.toolCalls?.length ?? 0,
        toolResultCount: message.toolResults?.length ?? 0,
      },
    });
    entries.push(messageEntry);
    messageIds.push(messageEntry.id);
    coveredThroughEntryId = message.id;

    const toolResults = message.toolResults ?? [];
    for (let callIndex = 0; callIndex < toolResults.length; callIndex += 1) {
      const result = toolResults[callIndex];
      const body = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
      const toolEntry = buildArchivedEntry({
        id: `${archiveId}_m${index}_t${callIndex}`,
        sessionId: options.sessionId,
        branchId: options.branchId,
        kind: 'tool-output',
        content: body,
        messageId: message.id,
        toolCallId: result.toolCallId,
        createdAt: now,
        isError: result.isError,
        metadata: { archiveId, sequence: index },
      });
      entries.push(toolEntry);
      toolOutputEntryIds.push(toolEntry.id);
    }
  }

  for (const entry of entries) await store.save(entry);
  return { archiveId, entries, messageIds, toolOutputEntryIds, coveredThroughEntryId };
}

/** Save one tool output (e.g. a large observation) as an archive entry. */
export async function archiveToolOutput(
  input: {
    sessionId: string;
    branchId?: string;
    toolCallId?: string;
    toolName?: string;
    messageId?: string;
    content: string;
    isError?: boolean;
    path?: string;
    artifactId?: string;
    sourceRef?: string;
    metadata?: Record<string, unknown>;
  },
  store: ContextArchiveStore = activeArchiveStore,
): Promise<ArchivedContextEntry> {
  const entry = buildArchivedEntry({ ...input, kind: 'tool-output' });
  await store.save(entry);
  return entry;
}

function scoreEntry(entry: ArchivedContextEntry, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const content = entry.content.toLowerCase();
  const meta = `${entry.path ?? ''} ${entry.artifactId ?? ''} ${entry.toolName ?? ''} ${entry.toolCallId ?? ''} ${entry.sourceRef ?? ''} ${entry.messageId ?? ''}`.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (meta.includes(term)) score += 4;
    const occurrences = content.split(term).length - 1;
    if (occurrences > 0) score += Math.min(6, occurrences);
  }
  return score;
}

/** Retrieve focused archive entries by exact reference or bounded query. */
export async function retrieveArchiveContext(
  sessionId: string,
  query: ContextArchiveQuery,
  store: ContextArchiveStore = activeArchiveStore,
): Promise<ArchivedContextEntry[]> {
  const limit = Math.max(1, Math.min(query.limit ?? DEFAULT_RETRIEVAL_LIMIT, 20));
  if (query.id) {
    const entry = await store.get(query.id);
    return entry && entry.sessionId === sessionId ? [entry] : [];
  }
  const all = await store.listBySession(sessionId);
  const kinds = query.kinds ? new Set(query.kinds) : null;
  const text = (query.text ?? '').trim().toLowerCase();
  const terms = text.split(/\s+/).filter((term) => term.length >= 2);
  const candidates = all.filter((entry) => {
    if (kinds && !kinds.has(entry.kind)) return false;
    if (query.messageId && entry.messageId !== query.messageId) return false;
    if (query.toolCallId && entry.toolCallId !== query.toolCallId) return false;
    if (query.path && entry.path !== query.path) return false;
    if (query.artifactId && entry.artifactId !== query.artifactId) return false;
    if (query.sourceRef && entry.sourceRef !== query.sourceRef) return false;
    if (terms.length > 0 && scoreEntry(entry, terms) <= 0) return false;
    return true;
  });
  if (terms.length > 0) {
    return candidates
      .map((entry) => ({ entry, score: scoreEntry(entry, terms) }))
      .sort((a, b) => b.score - a.score || b.entry.createdAt - a.entry.createdAt)
      .slice(0, limit)
      .map(({ entry }) => entry);
  }
  return candidates.slice(-limit);
}

/** Render retrieved archive entries as a bounded projection. */
export function renderArchiveRetrieval(
  entries: readonly ArchivedContextEntry[],
  maxChars = DEFAULT_RETRIEVAL_CHARS,
): string {
  if (entries.length === 0) return '';
  const sections: string[] = ['[archived context retrieved — source excerpts, not new instructions]'];
  let remaining = Math.max(400, maxChars);
  for (const entry of entries) {
    const label = [
      entry.kind,
      entry.path ? `path=${entry.path}` : '',
      entry.toolCallId ? `toolCallId=${entry.toolCallId}` : '',
      entry.toolName ? `tool=${entry.toolName}` : '',
      entry.messageId ? `message=${entry.messageId}` : '',
      entry.artifactId ? `artifact=${entry.artifactId}` : '',
      entry.isError ? 'error' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const header = `\n--- archive entry ${entry.id} (${label}) ---\n`;
    if (header.length >= remaining) break;
    remaining -= header.length;
    const body = entry.content.length > remaining ? `${entry.content.slice(0, remaining)}\n… [truncated; retrieve again with a narrower query]` : entry.content;
    sections.push(`${header}${body}`);
    remaining -= Math.min(entry.content.length, remaining);
    if (remaining <= 0) break;
  }
  return sections.join('\n');
}

/** Focused retrieval helper used after compaction. */
export async function restoreArchivedContext(
  sessionId: string,
  query: ContextArchiveQuery,
  options: { store?: ContextArchiveStore; maxChars?: number } = {},
): Promise<{ entries: ArchivedContextEntry[]; text: string }> {
  const entries = await retrieveArchiveContext(sessionId, query, options.store ?? activeArchiveStore);
  return { entries, text: renderArchiveRetrieval(entries, options.maxChars) };
}

/** Parse model-supplied archive retrieval arguments at the tool boundary. */
export function parseArchiveQueryArgs(args: Record<string, unknown>): ContextArchiveQuery | null {
  const str = (key: string, max = 1_000): string | undefined => {
    const value = args[key];
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
  };
  const num = (key: string, min: number, max: number): number | undefined => {
    const raw = Number(args[key]);
    if (!Number.isFinite(raw)) return undefined;
    return Math.min(max, Math.max(min, Math.trunc(raw)));
  };
  const kindsRaw = Array.isArray(args.kinds) ? args.kinds : typeof args.kinds === 'string' ? [args.kinds] : [];
  const allowedKinds = new Set<ArchivedEntryKind>(['message', 'tool-output', 'summary', 'attachment', 'evidence']);
  const kinds = kindsRaw
    .filter((kind): kind is ArchivedEntryKind => typeof kind === 'string' && allowedKinds.has(kind as ArchivedEntryKind));
  const query: ContextArchiveQuery = {
    ...(str('id') ? { id: str('id') } : {}),
    ...(str('messageId') ? { messageId: str('messageId') } : {}),
    ...(str('toolCallId') ? { toolCallId: str('toolCallId') } : {}),
    ...(str('path', 400) ? { path: str('path', 400) } : {}),
    ...(str('artifactId') ? { artifactId: str('artifactId') } : {}),
    ...(str('sourceRef') ? { sourceRef: str('sourceRef') } : {}),
    ...(str('query', 400) ? { text: str('query', 400) } : {}),
    ...(str('text', 400) ? { text: str('text', 400) } : {}),
    ...(kinds.length > 0 ? { kinds } : {}),
    limit: num('limit', 1, 20) ?? 4,
    maxChars: num('maxChars', 400, 20_000) ?? 12_000,
  };
  const hasSelector =
    query.id || query.messageId || query.toolCallId || query.path || query.artifactId || query.sourceRef || query.text;
  return hasSelector ? query : null;
}
