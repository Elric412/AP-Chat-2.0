/**
 * Transactional edit and patch engine.
 *
 * Exact edits, whole-file writes and unified diffs normalize into one
 * revision-aware change set. Nothing is written until the whole set
 * validates; a journal records the transaction for recovery.
 */

import { stableStringify } from '../execution/graph';
import { createUnifiedDiff } from '../engine/unified-diff';
import { applyFileEdits, binaryFileReason, contentRevision, normalizeVirtualPath } from '../tools/file-ops';
import { HarnessError } from './types';

export type PatchOperationKind = 'create_file' | 'update_file' | 'delete_file' | 'move_file';

export interface PatchOperation {
  readonly id: string;
  readonly kind: PatchOperationKind;
  readonly path: string;
  readonly fromPath?: string;
  readonly expectedRevision?: string;
  readonly expectedAbsent?: boolean;
  readonly content?: string;
  readonly edits?: readonly { readonly target: string; readonly replacement: string }[];
  readonly origin: 'exact-edit' | 'write' | 'unified-diff' | 'structured';
}

export interface FileChangeEvent {
  readonly path: string;
  readonly kind: PatchOperationKind;
  readonly beforeRevision: string | null;
  readonly afterRevision: string | null;
  readonly version: number;
}

export interface ChangeSet {
  readonly id: string;
  readonly operations: readonly PatchOperation[];
  readonly previews: readonly { readonly path: string; readonly unified: string | null; readonly additions: number; readonly deletions: number }[];
  readonly hash: string;
}

export interface PatchStore {
  read(path: string): string | null;
  write(path: string, content: string): void;
  remove(path: string): void;
  rename(from: string, to: string): void;
  journal(record: PatchJournalRecord): void;
  loadJournal(changeSetId: string): PatchJournalRecord | null;
}

export interface ApplyOutcome {
  readonly events: readonly FileChangeEvent[];
  readonly journalState: PatchJournalRecord['state'];
}

export interface PatchJournalRecord {
  readonly changeSetId: string;
  readonly state: 'staged' | 'applied' | 'partially_applied' | 'rolled_back' | 'failed';
  readonly operations: readonly string[];
  readonly at: number;
  readonly note?: string;
}

function checkedPath(raw: string): string {
  const checked = normalizeVirtualPath(raw);
  if (!checked.ok) throw new HarnessError('path_escape', checked.error, 'Use a workspace-relative path without "..".');
  return checked.path;
}

export function revisionOf(content: string | null): string | null {
  return content === null ? null : contentRevision(content);
}

export function exactEditOperation(id: string, path: string, edits: readonly { target: string; replacement: string }[], expectedRevision?: string): PatchOperation {
  return { id, kind: 'update_file', path: checkedPath(path), expectedRevision, edits, origin: 'exact-edit' };
}

export function writeOperation(id: string, path: string, content: string, expectedRevision?: string, expectedAbsent?: boolean): PatchOperation {
  return { id, kind: expectedAbsent ? 'create_file' : 'update_file', path: checkedPath(path), expectedRevision, expectedAbsent, content, origin: 'write' };
}

function applyUnifiedDiff(original: string, diff: string): string {
  const lines = original.split('\n');
  const rows = diff.split('\n');
  const hunk = rows.find((row) => row.startsWith('@@'));
  if (!hunk) throw new HarnessError('invalid_input', 'Unified diff has no hunk header.', 'Include @@ hunks with context.');
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk);
  if (!match) throw new HarnessError('invalid_input', 'Malformed unified diff hunk.', 'Regenerate the diff.');
  const start = Number(match[1]) - 1;
  const out: string[] = [];
  let oldIndex = start;
  let inHunk = false;
  for (const row of rows) {
    if (row.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk || row.startsWith('---') || row.startsWith('+++')) continue;
    if (row.startsWith('-')) {
      const expected = lines[oldIndex];
      if (expected !== row.slice(1)) {
        throw new HarnessError('conflict', `Diff does not match the file at line ${oldIndex + 1}.`, 'Re-read the file and regenerate the diff.');
      }
      oldIndex += 1;
    } else if (row.startsWith('+')) {
      out.push(row.slice(1));
    } else {
      const expected = row.startsWith(' ') ? row.slice(1) : row;
      if (lines[oldIndex] !== expected) {
        throw new HarnessError('conflict', `Diff context does not match at line ${oldIndex + 1}.`, 'Re-read the file and regenerate the diff.');
      }
      out.push(expected);
      oldIndex += 1;
    }
  }
  return [...lines.slice(0, start), ...out, ...lines.slice(oldIndex)].join('\n');
}

export function diffOperation(id: string, path: string, diff: string, expectedRevision?: string): PatchOperation {
  return { id, kind: 'update_file', path: checkedPath(path), expectedRevision, content: diff, origin: 'unified-diff' };
}

export class PatchEngine {
  constructor(private readonly store: PatchStore, private readonly now: () => number = Date.now) {}

  stage(operations: readonly PatchOperation[]): ChangeSet {
    const previews: ChangeSet['previews'][number][] = [];
    const planned = new Map<string, string | null>();
    for (const operation of operations) {
      const path = checkedPath(operation.path);
      const current = planned.has(path) ? planned.get(path) ?? null : this.store.read(path);
      if (binaryFileReason(current ?? '') !== null && current !== null) {
        throw new HarnessError('binary_file', `${path} is binary and cannot be edited as text.`, 'Use a binary artifact operation.');
      }
      if (operation.expectedAbsent && current !== null) {
        throw new HarnessError('conflict', `${path} already exists.`, 'Read it first or delete it explicitly.');
      }
      if (operation.expectedRevision !== undefined && revisionOf(current) !== operation.expectedRevision) {
        throw new HarnessError('stale_revision', `${path} is at revision ${revisionOf(current) ?? 'absent'}, not ${operation.expectedRevision}.`, 'Re-read the file, then retry.');
      }
      let next: string | null = current;
      if (operation.kind === 'create_file' || (operation.kind === 'update_file' && operation.content !== undefined && operation.origin === 'write')) {
        next = operation.content ?? '';
      } else if (operation.kind === 'update_file' && operation.origin === 'unified-diff') {
        if (current === null) throw new HarnessError('not_found', `${path} does not exist.`, 'Create the file first.');
        next = applyUnifiedDiff(current, operation.content ?? '');
      } else if (operation.kind === 'update_file' && operation.edits) {
        if (current === null) throw new HarnessError('not_found', `${path} does not exist.`, 'Create the file first.');
        const result = applyFileEdits(current, operation.edits);
        if (!result.ok) throw new HarnessError('ambiguous_edit', `${path}: ${result.error}`, 'Read the file again and make the target unique.');
        next = result.content;
      } else if (operation.kind === 'delete_file') {
        next = null;
      } else if (operation.kind === 'move_file') {
        const from = operation.fromPath ? checkedPath(operation.fromPath) : null;
        if (!from) throw new HarnessError('invalid_input', 'move_file needs fromPath.', 'Provide the source path.');
        const source = planned.has(from) ? planned.get(from) ?? null : this.store.read(from);
        if (source === null) throw new HarnessError('not_found', `${from} does not exist.`, 'Read the source first.');
        if (operation.expectedRevision !== undefined && revisionOf(source) !== operation.expectedRevision) {
          throw new HarnessError('stale_revision', `${from} changed since it was read.`, 'Re-read the source, then retry.');
        }
        next = source;
        planned.set(from, null);
      }
      planned.set(path, next);
      const diff = createUnifiedDiff(path, current ?? '', next ?? '');
      previews.push({ path, unified: diff?.unified ?? null, additions: diff?.additions ?? 0, deletions: diff?.deletions ?? 0 });
    }
    const hash = stableStringify(operations.map((op) => ({ kind: op.kind, path: op.path, from: op.fromPath ?? null, content: op.content ?? null, edits: op.edits ?? null, expected: op.expectedRevision ?? null })));
    const id = contentRevision(hash);
    return { id, operations, previews, hash };
  }

  apply(changeSet: ChangeSet): ApplyOutcome {
    const journal: PatchJournalRecord = {
      changeSetId: changeSet.id,
      state: 'staged',
      operations: changeSet.operations.map((op) => `${op.kind}:${op.path}`),
      at: this.now(),
    };
    this.store.journal(journal);
    const backups = new Map<string, string | null>();
    const events: FileChangeEvent[] = [];
    let version = 0;
    try {
      for (const operation of changeSet.operations) {
        const path = checkedPath(operation.path);
        const current = this.store.read(path);
        if (!backups.has(path)) backups.set(path, current);
        if (operation.kind === 'delete_file') {
          this.store.remove(path);
          events.push({ path, kind: operation.kind, beforeRevision: revisionOf(current), afterRevision: null, version: ++version });
        } else if (operation.kind === 'move_file' && operation.fromPath) {
          const from = checkedPath(operation.fromPath);
          if (!backups.has(from)) backups.set(from, this.store.read(from));
          this.store.rename(from, path);
          events.push({ path, kind: operation.kind, beforeRevision: revisionOf(current), afterRevision: revisionOf(this.store.read(path)), version: ++version });
        } else {
          const staged = this.stageOne(operation, current);
          this.store.write(path, staged);
          events.push({ path, kind: operation.kind, beforeRevision: revisionOf(current), afterRevision: revisionOf(staged), version: ++version });
        }
      }
    } catch (err) {
      let rolledBack = true;
      for (const [path, content] of [...backups.entries()].reverse()) {
        try {
          const now = this.store.read(path);
          if (content === null) this.store.remove(path);
          else this.store.write(path, content);
          void now;
        } catch {
          rolledBack = false;
        }
      }
      const state: PatchJournalRecord['state'] = rolledBack ? 'rolled_back' : 'partially_applied';
      this.store.journal({ ...journal, state, at: this.now(), note: err instanceof Error ? err.message : String(err) });
      return { events, journalState: state };
    }
    this.store.journal({ ...journal, state: 'applied', at: this.now() });
    return { events, journalState: 'applied' };
  }

  private stageOne(operation: PatchOperation, current: string | null): string {
    if (operation.expectedRevision !== undefined && revisionOf(current) !== operation.expectedRevision) {
      throw new HarnessError('stale_revision', `${operation.path} changed before apply.`, 'Re-stage the change set.');
    }
    if (operation.kind === 'create_file') return operation.content ?? '';
    if (operation.kind === 'update_file' && operation.origin === 'write') return operation.content ?? '';
    if (operation.kind === 'update_file' && operation.origin === 'unified-diff') {
      if (current === null) throw new HarnessError('not_found', `${operation.path} does not exist.`, 'Create the file first.');
      return applyUnifiedDiff(current, operation.content ?? '');
    }
    if (operation.kind === 'update_file' && operation.edits) {
      if (current === null) throw new HarnessError('not_found', `${operation.path} does not exist.`, 'Create the file first.');
      const result = applyFileEdits(current, operation.edits);
      if (!result.ok) throw new HarnessError('ambiguous_edit', `${operation.path}: ${result.error}`, 'Read the file again.');
      return result.content;
    }
    if (operation.kind === 'delete_file') return '';
    return current ?? '';
  }
}

/** In-memory store for tests and the browser VFS surface. */
export class MemoryPatchStore implements PatchStore {
  readonly files = new Map<string, string>();
  readonly journals: PatchJournalRecord[] = [];
  read(path: string): string | null {
    return this.files.get(checkedPath(path)) ?? null;
  }
  write(path: string, content: string): void {
    this.files.set(checkedPath(path), content);
  }
  remove(path: string): void {
    this.files.delete(checkedPath(path));
  }
  rename(from: string, to: string): void {
    const content = this.read(from);
    if (content === null) throw new HarnessError('not_found', `${from} does not exist.`, 'Read the source first.');
    this.files.set(checkedPath(to), content);
    this.files.delete(checkedPath(from));
  }
  journal(record: PatchJournalRecord): void {
    this.journals.push(record);
  }
  loadJournal(changeSetId: string): PatchJournalRecord | null {
    return [...this.journals].reverse().find((record) => record.changeSetId === changeSetId) ?? null;
  }
}
