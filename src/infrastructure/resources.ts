/**
 * Declarative resource manifests for workspace preparation.
 *
 * A manifest describes the external inputs a workspace needs. Git resources
 * pin a commit (a full SHA, or a ref that the materializer resolves and
 * records); local resources declare a host directory. Mount paths are strict
 * relative paths with no traversal, and no two mounts may overlap.
 */

import { z } from 'zod';

const idSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'resource id must use letters, numbers, dots, dashes or underscores');

const mountPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((value) => !value.startsWith('/') && !value.includes('\\') && !value.includes('\0'), 'mountPath must be a relative POSIX path')
  .refine(
    (value) => value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..'),
    'mountPath must not contain empty, "." or ".." segments',
  )
  .refine((value) => !value.startsWith('.git/') && value !== '.git', 'mountPath must not target a .git directory');

export const resourceAccessSchema = z.enum(['read-only', 'read-write']);
export type ResourceAccess = z.infer<typeof resourceAccessSchema>;

const commonFields = {
  id: idSchema,
  mountPath: mountPathSchema,
  access: resourceAccessSchema,
};

export const gitResourceSchema = z
  .object({
    ...commonFields,
    type: z.literal('git'),
    url: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((value) => {
        try {
          const parsed = new URL(value);
          if (parsed.username || parsed.password) return false;
          if (parsed.protocol === 'https:') return true;
          // Local file URLs are accepted at schema level; the materializer
          // refuses them unless explicitly enabled for local development.
          return parsed.protocol === 'file:';
        } catch {
          return false;
        }
      }, 'git url must be an https URL without embedded credentials (file URLs only for local source preparation)'),
    /** Full commit SHA, branch, or tag. The resolved commit is always recorded. */
    revision: z.string().trim().min(1).max(120),
    /** Optional credential reference authorized outside the sandbox. */
    credentialRef: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'credentialRef must be a reference, not a secret')
      .optional(),
    subdirectory: mountPathSchema.optional(),
  })
  .strict();

export const localResourceSchema = z
  .object({
    ...commonFields,
    type: z.literal('local'),
    sourcePath: z.string().trim().min(1).max(1000),
    followSymlinks: z.literal(false).optional(),
  })
  .strict();

export const workspaceResourceSchema = z.discriminatedUnion('type', [gitResourceSchema, localResourceSchema]);
export type WorkspaceResource = z.infer<typeof workspaceResourceSchema>;

export const resourceManifestSchema = z
  .object({
    version: z.literal(1),
    resources: z.array(workspaceResourceSchema).max(32),
  })
  .strict();
export type ResourceManifest = z.infer<typeof resourceManifestSchema>;

export class ResourceManifestError extends Error {
  constructor(
    readonly code: 'invalid' | 'overlap' | 'unsafe_path',
    message: string,
  ) {
    super(message);
    this.name = 'ResourceManifestError';
  }
}

function overlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Parse and validate a manifest. Duplicate ids, duplicate or ancestor/descendant
 * mount paths and unsafe paths are rejected before any I/O happens.
 */
export function parseResourceManifest(raw: unknown): ResourceManifest {
  const parsed = resourceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ResourceManifestError(
      'invalid',
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`).join('; '),
    );
  }
  const manifest = parsed.data;
  const ids = new Set<string>();
  const mounts: string[] = [];
  for (const resource of manifest.resources) {
    if (ids.has(resource.id)) throw new ResourceManifestError('invalid', `Duplicate resource id "${resource.id}".`);
    ids.add(resource.id);
    const normalized = resource.mountPath.replace(/\/+$/g, '');
    for (const existing of mounts) {
      if (overlap(normalized, existing)) {
        throw new ResourceManifestError('overlap', `Mount paths "${existing}" and "${normalized}" overlap.`);
      }
    }
    mounts.push(normalized);
  }
  return manifest;
}

/** Normalize a resource mount path after validation. */
export function normalizeMountPath(mountPath: string): string {
  const parsed = mountPathSchema.safeParse(mountPath);
  if (!parsed.success) throw new ResourceManifestError('unsafe_path', parsed.error.issues.map((issue) => issue.message).join('; '));
  return parsed.data.replace(/\/+$/g, '');
}
