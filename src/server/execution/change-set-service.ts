/**
 * Reversible workspaces: capture, promote, rollback and crash recovery.
 *
 * Every mutation path that can reach a filesystem is wrapped in a capture: a
 * content-hash manifest of the workspace before and after, with preimages and
 * postimages stored in the content-addressed object store. A diff becomes one
 * change set and one workspace revision. Promotion and rollback are journaled
 * through durable change-set states and always re-check the current file hash
 * before replacing anything, so newer user work is never overwritten.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '../../lib/uuid';
import { sha256Hex, ContentObjectStore, ObjectStoreError } from './object-store';
import type { OperationalStore } from '../../execution/operational-store';
import {
  diffManifests,
  isTextMime,
  looksBinary,
  planRollback,
  portableContentHash,
  promotionReadiness,
  threeWayMerge,
  type ChangeCaptureFinish,
  type ChangeCaptureHandle,
  type ChangeCaptureRequest,
  type ChangeOperation,
  type ChangeRecorderPort,
  type ChangeSetEntry,
  type ChangeSetState,
  type ChangeSetSummary,
  type WorkspaceChangeSet,
  type WorkspaceFileState,
  type WorkspaceManifest,
} from '../../execution/workspace-changes';

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);
const MAX_FILES = 2_000;
const MAX_DEPTH = 8;
const MAX_HASHED_BYTES = 64 * 1024 * 1024;
const MAX_CAPTURE_BLOB_BYTES = 64 * 1024 * 1024;

export type PromotionPolicy = 'require_verification' | 'immediate_staged' | 'manual_approved';

export interface ChangeSetView {
  readonly changeSet: WorkspaceChangeSet;
  readonly entries: readonly ChangeSetEntry[];
  readonly diff: readonly {
    readonly path: string;
    readonly previousPath: string | null;
    readonly operation: ChangeOperation;
    readonly beforeHash: string | null;
    readonly afterHash: string | null;
    readonly beforeText: string | null;
    readonly afterText: string | null;
    readonly binary: boolean;
  }[];
  readonly readiness: { readonly ready: boolean; readonly label: string };
}

function mimeForPath(relPath: string): string {
  const lower = relPath.toLowerCase();
  const ext = path.extname(lower);
  const map: Record<string, string> = {
    '.ts': 'text/typescript',
    '.tsx': 'text/typescript',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.cjs': 'application/javascript',
    '.jsx': 'application/javascript',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.csv': 'text/csv',
    '.xml': 'application/xml',
    '.yaml': 'text/yaml',
    '.yml': 'text/yaml',
    '.py': 'text/x-python',
    '.sh': 'text/x-shellscript',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
  };
  return map[ext] ?? 'application/octet-stream';
}

function isBinaryBuffer(buffer: Buffer, relPath: string): boolean {
  if (looksBinary(buffer)) return true;
  const mime = mimeForPath(relPath);
  return !isTextMime(mime);
}

function canonicalManifestHash(manifest: WorkspaceManifest): string {
  const files = Object.keys(manifest.files)
    .sort()
    .map((key) => [key, manifest.files[key]!.sha256, manifest.files[key]!.bytes] as const);
  return `sha256:${sha256Hex(JSON.stringify(files))}`;
}

function safeJoin(rootDir: string, relPath: string): string {
  if (!relPath || relPath.includes('\0')) throw new Error('invalid workspace path');
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) throw new Error('absolute workspace path rejected');
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) throw new Error('path traversal rejected');
  const root = path.resolve(rootDir);
  const target = path.resolve(root, normalized);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('path escapes the workspace');
  // Reject symlinks in any existing path component, and the target itself.
  let cursor = root;
  const segments = path.relative(root, target).split(path.sep).filter(Boolean);
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      break; // The rest of the path does not exist yet.
    }
    if (stat.isSymbolicLink()) throw new Error('symlink path rejected');
  }
  return target;
}

function atomicWriteFile(rootDir: string, relPath: string, data: Buffer): void {
  const target = safeJoin(rootDir, relPath);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  // Re-check every directory component is still not a symlink after creation.
  safeJoin(rootDir, relPath);
  let mode = 0o600;
  try {
    const stat = fs.statSync(target);
    if (stat.isFile()) mode = stat.mode & 0o777;
  } catch {
    // new file
  }
  const tmp = path.join(directory, `.${path.basename(target)}.apchat-tmp-${uuidv7()}`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    try {
      const dirFd = fs.openSync(directory, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync unavailable on some platforms.
    }
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

function readFileIfRegular(target: string): Buffer | null {
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size > MAX_HASHED_BYTES) return null;
    return fs.readFileSync(target);
  } catch {
    return null;
  }
}

interface SnapshotResult {
  readonly manifest: WorkspaceManifest;
  readonly blobs: Readonly<Record<string, string | null>>;
  readonly skipped: readonly string[];
  readonly missingPreimages: readonly string[];
}

interface InternalCapture {
  readonly handle: ChangeCaptureHandle;
  readonly request: ChangeCaptureRequest;
  readonly before: SnapshotResult;
  readonly baseRevisionId: string | null;
  startedAt: number;
}

export interface PromoteResult {
  readonly ok: boolean;
  readonly code:
    | 'PROMOTED'
    | 'ALREADY_PROMOTED'
    | 'VERIFICATION_REQUIRED'
    | 'APPROVAL_REQUIRED'
    | 'INVALID_STATE'
    | 'CONFLICT'
    | 'NEEDS_RECONCILIATION'
    | 'MISSING_BLOB'
    | 'FAILED';
  readonly reason: string;
  readonly changeSet: WorkspaceChangeSet;
  readonly revisionId: string | null;
  readonly conflicts?: readonly string[];
}

export interface RollbackResult {
  readonly ok: boolean;
  readonly code: 'ROLLED_BACK' | 'CONFLICT' | 'INVALID_STATE' | 'ROLLBACK_ALREADY_DONE' | 'NEEDS_RECONCILIATION' | 'FAILED';
  readonly reason: string;
  readonly changeSet: WorkspaceChangeSet;
  readonly compensatingChangeSetId: string | null;
  readonly conflicts: readonly { readonly path: string; readonly reason: string; readonly kind: string }[];
  readonly merged: readonly string[];
}

export interface RecoveryOutcome {
  readonly changeSetId: string;
  readonly from: ChangeSetState;
  readonly to: ChangeSetState;
  readonly action: string;
}

export interface WorkspaceChangeServiceOptions {
  readonly maxCaptureBlobBytes?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

export class WorkspaceChangeService implements ChangeRecorderPort {
  private readonly captures = new Map<string, InternalCapture>();
  private readonly now: () => number;
  private readonly maxCaptureBlobBytes: number;
  private readonly onError: (error: unknown, context: string) => void;

  constructor(
    private readonly operational: OperationalStore,
    public readonly blobs: ContentObjectStore,
    options: WorkspaceChangeServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.maxCaptureBlobBytes = options.maxCaptureBlobBytes ?? MAX_CAPTURE_BLOB_BYTES;
    this.onError = options.onError ?? ((error, context) => console.warn(`[workspace-changes] ${context}:`, error));
  }

  // ── Snapshotting ────────────────────────────────────────────────────

  private snapshotDirectory(
    rootDir: string,
    workspaceId: string,
    options: { storeBlobs: boolean; blobBudgetBytes?: number },
  ): SnapshotResult {
    const root = path.resolve(rootDir);
    const files: Record<string, WorkspaceFileState> = {};
    const blobs: Record<string, string | null> = {};
    const skipped: string[] = [];
    const missingPreimages: string[] = [];
    let budget = options.blobBudgetBytes ?? this.maxCaptureBlobBytes;
    let count = 0;

    const visit = (dir: string, depth: number): void => {
      if (depth > MAX_DEPTH) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (count >= MAX_FILES) {
          skipped.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
          continue;
        }
        if (entry.isSymbolicLink()) {
          skipped.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
          continue;
        }
        if (entry.name.startsWith('.apchat-tmp-') || entry.name.includes('.apchat-tmp-')) continue;
        if (entry.name.startsWith('_run_') && entry.name.endsWith('.py')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) visit(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = path.relative(root, full).split(path.sep).join('/');
        let buffer: Buffer | null;
        try {
          const stat = fs.lstatSync(full);
          if (!stat.isFile() || stat.isSymbolicLink()) {
            skipped.push(rel);
            continue;
          }
          if (stat.size <= MAX_HASHED_BYTES) buffer = fs.readFileSync(full);
          else buffer = null;
        } catch {
          skipped.push(rel);
          continue;
        }
        let sha256: string;
        let bytes: number;
        if (buffer) {
          sha256 = sha256Hex(buffer);
          bytes = buffer.length;
        } else {
          // Large file: stream-hash without buffering it into memory.
          const hash = (awaitlessHash(full));
          sha256 = hash.sha256;
          bytes = hash.bytes;
        }
        const binary = buffer ? isBinaryBuffer(buffer, rel) : !isTextMime(mimeForPath(rel));
        const state: WorkspaceFileState = {
          sha256,
          bytes,
          mime: mimeForPath(rel),
          binary,
        };
        files[rel] = state;
        count += 1;
        if (options.storeBlobs && buffer && budget >= buffer.length) {
          try {
            blobs[rel] = this.blobs.put(buffer).ref;
            budget -= buffer.length;
          } catch (error) {
            blobs[rel] = null;
            missingPreimages.push(rel);
            this.onError(error, `storing blob for ${rel}`);
          }
        } else if (options.storeBlobs) {
          blobs[rel] = null;
          if (!buffer) missingPreimages.push(rel);
          else budget -= buffer.length; // exhausted budget is reported, not hidden
        }
      }
    };
    if (fs.existsSync(root)) visit(root, 0);
    else fs.mkdirSync(root, { recursive: true });
    return {
      manifest: {
        schemaVersion: 1,
        workspaceId,
        capturedAt: this.now(),
        files,
      },
      blobs,
      skipped,
      missingPreimages,
    };
  }

  private ensureBaseRevision(workspaceId: string, manifest: WorkspaceManifest): string | null {
    const latest = this.operational.latestWorkspaceRevision(workspaceId);
    if (latest) return latest.id;
    const id = `wrev_${uuidv7()}`;
    this.operational.insertWorkspaceRevision({
      id,
      workspaceId,
      revisionNumber: 1,
      parentId: null,
      changeSetId: null,
      manifestHash: canonicalManifestHash(manifest),
      manifest,
      createdAt: this.now(),
    });
    return id;
  }

  private insertRevision(workspaceId: string, changeSetId: string, manifest: WorkspaceManifest): string {
    const latest = this.operational.latestWorkspaceRevision(workspaceId);
    const id = `wrev_${uuidv7()}`;
    this.operational.insertWorkspaceRevision({
      id,
      workspaceId,
      revisionNumber: (latest?.revisionNumber ?? 0) + 1,
      parentId: latest?.id ?? null,
      changeSetId,
      manifestHash: canonicalManifestHash(manifest),
      manifest,
      createdAt: this.now(),
    });
    return id;
  }

  // ── Capture ─────────────────────────────────────────────────────────

  public beginChangeCapture(request: ChangeCaptureRequest): ChangeCaptureHandle | null {
    try {
      const resolvedRoot = path.resolve(request.rootDir);
      if (!fs.existsSync(resolvedRoot)) fs.mkdirSync(resolvedRoot, { recursive: true });
      const before = this.snapshotDirectory(resolvedRoot, request.workspaceId, { storeBlobs: true });
      const baseRevisionId = this.ensureBaseRevision(request.workspaceId, before.manifest);
      const captureId = `cap_${uuidv7()}`;
      const handle: ChangeCaptureHandle = { captureId, workspaceId: request.workspaceId, runId: request.runId };
      this.captures.set(captureId, {
        handle,
        request: { ...request, rootDir: resolvedRoot },
        before,
        baseRevisionId,
        startedAt: this.now(),
      });
      return handle;
    } catch (error) {
      this.onError(error, 'beginChangeCapture');
      return null;
    }
  }

  public finishChangeCapture(handle: ChangeCaptureHandle, finish: ChangeCaptureFinish = {}): ChangeSetSummary | null {
    const capture = this.captures.get(handle.captureId);
    if (!capture) return null;
    this.captures.delete(handle.captureId);
    try {
      const rootDir = capture.request.rootDir;
      const workspaceId = capture.request.workspaceId;
      const after = this.snapshotDirectory(rootDir, workspaceId, { storeBlobs: true });
      const changes = diffManifests(capture.before.manifest, after.manifest);
      if (changes.length === 0) return null;

      const now = this.now();
      const changeSetId = `cs_${uuidv7()}`;
      const entries: ChangeSetEntry[] = changes.map((change) => {
        const beforeState = change.before;
        const afterState = change.after;
        const beforeRel = change.previousPath ?? change.path;
        const beforeRef = beforeState
          ? capture.before.blobs[beforeRel] ?? this.ensureBlobFromDisk(rootDir, beforeRel, beforeState)
          : null;
        const afterRef = afterState ? (after.blobs[change.path] ?? null) : null;
        const operation: ChangeOperation = change.operation;
        return {
          id: `chg_${uuidv7()}`,
          changeSetId,
          runId: capture.request.runId,
          attemptId: finish.attemptId ?? capture.request.attemptId ?? null,
          nodeId: finish.nodeId ?? capture.request.nodeId ?? null,
          workspaceId,
          path: change.path,
          previousPath: change.previousPath,
          operation,
          baseRevision: capture.baseRevisionId,
          beforeHash: beforeState?.sha256 ?? null,
          afterHash: afterState?.sha256 ?? null,
          beforeRef,
          afterRef,
          bytes: afterState?.bytes ?? beforeState?.bytes ?? 0,
          mime: afterState?.mime ?? beforeState?.mime ?? 'application/octet-stream',
          binary: Boolean(afterState?.binary ?? beforeState?.binary),
          createdAt: now,
          provenance: {
            tool: finish.tool ?? capture.request.tool ?? null,
            process: finish.process ?? capture.request.process ?? null,
            surface: capture.request.surface ?? null,
          },
          verification: 'unverified',
        };
      });

      // Remember the real root only in server-side metadata, never in API payloads.
      const metadata: Record<string, unknown> = {
        rootDir,
        capture: {
          skipped: capture.before.skipped.concat(after.skipped).slice(0, 100),
          missingPreimages: capture.before.missingPreimages.slice(0, 100),
          preimageComplete: capture.before.missingPreimages.length === 0,
        },
      };
      const risk = typeof capture.request.tool === 'string' && /delete|remove|shell|exec/.test(capture.request.tool) ? 'moderate' : 'low';
      metadata.risk = risk;
      if (capture.request.conversationId) metadata.conversationId = capture.request.conversationId;

      const changeSet: WorkspaceChangeSet = {
        schemaVersion: 1,
        id: changeSetId,
        runId: capture.request.runId,
        workspaceId,
        objective: capture.request.objective,
        state: finish.state ?? 'APPLIED',
        baseRevisionId: capture.baseRevisionId,
        resultRevisionId: null,
        rollbackOfChangeSetId: null,
        createdAt: now,
        updatedAt: now,
        verification: finish.verification ?? { build: 'not_run', tests: 'not_run', mandatoryPassed: false },
        conflictDetail: null,
        metadata,
      };
      const resultRevisionId = this.insertRevision(workspaceId, changeSetId, after.manifest);
      const stored: WorkspaceChangeSet = { ...changeSet, resultRevisionId };
      // Persist the final state after the revision exists so the record is internally consistent.
      const provisional: WorkspaceChangeSet = { ...stored, state: 'PREPARED' };
      this.operational.insertChangeSet(provisional, entries, capture.request.conversationId ?? null);
      this.operational.updateChangeSet(changeSetId, { state: stored.state }, now);
      return {
        id: changeSetId,
        state: stored.state,
        entryCount: entries.length,
        paths: entries.map((entry) => entry.path),
      };
    } catch (error) {
      this.onError(error, 'finishChangeCapture');
      return null;
    }
  }

  private ensureBlobFromDisk(rootDir: string, relPath: string, state: WorkspaceFileState): string | null {
    if (state.bytes > this.maxCaptureBlobBytes) return null;
    const buffer = readFileIfRegular(safeJoin(rootDir, relPath));
    if (!buffer) return null;
    if (sha256Hex(buffer) !== state.sha256) return null;
    try {
      return this.blobs.put(buffer).ref;
    } catch {
      return null;
    }
  }

  public async captureAround<T>(
    request: ChangeCaptureRequest,
    action: () => Promise<T> | T,
    finish: ChangeCaptureFinish = {},
  ): Promise<T> {
    const handle = this.beginChangeCapture(request);
    try {
      return await action();
    } finally {
      if (handle) this.finishChangeCapture(handle, finish);
    }
  }

  public captureAroundSync<T>(
    request: ChangeCaptureRequest,
    action: () => T,
    finish: ChangeCaptureFinish = {},
  ): T {
    const handle = this.beginChangeCapture(request);
    try {
      return action();
    } finally {
      if (handle) this.finishChangeCapture(handle, finish);
    }
  }

  // ── Inspection ──────────────────────────────────────────────────────

  public listChangeSets(filter: Parameters<OperationalStore['listChangeSets']>[0] = {}): WorkspaceChangeSet[] {
    return this.operational.listChangeSets(filter);
  }

  public inspect(changeSetId: string): ChangeSetView | null {
    const changeSet = this.operational.getChangeSet(changeSetId);
    if (!changeSet) return null;
    const entries = this.operational.getChangeSetEntries(changeSetId);
    const diff = entries.map((entry) => {
      const beforeBuffer = entry.beforeRef ? this.blobs.get(entry.beforeRef) : null;
      const afterBuffer = entry.afterRef ? this.blobs.get(entry.afterRef) : null;
      return {
        path: entry.path,
        previousPath: entry.previousPath,
        operation: entry.operation,
        beforeHash: entry.beforeHash,
        afterHash: entry.afterHash,
        beforeText: beforeBuffer && !entry.binary ? beforeBuffer.toString('utf8') : null,
        afterText: afterBuffer && !entry.binary ? afterBuffer.toString('utf8') : null,
        binary: entry.binary,
      };
    });
    return { changeSet, entries, diff, readiness: promotionReadiness(changeSet) };
  }

  public listForConversation(conversationId: string, limit = 50): ChangeSetView[] {
    return this.operational
      .listChangeSets({ conversationId, limit })
      .map((changeSet) => this.inspect(changeSet.id))
      .filter((view): view is ChangeSetView => view !== null);
  }

  public updateVerification(
    changeSetId: string,
    verification: WorkspaceChangeSet['verification'],
  ): WorkspaceChangeSet | null {
    const changeSet = this.operational.getChangeSet(changeSetId);
    if (!changeSet) return null;
    const conflicts = changeSet.state === 'CONFLICTED' || changeSet.state === 'NEEDS_RECONCILIATION';
    let nextState: ChangeSetState = changeSet.state;
    if (!conflicts && ['APPLIED', 'VERIFYING', 'READY_TO_PROMOTE'].includes(changeSet.state)) {
      nextState = verification.mandatoryPassed && verification.build !== 'failed' && verification.tests !== 'failed'
        ? 'READY_TO_PROMOTE'
        : 'APPLIED';
    }
    const updated = this.operational.updateChangeSet(changeSetId, { verification, state: nextState }, this.now());
    if (verification.mandatoryPassed) this.operational.updateChangeEntryVerification(changeSetId, 'verified');
    else if (verification.build === 'failed' || verification.tests === 'failed') {
      this.operational.updateChangeEntryVerification(changeSetId, 'failed');
    }
    return updated;
  }

  // ── Promotion ───────────────────────────────────────────────────────

  public promote(changeSetId: string, options: { targetRoot?: string; policy?: PromotionPolicy } = {}): PromoteResult {
    const changeSet = this.operational.getChangeSet(changeSetId);
    if (!changeSet) {
      throw new Error(`change set ${changeSetId} not found`);
    }
    const entries = this.operational.getChangeSetEntries(changeSetId);
    const fail = (code: PromoteResult['code'], reason: string, conflicts?: string[]): PromoteResult => ({
      ok: false,
      code,
      reason,
      changeSet: this.operational.getChangeSet(changeSetId) ?? changeSet,
      revisionId: null,
      ...(conflicts ? { conflicts } : {}),
    });
    if (changeSet.state === 'PROMOTED') return { ...fail('ALREADY_PROMOTED', 'the change set is already promoted'), changeSet };
    if (['CONFLICTED', 'NEEDS_RECONCILIATION', 'ROLLED_BACK', 'ROLLING_BACK', 'ROLLBACK_REQUESTED'].includes(changeSet.state)) {
      return fail('INVALID_STATE', `cannot promote a change set in state ${changeSet.state}`);
    }
    if (!['APPLIED', 'READY_TO_PROMOTE', 'VERIFYING'].includes(changeSet.state)) {
      return fail('INVALID_STATE', `cannot promote a change set in state ${changeSet.state}`);
    }
    const policy = options.policy ?? 'require_verification';
    const verified =
      changeSet.verification.mandatoryPassed &&
      changeSet.verification.build !== 'failed' &&
      changeSet.verification.tests !== 'failed';
    if (!verified) {
      if (policy === 'require_verification') {
        return fail('VERIFICATION_REQUIRED', 'mandatory verification has not passed for this change set');
      }
      if (policy === 'immediate_staged') {
        const risk = changeSet.metadata.risk;
        if (risk === 'high' || risk === 'critical' || risk === 'moderate') {
          return fail('APPROVAL_REQUIRED', `automatic promotion is not allowed for ${String(risk)}-risk changes`);
        }
      }
    }
    const rootDir = options.targetRoot ? path.resolve(options.targetRoot) : typeof changeSet.metadata.rootDir === 'string' ? path.resolve(changeSet.metadata.rootDir) : null;
    if (!rootDir) return fail('FAILED', 'the change set has no workspace root to promote into');
    const inPlace = rootDir === path.resolve(String(changeSet.metadata.rootDir ?? ''));
    const conflicts: string[] = [];

    if (inPlace) {
      // Files are already in the workspace; verify the final state before marking it promoted.
      const current = this.snapshotDirectory(rootDir, changeSet.workspaceId, { storeBlobs: false });
      for (const entry of entries) {
        const expected = entry.afterHash;
        const actual = current.manifest.files[entry.path]?.sha256 ?? null;
        if (expected !== actual) conflicts.push(entry.path);
      }
      if (conflicts.length > 0) {
        const updated = this.operational.updateChangeSet(
          changeSetId,
          { state: 'CONFLICTED', conflictDetail: `promotion verification failed for: ${conflicts.join(', ')}` },
          this.now(),
        );
        return { ...fail('CONFLICT', 'the workspace no longer matches the change set', conflicts), changeSet: updated ?? changeSet };
      }
    }

    const now = this.now();
    const appliedProgress: string[] = [];
    this.operational.updateChangeSet(
      changeSetId,
      {
        state: 'APPLYING',
        metadata: {
          ...changeSet.metadata,
          promotion: { targetRoot: rootDir, startedAt: now, phase: 'applying', applied: appliedProgress, inPlace },
        },
      },
      now,
    );

    if (!inPlace) {
      // Precondition pass before any write: every target must match the expected preimage.
      const target = this.snapshotDirectory(rootDir, changeSet.workspaceId, { storeBlobs: false });
      const preconditionConflicts: string[] = [];
      for (const entry of entries) {
        if (entry.operation === 'create') {
          if (target.manifest.files[entry.path]) preconditionConflicts.push(entry.path);
        } else if (entry.operation === 'delete') {
          if (target.manifest.files[entry.path]?.sha256 !== entry.beforeHash) preconditionConflicts.push(entry.path);
        } else if (entry.operation === 'rename' || entry.operation === 'move') {
          if (entry.previousPath && target.manifest.files[entry.previousPath]?.sha256 !== entry.beforeHash) preconditionConflicts.push(entry.path);
          if (target.manifest.files[entry.path]?.sha256 !== (entry.afterHash ?? '__missing__') && target.manifest.files[entry.path]) preconditionConflicts.push(entry.path);
        } else if (target.manifest.files[entry.path]?.sha256 !== entry.beforeHash) {
          preconditionConflicts.push(entry.path);
        }
      }
      if (preconditionConflicts.length > 0) {
        const updated = this.operational.updateChangeSet(
          changeSetId,
          {
            state: 'CONFLICTED',
            conflictDetail: `target workspace changed before promotion: ${preconditionConflicts.join(', ')}`,
            metadata: { ...changeSet.metadata, promotion: { targetRoot: rootDir, startedAt: now, phase: 'precondition_failed', applied: [] } },
          },
          this.now(),
        );
        return { ...fail('CONFLICT', 'the target workspace changed before promotion', preconditionConflicts), changeSet: updated ?? changeSet };
      }

      try {
        for (const entry of entries) {
          if (entry.operation === 'delete') {
            const targetPath = safeJoin(rootDir, entry.path);
            if (fs.existsSync(targetPath)) {
              const stat = fs.lstatSync(targetPath);
              if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`refusing to delete non-regular file ${entry.path}`);
              fs.unlinkSync(targetPath);
            }
          } else {
            const data = entry.afterRef ? this.blobs.get(entry.afterRef) : null;
            if (!data) throw new MissingBlobError(`missing object for ${entry.path}`);
            atomicWriteFile(rootDir, entry.path, data);
            if ((entry.operation === 'rename' || entry.operation === 'move') && entry.previousPath) {
              const previousTarget = safeJoin(rootDir, entry.previousPath);
              if (fs.existsSync(previousTarget)) fs.unlinkSync(previousTarget);
            }
          }
          appliedProgress.push(entry.path);
          this.operational.updateChangeSet(
            changeSetId,
            {
              metadata: {
                ...changeSet.metadata,
                promotion: { targetRoot: rootDir, startedAt: now, phase: 'applying', applied: [...appliedProgress], inPlace },
              },
            },
            this.now(),
          );
        }
      } catch (error) {
        const missing = error instanceof MissingBlobError || error instanceof ObjectStoreError;
        const updated = this.operational.updateChangeSet(
          changeSetId,
          {
            state: 'NEEDS_RECONCILIATION',
            conflictDetail: `promotion interrupted after ${appliedProgress.length}/${entries.length} files: ${error instanceof Error ? error.message : String(error)}`,
            metadata: {
              ...changeSet.metadata,
              promotion: { targetRoot: rootDir, startedAt: now, phase: 'interrupted', applied: [...appliedProgress], inPlace },
            },
          },
          this.now(),
        );
        return {
          ...fail(missing ? 'MISSING_BLOB' : 'NEEDS_RECONCILIATION', error instanceof Error ? error.message : String(error)),
          changeSet: updated ?? changeSet,
        };
      }
    }

    // Verify resulting hashes.
    const verifiedManifest = this.snapshotDirectory(rootDir, changeSet.workspaceId, { storeBlobs: false });
    const postConflicts: string[] = [];
    for (const entry of entries) {
      const actual = verifiedManifest.manifest.files[entry.path]?.sha256 ?? null;
      const expected = entry.afterHash;
      if (actual !== expected) postConflicts.push(entry.path);
    }
    if (postConflicts.length > 0) {
      const updated = this.operational.updateChangeSet(
        changeSetId,
        {
          state: 'NEEDS_RECONCILIATION',
          conflictDetail: `post-promotion verification failed for: ${postConflicts.join(', ')}`,
          metadata: {
            ...changeSet.metadata,
            promotion: { targetRoot: rootDir, startedAt: now, phase: 'verification_failed', applied: [...appliedProgress], inPlace },
          },
        },
        this.now(),
      );
      return { ...fail('NEEDS_RECONCILIATION', 'the promoted files do not match the expected hashes', postConflicts), changeSet: updated ?? changeSet };
    }

    const revisionId = this.insertRevision(changeSet.workspaceId, changeSetId, verifiedManifest.manifest);
    const updated = this.operational.updateChangeSet(
      changeSetId,
      {
        state: 'PROMOTED',
        resultRevisionId: revisionId,
        conflictDetail: null,
        metadata: {
          ...changeSet.metadata,
          promotion: { targetRoot: rootDir, startedAt: now, phase: 'done', applied: [...appliedProgress], inPlace, completedAt: this.now() },
        },
      },
      this.now(),
    );
    this.operational.updateChangeEntryVerification(changeSetId, 'verified');
    return { ok: true, code: 'PROMOTED', reason: 'change set promoted', changeSet: updated ?? changeSet, revisionId };
  }

  // ── Rollback ────────────────────────────────────────────────────────

  public rollback(changeSetId: string, options: { allowThreeWayMerge?: boolean } = {}): RollbackResult {
    const original = this.operational.getChangeSet(changeSetId);
    if (!original) throw new Error(`change set ${changeSetId} not found`);
    const emptyResult = (
      code: RollbackResult['code'],
      reason: string,
      conflicts: RollbackResult['conflicts'] = [],
    ): RollbackResult => ({
      ok: code === 'ROLLED_BACK' || code === 'ROLLBACK_ALREADY_DONE',
      code,
      reason,
      changeSet: this.operational.getChangeSet(changeSetId) ?? original,
      compensatingChangeSetId: null,
      conflicts,
      merged: [],
    });
    if (original.state === 'ROLLED_BACK') return emptyResult('ROLLBACK_ALREADY_DONE', 'the change set is already rolled back');
    if (!['PROMOTED', 'APPLIED', 'READY_TO_PROMOTE', 'FAILED'].includes(original.state)) {
      return emptyResult('INVALID_STATE', `cannot roll back a change set in state ${original.state}`);
    }
    const rootDir = this.workspaceRootOf(original);
    if (!rootDir || !fs.existsSync(rootDir)) {
      const updated = this.operational.updateChangeSet(
        changeSetId,
        { state: 'NEEDS_RECONCILIATION', conflictDetail: 'the workspace root for this change set is unavailable' },
        this.now(),
      );
      return { ...emptyResult('NEEDS_RECONCILIATION', 'the workspace root for this change set is unavailable'), changeSet: updated ?? original };
    }
    const entries = this.operational.getChangeSetEntries(changeSetId);
    const current = this.snapshotDirectory(rootDir, original.workspaceId, { storeBlobs: true });
    const actions = planRollback(entries, current.manifest.files);
    const allowMerge = options.allowThreeWayMerge !== false;
    const conflicts: { path: string; reason: string; kind: string }[] = [];
    const merged: string[] = [];
    const now = this.now();

    const inverseEntries: ChangeSetEntry[] = [];
    const compensationsId = `cs_${uuidv7()}`;
    const originalById = new Map(entries.map((entry) => [entry.id, entry]));

    for (const action of actions) {
      const entry = originalById.get(action.entryId);
      if (!entry) continue;
      const label = entry.previousPath ? `${entry.previousPath} → ${entry.path}` : entry.path;
      const conflict = (reason: string, kind: string): void => {
        conflicts.push({ path: label, reason, kind });
      };
      if (action.kind === 'already_reverted') continue;
      if (action.kind === 'conflict') {
        conflict(action.reason, action.kind);
        continue;
      }
      const beforeBuffer = entry.beforeRef ? this.blobs.get(entry.beforeRef) : null;
      const afterBuffer = entry.afterRef ? this.blobs.get(entry.afterRef) : null;
      const currentBuffer = current.manifest.files[entry.path]
        ? readFileIfRegular(safeJoin(rootDir, entry.path))
        : null;
      const currentState = current.manifest.files[entry.path];

      const needsPreimage = action.kind !== 'delete_created';
      if (needsPreimage && (!entry.beforeRef || !beforeBuffer)) {
        conflict('the preimage for this file was not preserved', 'missing_preimage');
        continue;
      }
      if (entry.beforeHash && beforeBuffer && sha256Hex(beforeBuffer) !== entry.beforeHash) {
        conflict('the preserved preimage failed its integrity check', 'corrupted_preimage');
        continue;
      }

      const buildInverse = (input: {
        operation: ChangeOperation;
        path: string;
        previousPath: string | null;
        beforeRef: string | null;
        beforeHash: string | null;
        afterRef: string | null;
        afterHash: string | null;
        bytes: number;
        mime: string;
        binary: boolean;
      }): ChangeSetEntry => ({
        id: `chg_${uuidv7()}`,
        changeSetId: compensationsId,
        runId: original.runId,
        attemptId: null,
        nodeId: null,
        workspaceId: original.workspaceId,
        path: input.path,
        previousPath: input.previousPath,
        operation: input.operation,
        baseRevision: original.resultRevisionId,
        beforeHash: input.beforeHash,
        afterHash: input.afterHash,
        beforeRef: input.beforeRef,
        afterRef: input.afterRef,
        bytes: input.bytes,
        mime: input.mime,
        binary: input.binary,
        createdAt: now,
        provenance: { tool: 'rollback', process: 'workspace-change-service', surface: 'server' },
        verification: 'verified',
      });

      let beforeRefForCurrent: string | null = null;
      if (currentBuffer) {
        try {
          beforeRefForCurrent = this.blobs.put(currentBuffer).ref;
        } catch (error) {
          conflict(`could not preserve the current file before rollback: ${error instanceof Error ? error.message : String(error)}`, 'storage_error');
          continue;
        }
      }

      if (action.kind === 'delete_created') {
        inverseEntries.push(
          buildInverse({
            operation: 'delete',
            path: entry.path,
            previousPath: null,
            beforeRef: beforeRefForCurrent,
            beforeHash: action.currentHash,
            afterRef: null,
            afterHash: null,
            bytes: currentState?.bytes ?? 0,
            mime: currentState?.mime ?? entry.mime,
            binary: currentState?.binary ?? false,
          }),
        );
      } else if (action.kind === 'restore_deleted') {
        inverseEntries.push(
          buildInverse({
            operation: 'create',
            path: entry.path,
            previousPath: null,
            beforeRef: null,
            beforeHash: null,
            afterRef: entry.beforeRef,
            afterHash: entry.beforeHash,
            bytes: beforeBuffer?.length ?? entry.bytes,
            mime: entry.mime,
            binary: entry.binary,
          }),
        );
      } else if (action.kind === 'revert_modify') {
        inverseEntries.push(
          buildInverse({
            operation: entry.binary ? 'binary_replace' : 'modify',
            path: entry.path,
            previousPath: null,
            beforeRef: beforeRefForCurrent,
            beforeHash: action.currentHash,
            afterRef: entry.beforeRef,
            afterHash: entry.beforeHash,
            bytes: beforeBuffer?.length ?? entry.bytes,
            mime: entry.mime,
            binary: entry.binary,
          }),
        );
      } else if (action.kind === 'reverse_rename') {
        if (!entry.previousPath) {
          conflict('rename has no recorded original path', 'missing_preimage');
          continue;
        }
        inverseEntries.push(
          buildInverse({
            operation: entry.operation,
            path: entry.previousPath,
            previousPath: entry.path,
            beforeRef: beforeRefForCurrent,
            beforeHash: action.currentHash,
            afterRef: entry.beforeRef,
            afterHash: entry.beforeHash,
            bytes: beforeBuffer?.length ?? entry.bytes,
            mime: entry.mime,
            binary: entry.binary,
          }),
        );
      } else if (action.kind === 'three_way_merge') {
        if (!allowMerge || entry.binary || !currentBuffer || !beforeBuffer || !afterBuffer) {
          conflict('the file changed after the change set and cannot be text-merged', 'concurrent_modification');
          continue;
        }
        const baseText = afterBuffer.toString('utf8');
        const oursText = currentBuffer.toString('utf8');
        const theirsText = beforeBuffer.toString('utf8');
        const merge = threeWayMerge(baseText, oursText, theirsText);
        if (!merge.ok) {
          conflict(`three-way merge conflict: ${merge.reason}`, 'merge_conflict');
          continue;
        }
        let mergedRef: string;
        try {
          mergedRef = this.blobs.put(Buffer.from(merge.content, 'utf8')).ref;
        } catch (error) {
          conflict(`could not store merged content: ${error instanceof Error ? error.message : String(error)}`, 'storage_error');
          continue;
        }
        merged.push(entry.path);
        inverseEntries.push(
          buildInverse({
            operation: 'modify',
            path: entry.path,
            previousPath: null,
            beforeRef: beforeRefForCurrent,
            beforeHash: action.currentHash,
            afterRef: mergedRef,
            afterHash: sha256Hex(Buffer.from(merge.content, 'utf8')),
            bytes: Buffer.byteLength(merge.content, 'utf8'),
            mime: entry.mime,
            binary: false,
          }),
        );
      }
    }

    if (conflicts.length > 0) {
      const updated = this.operational.updateChangeSet(
        changeSetId,
        {
          state: 'CONFLICTED',
          conflictDetail: conflicts.map((item) => `${item.path}: ${item.reason}`).join('; '),
          metadata: { ...original.metadata, rollback: { attempts: 1, conflicts: conflicts.length, at: now } },
        },
        now,
      );
      return { ...emptyResult('CONFLICT', 'rollback blocked to preserve newer or unrecoverable file state', conflicts), changeSet: updated ?? original };
    }

    const compensating: WorkspaceChangeSet = {
      schemaVersion: 1,
      id: compensationsId,
      runId: original.runId,
      workspaceId: original.workspaceId,
      objective: `Rollback of change set ${original.id}: ${original.objective}`,
      state: 'ROLLBACK_REQUESTED',
      baseRevisionId: original.resultRevisionId,
      resultRevisionId: null,
      rollbackOfChangeSetId: original.id,
      createdAt: now,
      updatedAt: now,
      verification: { build: 'not_run', tests: 'not_run', mandatoryPassed: true },
      conflictDetail: null,
      metadata: {
        rootDir,
        rollbackOf: original.id,
        originalState: original.state,
        ...(typeof original.metadata.conversationId === 'string' ? { conversationId: original.metadata.conversationId } : {}),
        risk: 'low',
      },
    };
    const conversationId = typeof original.metadata.conversationId === 'string' ? original.metadata.conversationId : null;
    this.operational.insertChangeSet(compensating, inverseEntries, conversationId);
    this.operational.updateChangeSet(changeSetId, {
      state: 'ROLLBACK_REQUESTED',
      metadata: {
        ...original.metadata,
        rollback: { compensatingChangeSetId: compensationsId, startedAt: now, previousState: original.state },
      },
    }, now);
    this.operational.updateChangeSet(compensationsId, { state: 'ROLLING_BACK' }, now);
    this.operational.updateChangeSet(changeSetId, { state: 'ROLLING_BACK' }, now);

    const applied: string[] = [];
    for (const entry of inverseEntries) {
      try {
        const targetCheck = this.currentHash(rootDir, entry.path);
        if (targetCheck !== entry.beforeHash) {
          const reason = `concurrent modification detected before rollback write of ${entry.path}`;
          conflicts.push({ path: entry.path, reason, kind: 'concurrent_modification' });
          break;
        }
        if (entry.operation === 'delete') {
          const targetPath = safeJoin(rootDir, entry.path);
          if (fs.existsSync(targetPath)) {
            const stat = fs.lstatSync(targetPath);
            if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`refusing to delete non-regular file ${entry.path}`);
            fs.unlinkSync(targetPath);
          }
        } else if (entry.operation === 'rename' || entry.operation === 'move') {
          const data = entry.afterRef ? this.blobs.get(entry.afterRef) : null;
          if (!data) throw new MissingBlobError(`missing preimage for ${entry.path}`);
          atomicWriteFile(rootDir, entry.path, data);
          if (entry.previousPath) {
            const previousTarget = safeJoin(rootDir, entry.previousPath);
            if (fs.existsSync(previousTarget)) fs.unlinkSync(previousTarget);
          }
        } else {
          const data = entry.afterRef ? this.blobs.get(entry.afterRef) : null;
          if (!data) throw new MissingBlobError(`missing preimage for ${entry.path}`);
          atomicWriteFile(rootDir, entry.path, data);
        }
        applied.push(entry.id);
        this.operational.updateChangeSet(
          compensationsId,
          { metadata: { ...compensating.metadata, rollbackProgress: { applied: [...applied], total: inverseEntries.length } } },
          this.now(),
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const compensatingUpdate = this.operational.updateChangeSet(
          compensationsId,
          {
            state: 'NEEDS_RECONCILIATION',
            conflictDetail: `rollback interrupted after ${applied.length}/${inverseEntries.length} files: ${detail}`,
            metadata: { ...compensating.metadata, rollbackProgress: { applied: [...applied], total: inverseEntries.length, phase: 'interrupted' } },
          },
          this.now(),
        );
        const originalUpdate = this.operational.updateChangeSet(
          changeSetId,
          { state: 'NEEDS_RECONCILIATION', conflictDetail: detail },
          this.now(),
        );
        return {
          ok: false,
          code: 'NEEDS_RECONCILIATION',
          reason: detail,
          changeSet: originalUpdate ?? original,
          compensatingChangeSetId: compensationsId,
          conflicts,
          merged,
        };
      }
    }

    if (conflicts.length > 0) {
      // Some files may already be reverted; report honestly rather than claiming success.
      const originalUpdated = this.operational.updateChangeSet(
        changeSetId,
        {
          state: 'CONFLICTED',
          conflictDetail: conflicts.map((item) => `${item.path}: ${item.reason}`).join('; '),
        },
        this.now(),
      );
      this.operational.updateChangeSet(
        compensationsId,
        {
          state: applied.length > 0 ? 'NEEDS_RECONCILIATION' : 'CONFLICTED',
          conflictDetail: conflicts.map((item) => `${item.path}: ${item.reason}`).join('; '),
        },
        this.now(),
      );
      return {
        ok: false,
        code: 'CONFLICT',
        reason: 'rollback stopped on a concurrent modification',
        changeSet: originalUpdated ?? original,
        compensatingChangeSetId: compensationsId,
        conflicts,
        merged,
      };
    }

    const finalManifest = this.snapshotDirectory(rootDir, original.workspaceId, { storeBlobs: false }).manifest;
    const revisionId = this.insertRevision(original.workspaceId, compensationsId, finalManifest);
    const completedAt = this.now();
    this.operational.updateChangeSet(
      compensationsId,
      {
        state: 'ROLLED_BACK',
        resultRevisionId: revisionId,
        metadata: { ...compensating.metadata, rollbackProgress: { applied: [...applied], total: inverseEntries.length, phase: 'done' }, completedAt },
      },
      completedAt,
    );
    const originalFinal = this.operational.updateChangeSet(
      changeSetId,
      { state: 'ROLLED_BACK', conflictDetail: null },
      completedAt,
    );
    return {
      ok: true,
      code: 'ROLLED_BACK',
      reason: 'change set rolled back with a compensating change set',
      changeSet: originalFinal ?? original,
      compensatingChangeSetId: compensationsId,
      conflicts: [],
      merged,
    };
  }

  // ── Recovery ────────────────────────────────────────────────────────

  /**
   * Reconcile interrupted promotions/rollbacks against actual file hashes.
   * Never repeats a partial mutation blindly: an ambiguous filesystem state is
   * marked NEEDS_RECONCILIATION for the user to inspect.
   */
  private workspaceRootOf(changeSet: WorkspaceChangeSet): string | null {
    const promotion = changeSet.metadata.promotion as { targetRoot?: unknown; inPlace?: unknown } | undefined;
    if (promotion && promotion.inPlace === false && typeof promotion.targetRoot === 'string') {
      return promotion.targetRoot;
    }
    return typeof changeSet.metadata.rootDir === 'string' ? changeSet.metadata.rootDir : null;
  }

  public recover(): RecoveryOutcome[] {
    const outcomes: RecoveryOutcome[] = [];
    const pending = this.operational.listChangeSets({
      state: ['APPLYING', 'ROLLING_BACK', 'NEEDS_RECONCILIATION', 'ROLLBACK_REQUESTED'],
      limit: 500,
    });
    for (const changeSet of pending) {
      const rootDir = this.workspaceRootOf(changeSet);
      if (!rootDir || !fs.existsSync(rootDir)) {
        if (changeSet.state !== 'NEEDS_RECONCILIATION') {
          const updated = this.operational.updateChangeSet(changeSet.id, {
            state: 'NEEDS_RECONCILIATION',
            conflictDetail: 'recovery could not find the workspace root',
          }, this.now());
          outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: updated?.state ?? 'NEEDS_RECONCILIATION', action: 'marked needs reconciliation: workspace root missing' });
        }
        continue;
      }
      const entries = this.operational.getChangeSetEntries(changeSet.id);
      const snapshot = this.snapshotDirectory(rootDir, changeSet.workspaceId, { storeBlobs: false }).manifest;
      const hashOf = (p: string): string | null => snapshot.files[p]?.sha256 ?? null;

      if (changeSet.rollbackOfChangeSetId) {
        // Compensating rollback change set.
        const done = entries.every((entry) => {
          const actual = hashOf(entry.path);
          if (entry.operation === 'delete') return actual === null;
          if (entry.operation === 'rename' || entry.operation === 'move') {
            return actual === entry.afterHash && (entry.previousPath ? hashOf(entry.previousPath) === null : true);
          }
          return actual === entry.afterHash;
        });
        const none = entries.every((entry) => {
          if (entry.operation === 'delete') return actualMatches(hashOf(entry.path), entry.beforeHash);
          if (entry.operation === 'rename' || entry.operation === 'move') {
            return hashOf(entry.path) === null && (entry.previousPath ? actualMatches(hashOf(entry.previousPath), entry.beforeHash) : true);
          }
          return actualMatches(hashOf(entry.path), entry.beforeHash);
        });
        if (done) {
          const revisionId = this.insertRevision(changeSet.workspaceId, changeSet.id, snapshot);
          this.operational.updateChangeSet(changeSet.id, { state: 'ROLLED_BACK', resultRevisionId: revisionId, conflictDetail: null }, this.now());
          outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: 'ROLLED_BACK', action: 'reconciled: all rollback entries are applied' });
        } else if (none) {
          this.operational.updateChangeSet(changeSet.id, { state: 'FAILED', conflictDetail: 'rollback stopped before any file changed' }, this.now());
          outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: 'FAILED', action: 'reconciled: no rollback entry was applied' });
        } else {
          if (changeSet.state !== 'NEEDS_RECONCILIATION') {
            this.operational.updateChangeSet(changeSet.id, { state: 'NEEDS_RECONCILIATION', conflictDetail: 'rollback is partially applied' }, this.now());
          }
          outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: 'NEEDS_RECONCILIATION', action: 'partial rollback requires inspection' });
        }
        continue;
      }

      const promotion = changeSet.metadata.promotion as { applied?: unknown; inPlace?: unknown } | undefined;
      if (!promotion && changeSet.state === 'ROLLING_BACK') continue;
      const promotedDone = entries.every((entry) => {
        const actual = hashOf(entry.path);
        if (entry.operation === 'delete') return actual === null;
        if (entry.operation === 'rename' || entry.operation === 'move') {
          return actual === entry.afterHash && (entry.previousPath ? hashOf(entry.previousPath) === null : true);
        }
        return actual === entry.afterHash;
      });
      const notStarted = entries.every((entry) => {
        if (entry.operation === 'create') return hashOf(entry.path) === null;
        if (entry.operation === 'delete') return actualMatches(hashOf(entry.path), entry.beforeHash);
        if (entry.operation === 'rename' || entry.operation === 'move') {
          return actualMatches(hashOf(entry.path), entry.beforeHash) || (entry.previousPath ? actualMatches(hashOf(entry.previousPath), entry.beforeHash) : false);
        }
        return actualMatches(hashOf(entry.path), entry.beforeHash);
      });
      if (promotedDone) {
        const revisionId = this.insertRevision(changeSet.workspaceId, changeSet.id, snapshot);
        this.operational.updateChangeSet(changeSet.id, { state: 'PROMOTED', resultRevisionId: revisionId, conflictDetail: null }, this.now());
        outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: 'PROMOTED', action: 'reconciled: all promotion entries are applied' });
      } else if (notStarted) {
        this.operational.updateChangeSet(changeSet.id, { state: 'READY_TO_PROMOTE', conflictDetail: null }, this.now());
        outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: 'READY_TO_PROMOTE', action: 'reconciled: no promotion entry was applied' });
      } else {
        if (changeSet.state !== 'NEEDS_RECONCILIATION') {
          this.operational.updateChangeSet(changeSet.id, {
            state: 'NEEDS_RECONCILIATION',
            conflictDetail: 'promotion is partially applied; inspect the workspace before retrying',
          }, this.now());
        }
        outcomes.push({ changeSetId: changeSet.id, from: changeSet.state, to: 'NEEDS_RECONCILIATION', action: 'partial promotion requires inspection' });
      }
    }
    return outcomes;
  }

  private currentHash(rootDir: string, relPath: string): string | null {
    try {
      const target = safeJoin(rootDir, relPath);
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      return sha256Hex(fs.readFileSync(target));
    } catch {
      return null;
    }
  }

  /** Test hook: drop an in-flight capture without finishing it. */
  public abandonCapture(handle: ChangeCaptureHandle): void {
    this.captures.delete(handle.captureId);
  }
}

class MissingBlobError extends Error {}

function actualMatches(actual: string | null, expected: string | null): boolean {
  return actual === expected;
}

/** Stream-hash a very large file without loading it into memory. */
function awaitlessHash(filePath: string): { sha256: string; bytes: number } {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    fs.closeSync(fd);
  }
}

// Exported for tests and browser-parity checks.
export { safeJoin, mimeForPath, portableContentHash };
