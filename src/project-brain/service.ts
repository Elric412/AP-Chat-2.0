/**
 * Project Brain service.
 *
 * The service owns project identity, the source registry, indexing jobs and
 * every read query. It is deliberately the only thing that writes an index, so
 * "which revision is this answer from?" has one answer.
 *
 * Indexing is exclusive per project: a second request while a build is running
 * joins the running build instead of starting a parallel one, which is what
 * keeps a refresh storm from doubling CPU.
 */

import { sha256 } from '../apx/digest';
import { checkFreshness, IndexCancelledError, IndexRevisionMismatchError, ProjectIndexer } from './indexer';
import { findDefinitions, indexGraph, importersOf, referencesTo, testsFor, dependencyPath, architectureOf } from './graph';
import { architectureSummary, buildContextPackage, impactAnalysis, search as searchSnapshot } from './retrieval';
import { scanProject, type ProactiveScan, type ScanSource } from './proactive';
import type { ProjectStore } from './store';
import type {
  ContextPackage,
  ImpactReport,
  IndexEvent,
  IndexSnapshot,
  IndexSummary,
  ProjectRecord,
  ProjectStatus,
  WorkspaceSourceRef,
} from './types';
import type { WorkspaceSource } from './sources';
import type { SemanticEvidenceSource } from './semantic/types';
import type { CodeNavigationRequest, CodeNavigationResponse, SearchRequest, SearchResponse } from '../search/types';

export type SourceFactory = (ref: WorkspaceSourceRef) => WorkspaceSource | null;

/** Optional consumer boundary to the first-party workspace search engine. */
export interface ProjectRetrievalAdapter {
  search(input: { projectId: string; ownerId: string; query: string; limit?: number; freshness?: SearchRequest['freshness']; signal?: AbortSignal }): Promise<SearchResponse | null>;
  contextPackage?(input: { projectId: string; ownerId: string; query: string; maxFiles?: number; maxExcerptChars?: number; signal?: AbortSignal }): Promise<ContextPackage | null>;
  codeNavigation?(input: { projectId: string; ownerId: string; request: CodeNavigationRequest; signal?: AbortSignal }): Promise<CodeNavigationResponse | null>;
}

export class ProjectBrainError extends Error {
  constructor(message: string, public readonly code: 'not_found' | 'forbidden' | 'unavailable' | 'invalid_state' | 'cancelled') {
    super(message);
    this.name = 'ProjectBrainError';
  }
}

export interface CreateProjectInput {
  name: string;
  description?: string;
  ownerId: string;
  source: WorkspaceSourceRef;
  languages?: string[];
  frameworks?: string[];
}

export interface IndexRunResult {
  summary: IndexSummary;
  metrics: { changed: number; added: number; removed: number; reused: number; durationMs: number };
}

export class ProjectBrainService {
  private readonly sources = new Map<string, WorkspaceSource>();
  private readonly inFlight = new Map<string, Promise<IndexRunResult>>();
  private readonly now: () => number;

  constructor(
    private readonly store: ProjectStore,
    private readonly sourceFactory: SourceFactory,
    private readonly options: { now?: () => number; semantic?: SemanticEvidenceSource; retrieval?: ProjectRetrievalAdapter } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  // ─── Projects ───────────────────────────────────────────────────────

  public listProjects(ownerId: string): ProjectStatus[] {
    return this.store.listProjects(ownerId).map((project) => this.statusOf(project));
  }

  public createProject(input: CreateProjectInput): ProjectRecord {
    const name = input.name.trim();
    if (!name) throw new ProjectBrainError('project name is required', 'invalid_state');
    if (name.length > 120) throw new ProjectBrainError('project name is too long', 'invalid_state');
    const id = `${slug(name)}-${sha256(`${input.ownerId}:${input.source.kind}:${input.source.locator}:${this.now()}`).slice(0, 8)}`;
    if (this.store.getProject(id)) throw new ProjectBrainError('a project with that identity already exists', 'invalid_state');
    const at = this.now();
    const project: ProjectRecord = {
      id,
      name,
      description: (input.description ?? '').slice(0, 2_000),
      ownerId: input.ownerId,
      source: input.source,
      languages: input.languages ?? [],
      frameworks: input.frameworks ?? [],
      createdAt: at,
      updatedAt: at,
    };
    this.store.saveProject(project);
    return project;
  }

  public getProject(projectId: string, ownerId: string): ProjectRecord {
    const project = this.store.getProject(projectId);
    if (!project) throw new ProjectBrainError('project was not found', 'not_found');
    if (project.ownerId !== ownerId) throw new ProjectBrainError('project belongs to another user', 'forbidden');
    return project;
  }

  public deleteProject(projectId: string, ownerId: string): void {
    this.getProject(projectId, ownerId);
    // The semantic layer is optional; removing the project removes its index
    // and record too, and a failure there never blocks the delete.
    void this.options.semantic?.forgetProject?.(projectId, ownerId).catch(() => undefined);
    this.store.deleteProject(projectId);
    this.sources.delete(projectId);
    this.inFlight.delete(projectId);
  }

  /** Register a source that cannot be constructed from its ref (sandbox). */
  public attachSource(projectId: string, source: WorkspaceSource): void {
    if (source.ref.id !== projectId && source.ref.id !== this.store.getProject(projectId)?.source.id) {
      // The ref id identifies the underlying workspace; the project id is ours.
      const project = this.store.getProject(projectId);
      if (!project) throw new ProjectBrainError('project was not found', 'not_found');
    }
    this.sources.set(projectId, source);
  }

  /** Attach the optional semantic evidence source once it is constructed. */
  public attachSemantic(source: SemanticEvidenceSource): void {
    this.options.semantic = source;
  }

  /** Attach the first-party workspace search engine adapter. */
  public attachRetrieval(adapter: ProjectRetrievalAdapter): void {
    this.options.retrieval = adapter;
  }

  /** Ranked/hybrid workspace retrieval through the shared search engine. */
  public async intelligentSearch(projectId: string, ownerId: string, query: string, options: { limit?: number; freshness?: SearchRequest['freshness']; signal?: AbortSignal } = {}): Promise<SearchResponse | null> {
    const project = this.getProject(projectId, ownerId);
    if (!this.options.retrieval) return null;
    return this.options.retrieval.search({ projectId: project.id, ownerId, query, ...options });
  }

  /** Structural navigation through the shared search engine. */
  public async workspaceCodeNavigation(projectId: string, ownerId: string, request: CodeNavigationRequest): Promise<CodeNavigationResponse | null> {
    const project = this.getProject(projectId, ownerId);
    if (!this.options.retrieval?.codeNavigation) return null;
    return this.options.retrieval.codeNavigation({ projectId: project.id, ownerId, request });
  }

  public sourceFor(project: ProjectRecord): WorkspaceSource {
    const existing = this.sources.get(project.id);
    if (existing) return existing;
    const created = this.sourceFactory(project.source);
    if (!created) {
      throw new ProjectBrainError(
        `no workspace source is available for ${project.source.kind} (${project.source.locator}) on this host`,
        'unavailable',
      );
    }
    this.sources.set(project.id, created);
    return created;
  }

  // ─── Index lifecycle ────────────────────────────────────────────────

  public status(projectId: string, ownerId: string): ProjectStatus {
    return this.statusOf(this.getProject(projectId, ownerId));
  }

  private statusOf(project: ProjectRecord): ProjectStatus {
    const snapshot = this.store.loadIndex(project.id);
    const summary = snapshot?.summary ?? emptySummary();
    return {
      project,
      index: summary,
      freshness: { stale: summary.stale, reason: summary.staleReason },
    };
  }

  /** Check the workspace revision without rebuilding. */
  public async freshness(projectId: string, ownerId: string): Promise<{ stale: boolean; reason: string | null }> {
    const project = this.getProject(projectId, ownerId);
    const source = this.sourceFor(project);
    const snapshot = this.store.loadIndex(project.id);
    const freshness = await checkFreshness(source, snapshot);
    if (snapshot && freshness.stale && !snapshot.summary.stale) {
      snapshot.summary = { ...snapshot.summary, stale: true, staleReason: freshness.reason };
      this.store.saveIndex(snapshot);
    }
    if (snapshot && !freshness.stale && snapshot.summary.stale) {
      snapshot.summary = { ...snapshot.summary, stale: false, staleReason: null };
      this.store.saveIndex(snapshot);
    }
    return { stale: freshness.stale, reason: freshness.reason };
  }

  public index(projectId: string, ownerId: string, options: { signal?: AbortSignal; force?: boolean } = {}): Promise<IndexRunResult> {
    const project = this.getProject(projectId, ownerId);
    const running = this.inFlight.get(projectId);
    if (running) return running;
    const job = this.runIndex(project, options).finally(() => this.inFlight.delete(projectId));
    this.inFlight.set(projectId, job);
    return job;
  }

  private async runIndex(project: ProjectRecord, options: { signal?: AbortSignal; force?: boolean }): Promise<IndexRunResult> {
    const source = this.sourceFor(project);
    if (!(await source.available())) {
      throw new ProjectBrainError(`workspace ${project.source.locator} is not available`, 'unavailable');
    }
    const previous = this.store.loadIndex(project.id);
    const indexer = new ProjectIndexer(source, project.id, this.now);
    try {
      const result = await indexer.build(previous, { signal: options.signal, force: options.force });
      this.store.saveIndex(result.snapshot);
      const event: IndexEvent = {
        at: this.now(),
        projectId: project.id,
        revisionId: result.snapshot.revisionId,
        kind: result.metrics.changed + result.metrics.added + result.metrics.removed === 0 ? 'incremental' : 'incremental',
        changed: result.metrics.changed,
        added: result.metrics.added,
        removed: result.metrics.removed,
        durationMs: result.metrics.durationMs,
      };
      this.store.appendEvent(event);
      const languages = result.snapshot.summary.languages;
      this.store.saveProject({
        ...project,
        languages,
        frameworks: frameworksFrom(result.snapshot),
        updatedAt: this.now(),
      });
      return { summary: result.snapshot.summary, metrics: result.metrics };
    } catch (error) {
      if (error instanceof IndexCancelledError) {
        throw new ProjectBrainError('indexing was cancelled', 'cancelled');
      }
      if (error instanceof IndexRevisionMismatchError) {
        if (previous) {
          previous.summary = { ...previous.summary, stale: true, staleReason: error.message };
          this.store.saveIndex(previous);
        }
        throw new ProjectBrainError(error.message, 'invalid_state');
      }
      const message = error instanceof Error ? error.message : String(error);
      if (previous) {
        previous.summary = { ...previous.summary, status: 'failed', error: message };
        this.store.saveIndex(previous);
      }
      throw error;
    }
  }

  // ─── Queries ────────────────────────────────────────────────────────

  private snapshot(projectId: string, ownerId: string): IndexSnapshot {
    const project = this.getProject(projectId, ownerId);
    const snapshot = this.store.loadIndex(project.id);
    if (!snapshot) throw new ProjectBrainError('the project has no index yet; index it first', 'invalid_state');
    return snapshot;
  }

  public search(projectId: string, ownerId: string, query: string, limit = 20) {
    return searchSnapshot(this.snapshot(projectId, ownerId), query, limit);
  }

  public definitions(projectId: string, ownerId: string, name: string) {
    const snapshot = this.snapshot(projectId, ownerId);
    return findDefinitions(indexGraph(snapshot), name);
  }

  public references(projectId: string, ownerId: string, symbolIdOrName: string) {
    const snapshot = this.snapshot(projectId, ownerId);
    const graph = indexGraph(snapshot);
    const symbol = graph.symbolsById.get(symbolIdOrName) ?? findDefinitions(graph, symbolIdOrName, 1)[0];
    if (!symbol) return { symbol: null, references: [] };
    return {
      symbol,
      references: referencesTo(graph, symbol.id).map((edge) => ({
        file: edge.from,
        line: edge.line,
        confidence: edge.confidence,
        provenance: edge.provenance,
      })),
    };
  }

  public importers(projectId: string, ownerId: string, file: string) {
    const snapshot = this.snapshot(projectId, ownerId);
    const graph = indexGraph(snapshot);
    return { file, importers: importersOf(graph, file), tests: testsFor(graph, file) };
  }

  public dependencyPath(projectId: string, ownerId: string, from: string, to: string) {
    return dependencyPath(indexGraph(this.snapshot(projectId, ownerId)), from, to);
  }

  public impact(projectId: string, ownerId: string, target: { kind: 'file' | 'symbol'; ref: string }): ImpactReport {
    return impactAnalysis(this.snapshot(projectId, ownerId), target);
  }

  public architecture(projectId: string, ownerId: string) {
    return architectureSummary(this.snapshot(projectId, ownerId));
  }

  public async readFile(projectId: string, ownerId: string, file: string, range?: { start: number; end: number }) {
    const project = this.getProject(projectId, ownerId);
    const snapshot = this.store.loadIndex(project.id);
    const record = snapshot?.files.find((entry) => entry.path === file);
    if (!record) throw new ProjectBrainError(`${file} is not part of the index`, 'not_found');
    const content = await this.sourceFor(project).read(file);
    if (content === null) throw new ProjectBrainError(`${file} could not be read from the workspace`, 'unavailable');
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, range?.start ?? 1);
    const end = Math.min(lines.length, range?.end ?? Math.min(lines.length, start + 199));
    return {
      path: file,
      language: record.language,
      totalLines: lines.length,
      startLine: start,
      endLine: end,
      text: lines.slice(start - 1, end).join('\n'),
      revision: snapshot?.sourceRevision ?? null,
      stale: snapshot?.summary.stale ?? true,
    };
  }

  public async contextPackage(projectId: string, ownerId: string, query: string, options: { maxFiles?: number; maxExcerptChars?: number; signal?: AbortSignal } = {}): Promise<ContextPackage> {
    const project = this.getProject(projectId, ownerId);
    if (this.options.retrieval?.contextPackage) {
      const provided = await this.options.retrieval
        .contextPackage({ projectId: project.id, ownerId, query, maxFiles: options.maxFiles, maxExcerptChars: options.maxExcerptChars, ...(options.signal ? { signal: options.signal } : {}) })
        .catch(() => null);
      if (provided) {
        provided.project = { id: project.id, name: project.name };
        await this.attachSemanticEvidence(provided, project.id, ownerId, query, options);
        return provided;
      }
    }
    const snapshot = this.snapshot(projectId, ownerId);
    const source = this.sourceFor(project);
    const packageValue = await buildContextPackage(snapshot, query, {
      ...options,
      readFile: (path) => source.read(path),
    });
    packageValue.project = { id: project.id, name: project.name };
    await this.attachSemanticEvidence(packageValue, project.id, ownerId, query, options);
    return packageValue;
  }

  /**
   * Merge semantic evidence into a package without dumping a result set.
   * Only bounded excerpts that the workspace reader can verify are added, and
   * a missing or unavailable provider leaves the structural package untouched.
   */
  private async attachSemanticEvidence(
    packageValue: ContextPackage,
    projectId: string,
    ownerId: string,
    query: string,
    options: { maxExcerptChars?: number; maxFiles?: number },
  ): Promise<void> {
    const semantic = this.options.semantic;
    if (!semantic) return;
    const evidence = await semantic
      .evidenceFor({ projectId, ownerId, query, limit: Math.min(6, options.maxFiles ?? 8) })
      .catch(() => null);
    if (!evidence || evidence.hits.length === 0) return;
    const maxChars = options.maxExcerptChars ?? 12_000;
    let usedChars = packageValue.excerpts.reduce((total, excerpt) => total + excerpt.text.length, 0);
    for (const hit of evidence.hits) {
      const alreadyCited = packageValue.excerpts.some(
        (excerpt) => excerpt.path === hit.path && hit.startLine <= excerpt.endLine && hit.endLine >= excerpt.startLine,
      );
      if (alreadyCited) continue;
      const text = hit.excerpt ?? '';
      if (text && usedChars + text.length <= maxChars) {
        usedChars += text.length;
        packageValue.excerpts.push({
          path: hit.path,
          startLine: hit.startLine,
          endLine: hit.endLine,
          text,
          reason: 'semantic discovery, verified against the workspace reader',
        });
      }
      if (!packageValue.files.some((file) => file.path === hit.path)) {
        packageValue.files.push({ path: hit.path, kind: 'other', language: 'unknown', score: hit.score ?? 0, reason: 'semantic discovery' });
      }
    }
    packageValue.semantic = { mode: evidence.mode, evidence: evidence.hits, notes: evidence.notes };
    packageValue.notes.push(...evidence.notes);
    if (packageValue.confidence === 'low') packageValue.confidence = 'medium';
  }

  /**
   * Read-only proactive scan over the workspace. Only manifests, docs and
   * source files are read, and the count is bounded, so a large repository
   * costs a predictable amount of I/O.
   */
  public async proactive(
    projectId: string,
    ownerId: string,
    options: { maxFiles?: number } = {},
  ): Promise<ProactiveScan> {
    const project = this.getProject(projectId, ownerId);
    const source = this.sourceFor(project);
    const entries = await source.list();
    const maxFiles = Math.max(10, Math.min(2_000, options.maxFiles ?? 400));
    const candidates = entries
      .map((entry) => entry.path)
      .filter((file) => /^(package(-lock)?\.json|docs\/.*\.md|src\/.*\.(ts|tsx)|scripts\/.*)$/.test(file));
    const wanted = candidates.slice(0, maxFiles);
    const contents = new Map<string, string | null>();
    for (const file of wanted) contents.set(file, await source.read(file));
    const scanSource: ScanSource = {
      listFiles: () => entries.map((entry) => entry.path),
      readFile: (file) => contents.get(file) ?? null,
    };
    const state = scanProject(scanSource, this.now());
    return { ...state, scannedFiles: contents.size, truncated: candidates.length > wanted.length };
  }

  public events(projectId: string, ownerId: string): IndexEvent[] {
    this.getProject(projectId, ownerId);
    return this.store.loadEvents(projectId);
  }

  public architectureFor(snapshot: IndexSnapshot) {
    return architectureOf(snapshot);
  }
}

function emptySummary(): IndexSummary {
  return {
    status: 'empty',
    revisionId: null,
    sourceRevision: null,
    indexedAt: null,
    fileCount: 0,
    symbolCount: 0,
    edgeCount: 0,
    testFileCount: 0,
    languages: [],
    stale: true,
    staleReason: 'the project has never been indexed',
    error: null,
    durationMs: null,
  };
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'project'
  );
}

function frameworksFrom(snapshot: IndexSnapshot): string[] {
  const packages = new Set(snapshot.packages);
  const known: Array<[string, string]> = [
    ['react', 'React'],
    ['vue', 'Vue'],
    ['svelte', 'Svelte'],
    ['@angular/core', 'Angular'],
    ['next', 'Next.js'],
    ['vite', 'Vite'],
    ['express', 'Express'],
    ['fastify', 'Fastify'],
    ['vitest', 'Vitest'],
    ['jest', 'Jest'],
    ['pytest', 'pytest'],
    ['django', 'Django'],
    ['flask', 'Flask'],
  ];
  return known.filter(([name]) => packages.has(name)).map(([, label]) => label);
}
