import fs from 'node:fs';
import path from 'node:path';
import { resolveDesignSystemLibraryRoot } from './library-root';

const cache = new Map<string, string | null>();

/**
 * Read one bundled document by its library-relative path. This is the Node
 * fallback for modules that the Vite design-system plugin replaces in the
 * browser bundle.
 */
export async function readBundledDesignRaw(sourcePath: string): Promise<string> {
  const cached = cache.get(sourcePath);
  if (cached !== undefined && cached !== null) return cached;
  const root = resolveDesignSystemLibraryRoot();
  const relative = sourcePath.replace(/\\/g, '/');
  if (relative.split('/').some((segment) => segment === '..' || segment === '')) {
    throw new Error('Unsafe design-document path.');
  }
  const full = path.resolve(root, relative);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) {
    throw new Error('Design-document path escapes the library.');
  }
  const raw = fs.readFileSync(full, 'utf-8');
  cache.set(sourcePath, raw);
  return raw;
}
