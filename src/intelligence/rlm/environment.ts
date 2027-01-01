/**
 * Recursive Context Environment.
 *
 * Large context is *externalized* rather than injected: sources are split into
 * addressable sections, indexed for lexical retrieval, and read on demand.
 * The model receives an outline and section handles, never the whole corpus.
 *
 * Safety properties this class is responsible for:
 *
 *  - No `eval`. "Programmatic" access is a closed set of declarative reads
 *    (search/filter/slice/extract/count). A model can transform context but
 *    has no process, network or filesystem surface here.
 *  - Every section carries its source's trust level. Retrieved text is wrapped
 *    in an untrusted data envelope before it reaches a prompt.
 *  - Storage for intermediate results is bounded and evicts oldest-first, so a
 *    runaway loop cannot exhaust memory.
 *  - Section boundaries follow paragraph/sentence/line breaks, so an opened
 *    section is a coherent span the model can actually reason over.
 */

import {
  Bm25Index,
  asUntrustedData,
  bounded,
  estimateTokens,
  splitSections,
} from '../text';
import type {
  ContextHit,
  ContextProgramOp,
  ContextProgramResult,
  ContextProgramStep,
  ContextSection,
  ContextSource,
  ContextSourceKind,
  OutlineEntry,
  SectionView,
  StoredIntermediate,
  TrustLevel,
} from '../types';

export interface EnvironmentOptions {
  /** Target section size. Smaller sections mean finer selection but more calls. */
  maxSectionChars?: number;
  maxStorageChars?: number;
  /** Hard cap on what one `open` returns, independent of the budget. */
  maxOpenChars?: number;
}

interface SourceRecord {
  source: ContextSource;
  sections: ContextSection[];
  /** Sum of section token estimates; avoids rebuilding the text to count it. */
  tokens: number;
}

/**
 * Upper bounds for model-supplied regular expressions.
 *
 * A pattern arrives from a model, and `filter`/`extract` run it synchronously on
 * the event loop. A catastrophic-backtracking pattern would therefore freeze
 * the whole runtime — including the user's turn — for an unbounded time. The
 * environment cannot preempt a JS regex, so it refuses the shapes that cause
 * the blow-up and caps how much text one operation may scan.
 */
export const PATTERN_LIMITS = {
  maxPatternChars: 200,
  /** Characters scanned per program operation. */
  maxScanChars: 2_000_000,
  maxMatches: 200,
} as const;

/** Nested quantifiers over a group, e.g. `(a+)+`, `(.*)*`, `(\w+){2,}`. */
const NESTED_QUANTIFIER = /\([^()]*[*+][^()]*\)\s*[*+{]/;
/** Alternation inside a repeated group is exponential too: `(a|aa)+`. */
const NESTED_ALTERNATION = /\([^()]*\|[^()]*\)\s*[*+{]/;

export interface CompiledPattern {
  regex: RegExp | null;
  error?: string;
}

/** Compile a model-supplied pattern under the safety limits above. */
export function compileSafePattern(pattern: string, flags = 'i'): CompiledPattern {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { regex: null, error: 'pattern is empty' };
  }
  if (pattern.length > PATTERN_LIMITS.maxPatternChars) {
    return { regex: null, error: `pattern exceeds ${PATTERN_LIMITS.maxPatternChars} characters` };
  }
  if (NESTED_QUANTIFIER.test(pattern) || NESTED_ALTERNATION.test(pattern)) {
    return {
      regex: null,
      error: 'pattern contains a nested quantifier, which can backtrack catastrophically; use a simpler literal or a single quantifier',
    };
  }
  try {
    return { regex: new RegExp(pattern, flags) };
  } catch (error) {
    return { regex: null, error: `invalid pattern: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export class RecursiveContextEnvironment {
  private readonly records = new Map<string, SourceRecord>();
  private readonly sectionIndex = new Map<string, ContextSection>();
  private readonly storage = new Map<string, StoredIntermediate>();
  private index: Bm25Index | null = null;
  private storageChars = 0;
  private intermediateSeq = 0;

  private readonly maxSectionChars: number;
  private readonly maxStorageChars: number;
  private readonly maxOpenChars: number;

  constructor(options: EnvironmentOptions = {}) {
    this.maxSectionChars = Math.max(400, options.maxSectionChars ?? 1_600);
    this.maxStorageChars = Math.max(4_000, options.maxStorageChars ?? 200_000);
    this.maxOpenChars = Math.max(1_000, options.maxOpenChars ?? 8_000);
  }

  /* ── corpus ─────────────────────────────────────────────────────────── */

  addSource(source: ContextSource): void {
    if (!source.text.trim()) return;
    if (this.records.has(source.id)) return;
    const sections: ContextSection[] = splitSections(source.text, this.maxSectionChars).map((chunk) => ({
      id: `${source.id}#${chunk.index}`,
      sourceId: source.id,
      index: chunk.index,
      start: chunk.start,
      end: chunk.end,
      chars: chunk.text.length,
      tokens: estimateTokens(chunk.text),
      ...(chunk.heading ? { heading: chunk.heading } : {}),
    }));
    if (sections.length === 0) return;
    const tokens = sections.reduce((sum, section) => sum + section.tokens, 0);
    this.records.set(source.id, { source, sections, tokens });
    for (const section of sections) this.sectionIndex.set(section.id, section);
    this.index = null;
  }

  /**
   * Register or replace a source after the environment is live.
   *
   * Incremental registration is what lets tool output and newly-read files
   * become inspectable mid-run without rebuilding the whole corpus. Replacing a
   * source re-sections only that source and clears the lexical index.
   */
  replaceSource(source: ContextSource): boolean {
    if (!source.text.trim()) {
      return this.removeSource(source.id);
    }
    this.removeSource(source.id);
    this.addSource(source);
    return this.records.has(source.id);
  }

  removeSource(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    for (const section of record.sections) this.sectionIndex.delete(section.id);
    this.records.delete(id);
    this.index = null;
    return true;
  }

  get sourceCount(): number {
    return this.records.size;
  }

  get totalChars(): number {
    let total = 0;
    for (const record of this.records.values()) total += record.source.text.length;
    return total;
  }

  get totalTokens(): number {
    // Sum the per-section estimates. Building a string of the full corpus just
    // to measure it allocated megabytes on every call for no added accuracy.
    let total = 0;
    for (const record of this.records.values()) total += record.tokens;
    return total;
  }

  hasSource(id: string): boolean {
    return this.records.has(id);
  }

  sourceIds(): string[] {
    return [...this.records.keys()];
  }

  /* ── inspection ─────────────────────────────────────────────────────── */

  outline(sourceIds?: readonly string[]): OutlineEntry[] {
    const allowed = sourceIds ? new Set(sourceIds) : null;
    const entries: OutlineEntry[] = [];
    for (const [id, record] of this.records) {
      if (allowed && !allowed.has(id)) continue;
      entries.push({
        sourceId: id,
        kind: record.source.kind,
        label: record.source.label,
        trust: record.source.trust,
        chars: record.source.text.length,
        tokens: estimateTokens(record.source.text),
        sections: record.sections.length,
        headings: record.sections
          .map((section) => section.heading)
          .filter((heading): heading is string => Boolean(heading))
          .slice(0, 8),
      });
    }
    return entries;
  }

  /** A cheap structural summary the model can read without opening anything. */
  renderOutline(sourceIds?: readonly string[]): string {
    const entries = this.outline(sourceIds);
    if (entries.length === 0) return 'No external context is available.';
    return entries
      .map((entry) => {
        const headings = entry.headings.length > 0 ? ` | headings: ${entry.headings.join(' · ')}` : '';
        return `- ${entry.sourceId} [${entry.kind}/${entry.trust}] "${entry.label}" — ${entry.sections} sections, ${entry.chars} chars${headings}`;
      })
      .join('\n');
  }

  private ensureIndex(): Bm25Index {
    if (this.index) return this.index;
    const docs: Array<{ id: string; text: string }> = [];
    for (const record of this.records.values()) {
      for (const section of record.sections) {
        docs.push({ id: section.id, text: record.source.text.slice(section.start, section.end) });
      }
    }
    this.index = new Bm25Index(docs);
    return this.index;
  }

  search(query: string, options: { sourceIds?: readonly string[]; limit?: number } = {}): ContextHit[] {
    const limit = Math.min(40, Math.max(1, options.limit ?? 8));
    const allowed = options.sourceIds ? new Set(options.sourceIds) : null;
    // Over-fetch when a source filter is applied: hits from filtered-out
    // sources are discarded after ranking, so asking for `limit * 3` could
    // return fewer than `limit` allowed hits even though they exist.
    const fetch = allowed
      ? Math.min(this.sectionIndex.size, Math.max(limit * 10, 60))
      : limit * 3;
    const hits = this.ensureIndex().search(query, fetch);
    const out: ContextHit[] = [];
    for (const hit of hits) {
      const section = this.sectionIndex.get(hit.id);
      if (!section) continue;
      if (allowed && !allowed.has(section.sourceId)) continue;
      const record = this.records.get(section.sourceId);
      if (!record) continue;
      out.push({
        sectionId: section.id,
        sourceId: section.sourceId,
        label: record.source.label,
        kind: record.source.kind,
        score: Number(hit.score.toFixed(3)),
        preview: bounded(record.source.text.slice(section.start, section.end), 240),
        chars: section.chars,
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  open(sectionId: string, options: { offset?: number; limit?: number } = {}): SectionView | null {
    const section = this.sectionIndex.get(sectionId);
    if (!section) return null;
    const record = this.records.get(section.sourceId);
    if (!record) return null;
    const full = record.source.text.slice(section.start, section.end);
    const requestedOffset = Math.floor(options.offset ?? 0);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, requestedOffset) : 0;
    const requestedLimit = Math.floor(options.limit ?? this.maxOpenChars);
    const limit = Math.min(
      this.maxOpenChars,
      Math.max(200, Number.isFinite(requestedLimit) ? requestedLimit : this.maxOpenChars),
    );
    const text = full.slice(offset, offset + limit);
    return {
      sectionId,
      sourceId: section.sourceId,
      label: record.source.label,
      trust: record.source.trust,
      index: section.index,
      total: record.sections.length,
      text,
      chars: full.length,
      truncated: offset + limit < full.length,
      prev: section.index > 0 ? `${section.sourceId}#${section.index - 1}` : null,
      next: section.index + 1 < record.sections.length ? `${section.sourceId}#${section.index + 1}` : null,
    };
  }

  section(sectionId: string): ContextSection | null {
    return this.sectionIndex.get(sectionId) ?? null;
  }

  sectionIds(sourceIds?: readonly string[]): string[] {
    const allowed = sourceIds ? new Set(sourceIds) : null;
    const out: string[] = [];
    for (const record of this.records.values()) {
      if (allowed && !allowed.has(record.source.id)) continue;
      for (const section of record.sections) out.push(section.id);
    }
    return out;
  }

  /** Select the most relevant coherent slice for a question. */
  selectSections(
    question: string,
    options: { sourceIds?: readonly string[]; maxSections?: number; maxChars?: number } = {},
  ): { sections: string[]; chars: number } {
    const maxSections = Math.min(24, Math.max(1, options.maxSections ?? 6));
    const maxChars = Math.max(800, options.maxChars ?? 12_000);
    const hits = this.search(question, { sourceIds: options.sourceIds, limit: maxSections * 2 });
    const chosen: string[] = [];
    let chars = 0;
    for (const hit of hits) {
      if (chars >= maxChars) break;
      // Stop before a section that would overrun the budget; a selection that
      // exceeds its own character ceiling is not a faithful selection.
      if (chars + hit.chars > maxChars && chosen.length > 0) break;
      chosen.push(hit.sectionId);
      chars += hit.chars;
    }
    // Retrieval can miss a short but decisive source (a file header, a table of
    // contents). Fall back to the first section of each requested source when
    // that source contributed no hit at all.
    const covered = new Set(chosen.map((id) => this.sectionIndex.get(id)?.sourceId));
    const candidates = options.sourceIds ?? this.sourceIds();
    for (const sourceId of candidates) {
      if (chosen.length >= maxSections || chars >= maxChars) break;
      if (covered.has(sourceId)) continue;
      const record = this.records.get(sourceId);
      const first = record?.sections[0];
      if (!first) continue;
      chosen.push(first.id);
      chars += first.chars;
    }
    return { sections: chosen, chars };
  }

  /**
   * Render selected sections for a model prompt. Every fragment is wrapped as
   * untrusted data and labeled with its section id so a delegate can cite it.
   */
  renderSections(sectionIds: readonly string[], maxChars = 16_000): { text: string; chars: number; truncated: boolean } {
    const parts: string[] = [];
    let used = 0;
    let truncated = false;
    for (const id of sectionIds) {
      const view = this.open(id, { limit: Math.max(600, Math.min(2_400, maxChars - used)) });
      if (!view) continue;
      if (used + view.text.length > maxChars) {
        truncated = true;
        break;
      }
      parts.push(`[${view.sectionId}] from "${view.label}"\n${asUntrustedData(view.label, view.text)}`);
      used += view.text.length;
    }
    return { text: parts.join('\n\n'), chars: used, truncated };
  }

  /* ── safe programmatic operations ───────────────────────────────────── */

  runProgram(ops: readonly ContextProgramOp[]): ContextProgramResult {
    const steps: ContextProgramStep[] = [];
    let truncated = false;
    for (let index = 0; index < ops.length; index += 1) {
      const op = ops[index];
      let value: unknown;
      // A rejected pattern is reported as the step's value so the model can
      // correct it; it must not take down the program or the run.
      let patternError: string | undefined;
      switch (op.op) {
        case 'outline':
          value = this.outline();
          break;
        case 'search':
          value = this.search(op.query, { sourceIds: op.sourceIds, limit: op.limit });
          break;
        case 'filter': {
          const allowed = op.sectionIds ? new Set(op.sectionIds) : null;
          const compiled = compileSafePattern(op.pattern, 'i');
          if (!compiled.regex) {
            patternError = compiled.error;
            value = { error: compiled.error };
            break;
          }
          const pattern = compiled.regex;
          const limit = Math.min(PATTERN_LIMITS.maxMatches, Math.max(1, op.limit ?? 40));
          let scanned = 0;
          value = this.sectionIds(op.sourceIds).filter((id) => {
            if (allowed && !allowed.has(id)) return false;
            if (scanned >= PATTERN_LIMITS.maxScanChars) return false;
            const section = this.sectionIndex.get(id);
            if (!section) return false;
            const record = this.records.get(section.sourceId);
            if (!record) return false;
            const text = record.source.text.slice(section.start, section.end);
            scanned += text.length;
            return pattern.test(text);
          }).slice(0, limit);
          if (scanned >= PATTERN_LIMITS.maxScanChars) truncated = true;
          break;
        }
        case 'slice': {
          const view = this.open(op.sectionId, { offset: op.offset, limit: op.limit });
          value = view ? { sectionId: view.sectionId, text: view.text, chars: view.chars, truncated: view.truncated } : null;
          break;
        }
        case 'extract': {
          const allowed = op.sectionIds ? new Set(op.sectionIds) : null;
          const compiled = compileSafePattern(op.pattern, 'gi');
          if (!compiled.regex) {
            patternError = compiled.error;
            value = { error: compiled.error };
            break;
          }
          const pattern = compiled.regex;
          const limit = Math.min(PATTERN_LIMITS.maxMatches, Math.max(1, op.limit ?? 40));
          const matches: Array<{ sectionId: string; match: string }> = [];
          let scanned = 0;
          // Extracting from the whole corpus ignored the caller's source filter,
          // so a request scoped to one document could return matches from
          // every document. The filter is applied here the same way as `filter`.
          for (const id of this.sectionIds(op.sourceIds)) {
            if (allowed && !allowed.has(id)) continue;
            if (scanned >= PATTERN_LIMITS.maxScanChars) break;
            const section = this.sectionIndex.get(id);
            if (!section) continue;
            const record = this.records.get(section.sourceId);
            if (!record) continue;
            const text = record.source.text.slice(section.start, section.end);
            scanned += text.length;
            pattern.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(text)) !== null) {
              matches.push({ sectionId: id, match: match[op.group ?? 0] ?? match[0] });
              if (matches.length >= limit) break;
              if (match[0].length === 0) break;
            }
            if (matches.length >= limit) break;
          }
          if (scanned >= PATTERN_LIMITS.maxScanChars) truncated = true;
          value = matches;
          break;
        }
        case 'count': {
          if (op.groupBy === 'match') {
            const compiled = compileSafePattern(op.pattern ?? '', 'gi');
            if (!compiled.regex) {
              patternError = compiled.error;
              value = { error: compiled.error };
              break;
            }
            const pattern = compiled.regex;
            let total = 0;
            let scanned = 0;
            for (const record of this.records.values()) {
              if (scanned >= PATTERN_LIMITS.maxScanChars) {
                truncated = true;
                break;
              }
              scanned += record.source.text.length;
              total += (record.source.text.match(pattern) ?? []).length;
            }
            value = { matches: total };
          } else if (op.groupBy === 'kind') {
            const counts: Record<string, number> = {};
            for (const entry of this.outline()) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
            value = counts;
          } else {
            const counts: Record<string, number> = {};
            for (const entry of this.outline()) counts[entry.sourceId] = entry.sections;
            value = counts;
          }
          break;
        }
        default:
          value = null;
      }
      const serialized = safeStringify(value);
      if (serialized.length > 24_000) {
        truncated = true;
        value = `${serialized.slice(0, 24_000)}…`;
      }
      steps.push({
        opIndex: index,
        op: op.op,
        value,
        chars: safeStringify(value).length,
        ...(patternError ? { error: patternError } : {}),
      });
    }
    const stored = this.store('program', steps);
    return { steps, storedId: stored?.id ?? null, truncated };
  }

  /* ── intermediate storage ───────────────────────────────────────────── */

  store(label: string, value: unknown): StoredIntermediate | null {
    const chars = safeStringify(value).length;
    if (chars > this.maxStorageChars) return null;
    while (this.storageChars + chars > this.maxStorageChars && this.storage.size > 0) {
      const oldest = this.storage.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const evicted = this.storage.get(oldest);
      if (evicted) this.storageChars -= evicted.chars;
      this.storage.delete(oldest);
    }
    this.intermediateSeq += 1;
    const record: StoredIntermediate = {
      id: `int-${this.intermediateSeq}`,
      label,
      value,
      chars,
      createdAt: Date.now(),
    };
    this.storage.set(record.id, record);
    this.storageChars += chars;
    return record;
  }

  getStored(id: string): StoredIntermediate | null {
    return this.storage.get(id) ?? null;
  }

  get storedChars(): number {
    return this.storageChars;
  }

  stats(): {
    sources: number;
    sections: number;
    chars: number;
    tokens: number;
    storedIntermediates: number;
    storedChars: number;
  } {
    let sections = 0;
    for (const record of this.records.values()) sections += record.sections.length;
    return {
      sources: this.records.size,
      sections,
      chars: this.totalChars,
      tokens: this.totalTokens,
      storedIntermediates: this.storage.size,
      storedChars: this.storageChars,
    };
  }
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Build a source with the trust level that matches where it came from. */
export function makeSource(input: {
  id: string;
  kind: ContextSourceKind;
  label: string;
  text: string;
  provenance?: string;
  trust?: TrustLevel;
  createdAt?: number;
}): ContextSource {
  return {
    id: input.id,
    kind: input.kind,
    label: input.label,
    text: input.text,
    trust: input.trust ?? (input.kind === 'memory' ? 'system' : 'tool'),
    ...(input.provenance ? { provenance: input.provenance } : {}),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  };
}
