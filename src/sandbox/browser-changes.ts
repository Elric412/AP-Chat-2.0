/**
 * Browser VFS revisions and reversible change sets.
 *
 * The browser sandbox keeps its in-memory virtual filesystem. This module
 * layers content-hash revisions and change sets over the same session files,
 * reusing the pure diff/manifest/rollback model from the execution layer.
 * No second browser filesystem is created: every rollback writes through the
 * session's file accessor.
 */

import {
  diffManifests,
  isTextMime,
  planRollback,
  portableContentHash,
  threeWayMerge,
  type ChangeOperation,
  type ChangeSetEntry,
  type WorkspaceChangeSet,
  type WorkspaceFileState,
  type WorkspaceManifest,
} from '../execution/workspace-changes';
import type { SandboxFile } from './types';

export const BROWSER_CHANGE_SET_SCHEMA_VERSION = 1;

export interface BrowserWorkspaceRevision {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentRevisionId: string | null;
  readonly changeSetId: string | null;
  readonly createdAt: number;
  readonly manifest: WorkspaceManifest;
}

export interface BrowserVfsAccess {
  readonly readFiles: () => SandboxFile[];
  readonly setFile: (file: SandboxFile) => void;
  readonly deleteFile: (path: string) => boolean;
}

export interface BrowserCaptureInfo {
  readonly tool: string;
  readonly process: string;
  readonly surface?: string;
}

export interface BrowserCaptureHandle {
  readonly captureId: string;
  readonly conversationId: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly baseRevisionId: string;
  readonly before: WorkspaceManifest;
  readonly beforeFiles: ReadonlyMap<string, SandboxFile>;
}

export interface BrowserChangeSetView {
  readonly changeSet: WorkspaceChangeSet;
  readonly entries: readonly ChangeSetEntry[];
  readonly diff: readonly {
    readonly path: string;
    readonly previousPath: string | null;
    readonly operation: ChangeOperation;
    readonly beforeText: string | null;
    readonly afterText: string | null;
    readonly binary: boolean;
  }[];
  readonly readiness: { readonly ready: boolean; readonly label: string };
}

interface StoredBlob {
  readonly base64: string;
  readonly bytes: number;
  readonly mimeType: string;
}

interface ConversationChangeState {
  readonly conversationId: string;
  readonly workspaceId: string;
  revisions: BrowserWorkspaceRevision[];
  lastRevisionId: string | null;
  changeSets: WorkspaceChangeSet[];
  entries: Map<string, ChangeSetEntry[]>;
  /** Paths captured before an operation, by changeSetId, used for diffs. */
  snapshots: Map<string, { before: ReadonlyMap<string, SandboxFile>; after: ReadonlyMap<string, SandboxFile> }>;
}

const MAX_REVISIONS = 60;
const MAX_CHANGE_SETS = 120;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BLOB_BYTES = 24 * 1024 * 1024;

const stateByConversation = new Map<string, ConversationChangeState>();
const changeSetIndex = new Map<string, string>();
const blobs = new Map<string, StoredBlob>();
let blobBytesTotal = 0;
let sequence = 0;

function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}_${Date.now().toString(36)}_${sequence.toString(36)}`;
}

function stateFor(conversationId: string): ConversationChangeState {
  const existing = stateByConversation.get(conversationId);
  if (existing) return existing;
  const created: ConversationChangeState = {
    conversationId,
    workspaceId: `browser:${conversationId}`,
    revisions: [],
    lastRevisionId: null,
    changeSets: [],
    entries: new Map(),
    snapshots: new Map(),
  };
  stateByConversation.set(conversationId, created);
  return created;
}

export function safeBrowserPath(value: string): string | null {
  if (!value || value.length > 1024 || value.includes('\0')) return null;
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) return null;
  const normalized = value.replace(/\\/g, '/');
  if (normalized.split('/').some((segment) => segment === '..')) return null;
  return normalized;
}

function workspaceState(workspaceId: string, file: SandboxFile): WorkspaceFileState {
  return {
    sha256: portableContentHash(file.contentB64),
    bytes: file.bytes,
    mime: file.mimeType,
    binary: !isTextMime(file.mimeType),
  };
}

function manifestFromFiles(workspaceId: string, files: readonly SandboxFile[]): WorkspaceManifest {
  const entries: Record<string, WorkspaceFileState> = {};
  for (const file of files) {
    const safe = safeBrowserPath(file.path);
    if (!safe) continue;
    entries[safe] = workspaceState(workspaceId, file);
  }
  return { schemaVersion: 1, workspaceId, capturedAt: Date.now(), files: entries };
}

function storeBlob(base64: string, bytes: number, mimeType: string): string | null {
  const hash = portableContentHash(base64);
  const ref = `mem:${hash}`;
  const existing = blobs.get(ref);
  if (existing) return ref;
  if (bytes > MAX_BLOB_BYTES || blobBytesTotal + bytes > MAX_TOTAL_BLOB_BYTES) return null;
  blobs.set(ref, { base64, bytes, mimeType });
  blobBytesTotal += bytes;
  return ref;
}

function writeBlob(base64: string, bytes: number, mimeType: string): { ref: string | null; hash: string } {
  return { ref: storeBlob(base64, bytes, mimeType), hash: portableContentHash(base64) };
}

function fileFromBlob(ref: string, path: string): SandboxFile | null {
  const blob = blobs.get(ref);
  if (!blob) return null;
  return { path, contentB64: blob.base64, bytes: blob.bytes, mimeType: blob.mimeType, updatedAt: Date.now() };
}

function decodeText(file: SandboxFile): string | null {
  if (!isTextMime(file.mimeType)) return null;
  try {
    const binary = atob(file.contentB64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function encodeText(path: string, text: string, mimeType: string): SandboxFile {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return { path, contentB64: btoa(binary), bytes: bytes.length, mimeType, updatedAt: Date.now() };
}

function revisionFor(state: ConversationChangeState, manifest: WorkspaceManifest, changeSetId: string | null): BrowserWorkspaceRevision {
  const revision: BrowserWorkspaceRevision = {
    id: nextId('wrev'),
    workspaceId: state.workspaceId,
    parentRevisionId: state.lastRevisionId,
    changeSetId,
    createdAt: Date.now(),
    manifest,
  };
  state.revisions.push(revision);
  state.lastRevisionId = revision.id;
  if (state.revisions.length > MAX_REVISIONS) state.revisions.splice(0, state.revisions.length - MAX_REVISIONS);
  return revision;
}

/** Snapshot the session before a mutation so the preimage is always durable in-session. */
export function beginBrowserCapture(
  conversationId: string,
  objective: string,
  access: BrowserVfsAccess,
): BrowserCaptureHandle {
  const state = stateFor(conversationId);
  const files = access.readFiles();
  const beforeFiles = new Map<string, SandboxFile>();
  for (const file of files) {
    const safe = safeBrowserPath(file.path);
    if (safe) beforeFiles.set(safe, file);
  }
  const before = manifestFromFiles(state.workspaceId, files);
  if (!state.lastRevisionId) {
    revisionFor(state, before, null);
  }
  return {
    captureId: nextId('bcap'),
    conversationId,
    workspaceId: state.workspaceId,
    objective,
    baseRevisionId: state.lastRevisionId ?? '',
    before,
    beforeFiles,
  };
}

export function finishBrowserCapture(
  capture: BrowserCaptureHandle,
  access: BrowserVfsAccess,
  info: BrowserCaptureInfo,
): BrowserChangeSetView | null {
  const state = stateFor(capture.conversationId);
  const afterFiles = new Map<string, SandboxFile>();
  for (const file of access.readFiles()) {
    const safe = safeBrowserPath(file.path);
    if (safe) afterFiles.set(safe, file);
  }
  const after = manifestFromFiles(state.workspaceId, [...afterFiles.values()]);
  const changes = diffManifests(capture.before, after).filter((change) => {
    const target = change.path;
    return Boolean(safeBrowserPath(target)) && (!change.previousPath || Boolean(safeBrowserPath(change.previousPath)));
  });
  if (changes.length === 0) return null;

  const now = Date.now();
  const changeSetId = nextId('bcs');
  const runId = `browser:${capture.conversationId}`;
  const entries: ChangeSetEntry[] = changes.map((change) => {
    const beforeFile = change.previousPath ? capture.beforeFiles.get(change.previousPath) ?? null : change.before ? capture.beforeFiles.get(change.path) ?? null : null;
    const afterFile = change.after ? afterFiles.get(change.path) ?? null : null;
    const beforeStored = beforeFile ? writeBlob(beforeFile.contentB64, beforeFile.bytes, beforeFile.mimeType) : null;
    const afterStored = afterFile ? writeBlob(afterFile.contentB64, afterFile.bytes, afterFile.mimeType) : null;
    const stateAfter = change.after;
    return {
      id: nextId('bentry'),
      changeSetId,
      runId,
      attemptId: null,
      nodeId: null,
      workspaceId: state.workspaceId,
      path: change.path,
      previousPath: change.previousPath,
      operation: change.operation,
      baseRevision: capture.baseRevisionId,
      beforeHash: change.before?.sha256 ?? null,
      afterHash: change.after?.sha256 ?? null,
      beforeRef: beforeStored?.ref ?? null,
      afterRef: afterStored?.ref ?? null,
      bytes: stateAfter?.bytes ?? change.before?.bytes ?? 0,
      mime: stateAfter?.mime ?? change.before?.mime ?? 'application/octet-stream',
      binary: stateAfter?.binary ?? change.before?.binary ?? false,
      createdAt: now,
      provenance: {
        tool: info.tool,
        process: info.process,
        surface: info.surface ?? 'browser-sandbox',
      },
      verification: 'unverified',
    };
  });

  const resultRevision = revisionFor(state, after, changeSetId);
  const changeSet: WorkspaceChangeSet = {
    schemaVersion: BROWSER_CHANGE_SET_SCHEMA_VERSION,
    id: changeSetId,
    runId,
    workspaceId: state.workspaceId,
    objective: capture.objective,
    state: 'APPLIED',
    baseRevisionId: capture.baseRevisionId || null,
    resultRevisionId: resultRevision.id,
    rollbackOfChangeSetId: null,
    createdAt: now,
    updatedAt: now,
    verification: { build: 'not_run', tests: 'not_run', mandatoryPassed: false },
    conflictDetail: null,
    metadata: { conversationId: capture.conversationId, surface: 'browser' },
  };
  state.changeSets.push(changeSet);
  state.entries.set(changeSetId, entries);
  state.snapshots.set(changeSetId, { before: capture.beforeFiles, after: afterFiles });
  changeSetIndex.set(changeSetId, capture.conversationId);
  if (state.changeSets.length > MAX_CHANGE_SETS) {
    const removed = state.changeSets.splice(0, state.changeSets.length - MAX_CHANGE_SETS);
    for (const old of removed) {
      state.entries.delete(old.id);
      state.snapshots.delete(old.id);
      changeSetIndex.delete(old.id);
    }
  }
  return inspectState(state, changeSet);
}

export function listBrowserRevisions(conversationId: string): BrowserWorkspaceRevision[] {
  return [...(stateByConversation.get(conversationId)?.revisions ?? [])];
}

function readinessFor(changeSet: WorkspaceChangeSet): { ready: boolean; label: string } {
  if (changeSet.state === 'CONFLICTED') return { ready: false, label: 'Conflicted' };
  if (changeSet.state === 'ROLLED_BACK') return { ready: false, label: 'Rolled back' };
  if (changeSet.state === 'PROMOTED') return { ready: false, label: 'Promoted' };
  return { ready: false, label: 'Staged in browser sandbox' };
}

function inspectState(state: ConversationChangeState, changeSet: WorkspaceChangeSet): BrowserChangeSetView {
  const entries = state.entries.get(changeSet.id) ?? [];
  const snapshots = state.snapshots.get(changeSet.id);
  const diff = entries.map((entry) => {
    const beforeFile = snapshots?.before.get(entry.previousPath ?? entry.path) ?? null;
    const afterFile = snapshots?.after.get(entry.path) ?? null;
    const binary = entry.binary;
    return {
      path: entry.path,
      previousPath: entry.previousPath,
      operation: entry.operation,
      beforeText: binary ? null : beforeFile ? decodeText(beforeFile) : null,
      afterText: binary ? null : afterFile ? decodeText(afterFile) : null,
      binary,
    };
  });
  return { changeSet, entries, diff, readiness: readinessFor(changeSet) };
}

export function listBrowserChangeSets(conversationId: string): BrowserChangeSetView[] {
  const state = stateByConversation.get(conversationId);
  if (!state) return [];
  return state.changeSets.map((changeSet) => inspectState(state, changeSet)).reverse();
}

export function inspectBrowserChangeSet(conversationId: string, changeSetId: string): BrowserChangeSetView | null {
  const state = stateByConversation.get(conversationId);
  const changeSet = state?.changeSets.find((item) => item.id === changeSetId);
  return state && changeSet ? inspectState(state, changeSet) : null;
}

export function clearBrowserChanges(conversationId: string): void {
  const state = stateByConversation.get(conversationId);
  if (!state) return;
  for (const changeSet of state.changeSets) {
    changeSetIndex.delete(changeSet.id);
    for (const entry of state.entries.get(changeSet.id) ?? []) {
      for (const ref of [entry.beforeRef, entry.afterRef]) {
        if (!ref) continue;
        const blob = blobs.get(ref);
        if (blob) {
          blobBytesTotal -= blob.bytes;
          blobs.delete(ref);
        }
      }
    }
  }
  stateByConversation.delete(conversationId);
}

export interface BrowserRollbackResult {
  readonly ok: boolean;
  readonly code:
    | 'ROLLED_BACK'
    | 'ROLLBACK_ALREADY_DONE'
    | 'NOT_FOUND'
    | 'INVALID_STATE'
    | 'CONFLICTED'
    | 'NEEDS_RECONCILIATION';
  readonly reason: string;
  readonly conflicts: readonly { readonly path: string; readonly reason: string; readonly kind: string }[];
  readonly changeSet: WorkspaceChangeSet | null;
  readonly compensatingChangeSetId: string | null;
  readonly merged?: readonly string[];
  readonly mergedPaths?: readonly string[];
}

function replaceChangeSet(state: ConversationChangeState, updated: WorkspaceChangeSet): WorkspaceChangeSet {
  const index = state.changeSets.findIndex((item) => item.id === updated.id);
  if (index >= 0) state.changeSets[index] = updated;
  return updated;
}

/**
 * Revert one browser change set without overwriting newer edits. Compatible
 * text changes go through the same three-way merge as server rollback;
 * everything else conflicts and is left untouched.
 */
export function rollbackBrowserChangeSet(
  conversationId: string,
  changeSetId: string,
  access: BrowserVfsAccess,
  options: { allowThreeWayMerge?: boolean } = {},
): BrowserRollbackResult {
  const state = stateByConversation.get(conversationId);
  const original = state?.changeSets.find((item) => item.id === changeSetId) ?? null;
  if (!state || !original) {
    return {
      ok: false, code: 'NOT_FOUND', reason: 'change set not found', conflicts: [],
      changeSet: null, compensatingChangeSetId: null, mergedPaths: [],
    };
  }
  if (original.state === 'ROLLED_BACK') {
    return {
      ok: true, code: 'ROLLBACK_ALREADY_DONE', reason: 'the change set is already rolled back', conflicts: [],
      changeSet: original, compensatingChangeSetId: null, mergedPaths: [],
    };
  }
  if (!['APPLIED', 'READY_TO_PROMOTE', 'PROMOTED', 'CONFLICTED'].includes(original.state)) {
    return {
      ok: false, code: 'INVALID_STATE', reason: `cannot roll back a change set in state ${original.state}`, conflicts: [],
      changeSet: original, compensatingChangeSetId: null, mergedPaths: [],
    };
  }
  const entries = state.entries.get(changeSetId) ?? [];
  const currentFiles = access.readFiles();
  const currentByName = new Map<string, SandboxFile>();
  for (const file of currentFiles) {
    const safe = safeBrowserPath(file.path);
    if (safe) currentByName.set(safe, file);
  }
  const currentManifest = manifestFromFiles(state.workspaceId, currentFiles);
  const actions = planRollback(entries, currentManifest.files);
  const allowMerge = options.allowThreeWayMerge !== false;
  const now = Date.now();
  const conflicts: { path: string; reason: string; kind: string }[] = [];
  const mergedPaths: string[] = [];
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));

  interface PlannedWrite {
    readonly entry: ChangeSetEntry;
    readonly action: (typeof actions)[number];
    readonly currentHash: string | null;
    readonly targetFile: SandboxFile | null;
    readonly targetHash: string | null;
    readonly mergedFrom: string | null;
  }
  const plan: PlannedWrite[] = [];

  for (const action of actions) {
    const entry = entryById.get(action.entryId);
    if (!entry) continue;
    const label = entry.previousPath ? `${entry.previousPath} → ${entry.path}` : entry.path;
    if (action.kind === 'already_reverted') continue;
    if (action.kind === 'conflict') {
      conflicts.push({ path: label, reason: action.reason, kind: 'concurrent_modification' });
      continue;
    }
    if (action.kind === 'delete_created') {
      plan.push({ entry, action, currentHash: action.currentHash, targetFile: null, targetHash: null, mergedFrom: null });
      continue;
    }
    const blobRef = entry.beforeRef;
    const beforeFile = blobRef ? fileFromBlob(blobRef, entry.path) : null;
    if (!beforeFile) {
      conflicts.push({ path: label, reason: 'the preimage for this file was not preserved in the browser session', kind: 'missing_preimage' });
      continue;
    }
    if (action.kind === 'revert_modify' || action.kind === 'restore_deleted') {
      plan.push({ entry, action, currentHash: action.currentHash, targetFile: beforeFile, targetHash: entry.beforeHash, mergedFrom: null });
      continue;
    }
    if (action.kind === 'reverse_rename') {
      const moved = currentByName.get(entry.path);
      if (!moved) {
        conflicts.push({ path: label, reason: 'the moved file is no longer present', kind: 'concurrent_modification' });
        continue;
      }
      const target = entry.previousPath ? safeBrowserPath(entry.previousPath) : null;
      if (!target) {
        conflicts.push({ path: label, reason: 'the original path is invalid', kind: 'invalid_path' });
        continue;
      }
      plan.push({
        entry, action, currentHash: action.currentHash,
        targetFile: { ...moved, path: target, updatedAt: now },
        targetHash: entry.beforeHash,
        mergedFrom: entry.path,
      });
      continue;
    }
    if (action.kind === 'three_way_merge') {
      const currentFile = currentByName.get(entry.path);
      const afterFile = entry.afterRef ? fileFromBlob(entry.afterRef, entry.path) : null;
      if (!allowMerge || !currentFile || !afterFile || entry.binary) {
        conflicts.push({ path: label, reason: 'the file changed after the change set and cannot be text-merged', kind: 'concurrent_modification' });
        continue;
      }
      const baseText = decodeText(afterFile);
      const oursText = decodeText(currentFile);
      const theirsText = decodeText(beforeFile);
      if (baseText === null || oursText === null || theirsText === null) {
        conflicts.push({ path: label, reason: 'binary or non-text content changed after the change set', kind: 'concurrent_modification' });
        continue;
      }
      const merge = threeWayMerge(baseText, oursText, theirsText);
      if (!merge.ok) {
        conflicts.push({ path: label, reason: `three-way merge conflict: ${merge.reason}`, kind: 'merge_conflict' });
        continue;
      }
      const mergedFile = encodeText(entry.path, merge.content, entry.mime);
      const targetHash = portableContentHash(mergedFile.contentB64);
      mergedPaths.push(entry.path);
      plan.push({
        entry, action, currentHash: action.currentHash, targetFile: mergedFile, targetHash, mergedFrom: entry.path,
      });
    }
  }

  if (conflicts.length > 0) {
    const updated = replaceChangeSet(state, {
      ...original,
      state: 'CONFLICTED',
      updatedAt: now,
      conflictDetail: conflicts.map((conflict) => `${conflict.path}: ${conflict.reason}`).join('; '),
      metadata: {
        ...original.metadata,
        rollbackAttempts: [...((Array.isArray(original.metadata.rollbackAttempts) ? original.metadata.rollbackAttempts : []) as unknown[]), { at: now, conflicts }],
      },
    });
    return {
      ok: false, code: 'CONFLICTED', reason: 'rollback blocked to protect newer file state',
      conflicts, changeSet: updated, compensatingChangeSetId: null, mergedPaths: [],
    };
  }

  // Apply preflighted writes to the session VFS.
  const inverseEntries: ChangeSetEntry[] = [];
  const applied: PlannedWrite[] = [];
  try {
    for (const item of plan) {
      const { entry, action } = item;
      if (action.kind === 'delete_created') {
        access.deleteFile(entry.path);
      } else if (action.kind === 'reverse_rename' && item.targetFile) {
        access.deleteFile(entry.path);
        access.setFile(item.targetFile);
      } else if (item.targetFile) {
        access.setFile(item.targetFile);
      }
      applied.push(item);
      const targetRef = item.targetFile ? writeBlob(item.targetFile.contentB64, item.targetFile.bytes, item.targetFile.mimeType) : null;
      const currentFile = currentByName.get(entry.path) ?? (item.mergedFrom ? currentByName.get(item.mergedFrom) : null) ?? null;
      const currentRef = currentFile ? writeBlob(currentFile.contentB64, currentFile.bytes, currentFile.mimeType) : null;
      let operation: ChangeOperation;
      let path = entry.path;
      let previousPath: string | null = null;
      if (action.kind === 'delete_created') operation = 'delete';
      else if (action.kind === 'restore_deleted') operation = 'create';
      else if (action.kind === 'reverse_rename') {
        operation = entry.operation === 'rename' ? 'rename' : 'move';
        path = item.targetFile?.path ?? entry.previousPath ?? entry.path;
        previousPath = entry.path;
      } else operation = entry.binary ? 'binary_replace' : 'modify';
      inverseEntries.push({
        id: nextId('bentry'),
        changeSetId: '',
        runId: original.runId,
        attemptId: null,
        nodeId: null,
        workspaceId: state.workspaceId,
        path,
        previousPath,
        operation,
        baseRevision: original.resultRevisionId,
        beforeHash: item.currentHash,
        afterHash: item.targetHash,
        beforeRef: currentRef?.ref ?? null,
        afterRef: targetRef?.ref ?? null,
        bytes: item.targetFile?.bytes ?? 0,
        mime: item.targetFile?.mimeType ?? entry.mime,
        binary: entry.binary,
        createdAt: now,
        provenance: { tool: 'browser.rollback', process: 'browser-sandbox', surface: 'browser' },
        verification: 'unverified',
      });
    }
  } catch (error) {
    // In-memory writes are synchronous; if this ever throws, surface honestly.
    replaceChangeSet(state, {
      ...original,
      state: 'CONFLICTED',
      updatedAt: now,
      conflictDetail: `rollback failed while applying: ${error instanceof Error ? error.message : String(error)}`,
    });
    return {
      ok: false, code: 'CONFLICTED', reason: 'rollback failed while applying changes',
      conflicts: [{ path: '*', reason: error instanceof Error ? error.message : String(error), kind: 'apply_failed' }],
      changeSet: state.changeSets.find((item) => item.id === changeSetId) ?? original,
      compensatingChangeSetId: null, mergedPaths: [],
    };
  }

  const finalFiles = access.readFiles();
  const finalManifest = manifestFromFiles(state.workspaceId, finalFiles);
  const compensatingId = nextId('bcs');
  const withIds = inverseEntries.map((entry) => ({ ...entry, changeSetId: compensatingId }));
  const resultRevision = revisionFor(state, finalManifest, compensatingId);
  const compensating: WorkspaceChangeSet = {
    schemaVersion: BROWSER_CHANGE_SET_SCHEMA_VERSION,
    id: compensatingId,
    runId: original.runId,
    workspaceId: state.workspaceId,
    objective: `Rollback of ${original.objective}`,
    state: 'APPLIED',
    baseRevisionId: original.resultRevisionId,
    resultRevisionId: resultRevision.id,
    rollbackOfChangeSetId: original.id,
    createdAt: now,
    updatedAt: now,
    verification: { build: 'not_run', tests: 'not_run', mandatoryPassed: false },
    conflictDetail: null,
    metadata: {
      conversationId,
      rollbackOf: original.id,
      originalState: original.state,
      mergedPaths,
    },
  };
  state.changeSets.push(compensating);
  state.entries.set(compensatingId, withIds);
  changeSetIndex.set(compensatingId, conversationId);
  const originalUpdated = replaceChangeSet(state, {
    ...original,
    state: 'ROLLED_BACK',
    updatedAt: now,
    conflictDetail: null,
    metadata: {
      ...original.metadata,
      rollback: {
        compensatingChangeSetId: compensatingId,
        rolledBackAt: now,
        appliedEntries: applied.length,
        mergedPaths,
      },
    },
  });
  const snapshots = state.snapshots.get(original.id);
  if (snapshots) state.snapshots.set(compensatingId, { before: snapshots.after, after: new Map(finalFiles.map((file) => [file.path, file])) });
  return {
    ok: true,
    code: 'ROLLED_BACK',
    reason: mergedPaths.length > 0
      ? `rolled back; ${mergedPaths.length} file(s) merged with newer text edits`
      : 'rolled back without overwriting newer work',
    conflicts: [],
    changeSet: originalUpdated,
    compensatingChangeSetId: compensatingId,
    mergedPaths,
  };
}

/** Test helper: total blob bytes retained by the browser change store. */
export function browserChangeBlobBytes(): number {
  return blobBytesTotal;
}
