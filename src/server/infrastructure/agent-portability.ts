/**
 * Portable agent export and import.
 *
 * An export bundle holds the agent definition, prompts, profile, skills,
 * plugins, resource/environment manifests, selected artifact content and an
 * event stream export. Secrets are never exported: the bundle lists the
 * credential references that must be re-provisioned or re-authorized. A digest
 * covers the whole bundle; tampered or malformed bundles are refused. Import
 * supports a dry run and is resumable because events are idempotent and
 * artifacts with the same content are not duplicated.
 */

import crypto from 'node:crypto';
import { z } from 'zod';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import { resourceManifestSchema } from '../../infrastructure/resources';
import { environmentManifestSchema } from '../../infrastructure/environment';
import type { ConversationEventStore } from './event-store';
import type { ArtifactRevisionStore } from './artifact-revisions';

const bounded = (max: number) => z.string().trim().min(1).max(max);
const nullableBounded = (max: number) => bounded(max).nullable();
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

const promptSchema = z
  .object({
    name: bounded(120),
    content: z.string().max(200_000),
    version: nullableBounded(80).optional(),
  })
  .strict();

const skillSchema = z
  .object({
    name: bounded(120),
    version: nullableBounded(80).optional(),
    content: z.string().max(200_000).optional(),
  })
  .strict();

const pluginSchema = z
  .object({
    name: bounded(120),
    version: nullableBounded(80).optional(),
    source: bounded(500).optional(),
  })
  .strict();

const exportedArtifactSchema = z
  .object({
    artifactId: bounded(200),
    artifactType: bounded(80),
    logicalName: bounded(300),
    revisionId: bounded(200),
    parentRevisionId: nullableBounded(200).optional(),
    sha256: sha256Schema,
    contentBase64: z.string().max(12_000_000).optional(),
  })
  .strict();

const exportedEventSchema = z.record(z.unknown());

export const agentExportBundleSchema = z
  .object({
    version: z.literal(1),
    exportedAt: z.number().int().nonnegative(),
    agent: z
      .object({
        id: bounded(200),
        name: bounded(200),
        version: nullableBounded(80).optional(),
        configuration: z.record(z.unknown()),
      })
      .strict(),
    prompts: z.array(promptSchema).max(100),
    profile: z.record(z.unknown()),
    skills: z.array(skillSchema).max(100),
    plugins: z.array(pluginSchema).max(100),
    resources: resourceManifestSchema.optional(),
    environment: environmentManifestSchema.optional(),
    events: z
      .object({
        streamId: bounded(300),
        conversationId: nullableBounded(200).optional(),
        events: z.array(exportedEventSchema).max(5_000),
      })
      .strict()
      .optional(),
    artifacts: z.array(exportedArtifactSchema).max(100),
    workspace: z
      .object({
        workspaceId: bounded(200),
        snapshotId: nullableBounded(200),
        portable: z.boolean(),
      })
      .strict()
      .optional(),
    lineage: z
      .object({
        origin: nullableBounded(200),
        parentAgentId: nullableBounded(200),
        note: nullableBounded(500),
      })
      .strict(),
    requiredCredentials: z
      .array(
        z
          .object({
            reference: bounded(200),
            purpose: bounded(120),
            rebindRequired: z.literal(true),
          })
          .strict(),
      )
      .max(100),
    integrity: z
      .object({
        algorithm: z.literal('sha256'),
        digest: sha256Schema,
      })
      .strict(),
  })
  .strict();
export type AgentExportBundle = z.infer<typeof agentExportBundleSchema>;
export type AgentExportBundleBody = Omit<AgentExportBundle, 'integrity'>;

export const MAX_IMPORT_ARTIFACT_BYTES = 4 * 1024 * 1024;

export class AgentPortabilityError extends Error {
  constructor(
    readonly code: 'invalid' | 'integrity' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'AgentPortabilityError';
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonical(entry);
    }
    return out;
  }
  return value;
}

export function bundleDigest(body: AgentExportBundleBody | Omit<AgentExportBundle, 'integrity'>): string {
  const { integrity: _ignored, ...rest } = body as Partial<AgentExportBundle>;
  void _ignored;
  return crypto.createHash('sha256').update(JSON.stringify(canonical(rest))).digest('hex');
}

/** Validate and verify an untrusted bundle. */
export function verifyAgentBundle(raw: unknown): AgentExportBundle {
  const parsed = agentExportBundleSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentPortabilityError(
      'invalid',
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'bundle'}: ${issue.message}`).join('; '),
    );
  }
  const bundle = parsed.data;
  const expected = bundleDigest(bundle);
  const actual = Buffer.from(bundle.integrity.digest, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (actual.length !== wanted.length || !crypto.timingSafeEqual(actual, wanted)) {
    throw new AgentPortabilityError('integrity', 'Bundle digest does not match its contents.');
  }
  return bundle;
}

export interface AgentProfileSnapshot {
  readonly id: string;
  readonly name: string;
  readonly version?: string | null;
  readonly configuration: Record<string, unknown>;
  readonly prompts: ReadonlyArray<{ name: string; content: string; version?: string | null }>;
  readonly profile: Record<string, unknown>;
  readonly skills: ReadonlyArray<{ name: string; version?: string | null; content?: string }>;
  readonly plugins: ReadonlyArray<{ name: string; version?: string | null; source?: string }>;
}

export interface ExportAgentBundleInput {
  readonly tenantId: string;
  readonly agent: AgentProfileSnapshot;
  readonly credentialReferences: ReadonlyArray<{ reference: string; purpose: string }>;
  readonly workspace?: { workspaceId: string; snapshotId: string | null; portable: boolean };
  readonly resources?: unknown;
  readonly environment?: unknown;
  readonly stream?: { streamId: string; conversationId?: string; sinceSequence?: number; limit?: number };
  readonly artifactSelections?: ReadonlyArray<{ artifactId: string; revisionId: string; includeContent?: boolean }>;
  readonly lineage?: { origin?: string | null; parentAgentId?: string | null; note?: string | null };
  readonly events: Pick<ConversationEventStore, 'exportStream'>;
  readonly artifacts: Pick<ArtifactRevisionStore, 'getRevision' | 'readRevision' | 'getArtifact'>;
  readonly now?: () => number;
  readonly maxArtifactBytes?: number;
}

/**
 * Build a portable bundle. Event envelopes and artifact references come from
 * authoritative stores; content is embedded only when requested and within the
 * size limit. Credential references are listed, never resolved.
 */
export function exportAgentBundle(input: ExportAgentBundleInput): AgentExportBundle {
  const now = input.now ?? (() => Date.now());
  const maxArtifactBytes = input.maxArtifactBytes ?? MAX_IMPORT_ARTIFACT_BYTES;
  const exportedEvents: Record<string, unknown>[] = [];
  if (input.stream) {
    const rows = input.events.exportStream(
      input.tenantId,
      input.stream.streamId,
      input.stream.sinceSequence ?? 0,
      input.stream.limit ?? 2_000,
    );
    for (const row of rows) {
      exportedEvents.push({
        type: row.event.type,
        ts: row.event.ts,
        scope: row.event.scope,
        parentEventId: row.event.parentEventId ?? undefined,
        causationId: row.event.causationId ?? undefined,
        correlationId: row.event.correlationId ?? undefined,
        idempotencyKey: row.event.idempotencyKey,
        source: row.event.source,
        payload: row.event.payload,
        artifactRefs: row.event.artifactRefs,
        schemaVersion: row.event.schemaVersion,
      });
    }
  }

  const artifacts: AgentExportBundle['artifacts'] = [];
  for (const selection of input.artifactSelections ?? []) {
    const revision = input.artifacts.getRevision(input.tenantId, selection.revisionId);
    const artifact = input.artifacts.getArtifact(input.tenantId, selection.artifactId);
    if (!revision || !artifact || revision.artifactId !== selection.artifactId) {
      throw new AgentPortabilityError('not_found', `Artifact revision "${selection.revisionId}" was not found for this tenant.`);
    }
    if (selection.includeContent) {
      const { data } = input.artifacts.readRevision(input.tenantId, revision.id);
      if (data.length > maxArtifactBytes) {
        throw new AgentPortabilityError('invalid', `Artifact "${revision.id}" exceeds the export content limit.`);
      }
      artifacts.push({
        artifactId: revision.artifactId,
        artifactType: artifact.artifactType,
        logicalName: artifact.logicalName,
        revisionId: revision.id,
        parentRevisionId: revision.parentRevisionId ?? undefined,
        sha256: revision.sha256,
        contentBase64: data.toString('base64'),
      });
    } else {
      artifacts.push({
        artifactId: revision.artifactId,
        artifactType: artifact.artifactType,
        logicalName: artifact.logicalName,
        revisionId: revision.id,
        parentRevisionId: revision.parentRevisionId ?? undefined,
        sha256: revision.sha256,
      });
    }
  }

  const uniqueCredentials = new Map<string, { reference: string; purpose: string; rebindRequired: true }>();
  for (const entry of input.credentialReferences) {
    uniqueCredentials.set(entry.reference, { reference: entry.reference, purpose: entry.purpose, rebindRequired: true });
  }
  if (input.resources) {
    const parsedResources = resourceManifestSchema.parse(input.resources);
    for (const resource of parsedResources.resources) {
      if (resource.type === 'git' && resource.credentialRef) {
        uniqueCredentials.set(resource.credentialRef, {
          reference: resource.credentialRef,
          purpose: `git resource ${resource.id}`,
          rebindRequired: true,
        });
      }
    }
  }
  if (input.environment) {
    const parsedEnv = environmentManifestSchema.parse(input.environment);
    for (const [name, entry] of Object.entries(parsedEnv.env ?? {})) {
      uniqueCredentials.set(entry.credentialRef, {
        reference: entry.credentialRef,
        purpose: `environment variable ${name}`,
        rebindRequired: true,
      });
    }
  }

  const body: AgentExportBundleBody = {
    version: 1,
    exportedAt: now(),
    agent: {
      id: input.agent.id,
      name: input.agent.name,
      ...(input.agent.version ? { version: input.agent.version } : {}),
      configuration: input.agent.configuration,
    },
    prompts: [...input.agent.prompts],
    profile: input.agent.profile,
    skills: [...input.agent.skills],
    plugins: [...input.agent.plugins],
    ...(input.resources ? { resources: resourceManifestSchema.parse(input.resources) } : {}),
    ...(input.environment ? { environment: environmentManifestSchema.parse(input.environment) } : {}),
    ...(input.stream
      ? {
          events: {
            streamId: input.stream.streamId,
            ...(input.stream.conversationId ? { conversationId: input.stream.conversationId } : {}),
            events: exportedEvents,
          },
        }
      : {}),
    artifacts,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    lineage: {
      origin: input.lineage?.origin ?? null,
      parentAgentId: input.lineage?.parentAgentId ?? null,
      note: input.lineage?.note ?? null,
    },
    requiredCredentials: [...uniqueCredentials.values()],
  };
  return { ...body, integrity: { algorithm: 'sha256', digest: bundleDigest(body) } };
}

export interface ImportAgentBundleInput {
  readonly tenantId: string;
  readonly bundle: unknown;
  readonly dryRun?: boolean;
  readonly provisionedCredentialReferences?: readonly string[];
  readonly events: Pick<ConversationEventStore, 'append' | 'list'>;
  readonly artifacts: Pick<ArtifactRevisionStore, 'findByName' | 'createArtifact' | 'addRevision' | 'listRevisions' | 'getRevision'>;
  readonly targetAgentId?: string;
  readonly scopeId?: string;
}

/**
 * Turn an exported envelope into a valid input for the target tenant. The
 * exported envelope carries server-assigned ids and null optional fields that
 * the input schema does not accept; identity fields are dropped, the scope is
 * re-tenanted and the original idempotency key is kept so replay is stable.
 */
function rewriteImportedEvent(raw: Record<string, unknown>, tenantId: string): EventEnvelopeInput | Record<string, unknown> {
  const sourceScope =
    raw.scope && typeof raw.scope === 'object' && !Array.isArray(raw.scope)
      ? (raw.scope as Record<string, unknown>)
      : {};
  const scope = { ...sourceScope, tenantId };
  const clean: Record<string, unknown> = {
    type: raw.type,
    scope,
    source: raw.source,
    payload: raw.payload,
  };
  if (typeof raw.ts === 'number') clean.ts = raw.ts;
  if (typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.length > 0) clean.idempotencyKey = raw.idempotencyKey;
  for (const field of ['parentEventId', 'causationId', 'correlationId'] as const) {
    if (typeof raw[field] === 'string' && raw[field].length > 0) clean[field] = raw[field];
  }
  if (Array.isArray(raw.artifactRefs)) clean.artifactRefs = raw.artifactRefs;
  return clean;
}

export interface ImportAgentBundleResult {
  readonly dryRun: boolean;
  readonly agentId: string;
  readonly agentName: string;
  readonly importedEvents: number;
  readonly duplicateEvents: number;
  readonly failedEvents: readonly string[];
  readonly importedArtifacts: number;
  readonly reusedArtifacts: number;
  readonly artifactIssues: readonly string[];
  readonly requiredCredentials: readonly string[];
  readonly pendingCredentialReferences: readonly string[];
  readonly resourceManifestPresent: boolean;
  readonly environmentManifestPresent: boolean;
  readonly workspace: AgentExportBundle['workspace'] | null;
}

/**
 * Import a bundle. With `dryRun` nothing is written. Re-running a partially
 * completed import is safe: identical events resolve as duplicates and
 * identical artifact revisions are reused.
 */
export function importAgentBundle(input: ImportAgentBundleInput): ImportAgentBundleResult {
  const bundle = verifyAgentBundle(input.bundle);
  const dryRun = input.dryRun === true;
  const scopeId = input.scopeId ?? input.tenantId;
  const agentId = input.targetAgentId ?? bundle.agent.id;
  let importedEvents = 0;
  let duplicateEvents = 0;
  const failedEvents: string[] = [];
  let importedArtifacts = 0;
  let reusedArtifacts = 0;
  const artifactIssues: string[] = [];

  if (dryRun) {
    for (const raw of bundle.events?.events ?? []) {
      const key = typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : '';
      const existing = key
        ? input.events
            .list({ tenantId: input.tenantId, streamId: bundle.events!.streamId, limit: 200 })
            .events.some((row) => row.event.idempotencyKey === key)
        : false;
      if (existing) duplicateEvents += 1;
      else importedEvents += 1;
    }
    for (const artifact of bundle.artifacts) {
      if (!artifact.contentBase64) {
        artifactIssues.push(`Artifact ${artifact.revisionId} has no embedded content; it must be provided separately.`);
        continue;
      }
      const data = Buffer.from(artifact.contentBase64, 'base64');
      const digest = crypto.createHash('sha256').update(data).digest('hex');
      if (digest !== artifact.sha256) {
        artifactIssues.push(`Artifact ${artifact.revisionId} content digest does not match the bundle.`);
        continue;
      }
      const existingArtifact = input.artifacts.findByName(
        input.tenantId,
        'user',
        scopeId,
        artifact.artifactType,
        artifact.logicalName,
      );
      if (existingArtifact) {
        const existingRevision = input.artifacts
          .listRevisions(input.tenantId, existingArtifact.id)
          .find((revision) => revision.sha256 === artifact.sha256);
        if (existingRevision) reusedArtifacts += 1;
        else importedArtifacts += 1;
      } else {
        importedArtifacts += 1;
      }
    }
  } else {
    for (const raw of bundle.events?.events ?? []) {
      const result = input.events.append(rewriteImportedEvent(raw, input.tenantId));
      if (!result.ok) {
        failedEvents.push(result.issues.join('; '));
      } else if (result.created) {
        importedEvents += 1;
      } else {
        duplicateEvents += 1;
      }
    }
    for (const artifact of bundle.artifacts) {
      if (!artifact.contentBase64) {
        artifactIssues.push(`Artifact ${artifact.revisionId} has no embedded content; it must be provided separately.`);
        continue;
      }
      const data = Buffer.from(artifact.contentBase64, 'base64');
      const digest = crypto.createHash('sha256').update(data).digest('hex');
      if (digest !== artifact.sha256) {
        artifactIssues.push(`Artifact ${artifact.revisionId} content digest does not match the bundle.`);
        continue;
      }
      if (!artifact.artifactType || !artifact.logicalName) {
        artifactIssues.push(`Artifact ${artifact.revisionId} is missing type or logical name.`);
        continue;
      }
      const existingArtifact = input.artifacts.findByName(input.tenantId, 'user', scopeId, artifact.artifactType, artifact.logicalName);
      if (existingArtifact) {
        const existingRevision = input.artifacts
          .listRevisions(input.tenantId, existingArtifact.id)
          .find((revision) => revision.sha256 === artifact.sha256);
        if (existingRevision) {
          reusedArtifacts += 1;
          continue;
        }
        input.artifacts.addRevision({
          tenantId: input.tenantId,
          artifactId: existingArtifact.id,
          expectedRevisionId: existingArtifact.currentRevisionId,
          content: data,
          author: { kind: 'user', id: input.tenantId },
          provenance: { source: 'agent-import', ...(bundle.events?.conversationId ? { conversationId: bundle.events.conversationId } : {}) },
        });
        importedArtifacts += 1;
      } else {
        input.artifacts.createArtifact({
          tenantId: input.tenantId,
          scope: 'user',
          scopeId,
          artifactType: artifact.artifactType,
          logicalName: artifact.logicalName,
          content: data,
          author: { kind: 'user', id: input.tenantId },
          provenance: { source: 'agent-import', ...(bundle.events?.conversationId ? { conversationId: bundle.events.conversationId } : {}) },
        });
        importedArtifacts += 1;
      }
    }
  }

  const requiredCredentials = bundle.requiredCredentials.map((entry) => entry.reference);
  const provisioned = new Set(input.provisionedCredentialReferences ?? []);
  return {
    dryRun,
    agentId,
    agentName: bundle.agent.name,
    importedEvents,
    duplicateEvents,
    failedEvents,
    importedArtifacts,
    reusedArtifacts,
    artifactIssues,
    requiredCredentials,
    pendingCredentialReferences: requiredCredentials.filter((reference) => !provisioned.has(reference)),
    resourceManifestPresent: Boolean(bundle.resources),
    environmentManifestPresent: Boolean(bundle.environment),
    workspace: bundle.workspace ?? null,
  };
}
