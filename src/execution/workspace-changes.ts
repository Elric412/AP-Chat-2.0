/**
 * Canonical workspace change-set model.
 *
 * One vocabulary for every mutation path: kernel run workspaces, the server
 * sandbox and the browser VFS. File contents never live in these records; they
 * carry content hashes and content-addressed blob references. The pure
 * functions here decide what changed and what a rollback would do; the
 * host-specific services perform the I/O.
 */

export const CHANGE_SET_SCHEMA_VERSION = 1;

export type ChangeOperation = 'create' | 'modify' | 'delete' | 'rename' | 'move' | 'binary_replace' | 'metadata';

export type ChangeSetState =
  | 'PREPARED'
  | 'APPLYING'
  | 'APPLIED'
  | 'VERIFYING'
  | 'READY_TO_PROMOTE'
  | 'PROMOTED'
  | 'ROLLBACK_REQUESTED'
  | 'ROLLING_BACK'
  | 'ROLLED_BACK'
  | 'CONFLICTED'
  | 'NEEDS_RECONCILIATION'
  | 'FAILED';

export const CHANGE_SET_TRANSITIONS: Readonly<Record<ChangeSetState, readonly ChangeSetState[]>> = {
  PREPARED: ['APPLYING', 'APPLIED', 'FAILED', 'NEEDS_RECONCILIATION'],
  APPLYING: ['APPLIED', 'FAILED', 'NEEDS_RECONCILIATION'],
  APPLIED: ['VERIFYING', 'READY_TO_PROMOTE', 'PROMOTED', 'APPLYING', 'NEEDS_RECONCILIATION', 'ROLLBACK_REQUESTED'],
  VERIFYING: ['READY_TO_PROMOTE', 'FAILED', 'NEEDS_RECONCILIATION'],
  READY_TO_PROMOTE: ['PROMOTED', 'APPLYING', 'CONFLICTED', 'NEEDS_RECONCILIATION', 'ROLLBACK_REQUESTED'],
  PROMOTED: ['ROLLBACK_REQUESTED'],
  ROLLBACK_REQUESTED: ['ROLLING_BACK', 'CONFLICTED', 'FAILED'],
  ROLLING_BACK: ['ROLLED_BACK', 'CONFLICTED', 'NEEDS_RECONCILIATION', 'FAILED'],
  ROLLED_BACK: [],
  CONFLICTED: ['ROLLBACK_REQUESTED', 'NEEDS_RECONCILIATION'],
  NEEDS_RECONCILIATION: ['PROMOTED', 'ROLLED_BACK', 'CONFLICTED', 'FAILED'],
  FAILED: ['NEEDS_RECONCILIATION', 'ROLLBACK_REQUESTED'],
};

export const TERMINAL_CHANGE_SET_STATES: readonly ChangeSetState[] = ['PROMOTED', 'ROLLED_BACK', 'FAILED'] as const;

export function canTransitionChangeSet(from: ChangeSetState, to: ChangeSetState): boolean {
  if (from === to) return true;
  return CHANGE_SET_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface WorkspaceFileState {
  readonly sha256: string;
  readonly bytes: number;
  readonly mime: string;
  readonly binary: boolean;
  readonly mode?: number;
}

/** A complete picture of which files existed and what they contained. */
export interface WorkspaceManifest {
  readonly schemaVersion: number;
  readonly workspaceId: string;
  readonly capturedAt: number;
  readonly files: Readonly<Record<string, WorkspaceFileState>>;
}

export interface WorkspaceEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mime: string;
  readonly binary: boolean;
  readonly mode?: number;
}

export interface ChangeSetEntry {
  readonly id: string;
  readonly changeSetId: string;
  readonly runId: string;
  readonly attemptId: string | null;
  readonly nodeId: string | null;
  readonly workspaceId: string;
  readonly path: string;
  /** For rename/move the original path; otherwise null. */
  readonly previousPath: string | null;
  readonly operation: ChangeOperation;
  readonly baseRevision: string | null;
  readonly beforeHash: string | null;
  readonly afterHash: string | null;
  readonly beforeRef: string | null;
  readonly afterRef: string | null;
  readonly bytes: number;
  readonly mime: string;
  readonly binary: boolean;
  readonly createdAt: number;
  readonly provenance: {
    readonly tool: string | null;
    readonly process: string | null;
    readonly surface: string | null;
  };
  readonly verification: 'unverified' | 'verified' | 'failed';
}

export interface WorkspaceChangeSet {
  readonly schemaVersion: number;
  readonly id: string;
  readonly runId: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly state: ChangeSetState;
  readonly baseRevisionId: string | null;
  readonly resultRevisionId: string | null;
  readonly rollbackOfChangeSetId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Verification facts supplied by the caller; never inferred. */
  readonly verification: {
    readonly build: 'passed' | 'failed' | 'not_run';
    readonly tests: 'passed' | 'failed' | 'not_run';
    readonly mandatoryPassed: boolean;
  };
  readonly conflictDetail: string | null;
  readonly metadata: Record<string, unknown>;
}

export function isTextMime(mime: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime === 'image/svg+xml' ||
    mime === 'application/javascript' ||
    mime === 'application/xml'
  );
}

export function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8000));
  for (let index = 0; index < sample.length; index += 1) {
    if (sample[index] === 0) return true;
  }
  return false;
}

/** Portable 64-bit-ish content hash for browser and server manifests. */
export function portableContentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (index & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export interface ManifestDiffOptions {
  readonly detectRenames?: boolean;
  readonly hashesOf?: (paths: readonly string[]) => Record<string, string>;
}

/**
 * Compare two manifests by content hash (never mtime). A file that changed in
 * place with the same size and timestamp still appears because the hash moved.
 * Renames are detected only when the moved file's content hash is unchanged.
 */
export function diffManifests(
  before: WorkspaceManifest,
  after: WorkspaceManifest,
  options: ManifestDiffOptions = {},
): Array<{
  operation: ChangeOperation;
  path: string;
  previousPath: string | null;
  before: WorkspaceFileState | null;
  after: WorkspaceFileState | null;
}> {
  const changes: Array<{
    operation: ChangeOperation;
    path: string;
    previousPath: string | null;
    before: WorkspaceFileState | null;
    after: WorkspaceFileState | null;
  }> = [];
  const deleted: string[] = [];
  const created: string[] = [];

  for (const [path, previous] of Object.entries(before.files)) {
    const next = after.files[path];
    if (!next) {
      deleted.push(path);
      continue;
    }
    if (previous.sha256 !== next.sha256) {
      const operation: ChangeOperation =
        previous.binary || next.binary ? 'binary_replace' : 'modify';
      changes.push({ operation, path, previousPath: null, before: previous, after: next });
    }
  }
  for (const [path, next] of Object.entries(after.files)) {
    if (!before.files[path]) created.push(path);
  }

  const consumedDeleted = new Set<string>();
  for (const createdPath of created) {
    const next = after.files[createdPath]!;
    if (options.detectRenames !== false) {
      const match = deleted.find((path) => !consumedDeleted.has(path) && before.files[path]!.sha256 === next.sha256);
      if (match) {
        consumedDeleted.add(match);
        const previous = before.files[match]!;
        changes.push({
          operation: match.split('/').slice(0, -1).join('/') === createdPath.split('/').slice(0, -1).join('/') ? 'rename' : 'move',
          path: createdPath,
          previousPath: match,
          before: previous,
          after: next,
        });
        continue;
      }
    }
    changes.push({ operation: 'create', path: createdPath, previousPath: null, before: null, after: next });
  }
  for (const deletedPath of deleted) {
    if (consumedDeleted.has(deletedPath)) continue;
    changes.push({ operation: 'delete', path: deletedPath, previousPath: null, before: before.files[deletedPath]!, after: null });
  }

  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

// ─── Three-way merge ───────────────────────────────────────────────────

interface EditOp {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function editScript(base: readonly string[], next: readonly string[]): EditOp[] {
  const m = base.length;
  const n = next.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = base[i] === next[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: EditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && base[i] === next[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const start = i;
    const inserted: string[] = [];
    while (i < m || j < n) {
      if (i < m && j < n && base[i] === next[j]) break;
      if (j < n && (i >= m || dp[i][j + 1] >= dp[i + 1][j])) {
        inserted.push(next[j]!);
        j += 1;
      } else {
        i += 1;
      }
    }
    ops.push({ start, end: i, lines: inserted });
  }
  return ops;
}

function applyOps(base: readonly string[], ops: readonly EditOp[]): string[] {
  const out: string[] = [];
  let cursor = 0;
  for (const op of ops) {
    while (cursor < op.start) out.push(base[cursor++]!);
    out.push(...op.lines);
    cursor = op.end;
  }
  while (cursor < base.length) out.push(base[cursor++]!);
  return out;
}

export type MergeResult =
  | { readonly ok: true; readonly content: string; readonly conflictCount: 0 }
  | { readonly ok: false; readonly conflictCount: number; readonly reason: string };

/**
 * Line-based diff3. Non-overlapping edits on both sides apply together; the
 * same region edited differently is a conflict and returns `ok: false`.
 * Binary content never enters this function.
 */
export function threeWayMerge(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { ok: true, content: ours, conflictCount: 0 };
  if (ours === base) return { ok: true, content: theirs, conflictCount: 0 };
  if (theirs === base) return { ok: true, content: ours, conflictCount: 0 };
  const baseLines = splitLines(base);
  const ourOps = editScript(baseLines, splitLines(ours));
  const theirOps = editScript(baseLines, splitLines(theirs));
  if (ourOps.length === 0) return { ok: true, content: theirs, conflictCount: 0 };
  if (theirOps.length === 0) return { ok: true, content: ours, conflictCount: 0 };

  type Tagged = { op: EditOp; side: 'ours' | 'theirs' };
  const all: Tagged[] = [
    ...ourOps.map((op) => ({ op, side: 'ours' as const })),
    ...theirOps.map((op) => ({ op, side: 'theirs' as const })),
  ].sort((a, b) => a.op.start - b.op.start || a.op.end - b.op.end || a.side.localeCompare(b.side));

  const merged: EditOp[] = [];
  let conflicts = 0;
  let index = 0;
  while (index < all.length) {
    const group: Tagged[] = [all[index]!];
    let groupEnd = all[index]!.op.end;
    let cursor = index + 1;
    while (cursor < all.length && all[cursor]!.op.start <= groupEnd) {
      group.push(all[cursor]!);
      groupEnd = Math.max(groupEnd, all[cursor]!.op.end);
      cursor += 1;
    }
    const oursGroup = group.filter((entry) => entry.side === 'ours');
    const theirsGroup = group.filter((entry) => entry.side === 'theirs');
    if (oursGroup.length === 0) {
      merged.push(...theirsGroup.map((entry) => entry.op));
    } else if (theirsGroup.length === 0) {
      merged.push(...oursGroup.map((entry) => entry.op));
    } else {
      const start = Math.min(...group.map((entry) => entry.op.start));
      const end = Math.max(...group.map((entry) => entry.op.end));
      const baseSlice = baseLines.slice(start, end);
      const ourSlice = applyOps(baseSlice, normalizeGroupOps(oursGroup, start, end));
      const theirSlice = applyOps(baseSlice, normalizeGroupOps(theirsGroup, start, end));
      if (ourSlice.join('\n') === theirSlice.join('\n')) {
        merged.push({ start, end, lines: ourSlice });
      } else {
        conflicts += 1;
      }
    }
    index = cursor;
  }
  if (conflicts > 0) {
    return { ok: false, conflictCount: conflicts, reason: `${conflicts} overlapping region(s) changed differently on both sides` };
  }
  const result = applyOps(baseLines, merged).join('\n');
  const suffix = ours.endsWith('\n') || theirs.endsWith('\n') ? '\n' : '';
  return { ok: true, content: result + suffix, conflictCount: 0 };
}

function normalizeGroupOps(group: readonly { op: EditOp }[], start: number, end: number): EditOp[] {
  // Map each op's coordinates onto the local base slice. Gaps between ops in
  // one group are copied from the base, so an op spanning [start, end] is
  // extended to cover the whole region only when it was already that wide.
  return group
    .map(({ op }) => ({
      start: Math.max(start, op.start) - start,
      end: Math.min(end, op.end) - start,
      lines: op.lines,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

// ─── Rollback planning ─────────────────────────────────────────────────

export type RollbackActionKind =
  | 'revert_modify'
  | 'delete_created'
  | 'restore_deleted'
  | 'reverse_rename'
  | 'three_way_merge'
  | 'already_reverted'
  | 'conflict';

export interface RollbackAction {
  readonly entryId: string;
  readonly path: string;
  readonly previousPath: string | null;
  readonly kind: RollbackActionKind;
  readonly reason: string;
  readonly currentHash: string | null;
  readonly expectedHash: string | null;
  readonly targetHash: string | null;
}

/**
 * Decide what a rollback may do without inspecting content first. The safety
 * rule is absolute: a file whose current hash is neither the expected
 * postimage nor the preimage is newer work and is never overwritten.
 */
export function planRollback(
  entries: readonly ChangeSetEntry[],
  currentFiles: Readonly<Record<string, WorkspaceFileState>>,
): RollbackAction[] {
  const actions: RollbackAction[] = [];
  for (const entry of entries) {
    const current = currentFiles[entry.path];
    const currentHash = current?.sha256 ?? null;
    if (entry.operation === 'create') {
      if (currentHash === null) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: null, kind: 'already_reverted',
          reason: 'the created file is already absent', currentHash, expectedHash: entry.afterHash, targetHash: null,
        });
      } else if (currentHash === entry.afterHash) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: null, kind: 'delete_created',
          reason: 'the agent-created file is unchanged since creation', currentHash, expectedHash: entry.afterHash, targetHash: null,
        });
      } else {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: null, kind: 'conflict',
          reason: 'the created file was modified after the change set; preserving it',
          currentHash, expectedHash: entry.afterHash, targetHash: null,
        });
      }
      continue;
    }
    if (entry.operation === 'delete') {
      if (currentHash === null) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: null, kind: 'restore_deleted',
          reason: 'the deleted file is absent; restoring from its preimage', currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      } else if (currentHash === entry.beforeHash) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: null, kind: 'already_reverted',
          reason: 'the original file content is already present', currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      } else {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: null, kind: 'conflict',
          reason: 'a different file now exists at the deleted path; preserving it',
          currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      }
      continue;
    }
    if (entry.operation === 'rename' || entry.operation === 'move') {
      const original = entry.previousPath ? currentFiles[entry.previousPath] : undefined;
      const originalHash = original?.sha256 ?? null;
      if (currentHash === null && originalHash === null) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: entry.previousPath, kind: 'conflict',
          reason: 'neither the moved file nor its original path exists',
          currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      } else if (currentHash === entry.afterHash && originalHash === null) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: entry.previousPath, kind: 'reverse_rename',
          reason: 'the moved file is unchanged and the original path is free', currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      } else if (currentHash === null && originalHash === entry.beforeHash) {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: entry.previousPath, kind: 'already_reverted',
          reason: 'the original path already holds the preimage', currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      } else {
        actions.push({
          entryId: entry.id, path: entry.path, previousPath: entry.previousPath, kind: 'conflict',
          reason: 'the moved file or its original path changed after the change set',
          currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
        });
      }
      continue;
    }
    // modify / binary_replace / metadata
    if (currentHash === entry.afterHash) {
      actions.push({
        entryId: entry.id, path: entry.path, previousPath: null, kind: 'revert_modify',
        reason: 'the file still matches the change set postimage', currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
      });
    } else if (currentHash === entry.beforeHash) {
      actions.push({
        entryId: entry.id, path: entry.path, previousPath: null, kind: 'already_reverted',
        reason: 'the file already matches the preimage', currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
      });
    } else if (entry.binary || entry.afterHash === null || entry.beforeHash === null) {
      actions.push({
        entryId: entry.id, path: entry.path, previousPath: null, kind: 'conflict',
        reason: entry.binary
          ? 'binary content changed after the change set and cannot be merged'
          : 'the file changed after the change set and has no comparable preimage',
        currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
      });
    } else {
      actions.push({
        entryId: entry.id, path: entry.path, previousPath: null, kind: 'three_way_merge',
        reason: 'the file changed after the change set; a text merge can preserve both sides',
        currentHash, expectedHash: entry.afterHash, targetHash: entry.beforeHash,
      });
    }
  }
  return actions;
}

/** Port the execution kernel calls to capture mutations around one tool attempt. */
export interface ChangeCaptureRequest {
  readonly workspaceId: string;
  readonly runId: string;
  readonly rootDir: string;
  readonly objective: string;
  readonly conversationId?: string | null;
  readonly tool?: string | null;
  readonly process?: string | null;
  readonly surface?: string | null;
  readonly nodeId?: string | null;
  readonly attemptId?: string | null;
}

export interface ChangeCaptureHandle {
  readonly captureId: string;
  readonly workspaceId: string;
  readonly runId: string;
}

export interface ChangeCaptureFinish {
  readonly attemptId?: string | null;
  readonly nodeId?: string | null;
  readonly tool?: string | null;
  readonly process?: string | null;
  readonly state?: ChangeSetState;
  readonly verification?: WorkspaceChangeSet['verification'];
}

export interface ChangeSetSummary {
  readonly id: string;
  readonly state: ChangeSetState;
  readonly entryCount: number;
  readonly paths: readonly string[];
}

export interface ChangeRecorderPort {
  beginChangeCapture(request: ChangeCaptureRequest): ChangeCaptureHandle | null;
  finishChangeCapture(handle: ChangeCaptureHandle, finish?: ChangeCaptureFinish): ChangeSetSummary | null;
}

export function changeSetHasBlockingConflict(changeSet: WorkspaceChangeSet): boolean {
  return changeSet.state === 'CONFLICTED' || changeSet.state === 'NEEDS_RECONCILIATION' || changeSet.state === 'FAILED';
}

/** Honest promotion label derived from state and verification facts. */
export function promotionReadiness(changeSet: WorkspaceChangeSet): {
  readonly ready: boolean;
  readonly label: string;
} {
  if (changeSetHasBlockingConflict(changeSet)) return { ready: false, label: changeSet.state === 'CONFLICTED' ? 'Conflicted' : 'Needs reconciliation' };
  if (changeSet.state === 'PROMOTED') return { ready: false, label: 'Promoted' };
  if (changeSet.state === 'ROLLED_BACK') return { ready: false, label: 'Rolled back' };
  if (changeSet.verification.build === 'failed' || changeSet.verification.tests === 'failed') {
    return { ready: false, label: 'Verification failed' };
  }
  if (changeSet.verification.mandatoryPassed) return { ready: true, label: 'Ready to promote' };
  return { ready: false, label: 'Staged, awaiting verification' };
}
