/**
 * Durable index generations.
 *
 * A generation is built into a new immutable snapshot file, validated, and
 * only then published by an atomic manifest replace. Readers pin the active
 * generation; a failed or poisoned build leaves the previous generation
 * usable. Old generations are retained while readers may still hold them and
 * garbage-collected afterwards.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type {
  IndexBuildJobState,
  FileRecord,
  IndexFreshness,
  IndexGenerationManifest,
  IndexStatus,
  RelationshipRecord,
  SearchChunk,
  SymbolRecord,
  WorkspaceIndex,
} from './types';
import { SEARCH_SCHEMA_VERSION, PARSER_VERSION, CHUNKER_VERSION, DEFAULT_EMBEDDING_MODEL_VERSION } from './types';
import { WorkspaceRoot, WorkspaceContainmentError } from './workspace';
import { scanWorkspace, looksBinary, readTraversedFile, type TraversalOptions } from './traversal';
import { buildLexicalDocument, contentHashOf, fileIdFor, LexicalIndex, type LexicalDocument } from './lexical';
import { buildStructuralFileData, type StructuralFileData } from './structural';
import { buildRelationships, indexGraph, type GraphIndex } from './graph';
import { detectLanguage, fileKindOf, splitSourceLines, tokenizeCode } from './language';

export const INDEX_SCHEMA_VERSION = SEARCH_SCHEMA_VERSION;
export const CONFIGURATION_HASH = createHash('sha256')
  .update(JSON.stringify({ defaults: 'search/v1', gitignore: true, hidden: false, symlinks: false, binary: 'skip' }))
  .digest('hex')
  .slice(0, 16);

export const MAX_RETAINED_GENERATIONS = 3;
const LOCK_STALE_MS = 10 * 60_000;
const BUILD_MAX_FILES = 50_000;

export interface GenerationSnapshot {
  manifest: IndexGenerationManifest;
  files: FileRecord[];
  structural: StructuralFileData[];
  relationships: RelationshipRecord[];
  lexical: string;
  skipped: { binary: number; tooLarge: number; ignored: number; symlink: number };
  ignoreFingerprint?: string;
}

export interface LoadedGeneration {
  snapshot: GenerationSnapshot;
  symbols: SymbolRecord[];
  chunks: SearchChunk[];
  graph: GraphIndex;
  lexical: LexicalIndex;
  fileById: Map<string, FileRecord>;
  fileByPath: Map<string, FileRecord>;
}

export interface GenerationEntry extends IndexGenerationManifest {
  file: string;
}

export interface IndexManifest {
  schemaVersion: number;
  workspaceId: string;
  activeGeneration: number | null;
  generations: GenerationEntry[];
  lastError: string | null;
  updatedAt: number;
}

export class IndexBuildError extends Error {
  constructor(message: string, public readonly code: 'lock' | 'validation' | 'cancelled' | 'timedOut' | 'io' | 'unavailable' = 'io') {
    super(message);
    this.name = 'IndexBuildError';
  }
}

function workspaceKey(workspaceId: string): string {
  const safe = workspaceId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'workspace';
  return `${safe}-${createHash('sha256').update(workspaceId).digest('hex').slice(0, 10)}`;
}

function tempFileFor(file: string): string {
  return `${file}.${process.pid}.${Date.now()}.tmp`;
}

export class SearchIndexStore {
  public readonly workspaceDir: string;

  constructor(private readonly storeRoot: string, public readonly workspaceId: string) {
    this.workspaceDir = path.join(path.resolve(storeRoot), workspaceKey(workspaceId));
  }

  private manifestFile(): string {
    return path.join(this.workspaceDir, 'manifest.json');
  }

  public generationFile(generation: number): string {
    return path.join(this.workspaceDir, `gen-${generation}.json`);
  }

  public readManifest(): IndexManifest {
    const file = this.manifestFile();
    if (!fs.existsSync(file)) {
      return { schemaVersion: INDEX_SCHEMA_VERSION, workspaceId: this.workspaceId, activeGeneration: null, generations: [], lastError: null, updatedAt: 0 };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as IndexManifest;
      if (parsed.schemaVersion !== INDEX_SCHEMA_VERSION || parsed.workspaceId !== this.workspaceId) {
        // An incompatible derived manifest is discarded, never migrated in place.
        return { schemaVersion: INDEX_SCHEMA_VERSION, workspaceId: this.workspaceId, activeGeneration: null, generations: [], lastError: 'manifest schema changed; rebuild required', updatedAt: 0 };
      }
      return parsed;
    } catch (error) {
      return {
        schemaVersion: INDEX_SCHEMA_VERSION,
        workspaceId: this.workspaceId,
        activeGeneration: null,
        generations: [],
        lastError: `manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`,
        updatedAt: 0,
      };
    }
  }

  private writeJsonAtomic(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = tempFileFor(file);
    fs.writeFileSync(temporary, JSON.stringify(value), 'utf8');
    fs.renameSync(temporary, file);
  }

  public writeGeneration(snapshot: GenerationSnapshot): string {
    const file = this.generationFile(snapshot.manifest.generation);
    if (fs.existsSync(file)) {
      throw new IndexBuildError(`generation ${snapshot.manifest.generation} already exists and is immutable`, 'io');
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = tempFileFor(file);
    const fd = fs.openSync(temporary, 'w');
    try {
      const write = (value: string): void => {
        fs.writeSync(fd, value, undefined, 'utf8');
      };
      const writeArray = (key: string, values: readonly unknown[], chunk = 250): void => {
        write(`"${key}":[`);
        for (let index = 0; index < values.length; index += chunk) {
          write(JSON.stringify(values.slice(index, index + chunk)).slice(1, -1));
          if (index + chunk < values.length) write(',');
        }
        write(']');
      };
      write('{"manifest":');
      write(JSON.stringify(snapshot.manifest));
      write(',');
      writeArray('files', snapshot.files);
      write(',');
      writeArray('structural', snapshot.structural, 24);
      write(',');
      writeArray('relationships', snapshot.relationships, 500);
      write(',"lexical":');
      write(JSON.stringify(snapshot.lexical));
      write(',"skipped":');
      write(JSON.stringify(snapshot.skipped));
      if (snapshot.ignoreFingerprint !== undefined) {
        write(',"ignoreFingerprint":');
        write(JSON.stringify(snapshot.ignoreFingerprint));
      }
      write('}');
    } catch (error) {
      fs.closeSync(fd);
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    fs.closeSync(fd);
    fs.renameSync(temporary, file);
    return path.basename(file);
  }

  public publish(entry: GenerationEntry): IndexManifest {
    const manifest = this.readManifest();
    const updated: IndexManifest = {
      ...manifest,
      activeGeneration: entry.generation,
      generations: [...manifest.generations.filter((candidate) => candidate.generation !== entry.generation), entry].sort((a, b) => a.generation - b.generation),
      lastError: null,
      updatedAt: Date.now(),
    };
    this.writeJsonAtomic(this.manifestFile(), updated);
    this.gc(updated);
    return updated;
  }

  public recordError(message: string): void {
    const manifest = this.readManifest();
    this.writeJsonAtomic(this.manifestFile(), { ...manifest, lastError: message.slice(0, 1_000), updatedAt: Date.now() });
  }

  public readBuildJob(): IndexBuildJobState | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.jobFile(), 'utf8')) as IndexBuildJobState;
      return parsed.workspaceId === this.workspaceId ? parsed : null;
    } catch {
      return null;
    }
  }

  public writeBuildJob(state: IndexBuildJobState): void {
    this.writeJsonAtomic(this.jobFile(), state);
  }

  public recordBuildJobFailure(message: string): void {
    const current = this.readBuildJob();
    if (!current) return;
    this.writeBuildJob({ ...current, status: 'failed', error: message.slice(0, 1_000), updatedAt: Date.now() });
  }

  private jobFile(): string {
    return path.join(this.workspaceDir, 'index-job.json');
  }

  public loadGeneration(generation: number): GenerationSnapshot {
    const file = this.generationFile(generation);
    let parsed: GenerationSnapshot;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as GenerationSnapshot;
    } catch (error) {
      throw new IndexBuildError(`generation ${generation} is unreadable: ${error instanceof Error ? error.message : String(error)}`, 'io');
    }
    return parsed;
  }

  public loadActive(): LoadedGeneration | null {
    const manifest = this.readManifest();
    if (manifest.activeGeneration === null) return null;
    const entry = manifest.generations.find((candidate) => candidate.generation === manifest.activeGeneration);
    if (!entry || !entry.validated || entry.poison) return null;
    try {
      const snapshot = this.loadGeneration(entry.generation);
      return materializeGeneration(snapshot);
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  public gc(manifest: IndexManifest = this.readManifest()): string[] {
    const removed: string[] = [];
    const keep = new Set<number>();
    if (manifest.activeGeneration !== null) keep.add(manifest.activeGeneration);
    const sorted = [...manifest.generations].sort((a, b) => b.generation - a.generation);
    for (const entry of sorted) {
      if (keep.size >= MAX_RETAINED_GENERATIONS) break;
      keep.add(entry.generation);
    }
    if (fs.existsSync(this.workspaceDir)) {
      for (const name of fs.readdirSync(this.workspaceDir)) {
        const match = /^gen-(\d+)\.json$/.exec(name);
        if (!match?.[1]) continue;
        const generation = Number(match[1]);
        if (keep.has(generation)) continue;
        try {
          fs.rmSync(path.join(this.workspaceDir, name), { force: true });
          removed.push(name);
        } catch {
          // A file held open by another process is collected on a later pass.
        }
      }
    }
    return removed;
  }

  public cleanupTemps(): void {
    if (!fs.existsSync(this.workspaceDir)) return;
    for (const name of fs.readdirSync(this.workspaceDir)) {
      if (name.endsWith('.tmp')) {
        try {
          fs.rmSync(path.join(this.workspaceDir, name), { force: true });
        } catch {
          // Retried on the next build.
        }
      }
    }
  }

  public withLock<T>(fn: () => Promise<T>): Promise<T> {
    fs.mkdirSync(this.workspaceDir, { recursive: true });
    const lockFile = path.join(this.workspaceDir, 'build.lock');
    const acquire = (): boolean => {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        fs.closeSync(fd);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') return false;
        try {
          const stat = fs.statSync(lockFile);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.rmSync(lockFile, { force: true });
            return acquire();
          }
        } catch {
          // Lock disappeared between calls; one retry is safe.
          return acquire();
        }
        return false;
      }
    };
    if (!acquire()) return Promise.reject(new IndexBuildError('another indexing build is in progress for this workspace', 'lock'));
    return fn().finally(() => {
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {
        // The lock is stale-checked on the next build if removal fails.
      }
    });
  }
}

export function materializeGeneration(snapshot: GenerationSnapshot): LoadedGeneration {
  const symbols: SymbolRecord[] = [];
  const chunks: SearchChunk[] = [];
  for (const structural of snapshot.structural) {
    symbols.push(...structural.symbols);
    chunks.push(...structural.chunks);
  }
  const graph = indexGraph(snapshot.files, symbols, snapshot.relationships);
  const lexical = LexicalIndex.deserialize(snapshot.lexical);
  const fileById = new Map(snapshot.files.map((file) => [file.fileId, file]));
  const fileByPath = new Map(snapshot.files.map((file) => [file.relativePath, file]));
  return { snapshot, symbols, chunks, graph, lexical, fileById, fileByPath };
}

export interface BuildOptions extends TraversalOptions {
  force?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: { phase: 'scan' | 'parse' | 'lexical' | 'graph' | 'validate' | 'publish'; processed: number; total: number }) => void;
  previous?: LoadedGeneration | null;
}

export function contentRevisionOf(files: ReadonlyArray<Pick<FileRecord, 'relativePath' | 'contentHash'>>): string {
  return `rev_${createHash('sha256')
    .update(files.map((file) => `${file.relativePath}:${file.contentHash}`).sort().join('\n'))
    .digest('hex')
    .slice(0, 24)}`;
}

function validateSnapshot(snapshot: GenerationSnapshot, lexicalOverride?: LexicalIndex): void {
  const manifest = snapshot.manifest;
  if (snapshot.files.length !== manifest.fileCount) {
    throw new IndexBuildError(`file count mismatch: manifest says ${manifest.fileCount}, snapshot has ${snapshot.files.length}`, 'validation');
  }
  const fileIds = new Set(snapshot.files.map((file) => file.fileId));
  if (fileIds.size !== snapshot.files.length) throw new IndexBuildError('duplicate file ids in generation', 'validation');
  let symbolCount = 0;
  for (const structural of snapshot.structural) {
    if (!fileIds.has(structural.fileId)) throw new IndexBuildError(`structural record references unknown file ${structural.fileId}`, 'validation');
    for (const symbol of structural.symbols) {
      if (!fileIds.has(symbol.fileId)) throw new IndexBuildError(`symbol ${symbol.symbolId} references unknown file`, 'validation');
      if (symbol.startLine > symbol.endLine || symbol.startLine < 1) throw new IndexBuildError(`symbol ${symbol.symbolId} has an invalid line range`, 'validation');
      symbolCount += 1;
    }
  }
  if (symbolCount !== manifest.symbolCount) {
    throw new IndexBuildError(`symbol count mismatch: manifest says ${manifest.symbolCount}, snapshot has ${symbolCount}`, 'validation');
  }
  const nodeIds = new Set<string>(fileIds);
  for (const structural of snapshot.structural) for (const symbol of structural.symbols) nodeIds.add(symbol.symbolId);
  for (const edge of snapshot.relationships) {
    const sourceKnown = nodeIds.has(edge.sourceId) || edge.sourceId.startsWith('unresolved:') || edge.sourceId.startsWith('module:');
    const targetKnown = nodeIds.has(edge.targetId) || edge.targetId.startsWith('unresolved:') || edge.targetId.startsWith('module:');
    if (!sourceKnown || !targetKnown) {
      throw new IndexBuildError(`relationship ${edge.relationshipType} references an unknown node (${edge.sourceId} -> ${edge.targetId})`, 'validation');
    }
    if (edge.resolutionState === 'resolved' && (!nodeIds.has(edge.sourceId) || !nodeIds.has(edge.targetId))) {
      throw new IndexBuildError(`relationship ${edge.relationshipType} claims resolved but its target is unresolved`, 'validation');
    }
  }
  if (snapshot.relationships.length !== manifest.relationshipCount) {
    throw new IndexBuildError('relationship count mismatch', 'validation');
  }
  const lexical = lexicalOverride ?? LexicalIndex.deserialize(snapshot.lexical);
  if (lexical.size !== snapshot.files.length) {
    throw new IndexBuildError(`lexical index has ${lexical.size} documents for ${snapshot.files.length} files`, 'validation');
  }
}

export async function buildGeneration(store: SearchIndexStore, root: WorkspaceRoot, options: BuildOptions = {}): Promise<{ loaded: LoadedGeneration; manifest: IndexManifest; metrics: { reused: number; parsed: number; added: number; removed: number; durationMs: number } }> {
  const started = Date.now();
  return store.withLock(async () => {
    store.cleanupTemps();
    const manifestBefore = store.readManifest();
    const previous = options.previous ?? store.loadActive();
    const previousFileByPath = new Map((previous?.snapshot.files ?? []).map((file) => [file.relativePath, file]));
    const previousStructuralByPath = new Map<string, StructuralFileData>();
    if (previous) {
      for (const structural of previous.snapshot.structural) previousStructuralByPath.set(structural.path, structural);
    }
    const previousDocByPath = new Map<string, LexicalDocument>();
    if (previous) {
      for (const doc of previous.lexical.documentsList()) previousDocByPath.set(doc.path, doc);
    }

    const generation = (manifestBefore.activeGeneration ?? 0) + 1;
    const scanOptions: TraversalOptions = {
      maxFiles: options.maxFiles ?? BUILD_MAX_FILES,
      maxFileBytes: options.maxFileBytes,
      includeHidden: options.includeHidden,
      useGitignore: options.useGitignore,
      followSymlinks: options.followSymlinks,
      signal: options.signal,
      includeGlobs: options.includeGlobs,
      excludeGlobs: options.excludeGlobs,
      extensions: options.extensions,
      includePaths: options.includePaths,
      excludePaths: options.excludePaths,
    };
    const hasCustomScope = Boolean(
      options.includeGlobs?.length || options.excludeGlobs?.length || options.extensions?.length
      || options.includePaths?.length || options.excludePaths?.length || options.maxFiles !== undefined
      || options.maxFileBytes !== undefined || options.includeHidden === true || options.useGitignore === false,
    );
    if (!options.force && previous && !hasCustomScope && manifestBefore.activeGeneration === previous.snapshot.manifest.generation) {
      const fresh = await checkGenerationFreshness(root, previous, scanOptions);
      if (fresh.fresh) {
        return {
          loaded: previous,
          manifest: manifestBefore,
          metrics: { reused: previous.snapshot.files.length, parsed: 0, added: 0, removed: 0, durationMs: Date.now() - started },
        };
      }
    }
    const priorJob = store.readBuildJob();
    const attempts = priorJob && priorJob.generation === generation && priorJob.status === 'failed' ? priorJob.attempts + 1 : 1;
    const startedAt = priorJob && priorJob.generation === generation && priorJob.status === 'failed' ? priorJob.startedAt : Date.now();
    const report = (phase: 'scan' | 'parse' | 'lexical' | 'graph' | 'validate' | 'publish', processed: number, total: number): void => {
      options.onProgress?.({ phase, processed, total });
      store.writeBuildJob({
        workspaceId: store.workspaceId,
        generation,
        status: 'running',
        phase,
        processed,
        total,
        attempts,
        startedAt,
        updatedAt: Date.now(),
        error: null,
      });
    };
    report('scan', 0, 0);
    const scan = await scanWorkspace(root, scanOptions);
    if (scan.stats.cancelled) throw new IndexBuildError('index build was cancelled', 'cancelled');
    if (scan.stats.timedOut) throw new IndexBuildError('index build timed out', 'timedOut');
    report('scan', scan.files.length, scan.files.length);

    const files: FileRecord[] = [];
    const structuralData: StructuralFileData[] = [];
    const lexicalDocs = new Map<string, LexicalDocument>();
    let reused = 0;
    let parsed = 0;
    let added = 0;

    for (let index = 0; index < scan.files.length; index += 1) {
      if (options.signal?.aborted) throw new IndexBuildError('index build was cancelled', 'cancelled');
      const file = scan.files[index];
      if (!file) continue;
      const priorFile = previousFileByPath.get(file.relativePath);
      const canReuse = !options.force && priorFile !== undefined
        && priorFile.sizeBytes === file.sizeBytes
        && priorFile.modificationTime === file.modificationTime
        && priorFile.ctimeMs === file.ctimeMs
        && priorFile.inode === file.inode
        && priorFile.language === file.language
        && priorFile.fileKind === file.fileKind
        && previousStructuralByPath.has(file.relativePath)
        && previousDocByPath.has(file.relativePath);
      if (canReuse && priorFile) {
        files.push({ ...priorFile, generation });
        const priorStructural = previousStructuralByPath.get(file.relativePath);
        const priorDoc = previousDocByPath.get(file.relativePath);
        if (priorStructural && priorDoc) {
          structuralData.push(priorStructural);
          lexicalDocs.set(priorDoc.fileId, priorDoc);
          reused += 1;
          continue;
        }
      }

      const read = await readTraversedFile(root, file, file.sizeBytes + 1);
      if ('error' in read) {
        // An unreadable file is omitted from the generation instead of being
        // indexed with made-up content; the scan already recorded the error.
        continue;
      }
      const buffer = read.buffer;
      if (looksBinary(buffer)) continue;
      const content = buffer.toString('utf8');
      const hash = contentHashOf(content);
      const fileId = priorFile?.fileId ?? fileIdFor(store.workspaceId, file.relativePath);
      const lineCount = content.length === 0 ? 0 : splitSourceLines(content).length;
      const tokenized = tokenizeCode(content);
      const record: FileRecord = {
        fileId,
        workspaceId: store.workspaceId,
        relativePath: file.relativePath,
        contentHash: hash,
        sizeBytes: buffer.length,
        language: file.language,
        fileKind: file.fileKind,
        modificationTime: file.modificationTime,
        ctimeMs: file.ctimeMs,
        inode: file.inode,
        generation,
        lineCount,
      };
      files.push(record);
      const structural = buildStructuralFileData({
        fileId,
        workspaceId: store.workspaceId,
        path: file.relativePath,
        language: detectLanguage(file.relativePath),
        fileKind: fileKindOf(file.relativePath, file.language),
        content,
        tokenized,
        lineCount,
      });
      structuralData.push(structural);
      const doc = buildLexicalDocument({
        fileId,
        path: file.relativePath,
        language: file.language,
        fileKind: file.fileKind,
        contentHash: hash,
        sizeBytes: buffer.length,
        content,
        tokenized,
        lineCount,
        symbolNames: structural.symbols.map((symbol) => symbol.name),
        qualifiedNames: structural.symbols.map((symbol) => symbol.qualifiedName),
        imports: structural.imports.map((entry) => `${entry.specifier} ${entry.named.join(' ')}`),
        exports: structural.exports,
      });
      lexicalDocs.set(fileId, doc);
      parsed += 1;
      if (!priorFile) added += 1;
      if (index % 25 === 0) report('parse', index, scan.files.length);
    }

    const allPaths = new Set(files.map((file) => file.relativePath));
    let removed = 0;
    for (const priorPath of previousFileByPath.keys()) if (!allPaths.has(priorPath)) removed += 1;

    report('lexical', 0, files.length);
    const lexical = new LexicalIndex();
    for (const doc of lexicalDocs.values()) lexical.addDocument(doc);

    report('graph', 0, structuralData.length);
    const sourceRevision = contentRevisionOf(files);
    const relationships = buildRelationships({ workspaceRevision: sourceRevision, files, structural: structuralData });
    const symbolCount = structuralData.reduce((total, entry) => total + entry.symbols.length, 0);
    const builtAt = Date.now();
    const manifest: IndexGenerationManifest = {
      workspaceId: store.workspaceId,
      generation,
      schemaVersion: INDEX_SCHEMA_VERSION,
      parserVersion: PARSER_VERSION,
      chunkerVersion: CHUNKER_VERSION,
      configurationHash: CONFIGURATION_HASH,
      sourceRevision,
      builtAt,
      fileCount: files.length,
      symbolCount,
      relationshipCount: relationships.length,
      validated: false,
      poison: false,
    };
    const snapshot: GenerationSnapshot = {
      manifest,
      files,
      structural: structuralData,
      relationships,
      lexical: lexical.serialize(),
      skipped: scan.stats.skipped,
      ignoreFingerprint: scan.ignoreFingerprint,
    };
    report('validate', files.length, files.length);
    try {
      validateSnapshot(snapshot, lexical);
    } catch (error) {
      const poison: GenerationSnapshot = { ...snapshot, manifest: { ...manifest, poison: true, validated: false } };
      try {
        store.writeGeneration(poison);
      } catch {
        // A poison marker that cannot be written does not replace the active generation.
      }
      store.recordError(error instanceof Error ? error.message : String(error));
      store.recordBuildJobFailure(error instanceof Error ? error.message : String(error));
      throw error;
    }
    snapshot.manifest = { ...manifest, validated: true };
    const fileName = store.writeGeneration(snapshot);
    report('publish', files.length, files.length);
    const published = store.publish({ ...snapshot.manifest, file: fileName });
    const symbols: SymbolRecord[] = [];
    const chunks: SearchChunk[] = [];
    for (const structural of structuralData) {
      symbols.push(...structural.symbols);
      chunks.push(...structural.chunks);
    }
    const graph = indexGraph(files, symbols, relationships);
    const loaded: LoadedGeneration = {
      snapshot,
      symbols,
      chunks,
      graph,
      lexical,
      fileById: new Map(files.map((record) => [record.fileId, record])),
      fileByPath: new Map(files.map((record) => [record.relativePath, record])),
    };
    store.writeBuildJob({
      workspaceId: store.workspaceId,
      generation,
      status: 'completed',
      phase: 'completed',
      processed: files.length,
      total: files.length,
      attempts,
      startedAt,
      updatedAt: Date.now(),
      error: null,
    });
    return {
      loaded,
      manifest: published,
      metrics: { reused, parsed, added, removed, durationMs: Date.now() - started },
    };
  });
}

/** Compare stored file metadata with the current workspace without parsing. */
export async function checkGenerationFreshness(root: WorkspaceRoot, loaded: LoadedGeneration, options: TraversalOptions = {}): Promise<{ fresh: boolean; reason: string | null }> {
  const scan = await scanWorkspace(root, {
      maxFiles: options.maxFiles ?? BUILD_MAX_FILES,
      maxFileBytes: options.maxFileBytes,
      includeHidden: options.includeHidden,
      useGitignore: options.useGitignore,
      followSymlinks: options.followSymlinks,
      includeGlobs: options.includeGlobs,
      excludeGlobs: options.excludeGlobs,
      extensions: options.extensions,
      includePaths: options.includePaths,
      excludePaths: options.excludePaths,
    });
  if (scan.stats.truncated) return { fresh: false, reason: 'the workspace now has more files than the index covered' };
    if (loaded.snapshot.ignoreFingerprint === undefined || loaded.snapshot.ignoreFingerprint !== scan.ignoreFingerprint) {
      return { fresh: false, reason: 'ignore rules changed since indexing' };
    }
  const stored = new Map(loaded.snapshot.files.map((file) => [file.relativePath, file]));
  if (scan.files.length !== stored.size) {
    return { fresh: false, reason: `the workspace has ${scan.files.length} files, the index has ${stored.size}` };
  }
  for (const file of scan.files) {
    const prior = stored.get(file.relativePath);
    if (!prior) return { fresh: false, reason: `${file.relativePath} is not in the index` };
    if (prior.ctimeMs === undefined || prior.inode === undefined) {
      return { fresh: false, reason: `${file.relativePath} lacks change metadata in the index` };
    }
    if (
      prior.sizeBytes !== file.sizeBytes
      || prior.modificationTime !== file.modificationTime
      || prior.ctimeMs !== file.ctimeMs
      || prior.inode !== file.inode
    ) {
      return { fresh: false, reason: `${file.relativePath} changed since indexing` };
    }
  }
  return { fresh: true, reason: null };
}

export function freshnessFromState(loaded: LoadedGeneration | null, building: boolean, staleReason: string | null): IndexFreshness {
  if (!loaded) return building ? 'indexing' : 'unavailable';
  if (building) return 'indexing';
  if (staleReason) return 'stale';
  return 'fresh';
}

export function describeIndexStatus(store: SearchIndexStore, loaded: LoadedGeneration | null, building: boolean, staleReason: string | null): IndexStatus {
  const manifest = store.readManifest();
  const freshness = freshnessFromState(loaded, building, staleReason);
  return {
    workspaceId: store.workspaceId,
    freshness,
    activeGeneration: loaded?.snapshot.manifest.generation ?? manifest.activeGeneration,
    sourceRevision: loaded?.snapshot.manifest.sourceRevision ?? null,
    indexedAt: loaded?.snapshot.manifest.builtAt ?? null,
    fileCount: loaded?.snapshot.files.length ?? 0,
    symbolCount: loaded?.symbols.length ?? 0,
    relationshipCount: loaded?.snapshot.relationships.length ?? 0,
    staleReason,
    building,
    lastError: manifest.lastError,
    buildJob: store.readBuildJob(),
  };
}

export function toWorkspaceIndex(store: SearchIndexStore, loaded: LoadedGeneration | null, freshness: IndexFreshness): WorkspaceIndex {
  const manifest = loaded?.snapshot.manifest;
  return {
    workspaceId: store.workspaceId,
    activeGeneration: manifest?.generation ?? 0,
    schemaVersion: INDEX_SCHEMA_VERSION,
    sourceRevision: manifest?.sourceRevision ?? null,
    configurationHash: CONFIGURATION_HASH,
    parserVersion: PARSER_VERSION,
    chunkerVersion: CHUNKER_VERSION,
    embeddingModelVersion: DEFAULT_EMBEDDING_MODEL_VERSION,
    freshness,
  };
}

/** Re-export the containment error for callers that only import this module. */
export { WorkspaceContainmentError };
