/**
 * Semantic retrieval service.
 *
 * This is the only place that combines the structural index with the optional
 * retrieval provider. It resolves the project through Project Brain, so the
 * workspace root comes from the stored project record and never from a model,
 * a query or a request body. A project owned by another user is refused before
 * any process or file is touched.
 *
 * Index creation is a user decision: `startIndex` requires an explicit
 * confirmation and records the choice. A search on a project without an
 * approved index returns structural evidence and says so; it never creates one.
 */

import fs from 'node:fs';
import path from 'node:path';
import { McpElicitationRequiredError } from '../../mcp/elicitation';
import { ProjectBrainError, type ProjectBrainService } from '../service';
import type { ProjectRecord } from '../types';
import type { RetrievalHit } from '../retrieval';
import { fuseEvidence, planQuery, type FusedEvidence } from './hybrid';
import { emptySemanticState, type SemanticIndexStore } from './store';
import {
  canTransitionSemanticIndexPhase,
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_MODEL_CHOICES,
  SEMANTIC_PINNED_VERSION,
  SEMANTIC_SUPPORTED_RANGE,
  type RetrievalMode,
  type SemanticEvidence,
  type SemanticEvidenceSource,
  type SemanticIndexState,
  type SemanticProvider,
  type SemanticRuntimeInfo,
  type SemanticStatusView,
} from './types';

export type ServiceResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface SemanticServiceOptions {
  brain: ProjectBrainService;
  provider: SemanticProvider;
  store: SemanticIndexStore;
  now?: () => number;
  maxHits?: number;
  verifyLimit?: number;
}

export interface StartIndexInput {
  model?: string;
  embeddingMode?: 'local' | 'remote';
  remoteConsent?: boolean;
  rebuild?: boolean;
  /** Must be true: creating an index is an explicit user action. */
  confirm: boolean;
}

export interface HybridSearchResult {
  projectId: string;
  mode: RetrievalMode;
  planReasons: string[];
  evidence: FusedEvidence[];
  freshness: { structural: 'fresh' | 'stale' | 'absent'; semantic: 'fresh' | 'possibly_stale' | 'unknown' };
  notes: string[];
  verification: { attempted: number; verified: number };
  runtime: SemanticRuntimeInfo;
  index: SemanticIndexState;
  durationMs: number;
}

interface WorkspaceResolution {
  supported: boolean;
  reason: string | null;
  root: string | null;
}

export class SemanticRetrievalService implements SemanticEvidenceSource {
  private readonly now: () => number;
  private readonly maxHits: number;
  private readonly verifyLimit: number;

  constructor(private readonly options: SemanticServiceOptions) {
    this.now = options.now ?? Date.now;
    this.maxHits = options.maxHits ?? 20;
    this.verifyLimit = options.verifyLimit ?? 3;
  }

  private get brain(): ProjectBrainService {
    return this.options.brain;
  }

  private get provider(): SemanticProvider {
    return this.options.provider;
  }

  private resolveWorkspace(project: ProjectRecord): Promise<WorkspaceResolution> {
    if (project.source.kind !== 'server') {
      return Promise.resolve({
        supported: false,
        reason: `${project.source.kind} workspaces keep structural retrieval only; semantic indexing needs a directory on this host`,
        root: null,
      });
    }
    let source;
    try {
      source = this.brain.sourceFor(project);
    } catch (error) {
      return Promise.resolve({ supported: false, reason: error instanceof Error ? error.message : String(error), root: null });
    }
    const root = source.localWorkspaceRoot?.() ?? null;
    if (!root) return Promise.resolve({ supported: false, reason: 'the workspace does not expose a local directory', root: null });
    return source.available().then((available) => {
      if (!available) return { supported: false, reason: 'the workspace directory is not available', root: null };
      let canonical: string;
      try {
        canonical = fs.realpathSync(path.resolve(root));
        if (!fs.statSync(canonical).isDirectory()) {
          return { supported: false, reason: 'the workspace root is not a directory', root: null };
        }
      } catch {
        return { supported: false, reason: 'the workspace root could not be resolved', root: null };
      }
      return { supported: true, reason: null, root: canonical };
    });
  }

  private structuralRevision(projectId: string, ownerId: string): { revision: string | null; stale: boolean; present: boolean } {
    try {
      const status = this.brain.status(projectId, ownerId);
      return { revision: status.index.sourceRevision, stale: status.index.stale, present: status.index.status !== 'empty' };
    } catch {
      return { revision: null, stale: true, present: false };
    }
  }

  private refreshJob(projectId: string, state: SemanticIndexState): SemanticIndexState {
    if (!state.jobId) return state;
    if (state.phase !== 'queued' && state.phase !== 'indexing') return state;
    const job = this.provider.indexJob(state.jobId);
    if (!job) return state;
    const at = this.now();
    const next: SemanticIndexState = { ...state, updatedAt: at };
    if (job.state === 'running' || job.state === 'queued') {
      if (canTransitionSemanticIndexPhase(next.phase, 'indexing')) next.phase = 'indexing';
      next.progress = { phase: 'embedding', processed: 0, total: 0 };
    } else if (job.state === 'succeeded') {
      if (canTransitionSemanticIndexPhase(next.phase, 'ready')) next.phase = 'ready';
      next.progress = { phase: 'complete', processed: 1, total: 1 };
      next.completedAt = at;
      next.error = null;
      next.verified = false;
    } else if (job.state === 'cancelled') {
      if (canTransitionSemanticIndexPhase(next.phase, 'cancelled')) next.phase = 'cancelled';
      next.error = 'the user cancelled indexing';
      next.completedAt = at;
    } else {
      if (canTransitionSemanticIndexPhase(next.phase, 'failed')) next.phase = 'failed';
      next.error = job.error ?? 'indexing failed';
      next.completedAt = at;
    }
    this.options.store.save(next);
    return next;
  }

  private async viewFor(project: ProjectRecord, ownerId: string): Promise<SemanticStatusView> {
    const runtime = await this.provider.runtime();
    const workspace = await this.resolveWorkspace(project);
    const base = this.options.store.load(project.id) ?? emptySemanticState(project.id, this.now());
    let index = this.refreshJob(project.id, base);
    const structural = this.structuralRevision(project.id, ownerId);
    if (index.phase === 'ready' && structural.revision !== null && index.sourceRevision !== null && index.sourceRevision !== structural.revision && canTransitionSemanticIndexPhase(index.phase, 'stale')) {
      index = { ...index, phase: 'stale', updatedAt: this.now() };
      this.options.store.save(index);
    }
    const aligned = Boolean(structural.revision && index.sourceRevision && structural.revision === index.sourceRevision);
    return {
      projectId: project.id,
      sourceKind: project.source.kind,
      supported: workspace.supported,
      unsupportedReason: workspace.reason,
      workspaceRoot: workspace.root,
      runtime,
      index,
      consistency: {
        structuralRevision: structural.revision,
        semanticRevision: index.sourceRevision,
        aligned,
        note: aligned
          ? null
          : structural.revision === null
            ? 'the structural index has no revision yet; build it first to compare freshness'
            : 'the semantic index describes a different workspace revision; rebuild it before trusting exact line ranges',
      },
      models: EMBEDDING_MODEL_CHOICES,
      defaults: { model: DEFAULT_EMBEDDING_MODEL, pinnedVersion: SEMANTIC_PINNED_VERSION, supportedRange: SEMANTIC_SUPPORTED_RANGE },
    };
  }

  public async status(projectId: string, ownerId: string): Promise<SemanticStatusView> {
    return this.viewFor(this.brain.getProject(projectId, ownerId), ownerId);
  }

  public async startIndex(projectId: string, ownerId: string, input: StartIndexInput): Promise<SemanticStatusView> {
    const project = this.brain.getProject(projectId, ownerId);
    if (!input.confirm) {
      throw new ProjectBrainError('an index is only created after an explicit confirmation', 'invalid_state');
    }
    const workspace = await this.resolveWorkspace(project);
    if (!workspace.supported || !workspace.root) {
      throw new ProjectBrainError(workspace.reason ?? 'semantic indexing is not supported for this project', 'unavailable');
    }
    const model = (input.model ?? DEFAULT_EMBEDDING_MODEL).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{2,120}$/.test(model)) {
      throw new ProjectBrainError('the embedding model name is not valid', 'invalid_state');
    }
    const embeddingMode = input.embeddingMode ?? (model.startsWith('local/') ? 'local' : 'remote');
    if (embeddingMode === 'remote' && input.remoteConsent !== true) {
      throw new ProjectBrainError(
        'a remote embedding model sends query text and workspace content off this host; it needs a separate approval',
        'forbidden',
      );
    }
    const current = this.options.store.load(project.id) ?? emptySemanticState(project.id, this.now());
    const refreshed = this.refreshJob(project.id, current);
    if (refreshed.jobId && (refreshed.phase === 'queued' || refreshed.phase === 'indexing')) {
      return this.viewFor(project, ownerId);
    }
    const modelChanged = refreshed.model !== null && refreshed.model !== model;
    if (refreshed.phase === 'ready' && !input.rebuild && !modelChanged) {
      return this.viewFor(project, ownerId);
    }
    const structural = this.structuralRevision(project.id, ownerId);
    const at = this.now();
    const state: SemanticIndexState = {
      ...refreshed,
      phase: 'queued',
      consent: 'granted',
      embeddingMode,
      model,
      sourceRevision: structural.revision,
      jobId: null,
      progress: null,
      startedAt: at,
      updatedAt: at,
      completedAt: null,
      error: null,
      verified: false,
      remoteConsent: embeddingMode === 'remote' ? 'granted' : refreshed.remoteConsent,
    };
    this.options.store.save(state);
    try {
      const job = this.provider.startIndex({
        root: workspace.root,
        model,
        embeddingMode,
        rebuild: Boolean(input.rebuild) || modelChanged,
        remoteEmbeddingConsent: input.remoteConsent === true,
      });
      this.options.store.save({ ...state, jobId: job.jobId, updatedAt: this.now() });
    } catch (error) {
      this.options.store.save({
        ...state,
        phase: 'failed',
        error: error instanceof Error ? error.message : String(error),
        completedAt: this.now(),
      });
      throw error;
    }
    return this.viewFor(project, ownerId);
  }

  public async cancel(projectId: string, ownerId: string): Promise<SemanticStatusView> {
    const project = this.brain.getProject(projectId, ownerId);
    const state = this.options.store.load(project.id) ?? emptySemanticState(project.id, this.now());
    if (!state.jobId || (state.phase !== 'queued' && state.phase !== 'indexing')) {
      throw new ProjectBrainError('there is no running index job to cancel', 'invalid_state');
    }
    if (!this.provider.cancelIndex(state.jobId)) {
      throw new ProjectBrainError('the index job had already finished', 'invalid_state');
    }
    this.options.store.save({ ...state, phase: 'cancelled', error: 'the user cancelled indexing', updatedAt: this.now(), completedAt: this.now() });
    return this.viewFor(project, ownerId);
  }

  public async remove(projectId: string, ownerId: string, input: { confirm: boolean }): Promise<SemanticStatusView> {
    const project = this.brain.getProject(projectId, ownerId);
    if (!input.confirm) throw new ProjectBrainError('removing a semantic index needs an explicit confirmation', 'invalid_state');
    const workspace = await this.resolveWorkspace(project);
    if (workspace.supported && workspace.root) {
      await this.provider.dropIndex(workspace.root);
    }
    this.options.store.remove(project.id);
    return this.viewFor(project, ownerId);
  }

  /**
   * Semantic evidence for a context package. Returns null when the request is
   * an exact lookup or when this project has no approved, usable index.
   */
  public async evidenceFor(input: {
    projectId: string;
    ownerId: string;
    query: string;
    limit: number;
    signal?: AbortSignal;
  }): Promise<{ mode: RetrievalMode; hits: SemanticEvidence[]; notes: string[] } | null> {
    const project = this.brain.getProject(input.projectId, input.ownerId);
    const plan = planQuery(input.query);
    if (plan.mode === 'exact') return null;
    const result = await this.search(project.id, input.ownerId, input.query, { limit: input.limit, signal: input.signal });
    if (result.evidence.length === 0) return null;
    const hits: SemanticEvidence[] = result.evidence
      .filter((entry) => entry.routes.includes('semantic'))
      .map((entry, index) => ({
        path: entry.path,
        startLine: entry.startLine ?? entry.line ?? 1,
        endLine: entry.endLine ?? entry.line ?? 1,
        matchedStartLine: entry.line,
        excerpt: entry.excerpt,
        score: entry.semanticScore,
        rank: index + 1,
        matchedBy: entry.matchedBy ?? 'index',
        symbol: entry.kind === 'entity' ? entry.name : null,
        freshness: entry.freshness,
        routes: [...entry.routes],
      }));
    return { mode: plan.mode, hits, notes: result.notes };
  }

  public async search(
    projectId: string,
    ownerId: string,
    query: string,
    options: { mode?: RetrievalMode; limit?: number; signal?: AbortSignal } = {},
  ): Promise<HybridSearchResult> {
    const project = this.brain.getProject(projectId, ownerId);
    const started = this.now();
    const plan = planQuery(query);
    const mode = options.mode ?? plan.mode;
    const limit = Math.max(1, Math.min(this.maxHits, options.limit ?? 12));
    const notes: string[] = [...plan.reasons];
    let structural: RetrievalHit[] = [];
    const structuralState = this.structuralRevision(project.id, ownerId);
    if (structuralState.present) {
      try {
        structural = this.brain.search(project.id, ownerId, query, 30);
      } catch (error) {
        notes.push(`structural retrieval failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      notes.push('the project has no structural index yet; only semantic evidence is available');
    }

    const state = this.refreshJob(project.id, this.options.store.load(project.id) ?? emptySemanticState(project.id, this.now()));
    const runtime = await this.provider.runtime();
    let semantic: SemanticEvidence[] = [];
    let semanticFreshness: 'fresh' | 'possibly_stale' | 'unknown' = 'unknown';
    if (mode === 'exact') {
      notes.push('exact lookup: semantic retrieval was skipped');
    } else if (!state.verified && state.phase !== 'ready' && state.phase !== 'indexing') {
      notes.push('no approved semantic index exists for this project; structural results are shown without it');
    } else if (runtime.availability !== 'available') {
      notes.push(runtime.reason ?? 'semantic retrieval is unavailable on this host');
    } else {
      const workspace = await this.resolveWorkspace(project);
      if (!workspace.supported || !workspace.root) {
        notes.push(workspace.reason ?? 'this workspace has no local directory');
      } else {
        try {
          const result = await this.provider.search({
            root: workspace.root,
            query: plan.semanticQuery,
            limit,
            anchors: plan.anchors,
            remoteEmbeddingAuthorized: state.remoteConsent === 'granted' && state.embeddingMode === 'remote',
            signal: options.signal,
          });
          semantic = result.hits;
          semanticFreshness = result.freshness;
          notes.push(...result.notes);
          if (result.truncated) notes.push('the semantic result was bounded to the requested limit');
          if (result.freshness === 'possibly_stale') notes.push('the semantic index may be behind the workspace; re-read any cited range');
          if (semantic.length > 0) {
            this.options.store.save({ ...state, verified: true, lastSearchAt: this.now(), updatedAt: this.now() });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof McpElicitationRequiredError) {
            notes.push(`the retrieval service needs a decision before it can answer: ${error.requests[0]?.message ?? message}`);
          } else if (/declin/i.test(message)) {
            notes.push('the retrieval service needed a remote-embedding decision; approve remote embedding for this project to allow it');
          }
          notes.push(`semantic retrieval did not answer: ${message}`);
          this.options.store.save({ ...state, error: message.slice(0, 400), updatedAt: this.now() });
        }
      }
    }

    const evidence = fuseEvidence({ structural, semantic, limit: limit * 2 }).slice(0, limit);
    const verification = await this.verifyEvidence(project.id, ownerId, evidence, notes);

    return {
      projectId: project.id,
      mode,
      planReasons: plan.reasons,
      evidence,
      freshness: {
        structural: structuralState.present ? (structuralState.stale ? 'stale' : 'fresh') : 'absent',
        semantic: semanticFreshness,
      },
      notes: [...new Set(notes)],
      verification,
      runtime,
      index: this.refreshJob(project.id, this.options.store.load(project.id) ?? state),
      durationMs: Math.max(0, this.now() - started),
    };
  }

  /**
   * Read the cited range through Project Brain before the evidence reaches a
   * model. A semantic rank is discovery, not proof; an unreadable range is
   * reported as unverified rather than dropped silently.
   */
  private async verifyEvidence(
    projectId: string,
    ownerId: string,
    evidence: FusedEvidence[],
    notes: string[],
  ): Promise<{ attempted: number; verified: number }> {
    const candidates = evidence.filter((entry) => entry.routes.includes('semantic')).slice(0, this.verifyLimit);
    let attempted = 0;
    let verified = 0;
    for (const entry of candidates) {
      attempted += 1;
      const start = entry.startLine ?? entry.line ?? 1;
      try {
        const file = await this.brain.readFile(projectId, ownerId, entry.path, { start, end: Math.max(start, entry.endLine ?? start) });
        if (start > file.totalLines) {
          entry.reason = `${entry.reason}; unverified: the cited line is past the end of the file at revision ${file.revision ?? 'unknown'}`;
          continue;
        }
        entry.excerpt = file.text;
        entry.endLine = file.endLine;
        entry.freshness = file.stale ? 'possibly_stale' : 'fresh';
        entry.reason = `${entry.reason}; range verified at revision ${file.revision ?? 'unknown'}`;
        verified += 1;
      } catch (error) {
        entry.reason = `${entry.reason}; unverified: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (attempted > 0 && verified < attempted) {
      notes.push(`${attempted - verified} semantic result(s) could not be verified against the workspace reader`);
    }
    return { attempted, verified };
  }

  public async close(): Promise<void> {
    await this.provider.close();
  }

  /** Drop the workspace index and the lifecycle record for a deleted project. */
  public async forgetProject(projectId: string, ownerId: string): Promise<void> {
    const project = this.brain.getProject(projectId, ownerId);
    const workspace = await this.resolveWorkspace(project).catch(() => null);
    if (workspace?.supported && workspace.root) {
      await this.provider.dropIndex(workspace.root).catch(() => undefined);
    }
    this.options.store.remove(projectId);
  }
}
