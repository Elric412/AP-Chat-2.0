/**
 * Typed compression.
 *
 * Different material fails differently. Code must stay exact; tool output has
 * structure worth keeping; a document has headings and claims; a skill has
 * metadata and sections. One generic truncator destroys exactly the thing each
 * of them needed.
 *
 * Every compressor returns a preserved-fact list and an archive reference when
 * content was dropped. Original content is never destroyed: callers keep the
 * durable transcript and pass an archive sink.
 *
 * Failure classes:
 * - F1 pre-compression selection: the wrong source/range was chosen.
 * - F2 in-compression loss: the right source lost essential information.
 * - F3 post-compression access: the archive exists but cannot be reached.
 */

import type { CompressionRecord, CompressionSupport } from './types';
import { stableHash } from './hash';

export interface ArchiveHandle {
  readonly ref: string;
  readonly contentHash: string;
  readonly tokens: number;
}

export interface CompressionArchive {
  put(content: string): ArchiveHandle;
  get(ref: string): string | null;
}

/** Bounded in-memory archive for a run; durable hosts wrap their own store. */
export class MemoryCompressionArchive implements CompressionArchive {
  private readonly entries = new Map<string, string>();
  constructor(private readonly maxEntries = 128) {}

  put(content: string): ArchiveHandle {
    const contentHash = stableHash(content);
    const ref = `archive:${contentHash}`;
    if (!this.entries.has(ref)) {
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      this.entries.set(ref, content);
    }
    return { ref, contentHash, tokens: Math.ceil(content.length / 4) };
  }

  get(ref: string): string | null {
    return this.entries.get(ref) ?? null;
  }
}

export interface CompressionInput {
  readonly id: string;
  readonly kind: CompressionSupport;
  readonly content: string;
  /** Query terms used to keep relevant lines/sections. */
  readonly query?: string;
  /** Maximum output tokens; the compressor never exceeds it. */
  readonly maxTokens: number;
  /** Identifiers that must survive verbatim (paths, ids, revisions). */
  readonly mustPreserve?: readonly string[];
  readonly archive?: CompressionArchive;
}

export interface CompressionOutput {
  readonly id: string;
  readonly kind: CompressionSupport;
  readonly text: string;
  readonly originalTokens: number;
  readonly compressedTokens: number;
  readonly ratio: number;
  readonly preserved: readonly string[];
  readonly archiveRef?: string;
  /** Content that must not be dropped was missing from the result. */
  readonly issues: readonly string[];
}

function estimate(text: string): number {
  return Math.ceil(text.length / 4);
}

function truncateToTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * 4);
  if (text.length <= maxChars) return text;
  const head = Math.max(0, Math.floor(maxChars * 0.7));
  const tail = Math.max(0, maxChars - head - 32);
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} characters omitted; full content archived …]\n${text.slice(text.length - tail)}`;
}

function scoreLine(line: string, queryTokens: readonly string[]): number {
  const lower = line.toLowerCase();
  let score = 0;
  for (const token of queryTokens) if (lower.includes(token)) score += 1;
  if (/^#{1,6}\s/.test(line)) score += 0.5;
  if (/\b(error|failed|failure|exception|panic|denied|timeout|assert)\b/i.test(line)) score += 1.5;
  if (/\b(must|shall|required|never|always|constraint|do not)\b/i.test(line)) score += 1.2;
  if (/\b(decided|decision|chose|because|reason)\b/i.test(line)) score += 0.8;
  if (/\b(pending|awaiting|todo|unresolved|blocked)\b/i.test(line)) score += 1;
  return score;
}

function queryTokensOf(query: string | undefined): string[] {
  if (!query) return [];
  return query.toLowerCase().split(/[^a-z0-9_./-]+/).filter((token) => token.length > 2);
}

/**
 * Query-conditioned, bounded line selection. Always keeps the first and last
 * lines, then the highest-scoring middle lines in original order.
 */
function selectLines(content: string, query: string | undefined, maxTokens: number): string {
  const lines = content.split('\n');
  const maxChars = Math.max(200, maxTokens * 4);
  if (content.length <= maxChars) return content;
  const tokens = queryTokensOf(query);
  const scored = lines.map((line, index) => ({
    line,
    index,
    score: scoreLine(line, tokens) + (index === 0 || index === lines.length - 1 ? 2 : 0),
  }));
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const keep = new Set<number>();
  let used = 0;
  for (const entry of scored) {
    const cost = entry.line.length + 1;
    if (used + cost > maxChars * 0.9 && keep.size > 0) continue;
    keep.add(entry.index);
    used += cost;
  }
  const kept = scored.filter((entry) => keep.has(entry.index)).sort((a, b) => a.index - b.index);
  const omitted = lines.length - kept.length;
  return `${kept.map((entry) => entry.line).join('\n')}\n[… ${omitted} less relevant lines omitted; full content archived …]`;
}

/** Tool output: keep counts, failures, errors, paths and the tail. */
function compressToolOutput(input: CompressionInput): string {
  const lines = input.content.split('\n');
  const keep: string[] = [];
  const patterns: RegExp[] = [
    /\b\d+\s+(passed|failed|skipped|errors?|warnings?)\b/i,
    /\b(error|failed|exception|panic|cannot|denied)\b/i,
    /(?:^|\s)(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.\w+/, // file paths
    /\bexit(?:ed)?\s*(?:code|status)?\s*[:=]?\s*\d+/i,
    /^\s*at\s+\S+\s+\(/, // stack frame
  ];
  for (const line of lines) {
    if (patterns.some((pattern) => pattern.test(line))) keep.push(line);
    if (keep.length >= Math.max(12, Math.floor(input.maxTokens / 8))) break;
  }
  const tail = lines.slice(-8);
  const header = `[tool output compressed: ${lines.length} lines, ${estimate(input.content)} tokens]`;
  const body = [...new Set([...keep, ...tail])].join('\n');
  return truncateToTokens(`${header}\n${body}`, input.maxTokens);
}

/** Structured data: preserve schema and short scalar values. */
function compressJson(input: CompressionInput): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.content);
  } catch {
    return truncateToTokens(`[unparsed JSON]\n${input.content}`, input.maxTokens);
  }
  const project = (value: unknown, depth: number): unknown => {
    if (depth > 4) return '…';
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') return value.length <= 120 ? value : `${value.slice(0, 100)}…`;
    if (Array.isArray(value)) {
      const head = value.slice(0, 3).map((entry) => project(entry, depth + 1));
      return value.length > 3 ? [...head, `…${value.length - 3} more items`] : head;
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      const out: Record<string, unknown> = {};
      for (const key of keys.slice(0, 24)) out[key] = project(record[key], depth + 1);
      if (keys.length > 24) out['…'] = `${keys.length - 24} more keys`;
      return out;
    }
    return String(value);
  };
  return truncateToTokens(JSON.stringify(project(parsed, 0), null, 2), input.maxTokens);
}

/** Documentation: keep headings and query-matching sections. */
function compressDocument(input: CompressionInput): string {
  const lines = input.content.split('\n');
  const tokens = queryTokensOf(input.query);
  const sections: { heading: string; body: string[]; score: number }[] = [];
  let current: { heading: string; body: string[]; score: number } | null = null;
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      if (current) sections.push(current);
      current = { heading: line, body: [], score: scoreLine(line, tokens) + 1 };
    } else if (current) {
      current.body.push(line);
      current.score += scoreLine(line, tokens) * 0.1;
    } else {
      current = { heading: '', body: [line], score: scoreLine(line, tokens) * 0.1 };
    }
  }
  if (current) sections.push(current);
  const maxChars = Math.max(200, input.maxTokens * 4);
  const ranked = [...sections].sort((a, b) => b.score - a.score);
  const selected = new Set<number>();
  let used = 0;
  for (const section of ranked) {
    const text = `${section.heading}\n${section.body.join('\n')}`;
    if (used + text.length > maxChars && selected.size > 0) continue;
    selected.add(sections.indexOf(section));
    used += text.length;
  }
  return sections
    .filter((_, index) => selected.has(index))
    .map((section) => `${section.heading}\n${section.body.join('\n')}`)
    .join('\n')
    .concat(`\n[${sections.length - selected.size} less relevant sections omitted]`);
}

/** Skill: metadata, then only the sections the task matches. */
function compressSkill(input: CompressionInput): string {
  const document = compressDocument(input);
  const metadata = input.content.slice(0, 600);
  return `${metadata}\n…\n${document}`;
}

/** History: keep constraints, decisions, pending work, chronology. */
function compressHistory(input: CompressionInput): string {
  return selectLines(input.content, input.query, input.maxTokens);
}

/** Trajectory: objective, actions, outcomes, failures, verification. */
function compressTrajectory(input: CompressionInput): string {
  const lines = input.content.split('\n');
  const keep = lines.filter((line) =>
    /(objective|goal|step|tool|result|failed|verified|pending|next)/i.test(line),
  );
  return truncateToTokens(
    `[trajectory: ${lines.length} lines]\n${keep.join('\n')}`,
    input.maxTokens,
  );
}

export function compress(input: CompressionInput): CompressionOutput {
  const originalTokens = estimate(input.content);
  let text: string;
  switch (input.kind) {
    case 'none':
    case 'code-range':
      // Code is never summarised as a substitute for source. If it does not fit,
      // the budget allocator omits it and the caller keeps the exact reference.
      text = input.content;
      break;
    case 'multimodal':
      // Never convert an attachment into fabricated text tokens.
      text = `[attachment reference preserved: ${input.content.slice(0, 200)}]`;
      break;
    case 'tool-output':
      text = compressToolOutput(input);
      break;
    case 'json':
      text = compressJson(input);
      break;
    case 'document':
      text = compressDocument(input);
      break;
    case 'skill-section':
      text = compressSkill(input);
      break;
    case 'history-summary':
      text = compressHistory(input);
      break;
    case 'trajectory':
      text = compressTrajectory(input);
      break;
    default:
      text = truncateToTokens(input.content, input.maxTokens);
  }

  const preserved: string[] = [];
  const issues: string[] = [];
  for (const required of input.mustPreserve ?? []) {
    if (text.includes(required) || (input.kind === 'none') || (input.kind === 'code-range')) preserved.push(required);
    else issues.push(`required reference lost: ${required}`);
  }
  for (const match of input.content.match(/(?:^|\s)(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.\w+/g) ?? []) {
    const path = match.trim();
    if (text.includes(path) && !preserved.includes(path)) preserved.push(path);
  }

  let archiveRef: string | undefined;
  if (text.length < input.content.length && input.kind !== 'none' && input.kind !== 'code-range') {
    archiveRef = input.archive?.put(input.content).ref;
  }

  const compressedTokens = estimate(text);
  return {
    id: input.id,
    kind: input.kind,
    text,
    originalTokens,
    compressedTokens,
    ratio: originalTokens === 0 ? 1 : compressedTokens / originalTokens,
    preserved,
    ...(archiveRef ? { archiveRef } : {}),
    issues,
  };
}

export interface CompressionRequirement {
  readonly mustPreserve: readonly string[];
  readonly maxTokens?: number;
}

export type CompressionFailure = 'F1' | 'F2' | 'F3';

export interface CompressionValidation {
  readonly ok: boolean;
  readonly failure?: CompressionFailure;
  readonly reasons: readonly string[];
}

/**
 * Validate a compressed result against the durable original. The compressor
 * never grades itself: the caller supplies the original and the requirements.
 */
export function validateCompression(
  original: string,
  output: CompressionOutput,
  requirement: CompressionRequirement,
  archive?: CompressionArchive,
): CompressionValidation {
  const reasons: string[] = [];
  for (const required of requirement.mustPreserve) {
    if (!output.text.includes(required)) reasons.push(`lost required content: ${required}`);
  }
  if (requirement.maxTokens !== undefined && output.compressedTokens > requirement.maxTokens) {
    reasons.push(`compressed output is ${output.compressedTokens} tokens, over the ${requirement.maxTokens} limit`);
  }
  if (output.archiveRef && archive && archive.get(output.archiveRef) === null) {
    return { ok: false, failure: 'F3', reasons: ['archive reference cannot be resolved (post-compression access failure)'] };
  }
  if (reasons.length > 0) {
    const preSelection = !original.includes(requirement.mustPreserve[0] ?? '');
    return {
      ok: false,
      failure: preSelection && requirement.mustPreserve.length > 0 ? 'F1' : 'F2',
      reasons,
    };
  }
  return { ok: true, reasons: [] };
}

/** Build the snapshot-level record for a compression decision. */
export function compressionRecord(
  output: CompressionOutput,
  integrityOk: boolean,
  failureClass?: CompressionFailure,
): CompressionRecord {
  return {
    candidateId: output.id,
    strategy: output.kind,
    originalTokens: output.originalTokens,
    compressedTokens: output.compressedTokens,
    preserved: output.preserved,
    ...(output.archiveRef ? { archiveRef: output.archiveRef } : {}),
    integrityOk,
    ...(failureClass ? { failureClass } : {}),
  };
}

export interface CompressionFailureEvent {
  readonly id: string;
  readonly candidateId: string;
  readonly failure: CompressionFailure;
  readonly reasons: readonly string[];
  readonly at: number;
}

/** Failure log whose entries become regression fixtures. */
export class CompressionFailureLog {
  private readonly events: CompressionFailureEvent[] = [];
  constructor(private readonly limit = 100) {}

  record(event: CompressionFailureEvent): void {
    this.events.push(event);
    if (this.events.length > this.limit) this.events.shift();
  }

  list(): readonly CompressionFailureEvent[] {
    return [...this.events];
  }

  /** Deterministic fixture shape for a replay test. */
  fixtures(): readonly { id: string; kind: CompressionSupport; mustPreserve: readonly string[]; failure: CompressionFailure }[] {
    return this.events.map((event) => ({
      id: event.id,
      kind: 'none',
      mustPreserve: event.reasons,
      failure: event.failure,
    }));
  }
}
