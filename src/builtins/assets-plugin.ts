import { buildBuiltinCatalog } from './catalog';
import { readBuiltinSourcesFromDisk } from './node-reader';

/**
 * Vite/Vitest plugin: replace `src/builtins/assets.ts` with a serialized
 * catalog snapshot built from disk. The browser bundle receives only catalog
 * metadata, skill instructions and budgeted companion contents; it never
 * imports the Node reader or the filesystem.
 */
export function builtinPackagesPlugin() {
  return {
    name: 'builtin-packages',
    enforce: 'pre' as const,
    load(this: { addWatchFile?: (id: string) => void }, id: string) {
      const cleanId = id.split('?')[0].replace(/\\/g, '/');
      if (!cleanId.endsWith('/src/builtins/assets.ts')) return null;
      // Production browser snapshot: instructions + companion metadata stay in
      // the bundle, companion contents load on demand through read_skill_file
      // or the server resource route. This keeps large packages out of the
      // main bundle while preserving identity, provenance and manifests.
      const sources = readBuiltinSourcesFromDisk({ captureResourceContents: false });
      for (const file of sources.watchedFiles) {
        this.addWatchFile?.(file);
      }
      const catalog = buildBuiltinCatalog(sources, { embedResourceContents: false });
      return `export const BUILTIN_CATALOG_SNAPSHOT = ${JSON.stringify(catalog)};\n`;
    },
  };
}
