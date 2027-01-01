import { buildBuiltinCatalog } from './catalog';
import { readBuiltinSourcesFromDisk } from './node-reader';
import type { BuiltinCatalogSnapshot } from './types';

// Vite/Vitest replaces this module with the serialized catalog (see
// `builtinPackagesPlugin`); Node entrypoints build the same catalog from disk.
export const BUILTIN_CATALOG_SNAPSHOT: BuiltinCatalogSnapshot = buildBuiltinCatalog(
  readBuiltinSourcesFromDisk(),
);
