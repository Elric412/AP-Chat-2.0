/**
 * Lazy raw loaders for bundled design documents.
 *
 * In Vite/Vitest, `designSystemAssetsPlugin` replaces this module with one that
 * emits a dynamic `?raw` import per document, so bodies are separate chunks.
 * In Node (`tsx server.ts`, `dist/server.mjs`) this file executes and reads the
 * Markdown from disk on demand.
 */
import { BUNDLED_DESIGN_SYSTEMS } from './bundled-manifest.generated';
import { readBundledDesignRaw } from './raw-documents-node';

export const RAW_DESIGN_DOCUMENT_LOADERS: Record<string, () => Promise<string>> =
  Object.fromEntries(
    BUNDLED_DESIGN_SYSTEMS.map((entry) => [
      entry.moduleKey,
      () => readBundledDesignRaw(entry.sourcePath),
    ]),
  );
