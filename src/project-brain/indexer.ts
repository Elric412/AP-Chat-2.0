/**
 * Incremental, revision-aware indexing.
 *
 * The pipeline is: inventory → policy → content hash → parse (only what
 * changed) → merge → graph rebuild → revision check → publish.
 *
 * Three properties are load-bearing:
 *
 *   - **Incremental**: a file whose content hash is unchanged is not re-read
 *     and not re-parsed; its symbols and imports are carried over from the
 *     previous snapshot.
 *   - **Revision-safe**: the source revision is read before and after the
 *     build. If the workspace moved while indexing, the build is discarded
 *     instead of publishing an index that mixes two revisions.
 *   - **Cancellable**: every loop checks the abort signal, so a large
 *     repository does not pin a request or a UI thread.
 */

import { sha256 } from '../apx/digest';
import {
  DEFAULT_INVENTORY_POLICY,
  decidePath,
  fileKindOf,
  indexTerms,
  languageOf,
  normalizeWorkspacePath,
  rejectBinary,
  type InventoryPolicy,
} from './inventory';
import { parserFor, symbolId, type ParseResult } from './parsers';
import { buildEdges, packagesOfManifest } from './graph';
import { readMany, type WorkspaceSource } from './sources';
import type {
  FileImportRecord,
  FileRecord,
  IndexSnapshot,
  IndexSummary,
  SymbolRecord,
} from './types';
import { PROJECT_BRAIN_SCHEMA_VERSION } from './types';

export class IndexCancelledError extends Error {
  constructor() {
    super('indexing was cancelled');
    this.name = 'IndexCancelledError';
  }
}

export class IndexRevisionMismatchError extends Error {
  constructor(public readonly expected: string, public readonly actual: string) {
    super(`the workspace changed while indexing (${expected} → ${actual}); the index was not published`);
    this.name = 'IndexRevisionMismatchError';
  }
}

export interface IndexProgress {
  phase: 'inventory' | 'read' | 'parse' | 'graph' | 'commit';
  processed: number;
  total: number;
}

export interface IndexBuildOptions {
  signal?: AbortSignal;
  onProgress?: (progress: IndexProgress) => void;
  /** Force a full parse even when the revision looks unchanged. */
  force?: boolean;
  policy?: InventoryPolicy;
}

export interface IndexBuildResult {
  snapshot: IndexSnapshot;
  metrics: { changed: number; added: number; removed: number; reused: number; durationMs: number };
}

export class ProjectIndexer {
  constructor(
    private readonly source: WorkspaceSource,
    private readonly projectId: string,
    private readonly now: () => number = Date.now,
  ) {}

  public async build(previous: IndexSnapshot | null, options: IndexBuildOptions = {}): Promise<IndexBuildResult> {
    const started = this.now();
    const policy = options.policy ?? DEFAULT_INVENTORY_POLICY;
    const checkAbort = (): void => {
      if (options.signal?.aborted) throw new IndexCancelledError();
    };

    const revisionBefore = await this.source.revision();
    if (previous && previous.sourceRevision === revisionBefore && !options.force) {
      return {
        snapshot: {
          ...previous,
          summary: { ...previous.summary, stale: false, staleReason: null, status: 'ready' },
        },
        metrics: { changed: 0, added: 0, removed: 0, reused: previous.files.length, durationMs: 0 },
      };
    }

    checkAbort();
    const listed = await this.source.list();
    const inventory = listed
      .map((entry) => ({ ...entry, path: normalizeWorkspacePath(entry.path) }))
      .filter((entry) => {
        if (entry.bytes > policy.maxFileBytes) return false;
        return decidePath(entry.path, policy).action === 'include';
      })
      .slice(0, policy.maxFiles)
      .sort((a, b) => a.path.localeCompare(b.path));
    options.onProgress?.({ phase: 'inventory', processed: inventory.length, total: inventory.length });

    const previousFiles = new Map((previous?.files ?? []).map((file) => [file.path, file]));
    const previousSymbols = new Map<string, SymbolRecord[]>();
    for (const symbol of previous?.symbols ?? []) {
      const list = previousSymbols.get(symbol.file) ?? [];
      list.push(symbol);
      previousSymbols.set(symbol.file, list);
    }
    const previousImports = new Map<string, FileImportRecord[]>();
    for (const entry of previous?.imports ?? []) {
      const list = previousImports.get(entry.path) ?? [];
      list.push(entry);
      previousImports.set(entry.path, list);
    }

    // 1. Identify what must be read: new files, resized files, and any file
    //    whose hash the source cannot vouch for.
    const fingerprints = await this.source.fingerprints?.().catch(() => undefined);
    const toRead: string[] = [];
    for (const entry of inventory) {
      const prior = previousFiles.get(entry.path);
      if (!prior) {
        toRead.push(entry.path);
        continue;
      }
      const known = fingerprints?.get(entry.path);
      if (known && known !== prior.hash) {
        toRead.push(entry.path);
        continue;
      }
      if (known && known === prior.hash) continue;
      // No fingerprint from the source: the content hash is the only correct
      // identity, so the file is read.
      toRead.push(entry.path);
    }

    options.onProgress?.({ phase: 'read', processed: 0, total: toRead.length });
    const contents = await readMany(this.source, toRead, 6);
    checkAbort();

    const files: FileRecord[] = [];
    const symbols: SymbolRecord[] = [];
    const imports: FileImportRecord[] = [];
    const usedIdsByFile = new Map<string, Set<string>>();
    let changed = 0;
    let added = 0;
    let reused = 0;

    for (let index = 0; index < inventory.length; index += 1) {
      checkAbort();
      const entry = inventory[index];
      const prior = previousFiles.get(entry.path);
      const content = contents.get(entry.path);
      if (content === undefined) {
        if (prior) {
          // The source could not return it now; keep the last known facts and
          // mark nothing: the revision guard will refuse to publish if the
          // workspace actually moved.
          files.push(prior);
          symbols.push(...(previousSymbols.get(entry.path) ?? []));
          imports.push(...(previousImports.get(entry.path) ?? []));
          reused += 1;
        }
        continue;
      }
      const hash = sha256(content);
      if (prior && prior.hash === hash) {
        files.push(prior);
        symbols.push(...(previousSymbols.get(entry.path) ?? []));
        imports.push(...(previousImports.get(entry.path) ?? []));
        reused += 1;
        continue;
      }
      const binaryReason = rejectBinary(entry.path, content);
      if (binaryReason) continue;
      const language = languageOf(entry.path);
      const kind = fileKindOf(entry.path, language);
      const lines = content.split(/\r?\n/).length;
      files.push({
        path: entry.path,
        language,
        kind,
        bytes: content.length,
        hash,
        lines,
        terms: indexTerms(content).slice(0, 400),
      });
      const parser = parserFor(language);
      if (parser && (kind === 'source' || kind === 'test' || kind === 'other')) {
        let parsed: ParseResult;
        try {
          parsed = parser.parse({ path: entry.path, content, language });
        } catch {
          // A parser that cannot handle a file is a skipped file, not a failed
          // index: the file is still inventoried and searchable.
          parsed = { symbols: [], imports: [], exports: [], parserId: parser.id, parserVersion: parser.version };
        }
        let usedIds = usedIdsByFile.get(entry.path);
        if (!usedIds) {
          usedIds = new Set<string>();
          usedIdsByFile.set(entry.path, usedIds);
        }
        for (const symbol of parsed.symbols) {
          const base = symbolId(entry.path, symbol.kind, symbol.name, symbol.container);
          // Overloads and same-named members would otherwise collapse in the
          // id map; the line disambiguates them deterministically.
          const id = usedIds.has(base) ? `${base}@${symbol.startLine}` : base;
          usedIds.add(id);
          symbols.push({ ...symbol, id });
        }
        for (const entryImport of parsed.imports) {
          imports.push({ path: entry.path, ...entryImport });
        }
      }
      if (prior) changed += 1;
      else added += 1;
      if (index % 50 === 0) options.onProgress?.({ phase: 'parse', processed: index, total: inventory.length });
    }

    const allPaths = new Set(files.map((file) => file.path));
    let removed = 0;
    for (const prevPath of previousFiles.keys()) {
      if (!allPaths.has(prevPath)) removed += 1;
    }

    checkAbort();
    options.onProgress?.({ phase: 'graph', processed: 0, total: imports.length });
    const fileSymbols = new Map<string, SymbolRecord[]>();
    for (const symbol of symbols) {
      const list = fileSymbols.get(symbol.file) ?? [];
      list.push(symbol);
      fileSymbols.set(symbol.file, list);
    }
    const kindByPath = new Map(files.map((file) => [file.path, file.kind]));
    const importsByPath = new Map<string, FileImportRecord[]>();
    for (const entry of imports) {
      const list = importsByPath.get(entry.path) ?? [];
      list.push(entry);
      importsByPath.set(entry.path, list);
    }
    const edges = buildEdges({
      files: files.map((file) => ({
        path: file.path,
        terms: new Set(file.terms),
        exports: (fileSymbols.get(file.path) ?? []).filter((symbol) => symbol.exported).map((symbol) => symbol.name),
        imports: (importsByPath.get(file.path) ?? []).map((entry) => ({ specifier: entry.specifier, line: entry.line, named: entry.named })),
        parserId: 'mixed',
      })),
      fileSymbols,
      allPaths,
      isTestFile: (path) => kindByPath.get(path) === 'test',
      isDocumentation: (path) => kindByPath.get(path) === 'documentation',
      freshContent: contents,
    });

    const packages = packagesOfManifest(contents.get('package.json') ?? null);
    const languages = [...new Set(files.map((file) => file.language))].filter((language) => language !== 'unknown').sort();
    const revisionId = `idx_${sha256(files.map((file) => `${file.path}:${file.hash}`).sort().join('\n')).slice(0, 24)}`;
    const durationMs = Math.max(0, this.now() - started);
    const summary: IndexSummary = {
      status: 'ready',
      revisionId,
      sourceRevision: revisionBefore,
      indexedAt: this.now(),
      fileCount: files.length,
      symbolCount: symbols.length,
      edgeCount: edges.length,
      testFileCount: files.filter((file) => file.kind === 'test').length,
      languages,
      stale: false,
      staleReason: null,
      error: null,
      durationMs,
    };
    const snapshot: IndexSnapshot = {
      schemaVersion: PROJECT_BRAIN_SCHEMA_VERSION,
      projectId: this.projectId,
      revisionId,
      sourceRevision: revisionBefore,
      builtAt: summary.indexedAt!,
      durationMs,
      files,
      symbols,
      edges,
      imports,
      packages,
      summary,
    };

    const revisionAfter = await this.source.revision();
    if (revisionAfter !== revisionBefore) {
      throw new IndexRevisionMismatchError(revisionBefore, revisionAfter);
    }
    options.onProgress?.({ phase: 'commit', processed: files.length, total: files.length });
    return { snapshot, metrics: { changed, added, removed, reused, durationMs } };
  }
}

/** Compare the workspace revision with the index without rebuilding. */
export async function checkFreshness(
  source: WorkspaceSource,
  snapshot: IndexSnapshot | null,
): Promise<{ stale: boolean; reason: string | null; revision: string | null }> {
  if (!snapshot) return { stale: true, reason: 'the project has never been indexed', revision: null };
  const revision = await source.revision().catch(() => null);
  if (revision === null) return { stale: true, reason: 'the workspace is unavailable', revision: null };
  if (revision !== snapshot.sourceRevision) {
    return { stale: true, reason: `the workspace moved from ${snapshot.sourceRevision} to ${revision}`, revision };
  }
  return { stale: false, reason: null, revision };
}
