/**
 * Plugin-owned resource resolution.
 *
 * Ownership is checked first, then path safety and bounds, before any content
 * is returned. Resource identity is scoped to the owning plugin so a path from
 * another package cannot be addressed by manipulation.
 */

import type {
  PluginResourceContribution,
  PluginResourceKind,
  WorkspacePlugin,
} from './types';

export const MAX_PLUGIN_RESOURCE_BYTES = 2 * 1024 * 1024;

export function normalizePluginResourcePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
  const segments = trimmed.replace(/\/+$/, '').split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

export function findPluginResource(
  manifest: WorkspacePlugin,
  idOrPath: string,
): PluginResourceContribution | undefined {
  const resources = manifest.contributions.resources ?? [];
  const byId = resources.find((resource) => resource.id === idOrPath);
  if (byId) return byId;
  const normalized = normalizePluginResourcePath(idOrPath);
  if (!normalized) return undefined;
  return resources.find((resource) => resource.path === normalized);
}

export type PluginResourceLookup =
  | {
      ok: true;
      pluginId: string;
      resource: PluginResourceContribution;
      content: string | null;
      bytes: number;
      mimeType: string;
      truncated: false;
      provenance: { ownerPluginId: string; resourceId: string; path?: string; source: string };
    }
  | {
      ok: false;
      code:
        | 'unknown-plugin'
        | 'plugin-disabled'
        | 'unknown-resource'
        | 'invalid-resource-path'
        | 'resource-too-large'
        | 'external-resource-unavailable';
      error: string;
    };

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function defaultMimeType(kind: PluginResourceKind): string {
  switch (kind) {
    case 'data':
      return 'application/json';
    case 'binary':
      return 'application/octet-stream';
    case 'template':
      return 'text/plain';
    case 'document':
    case 'searchable':
    default:
      return 'text/markdown';
  }
}

export interface ResourceReadOptions {
  enabled?: boolean;
  maxBytes?: number;
  /** Dynamic resolver supplied by a trusted host integration. */
  resolveExternal?: (
    pluginId: string,
    resource: PluginResourceContribution,
  ) => Promise<string | null> | string | null;
}

export async function resolvePluginResource(
  manifest: WorkspacePlugin,
  idOrPath: string,
  options: ResourceReadOptions = {},
): Promise<PluginResourceLookup> {
  if (options.enabled === false) {
    return { ok: false, code: 'plugin-disabled', error: `Plugin "${manifest.id}" is disabled.` };
  }
  const normalized = normalizePluginResourcePath(idOrPath);
  if (normalized && idOrPath.includes('/')) {
    const path = normalizePluginResourcePath(idOrPath);
    if (!path) {
      return { ok: false, code: 'invalid-resource-path', error: `Resource path "${idOrPath}" is not safe.` };
    }
  }
  const resource = findPluginResource(manifest, idOrPath);
  if (!resource) {
    return {
      ok: false,
      code: 'unknown-resource',
      error: `Plugin "${manifest.id}" has no resource "${idOrPath}".`,
    };
  }
  const maxBytes = Math.min(options.maxBytes ?? MAX_PLUGIN_RESOURCE_BYTES, MAX_PLUGIN_RESOURCE_BYTES);
  const provenance = {
    ownerPluginId: manifest.id,
    resourceId: resource.id,
    ...(resource.path ? { path: resource.path } : {}),
    source: resource.source ?? (resource.content !== undefined ? 'inline' : 'external'),
  };

  if (resource.content !== undefined) {
    const bytes = byteLength(resource.content);
    if (bytes > maxBytes) {
      return {
        ok: false,
        code: 'resource-too-large',
        error: `Resource "${resource.id}" is ${bytes} bytes, above the ${maxBytes}-byte bound.`,
      };
    }
    return {
      ok: true,
      pluginId: manifest.id,
      resource,
      content: resource.content,
      bytes,
      mimeType: resource.mimeType ?? defaultMimeType(resource.kind),
      truncated: false,
      provenance,
    };
  }

  if (resource.source === 'external' || resource.kind === 'dynamic' || resource.externalRef) {
    if (!options.resolveExternal) {
      return {
        ok: false,
        code: 'external-resource-unavailable',
        error: `Resource "${resource.id}" is supplied by an external integration that is not connected.`,
      };
    }
    const content = await options.resolveExternal(manifest.id, resource);
    if (content === null) {
      return {
        ok: false,
        code: 'external-resource-unavailable',
        error: `External resource "${resource.id}" returned no content.`,
      };
    }
    const bytes = byteLength(content);
    if (bytes > maxBytes) {
      return {
        ok: false,
        code: 'resource-too-large',
        error: `Resource "${resource.id}" is ${bytes} bytes, above the ${maxBytes}-byte bound.`,
      };
    }
    return {
      ok: true,
      pluginId: manifest.id,
      resource,
      content,
      bytes,
      mimeType: resource.mimeType ?? defaultMimeType(resource.kind),
      truncated: false,
      provenance,
    };
  }

  return {
    ok: false,
    code: 'external-resource-unavailable',
    error: `Resource "${resource.id}" is hosted by its package and must be read through the package resource reader.`,
  };
}
