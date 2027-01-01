/**
 * Immutable artifact revisions over the existing content-addressed store.
 *
 * A stable artifact identity points at one current revision; each update creates
 * an immutable, numbered revision with a SHA-256 content ref. Promotion and
 * update are compare-and-swap on the current pointer, so two concurrent writers
 * cannot silently overwrite each other. Reads re-verify the content digest
 * against the recorded hash before returning bytes.
 *
 * Blob bytes stay in `ContentObjectStore`; this module only adds identity,
 * revision lineage, tenant ownership, quotas and provenance on top of it.
 */

import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { ContentObjectStore } from '../execution/object-store';
import { sha256Hex } from '../execution/object-store';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import { uuidv7 } from '../../lib/uuid';

export interface ArtifactStoreDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly blobs: ContentObjectStore;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Emit canonical artifact events. Errors are the caller's responsibility to observe. */
  readonly onEvent?: (input: EventEnvelopeInput) => void;
  readonly maxTenantBytes?: number;
}

export type ArtifactScope = 'user' | 'project' | 'agent' | 'conversation';
export type VerificationState = 'unverified' | 'verified' | 'failed';

export interface ArtifactAuthor {
  readonly kind: 'user' | 'agent' | 'system';
  readonly id: string;
}

export interface ArtifactProvenance {
  readonly conversationId?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly agentProfileId?: string;
  readonly source?: string;
  readonly note?: string;
}

export interface ArtifactRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly scope: ArtifactScope;
  readonly scopeId: string;
  readonly artifactType: string;
  readonly logicalName: string;
  readonly currentRevisionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly metadata: Record<string, unknown>;
}

export interface ArtifactRevision {
  readonly id: string;
  readonly artifactId: string;
  readonly tenantId: string;
  readonly revisionNumber: number;
  readonly sha256: string;
  readonly contentRef: string;
  readonly bytes: number;
  readonly parentRevisionId: string | null;
  readonly author: ArtifactAuthor;
  readonly provenance: ArtifactProvenance;
  readonly verificationState: VerificationState;
  readonly changeSetId: string | null;
  readonly createdAt: number;
}

export class ArtifactError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'integrity' | 'quota' | 'invalid',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ArtifactError';
  }
}

const MAX_NAME_LENGTH = 300;
const DEFAULT_TENANT_QUOTA_BYTES = 256 * 1024 * 1024;

interface ArtifactRow {
  id: string;
  tenant_id: string;
  scope: ArtifactScope;
  scope_id: string;
  artifact_type: string;
  logical_name: string;
  current_revision_id: string;
  created_at: number;
  updated_at: number;
  metadata_json: string;
}

function fromJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export interface CreateArtifactInput {
  readonly tenantId: string;
  readonly scope?: ArtifactScope;
  readonly scopeId?: string;
  readonly artifactType: string;
  readonly logicalName: string;
  readonly content: string | Uint8Array;
  readonly author: ArtifactAuthor;
  readonly provenance?: ArtifactProvenance;
  readonly changeSetId?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface AddRevisionInput {
  readonly tenantId: string;
  readonly artifactId: string;
  readonly expectedRevisionId: string;
  readonly content: string | Uint8Array;
  readonly author: ArtifactAuthor;
  readonly provenance?: ArtifactProvenance;
  readonly changeSetId?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export class ArtifactRevisionStore {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly blobs: ContentObjectStore;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly maxTenantBytes: number;
  private readonly stmts = new Map<string, SqliteStatement>();

  constructor(deps: ArtifactStoreDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.blobs = deps.blobs;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.onEvent = deps.onEvent;
    this.maxTenantBytes = deps.maxTenantBytes ?? DEFAULT_TENANT_QUOTA_BYTES;
    this.migrate();
  }

  private stmt(sql: string): SqliteStatement {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmts.size < 64) this.stmts.set(sql, cached);
    }
    return cached;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_artifacts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        artifact_type TEXT NOT NULL,
        logical_name TEXT NOT NULL,
        current_revision_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        metadata_json TEXT NOT NULL,
        UNIQUE(tenant_id, scope, scope_id, artifact_type, logical_name)
      );
      CREATE INDEX IF NOT EXISTS idx_infra_artifacts_tenant ON infra_artifacts(tenant_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS infra_artifact_revisions (
        id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL REFERENCES infra_artifacts(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        revision_number INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        content_ref TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        parent_revision_id TEXT,
        author_kind TEXT NOT NULL,
        author_id TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        verification_state TEXT NOT NULL,
        change_set_id TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(artifact_id, revision_number)
      );
      CREATE INDEX IF NOT EXISTS idx_infra_rev_artifact ON infra_artifact_revisions(artifact_id, revision_number DESC);
      CREATE INDEX IF NOT EXISTS idx_infra_rev_sha ON infra_artifact_revisions(sha256);
    `);
  }

  private mapArtifact(row: ArtifactRow): ArtifactRecord {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      scope: row.scope,
      scopeId: String(row.scope_id),
      artifactType: String(row.artifact_type),
      logicalName: String(row.logical_name),
      currentRevisionId: String(row.current_revision_id),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      metadata: fromJson<Record<string, unknown>>(row.metadata_json, {}),
    };
  }

  private mapRevision(row: Record<string, unknown>): ArtifactRevision {
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      tenantId: String(row.tenant_id),
      revisionNumber: Number(row.revision_number),
      sha256: String(row.sha256),
      contentRef: String(row.content_ref),
      bytes: Number(row.bytes),
      parentRevisionId: row.parent_revision_id ? String(row.parent_revision_id) : null,
      author: {
        kind: String(row.author_kind) as ArtifactAuthor['kind'],
        id: String(row.author_id),
      },
      provenance: fromJson<ArtifactProvenance>(row.provenance_json, {}),
      verificationState: String(row.verification_state) as VerificationState,
      changeSetId: row.change_set_id ? String(row.change_set_id) : null,
      createdAt: Number(row.created_at),
    };
  }

  private validateNames(artifactType: string, logicalName: string): void {
    if (!artifactType.trim() || artifactType.length > 80) {
      throw new ArtifactError('invalid', 'artifactType must be a non-empty name up to 80 characters.');
    }
    if (!logicalName.trim() || logicalName.length > MAX_NAME_LENGTH) {
      throw new ArtifactError('invalid', `logicalName must be non-empty and at most ${MAX_NAME_LENGTH} characters.`);
    }
  }

  private tenantBytes(tenantId: string): number {
    const row = this.stmt('SELECT COALESCE(SUM(bytes), 0) AS total FROM infra_artifact_revisions WHERE tenant_id = ?').get(
      tenantId,
    ) as { total: number };
    return Number(row.total);
  }

  private putBlob(tenantId: string, content: string | Uint8Array): { sha256: string; ref: string; bytes: number } {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const sha256 = sha256Hex(bytes);
    // Quota counts referenced revision bytes per tenant, even when the blob is
    // already stored for another artifact.
    if (this.tenantBytes(tenantId) + bytes.byteLength > this.maxTenantBytes) {
      throw new ArtifactError('quota', `Tenant artifact quota exceeded (${this.maxTenantBytes} bytes).`);
    }
    if (!this.blobs.has(sha256)) {
      try {
        this.blobs.put(bytes);
      } catch (error) {
        throw new ArtifactError(
          'quota',
          error instanceof Error ? error.message : 'Could not store artifact content.',
        );
      }
    }
    return { sha256, ref: `sha256:${sha256}`, bytes: bytes.byteLength };
  }

  createArtifact(input: CreateArtifactInput): { artifact: ArtifactRecord; revision: ArtifactRevision } {
    this.validateNames(input.artifactType, input.logicalName);
    const scope = input.scope ?? 'user';
    const scopeId = input.scopeId ?? input.tenantId;
    const timestamp = this.now();
    const existing = this.findByName(input.tenantId, scope, scopeId, input.artifactType, input.logicalName);
    if (existing) {
      throw new ArtifactError('conflict', `Artifact "${input.logicalName}" already exists; create a new revision instead.`, {
        artifactId: existing.id,
        currentRevisionId: existing.currentRevisionId,
      });
    }
    const blob = this.putBlob(input.tenantId, input.content);
    const artifactId = this.newId();
    const revisionId = this.newId();
    const metadata = input.metadata ?? {};
    const provenance = input.provenance ?? {};

    const result = this.tx(() => {
      this.stmt(
        `INSERT INTO infra_artifacts
          (id, tenant_id, scope, scope_id, artifact_type, logical_name, current_revision_id, created_at, updated_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        artifactId,
        input.tenantId,
        scope,
        scopeId,
        input.artifactType,
        input.logicalName,
        revisionId,
        timestamp,
        timestamp,
        JSON.stringify(metadata),
      );
      this.stmt(
        `INSERT INTO infra_artifact_revisions
          (id, artifact_id, tenant_id, revision_number, sha256, content_ref, bytes, parent_revision_id, author_kind, author_id,
           provenance_json, verification_state, change_set_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        revisionId,
        artifactId,
        input.tenantId,
        1,
        blob.sha256,
        blob.ref,
        blob.bytes,
        null,
        input.author.kind,
        input.author.id,
        JSON.stringify(provenance),
        'unverified',
        input.changeSetId ?? null,
        timestamp,
      );
      return this.readArtifactRow(input.tenantId, artifactId)!;
    });

    const artifact = this.mapArtifact(result);
    const revision = this.getRevision(input.tenantId, revisionId)!;
    this.emit('artifact.created', input.tenantId, input.provenance ?? {}, artifactId, {
      artifactId,
      artifactType: artifact.artifactType,
      name: artifact.logicalName,
      revisionId,
      sha256: blob.sha256,
    });
    return { artifact, revision };
  }

  /**
   * Append a revision with compare-and-swap on the current pointer. The expected
   * revision id is mandatory: a writer that did not observe the current version
   * gets a conflict instead of overwriting concurrent work.
   */
  addRevision(input: AddRevisionInput): { artifact: ArtifactRecord; revision: ArtifactRevision } {
    const existing = this.readArtifactRow(input.tenantId, input.artifactId);
    if (!existing) throw new ArtifactError('not_found', 'Artifact not found.');
    if (existing.current_revision_id !== input.expectedRevisionId) {
      throw new ArtifactError('conflict', 'Artifact changed since it was read.', {
        currentRevisionId: existing.current_revision_id,
      });
    }
    const blob = this.putBlob(input.tenantId, input.content);
    const timestamp = this.now();
    const parentRevisionId = existing.current_revision_id;
    const metadata = input.metadata ?? fromJson<Record<string, unknown>>(existing.metadata_json, {});

    const outcome = this.tx(() => {
      const current = this.readArtifactRow(input.tenantId, input.artifactId);
      if (!current) throw new ArtifactError('not_found', 'Artifact not found.');
      if (current.current_revision_id !== input.expectedRevisionId) {
        throw new ArtifactError('conflict', 'Artifact changed since it was read.', {
          currentRevisionId: current.current_revision_id,
        });
      }
      const parentRow = this.stmt('SELECT revision_number FROM infra_artifact_revisions WHERE id = ? AND tenant_id = ?').get(
        input.expectedRevisionId,
        input.tenantId,
      ) as { revision_number: number } | undefined;
      if (!parentRow) throw new ArtifactError('conflict', 'Expected parent revision does not exist.');
      const revisionNumber = Number(parentRow.revision_number) + 1;
      const revisionId = this.newId();
      this.stmt(
        `INSERT INTO infra_artifact_revisions
          (id, artifact_id, tenant_id, revision_number, sha256, content_ref, bytes, parent_revision_id, author_kind, author_id,
           provenance_json, verification_state, change_set_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        revisionId,
        input.artifactId,
        input.tenantId,
        revisionNumber,
        blob.sha256,
        blob.ref,
        blob.bytes,
        parentRevisionId,
        input.author.kind,
        input.author.id,
        JSON.stringify(input.provenance ?? {}),
        'unverified',
        input.changeSetId ?? null,
        timestamp,
      );
      const changed = this.stmt(
        `UPDATE infra_artifacts SET current_revision_id = ?, updated_at = ?, metadata_json = ?
         WHERE id = ? AND tenant_id = ? AND current_revision_id = ?`,
      ).run(
        revisionId,
        timestamp,
        JSON.stringify(metadata),
        input.artifactId,
        input.tenantId,
        input.expectedRevisionId,
      );
      if (Number(changed.changes) === 0) {
        throw new ArtifactError('conflict', 'Artifact changed during revision creation.');
      }
      return { revisionNumber, revisionId };
    });

    const artifact = this.getArtifact(input.tenantId, input.artifactId)!;
    const revision = this.getRevision(input.tenantId, outcome.revisionId)!;
    this.emit('artifact.revision.created', input.tenantId, input.provenance ?? {}, input.artifactId, {
      artifactId: input.artifactId,
      revisionId: outcome.revisionId,
      revisionNumber: outcome.revisionNumber,
      sha256: blob.sha256,
      parentRevisionId,
    });
    return { artifact, revision };
  }

  /** Compare-and-swap the current pointer to an existing immutable revision. */
  promoteRevision(input: {
    readonly tenantId: string;
    readonly artifactId: string;
    readonly revisionId: string;
    readonly expectedCurrentRevisionId: string;
  }): ArtifactRecord {
    const timestamp = this.now();
    this.tx(() => {
      const artifact = this.readArtifactRow(input.tenantId, input.artifactId);
      if (!artifact) throw new ArtifactError('not_found', 'Artifact not found.');
      const target = this.stmt(
        'SELECT id FROM infra_artifact_revisions WHERE id = ? AND artifact_id = ? AND tenant_id = ?',
      ).get(input.revisionId, input.artifactId, input.tenantId);
      if (!target) throw new ArtifactError('not_found', 'Revision not found for this artifact.');
      if (artifact.current_revision_id !== input.expectedCurrentRevisionId) {
        throw new ArtifactError('conflict', 'Artifact changed since it was read.', {
          currentRevisionId: artifact.current_revision_id,
        });
      }
      const changed = this.stmt(
        `UPDATE infra_artifacts SET current_revision_id = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND current_revision_id = ?`,
      ).run(input.revisionId, timestamp, input.artifactId, input.tenantId, input.expectedCurrentRevisionId);
      if (Number(changed.changes) === 0) throw new ArtifactError('conflict', 'Artifact changed during promotion.');
    });
    const artifact = this.getArtifact(input.tenantId, input.artifactId)!;
    this.emit('artifact.revision.promoted', input.tenantId, {}, input.artifactId, {
      artifactId: input.artifactId,
      revisionId: input.revisionId,
      previousRevisionId: input.expectedCurrentRevisionId,
    });
    return artifact;
  }

  getArtifact(tenantId: string, artifactId: string): ArtifactRecord | null {
    const row = this.readArtifactRow(tenantId, artifactId);
    return row ? this.mapArtifact(row) : null;
  }

  findByName(
    tenantId: string,
    scope: ArtifactScope,
    scopeId: string,
    artifactType: string,
    logicalName: string,
  ): ArtifactRecord | null {
    const row = this.stmt(
      `SELECT * FROM infra_artifacts
       WHERE tenant_id = ? AND scope = ? AND scope_id = ? AND artifact_type = ? AND logical_name = ?`,
    ).get(tenantId, scope, scopeId, artifactType, logicalName) as ArtifactRow | undefined;
    return row ? this.mapArtifact(row) : null;
  }

  private readArtifactRow(tenantId: string, artifactId: string): ArtifactRow | null {
    const row = this.stmt('SELECT * FROM infra_artifacts WHERE id = ? AND tenant_id = ?').get(artifactId, tenantId) as
      | ArtifactRow
      | undefined;
    return row ?? null;
  }

  listArtifacts(tenantId: string, filter: { artifactType?: string; limit?: number } = {}): ArtifactRecord[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.artifactType) {
      conditions.push('artifact_type = ?');
      params.push(filter.artifactType);
    }
    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_artifacts WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC LIMIT ${limit}`)
      .all(...params) as unknown as ArtifactRow[];
    return rows.map((row) => this.mapArtifact(row));
  }

  getRevision(tenantId: string, revisionId: string): ArtifactRevision | null {
    const row = this.stmt('SELECT * FROM infra_artifact_revisions WHERE id = ? AND tenant_id = ?').get(
      revisionId,
      tenantId,
    ) as Record<string, unknown> | undefined;
    return row ? this.mapRevision(row) : null;
  }

  listRevisions(tenantId: string, artifactId: string): ArtifactRevision[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM infra_artifact_revisions WHERE artifact_id = ? AND tenant_id = ? ORDER BY revision_number DESC',
      )
      .all(artifactId, tenantId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRevision(row));
  }

  /**
   * Read revision content. The stored digest is checked on every read; a
   * mismatch is reported as an integrity error instead of returning corrupted or
   * substituted bytes.
   */
  readRevision(tenantId: string, revisionId: string): { revision: ArtifactRevision; data: Buffer } {
    const revision = this.getRevision(tenantId, revisionId);
    if (!revision) throw new ArtifactError('not_found', 'Revision not found.');
    const data = this.blobs.get(revision.contentRef);
    if (!data) throw new ArtifactError('integrity', 'Revision content is missing from the object store.');
    if (sha256Hex(data) !== revision.sha256) {
      throw new ArtifactError('integrity', 'Revision content does not match its recorded digest.');
    }
    return { revision, data };
  }

  verifyRevision(tenantId: string, revisionId: string, actor: string): ArtifactRevision {
    let state: VerificationState = 'verified';
    let detail = 'content digest matches';
    try {
      this.readRevision(tenantId, revisionId);
    } catch (error) {
      state = 'failed';
      detail = error instanceof Error ? error.message : 'verification failed';
    }
    this.stmt('UPDATE infra_artifact_revisions SET verification_state = ? WHERE id = ? AND tenant_id = ?').run(
      state,
      revisionId,
      tenantId,
    );
    const revision = this.getRevision(tenantId, revisionId)!;
    this.emit('artifact.revision.verified', tenantId, { runId: revision.provenance.runId }, revision.artifactId, {
      artifactId: revision.artifactId,
      revisionId,
      state,
      detail,
      verifiedBy: actor,
    });
    return revision;
  }

  /** True when content with this digest is referenced by any stored revision. */
  isBlobReferenced(sha256: string): boolean {
    const row = this.stmt('SELECT 1 AS present FROM infra_artifact_revisions WHERE sha256 = ? LIMIT 1').get(sha256) as
      | { present: number }
      | undefined;
    return Boolean(row);
  }

  /** Digests present in the revision table for garbage-collection safety checks. */
  referencedShas(): Set<string> {
    const rows = this.stmt('SELECT DISTINCT sha256 FROM infra_artifact_revisions').all() as Array<{ sha256: string }>;
    return new Set(rows.map((row) => String(row.sha256)));
  }

  tenantUsageBytes(tenantId: string): number {
    return this.tenantBytes(tenantId);
  }

  private emit(
    type: EventEnvelopeInput['type'],
    tenantId: string,
    provenance: ArtifactProvenance,
    artifactId: string,
    payload: Record<string, unknown>,
  ): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({
        type,
        scope: {
          tenantId,
          ...(provenance.conversationId ? { conversationId: provenance.conversationId } : {}),
          ...(provenance.agentProfileId ? { agentProfileId: provenance.agentProfileId } : {}),
          ...(provenance.turnId ? { turnId: provenance.turnId } : {}),
          ...(provenance.runId ? { runId: provenance.runId } : {}),
        },
        source: { kind: 'server', id: 'artifact-revisions' },
        payload: { artifactId, ...payload },
        idempotencyKey: `${type}:${artifactId}:${String(payload.revisionId ?? '')}:${String(payload.state ?? payload.revisionNumber ?? payload.revisionId ?? '')}:${String(payload.previousRevisionId ?? '')}`,
      });
    } catch {
      // An event sink failure must not roll back a committed artifact write.
    }
  }
}
