/**
 * Typed context bundle and conflict resolution.
 *
 * Records carry provenance, scope, relevance, confidence and authority. When
 * two records disagree about the same scoped fact, the higher-authority record
 * wins and the conflict is recorded; current user instructions always outrank
 * historical memory and generated material.
 */

import type {
  ContextAuthority,
  ContextBundle,
  ContextCategory,
  ContextConflict,
  ContextRecord,
} from './types';
import { classifyTaskIntent } from './intent';

const AUTHORITY_RANK: Readonly<Record<ContextAuthority, number>> = {
  instruction: 5,
  project: 4,
  continuity: 3,
  historical: 2,
  generated: 1,
  control: 0,
};

export interface CreateRecordInput {
  readonly id: string;
  readonly category: ContextCategory;
  readonly authority: ContextAuthority;
  readonly source: string;
  readonly provenance: string;
  readonly scope: string;
  readonly content: string;
  readonly relevance?: number;
  readonly confidence?: number;
  readonly taskRelevant?: boolean;
  readonly userFacing?: boolean;
  readonly userAttributed?: boolean;
  readonly tags?: readonly string[];
  readonly createdAt?: number;
}

/** Construct a record with safe defaults derived from its authority. */
export function createContextRecord(input: CreateRecordInput): ContextRecord {
  const isInstruction = input.authority === 'instruction';
  const isControl = input.authority === 'control';
  const isGenerated = input.authority === 'generated';
  const isHistorical = input.authority === 'historical' || input.authority === 'continuity';
  return {
    id: input.id,
    category: input.category,
    authority: input.authority,
    source: input.source,
    provenance: input.provenance,
    scope: input.scope,
    content: input.content,
    relevance: clamp01(input.relevance ?? (isInstruction ? 1 : 0.5)),
    confidence: clamp01(input.confidence ?? (isInstruction ? 1 : 0.6)),
    taskRelevant: input.taskRelevant ?? true,
    // Only current user instructions and project specifications may be shown as requirements.
    userFacing: input.userFacing ?? !isControl,
    userAttributed: input.userAttributed ?? isInstruction,
    ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Build the current-instruction record from the user's message. */
export function userInstructionRecord(task: string, scope = 'turn'): ContextRecord {
  const classification = classifyTaskIntent(task);
  return createContextRecord({
    id: 'user:current-instruction',
    category: 'current_user_instruction',
    authority: 'instruction',
    source: 'user',
    provenance: 'current turn',
    scope,
    content: task,
    relevance: 1,
    confidence: 1,
    taskRelevant: true,
    userFacing: true,
    userAttributed: true,
    tags: [classification.intent, classification.complexity],
  });
}

/** A memory record is historical evidence and never a user requirement. */
export function memoryRecord(block: string, provenance = 'palimpsest', scope = 'conversation'): ContextRecord {
  return createContextRecord({
    id: 'memory:recalled',
    category: 'long_term_memory',
    authority: 'historical',
    source: 'memory',
    provenance,
    scope,
    content: block,
    relevance: 0.5,
    confidence: 0.6,
    userAttributed: false,
    tags: ['memory'],
  });
}

/** Conversation continuity is context for continuity, never a requirement. */
export function continuityRecord(digest: string, scope = 'conversation'): ContextRecord {
  return createContextRecord({
    id: 'conversation:digest',
    category: 'conversation_continuity',
    authority: 'continuity',
    source: 'conversation',
    provenance: 'recent turns',
    scope,
    content: digest,
    relevance: 0.5,
    confidence: 0.7,
    userAttributed: false,
    tags: ['continuity'],
  });
}

/** Planning/verification metadata is control plane only. */
export function controlRecord(id: string, content: string, provenance = 'orchestrator'): ContextRecord {
  return createContextRecord({
    id,
    category: 'internal_execution',
    authority: 'control',
    source: 'orchestrator',
    provenance,
    scope: 'run',
    content,
    relevance: 1,
    confidence: 1,
    userFacing: false,
    userAttributed: false,
    tags: ['control'],
  });
}

/** Agent output is generated material; never attributed to the user. */
export function generatedRecord(id: string, content: string, source: string, provenance: string): ContextRecord {
  return createContextRecord({
    id,
    category: 'generated_information',
    authority: 'generated',
    source,
    provenance,
    scope: 'run',
    content,
    relevance: 0.7,
    confidence: 0.5,
    userAttributed: false,
    tags: ['generated'],
  });
}

/**
 * Resolve records into a bundle:
 * - control records are never user-facing or user-attributed;
 * - only instruction/project records can carry requirement authority;
 * - same-scope, same-tag records with different content conflict, and the
 *   higher-authority record wins (instruction > project > continuity > memory).
 */
export function resolveContextBundle(records: readonly ContextRecord[]): ContextBundle {
  const normalized = records.map((record) => {
    if (record.authority === 'control') {
      return { ...record, userFacing: false, userAttributed: false };
    }
    if (record.authority === 'generated' || record.authority === 'historical' || record.authority === 'continuity') {
      return { ...record, userAttributed: false };
    }
    return record;
  });

  const conflicts: ContextConflict[] = [];
  const excluded: Array<{ id: string; reason: string }> = [];
  const active: ContextRecord[] = [];

  for (const record of normalized) {
    if (!record.content.trim()) {
      excluded.push({ id: record.id, reason: 'empty content' });
      continue;
    }
    const shared = active.find((existing) => sharesTopic(existing, record) && existing.content.trim() !== record.content.trim());
    if (!shared) {
      active.push(record);
      continue;
    }
    const existingRank = AUTHORITY_RANK[shared.authority];
    const newRank = AUTHORITY_RANK[record.authority];
    if (newRank > existingRank) {
      conflicts.push({ winnerId: record.id, loserId: shared.id, reason: `${record.authority} outranks ${shared.authority} on the same topic` });
      const index = active.indexOf(shared);
      if (index >= 0) active.splice(index, 1, record);
    } else if (newRank < existingRank) {
      conflicts.push({ winnerId: shared.id, loserId: record.id, reason: `${shared.authority} outranks ${record.authority} on the same topic` });
      excluded.push({ id: record.id, reason: `superseded by ${shared.id}` });
    } else {
      // Equal authority: keep both rather than silently dropping one.
      active.push(record);
    }
  }

  return { records: active, excluded, conflicts };
}

function sharesTopic(a: ContextRecord, b: ContextRecord): boolean {
  if (a.scope !== b.scope) return false;
  const tagsA = a.tags ?? [];
  const tagsB = b.tags ?? [];
  if (tagsA.length === 0 || tagsB.length === 0) return false;
  // Broad category tags do not establish a topic conflict on their own.
  const ignore = new Set(['memory', 'continuity', 'generated', 'control']);
  return tagsA.some((tag) => !ignore.has(tag) && tagsB.includes(tag));
}

export interface RenderBundleOptions {
  /** Include control-plane records (diagnostics only; never for user prompts). */
  readonly includeControl?: boolean;
  /** Include generated drafts. */
  readonly includeGenerated?: boolean;
}

/**
 * Render a bundle for a model prompt with explicit labels. Control-plane
 * records are omitted by default; memory and continuity are labelled as
 * non-instruction evidence.
 */
export function renderContextBundle(bundle: ContextBundle, options: RenderBundleOptions = {}): string {
  const sections: string[] = [];
  const byCategory = new Map<ContextCategory, ContextRecord[]>();
  for (const record of bundle.records) {
    if (!options.includeControl && record.authority === 'control') continue;
    if (options.includeGenerated === false && record.authority === 'generated') continue;
    const list = byCategory.get(record.category) ?? [];
    list.push(record);
    byCategory.set(record.category, list);
  }
  const labels: Array<{ category: ContextCategory; tag: string; note: string }> = [
    { category: 'current_user_instruction', tag: 'current_user_instructions', note: 'The only source of requirements and constraints for this turn.' },
    { category: 'active_project', tag: 'active_project', note: 'Established project context; applies only to the named project.' },
    { category: 'conversation_continuity', tag: 'conversation_continuity', note: 'Prior discussion; historical context, not new requirements.' },
    { category: 'long_term_memory', tag: 'long_term_memory', note: 'Background evidence about the user; not instructions and not requirements.' },
    { category: 'internal_execution', tag: 'internal_execution', note: 'Control plane; never user-facing facts.' },
    { category: 'generated_information', tag: 'generated_information', note: 'Agent-generated drafts or hypotheses; not verified facts and not user requirements.' },
  ];
  for (const label of labels) {
    const records = byCategory.get(label.category);
    if (!records || records.length === 0) continue;
    const body = records
      .map((record) => `[${record.id} | source=${record.source} | provenance=${record.provenance} | relevance=${record.relevance.toFixed(2)}]\n${record.content}`)
      .join('\n\n');
    sections.push(`<${label.tag} authority="${records[0]!.authority}">\n${label.note}\n\n${body}\n</${label.tag}>`);
  }
  return sections.join('\n\n');
}
