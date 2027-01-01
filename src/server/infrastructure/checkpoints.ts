/**
 * Durable checkpoint store on the execution SQLite handle.
 *
 * Creation validates the manifest and cross-checks artifact references against
 * the artifact store. Restore and fork delegate filesystem work to the workspace
 * service; if a checkpoint has no workspace snapshot the store refuses to
 * pretend it can restore files.
 */

import type { SqliteHandle, SqliteStatement } from '../../execution/sqlite';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import { checkpointManifestSchema, type CheckpointManifest, type CheckpointManifestInput } from '../../infrastructure/checkpoint';
import { uuidv7 } from '../../lib/uuid';
import type { ArtifactRevisionStore } from './artifact-revisions';

export interface CheckpointWorkspacePort {
  restoreWorkspace(actor: string, workspaceId: string, snapshotId: string): Promise<void>;
  forkWorkspace(actor: string, workspaceId: string, name?: string): Promise<{ workspaceId: string }>;
  snapshotWorkspace?(actor: string, workspaceId: string, label?: string): Promise<{ snapshotId: string }>;
}

export interface CheckpointStoreDeps {
  readonly db: SqliteHandle;
  readonly tx: <T>(fn: () => T) => T;
  readonly artifacts?: Pick<ArtifactRevisionStore, 'getRevision'>;
  readonly workspace?: CheckpointWorkspacePort;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly onEvent?: (input: EventEnvelopeInput) => void;
}

export class CheckpointError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CheckpointError';
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

export class CheckpointStore {
  private readonly db: SqliteHandle;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly artifacts?: Pick<ArtifactRevisionStore, 'getRevision'>;
  private readonly workspace?: CheckpointWorkspacePort;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onEvent?: (input: EventEnvelopeInput) => void;
  private readonly stmts = new Map<string, SqliteStatement>();

  constructor(deps: CheckpointStoreDeps) {
    this.db = deps.db;
    this.tx = deps.tx;
    this.artifacts = deps.artifacts;
    this.workspace = deps.workspace;
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? uuidv7;
    this.onEvent = deps.onEvent;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS infra_checkpoints (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        manifest_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_infra_checkpoints_tenant ON infra_checkpoints(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_infra_checkpoints_workspace ON infra_checkpoints(tenant_id, workspace_id, created_at DESC);
    `);
  }

  private stmt(sql: string): SqliteStatement {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      if (this.stmts.size < 32) this.stmts.set(sql, cached);
    }
    return cached;
  }

  private emit(type: EventEnvelopeInput['type'], checkpoint: CheckpointManifest, payload: Record<string, unknown>): void {
    if (!this.onEvent) return;
    const scope: EventEnvelopeInput['scope'] = {
      tenantId: checkpoint.tenantId,
      workspaceId: checkpoint.workspace.workspaceId,
      ...(checkpoint.conversationId ? { conversationId: checkpoint.conversationId } : {}),
      ...(checkpoint.turnId ? { turnId: checkpoint.turnId } : {}),
      ...(checkpoint.runId ? { runId: checkpoint.runId } : {}),
      ...(checkpoint.agentProfileId ? { agentProfileId: checkpoint.agentProfileId } : {}),
    };
    try {
      this.onEvent({
        type,
        scope,
        source: { kind: 'server', id: 'checkpoint-store' },
        payload: { checkpointId: checkpoint.id, ...payload },
        idempotencyKey: `${type}:${checkpoint.id}:${String(payload.action ?? '')}`,
      });
    } catch {
      // The checkpoint row is authoritative.
    }
  }

  private mapRow(row: Record<string, unknown>): CheckpointManifest | null {
    try {
      const parsed = checkpointManifestSchema.safeParse(JSON.parse(String(row.manifest_json)));
      if (!parsed.success) return null;
      return { ...parsed.data, id: String(row.id), createdAt: Number(row.created_at) };
    } catch {
      return null;
    }
  }

  createCheckpoint(raw: unknown): CheckpointManifest {
    const parsed = checkpointManifestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CheckpointError(
        'invalid',
        parsed.error.issues.map((issue) => `${issue.path.join('.') || 'checkpoint'}: ${issue.message}`).join('; '),
      );
    }
    const input = parsed.data;
    if (this.artifacts) {
      for (const ref of input.artifactRevisions) {
        const revision = this.artifacts.getRevision(input.tenantId, ref.revisionId);
        if (!revision) {
          throw new CheckpointError('invalid', `Artifact revision "${ref.revisionId}" does not exist for this tenant.`);
        }
        if (revision.artifactId !== ref.artifactId || revision.sha256 !== ref.sha256) {
          throw new CheckpointError('conflict', `Artifact reference "${ref.artifactId}" does not match the stored revision.`);
        }
      }
    }
    const id = this.newId();
    const createdAt = this.now();
    const manifest: CheckpointManifest = { ...input, id, createdAt };
    this.tx(() => {
      this.stmt(
        'INSERT INTO infra_checkpoints (id, tenant_id, workspace_id, created_at, manifest_json) VALUES (?, ?, ?, ?, ?)',
      ).run(id, input.tenantId, input.workspace.workspaceId, createdAt, json(input));
    });
    this.emit('checkpoint.created', manifest, {
      workspaceId: manifest.workspace.workspaceId,
      snapshotId: manifest.workspace.snapshotId,
      eventCursor: manifest.eventCursor,
    });
    return manifest;
  }

  get(tenantId: string, id: string): CheckpointManifest | null {
    const row = this.stmt('SELECT * FROM infra_checkpoints WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  list(tenantId: string, filter: { workspaceId?: string; limit?: number } = {}): CheckpointManifest[] {
    const conditions = ['tenant_id = ?'];
    const params: Array<string | number> = [tenantId];
    if (filter.workspaceId) {
      conditions.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM infra_checkpoints WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row)).filter((entry): entry is CheckpointManifest => entry !== null);
  }

  /** Restore the workspace snapshot referenced by a checkpoint. */
  async restore(tenantId: string, checkpointId: string, actor: string): Promise<CheckpointManifest> {
    const checkpoint = this.get(tenantId, checkpointId);
    if (!checkpoint) throw new CheckpointError('not_found', 'Checkpoint not found.');
    if (!this.workspace) throw new CheckpointError('forbidden', 'No workspace provider is configured for checkpoint restore.');
    if (!checkpoint.workspace.snapshotId) {
      throw new CheckpointError(
        'forbidden',
        'This checkpoint has no workspace snapshot; conversation history and filesystem state are restored separately.',
      );
    }
    await this.workspace.restoreWorkspace(actor, checkpoint.workspace.workspaceId, checkpoint.workspace.snapshotId);
    this.emit('checkpoint.restored', checkpoint, {
      action: `restore:${checkpoint.id}:${checkpoint.workspace.snapshotId}:${this.now()}`,
      snapshotId: checkpoint.workspace.snapshotId,
      actor,
    });
    return checkpoint;
  }

  /**
   * Fork an independent workspace from the checkpoint's snapshot. The fork is
   * restored to the checkpoint state and does not share storage with the source.
   */
  async fork(tenantId: string, checkpointId: string, actor: string, name?: string): Promise<{ checkpoint: CheckpointManifest; workspaceId: string }> {
    const checkpoint = this.get(tenantId, checkpointId);
    if (!checkpoint) throw new CheckpointError('not_found', 'Checkpoint not found.');
    if (!this.workspace) throw new CheckpointError('forbidden', 'No workspace provider is configured for checkpoint fork.');
    if (!checkpoint.workspace.snapshotId) {
      throw new CheckpointError('forbidden', 'Forking a checkpoint requires a workspace snapshot.');
    }
    const fork = await this.workspace.forkWorkspace(actor, checkpoint.workspace.workspaceId, name);
    await this.workspace.restoreWorkspace(actor, fork.workspaceId, checkpoint.workspace.snapshotId);
    this.emit('workspace.forked', checkpoint, {
      action: `fork:${fork.workspaceId}:${this.now()}`,
      forkWorkspaceId: fork.workspaceId,
      snapshotId: checkpoint.workspace.snapshotId,
    });
    return { checkpoint, workspaceId: fork.workspaceId };
  }
}
