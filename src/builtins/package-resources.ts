/**
 * Package-scoped resource path rules.
 *
 * A resource request is always `pluginId + relativeResourcePath`. Ownership is
 * checked first (the package must exist and be enabled), then path safety,
 * before any host reads a file. Nothing here touches the filesystem.
 */

import type {
  BuiltinCatalogSnapshot,
  BuiltinPackageResourceLookup,
  BuiltinPluginPackage,
} from './types';
import { isBuiltinPackageEffectivelyEnabled } from './enablement';

const MAX_PACKAGE_RESOURCE_BYTES = 2 * 1024 * 1024;

export function normalizePackageResourcePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
  const segments = trimmed.replace(/\/+$/, '').split('/');
  if (segments.length === 0) return null;
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

export function findBuiltinPackageInSnapshot(
  snapshot: BuiltinCatalogSnapshot,
  packageId: string,
): BuiltinPluginPackage | undefined {
  return snapshot.packages.find((pkg) => pkg.id === packageId);
}

export interface PackageResourceTarget {
  ok: true;
  package: BuiltinPluginPackage;
  packageRelativePath: string;
  sourcePath: string;
}

export type PackageResourceTargetResult =
  | PackageResourceTarget
  | { ok: false; error: string; code: 'unknown-package' | 'invalid-resource-path' | 'resource-disabled' };

/** Validate ownership and path before the host resolves a package resource. */
export function resolvePackageResourceTarget(input: {
  snapshot: BuiltinCatalogSnapshot;
  packageId: string;
  relativePath: string;
  packageEnabled?: boolean;
}): PackageResourceTargetResult {
  const pkg = findBuiltinPackageInSnapshot(input.snapshot, input.packageId);
  if (!pkg) {
    return {
      ok: false,
      code: 'unknown-package',
      error: `Unknown built-in plugin package "${input.packageId}".`,
    };
  }
  if (input.packageEnabled === false || (input.packageEnabled === undefined && !pkg.enabled)) {
    return {
      ok: false,
      code: 'resource-disabled',
      error: `Built-in plugin package "${pkg.displayName}" is disabled.`,
    };
  }
  const relativePath = normalizePackageResourcePath(input.relativePath);
  if (!relativePath) {
    return {
      ok: false,
      code: 'invalid-resource-path',
      error: `Resource path "${input.relativePath}" must be a relative path inside package "${pkg.displayName}".`,
    };
  }
  return {
    ok: true,
    package: pkg,
    packageRelativePath: relativePath,
    sourcePath: `${pkg.root}/${relativePath}`,
  };
}

/** Whether a package-level resource is reachable under a user's enablement overlay. */
export function packageResourceAccess(
  snapshot: BuiltinCatalogSnapshot,
  packageId: string,
  relativePath: string,
  state: Parameters<typeof isBuiltinPackageEffectivelyEnabled>[1],
): PackageResourceTargetResult {
  const pkg = findBuiltinPackageInSnapshot(snapshot, packageId);
  if (!pkg) {
    return {
      ok: false,
      code: 'unknown-package',
      error: `Unknown built-in plugin package "${packageId}".`,
    };
  }
  return resolvePackageResourceTarget({
    snapshot,
    packageId,
    relativePath,
    packageEnabled: isBuiltinPackageEffectivelyEnabled(pkg, state),
  });
}

export { MAX_PACKAGE_RESOURCE_BYTES };

export type { BuiltinPackageResourceLookup };
