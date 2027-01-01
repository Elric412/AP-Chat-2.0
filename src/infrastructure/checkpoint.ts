/**
 * Unified checkpoint manifest.
 *
 * A checkpoint stores references, not copies: an event cursor, turn/run ids, a
 * workspace snapshot id, artifact revision ids, resolved resource commits,
 * environment and policy fingerprints. Restoring conversation history and
 * restoring filesystem state are separate operations; a checkpoint without a
 * workspace snapshot cannot claim to restore the workspace.
 */

import { z } from 'zod';

const idSchema = z.string().trim().min(1).max(200);
const nullableId = idSchema.nullable();
const nullableText = (max: number) => z.string().trim().max(max).nullable();

export const checkpointArtifactRefSchema = z
  .object({
    artifactId: idSchema,
    revisionId: idSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/, 'artifact refs carry a sha256 digest'),
  })
  .strict();
export type CheckpointArtifactRef = z.infer<typeof checkpointArtifactRefSchema>;

export const checkpointResourceRefSchema = z
  .object({
    id: idSchema,
    mountPath: z.string().trim().min(1).max(300),
    resolvedCommit: z.string().trim().min(1).max(120),
    access: z.enum(['read-only', 'read-write']),
  })
  .strict();
export type CheckpointResourceRef = z.infer<typeof checkpointResourceRefSchema>;

export const checkpointVersionRefSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    version: z.string().trim().min(1).max(120),
  })
  .strict();

export const checkpointManifestSchema = z
  .object({
    version: z.literal(1),
    tenantId: idSchema,
    workspace: z
      .object({
        workspaceId: idSchema,
        snapshotId: nullableId,
      })
      .strict(),
    conversationId: nullableId.optional(),
    agentProfileId: nullableId.optional(),
    turnId: nullableId.optional(),
    runId: nullableId.optional(),
    eventCursor: z.number().int().nonnegative().nullable(),
    label: nullableText(200).optional(),
    artifactRevisions: z.array(checkpointArtifactRefSchema).max(500),
    resources: z.array(checkpointResourceRefSchema).max(64),
    environmentFingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    executionPolicyFingerprint: nullableText(200),
    agentProfileVersion: nullableText(120),
    harnessVersion: nullableText(120),
    skillVersions: z.array(checkpointVersionRefSchema).max(200),
    pluginVersions: z.array(checkpointVersionRefSchema).max(200),
  })
  .strict();
export type CheckpointManifestInput = z.infer<typeof checkpointManifestSchema>;

export interface CheckpointManifest extends CheckpointManifestInput {
  readonly id: string;
  readonly createdAt: number;
}
