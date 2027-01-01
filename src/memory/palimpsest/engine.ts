/**
 * Palimpsest facade.
 *
 * One object wires the write path (observe + extract), the read path (recall),
 * the capability gate, user sovereignty operations and audits onto a
 * repository. Every method is a single repository transaction, so a caller
 * never observes a half-written build.
 *
 * A knowledge failure must not take chat down: callers should treat recall as
 * fail-open (proceed without memory) and observe as queued. The engine throws
 * on programmer errors (unknown ids, invalid input) rather than swallowing
 * them.
 */

import { uuidv7 } from '../../lib/uuid';
import { auditState, type AuditReport } from './audit';
import { curateMemories, type CurationReport } from './curate';
import {
  activePatterns,
  cancelDreamJob,
  claimDueDreamJob,
  DEFAULT_DREAM_CONFIG,
  dreamConfigVersion,
  latestDreamJob,
  nextDreamRunAt,
  reconcileAfterCommit,
  rollbackPatterns,
  runDreamCycle,
  scheduleDreamJob,
  type DreamConfig,
  type DreamDeps,
  type DreamProposal,
  type DreamRunReport,
  type DreamSynthesizer,
} from './dream';
import { DREAM_POLICY, synthesizeCandidates } from './dream-ops';
import { assertVectors, EmbeddingCache, type Embedder } from './embed';
import {
  claimHistory,
  inspectMemoryDoctor,
  inspectMemoryHealth,
  listClaimViews,
  memoryOverview,
  type ClaimFilter,
  type ClaimView,
  type MemoryOverview,
} from './inspect';
import { CLAIMS_COMPILER_VERSION, runExtraction, type ClaimProposal, type ExtractInput, type ExtractionResult, type VerifierVerdict } from './extract';
import { backfillApplicability, rememberConversationProject } from './activation';
import { buildUserProfile, type UserProfile } from './profile';
import { forgetSelector, type ForgetResult } from './forget';
import { authorizeAction as decideAction } from './gate';
import { sha256Hex, stableStringify } from './hash';
import { appendJournal, type JournalEntry } from './journal';
import { applyCorrection, rebuildClaims, type RebuildResult } from './rebuild';
import { rollbackBuild, sleepCycle, type SleepReport } from './sleep';
import { appendEvents, type ObserveResult } from './observe';
import { DEFAULT_POLICY, validatePolicy, type PolicyConfig } from './policy';
import { recallMemory } from './recall';
import { createInMemoryRepository, type MemoryRepository, type PalimpsestState } from './store';
import { estimateTokens, redactSensitive, tokenize } from './text';
import type {
  ActionDecision,
  Belief,
  BuildIdentity,
  Claim,
  ContextPack,
  CorrectOp,
  ForgetSelector,
  InspectQuery,
  LedgerEvent,
  MemoryTier,
  ObserveEvent,
  OutcomeSignal,
  RecallRequest,
  RecallTrace,
  View,
} from './types';
import { applyOutcome } from './utility';

const MAX_TRACES_PER_USER = 500;

export interface PendingWindow {
  userId: string;
  scopeId: string;
  sessionId: string;
  /** All evidence in the window, in ledger order. */
  events: LedgerEvent[];
  /** Only user-authored events, which is where facts come from. */
  userEvents: LedgerEvent[];
  fromSeq: number;
  toSeq: number;
}

export interface MaintainReport {
  curation: CurationReport;
  consolidation: { ran: boolean; status?: string; beliefs?: number };
}

export interface LearnWindow extends PendingWindow {
  proposals: ClaimProposal[];
  /** Index-aligned with proposals; `undefined` means deterministic/unverified. */
  verdicts?: (VerifierVerdict | undefined)[];
  promptIds?: Record<string, string>;
  modelIds?: Record<string, string>;
}

export interface PalimpsestOptions {
  repository?: MemoryRepository;
  policy?: PolicyConfig;
  /** Injectable for deterministic tests. */
  clock?: () => number;
  idFactory?: () => string;
  /** Optional dense index. Absent or failing means lexical/axis retrieval only. */
  embedder?: Embedder;
  /** Default Dream configuration; the service forwards the user's settings. */
  dreamConfig?: DreamConfig;
  /** Optional model path for pattern wording. Deterministic checks still decide. */
  synthesizer?: DreamSynthesizer;
  /** Identity this engine uses when leasing a Dream job. */
  owner?: string;
}

export interface DreamStatus {
  enabled: boolean;
  synthesis: boolean;
  nextRunAt: string | null;
  lastRun: {
    id: string;
    status: string;
    createdAt: string;
    completedAt?: string;
    summary?: import('./types').DreamSummary;
    error?: string;
  } | null;
  activeJob: import('./types').DreamJob | null;
  recentJobs: import('./types').DreamJob[];
  changes: import('./types').DreamChange[];
  patterns: import('./types').Pattern[];
  configVersion: string;
}

export class Palimpsest {
  private readonly repository: MemoryRepository;
  private readonly policy: PolicyConfig;
  private readonly clock: () => number;
  private readonly newId: () => string;
  private readonly embedder?: Embedder;
  private readonly embeddingCache = new EmbeddingCache();
  /** Tenants with a usable dense index; avoids a snapshot read per recall. */
  private readonly denseTenants = new Set<string>();
  private readonly dreamConfig: DreamConfig;
  private readonly synthesizer?: DreamSynthesizer;
  private readonly ownerId: string;

  constructor(options: PalimpsestOptions = {}) {
    this.repository = options.repository ?? createInMemoryRepository();
    this.policy = options.policy ?? DEFAULT_POLICY;
    validatePolicy(this.policy);
    this.clock = options.clock ?? Date.now;
    this.newId = options.idFactory ?? (() => uuidv7());
    this.embedder = options.embedder;
    this.dreamConfig = options.dreamConfig ?? DEFAULT_DREAM_CONFIG;
    this.synthesizer = options.synthesizer;
    this.ownerId = options.owner ?? `engine_${this.newId()}`;
  }

  get policyConfig(): PolicyConfig {
    return this.policy;
  }

  /** Append evidence. The only synchronous write, and the only source of truth. */
  observe(input: ObserveEvent | ObserveEvent[]): Promise<ObserveResult> {
    return this.repository.write((state) => appendEvents(state, input, this.deps()));
  }

  /** Commit LLM proposals for one window after deterministic validation. */
  extract(input: ExtractInput): Promise<ExtractionResult> {
    return this.repository.write((state) =>
      runExtraction(state, input, { ...this.deps(), compilerVersion: CLAIMS_COMPILER_VERSION }),
    );
  }

  async recall(request: RecallRequest): Promise<ContextPack> {
    const startedAt = this.clock();
    // The query vector is computed outside the transaction so a provider-backed
    // embedder can never hold the store lock; a failure just disables one channel.
    const queryVector = await this.queryVectorFor(request);
    return this.repository.write((state) => {
      const outcome = recallMemory(state, request, {
        ...this.deps(),
        ...(queryVector ? { queryVector } : {}),
      });
      outcome.trace.latencyMs = Math.max(0, this.clock() - startedAt);
      state.traces.push(outcome.trace);
      trimTraces(state.traces, request.userId);
      // Exposure is tracked separately from usefulness. Injection alone never
      // raises utility, confidence or importance (no self-reinforcing loop).
      for (const item of outcome.pack.items) {
        if (item.kind !== 'claim') continue;
        const claim = state.claims.find((candidate) => candidate.id === item.id);
        if (!claim) continue;
        claim.recallCount = (claim.recallCount ?? 0) + 1;
        claim.exposureCount = (claim.exposureCount ?? 0) + 1;
      }
      rememberConversationProject(state, outcome.activation.conversationId ?? request.sessionId, outcome.activation, this.now());
      return outcome.pack;
    });
  }

  /** Stored trace for explainability and health metrics. */
  recallTrace(traceId: string): Promise<RecallTrace | null> {
    return this.repository.read((state) => state.traces.find((trace) => trace.id === traceId) ?? null);
  }

  /** Explain why a memory was injected or rejected in one recall. */
  explainRecall(traceId: string): Promise<{
    trace: RecallTrace | null;
    injected: { id: string; kind: string; section: string; activatedBy?: string; applicability?: string }[];
    rejected: import('./types').RecallRejection[];
  }> {
    return this.repository.read((state) => {
      const trace = state.traces.find((candidate) => candidate.id === traceId) ?? null;
      return {
        trace,
        injected: trace?.served.map((item) => ({ ...item })) ?? [],
        rejected: trace?.rejections ?? [],
      };
    });
  }

  /**
   * Evidence that has not been extracted yet for a session. The caller runs the
   * deterministic detector and (optionally) a model over exactly this window,
   * then commits it with `extract`. This keeps model calls off the store's lock
   * and makes the window explicit and testable.
   */
  pendingWindow(userId: string, sessionId: string): Promise<PendingWindow | null> {
    return this.repository.read((state) => {
      const episode = state.episodes.find(
        (candidate) => candidate.userId === userId && candidate.sessionId === sessionId,
      );
      if (!episode) return null;
      const events = state.events
        .filter(
          (event) =>
            event.userId === userId &&
            event.sessionId === sessionId &&
            event.seq > episode.extractedThroughSeq,
        )
        .sort((left, right) => left.seq - right.seq);
      // Imported legacy memories are user-authored evidence too: without this,
      // they are observed but never extracted, so migration silently loses them.
      const userEvents = events.filter(
        (event) =>
          event.contentText &&
          (event.principal.kind === 'user' ||
            (event.principal.kind === 'import' && event.principal.source === 'legacy-memory')),
      );
      if (userEvents.length === 0) return null;
      return {
        userId,
        scopeId: episode.scopeId,
        sessionId,
        events,
        userEvents,
        fromSeq: episode.extractedThroughSeq + 1,
        toSeq: events[events.length - 1]?.seq ?? episode.extractedThroughSeq,
      };
    });
  }

  /** Commit one learned window, then maintain only what it touched. */
  async learn(window: LearnWindow): Promise<ExtractionResult> {
    return this.repository.write((state) => {
      const result = runExtraction(
        state,
        {
          userId: window.userId,
          scopeId: window.scopeId,
          sessionId: window.sessionId,
          fromSeq: window.fromSeq,
          toSeq: window.toSeq,
          proposals: window.proposals,
          ...(window.verdicts ? { verdicts: window.verdicts } : {}),
          ...(window.promptIds ? { promptIds: window.promptIds } : {}),
          ...(window.modelIds ? { modelIds: window.modelIds } : {}),
        },
        { ...this.deps(), compilerVersion: CLAIMS_COMPILER_VERSION },
      );
      // Immediate reconciliation in the same transaction: a restatement folds
      // and an obviously replaced value closes now, not at the next Dream run,
      // so the very next turn cannot be served two versions of one fact.
      if (result.status === 'committed') {
        reconcileAfterCommit(state, window.userId, this.dreamDeps());
      }
      return result;
    });
  }

  /**
   * Advance the extraction cursor without writing claims. Used when a window
   * contains nothing worth remembering, so the same text is not re-read each
   * turn.
   */
  advanceCursor(userId: string, sessionId: string, toSeq: number): Promise<void> {
    return this.repository.write((state) => {
      const episode = state.episodes.find(
        (candidate) => candidate.userId === userId && candidate.sessionId === sessionId,
      );
      if (!episode) return;
      episode.extractedThroughSeq = Math.max(episode.extractedThroughSeq, toSeq);
    });
  }

  /**
   * Incremental maintenance: retention, reinforcement, decay, dedupe and, when
   * worthwhile, a consolidation build. Cheap enough to run every turn because
   * it touches only this user's claims and skips a fresh beliefs build for six
   * hours unless something changed.
   */
  maintain(
    userId: string,
    options: { activeSessionId?: string; forceConsolidate?: boolean } = {},
  ): Promise<MaintainReport> {
    return this.repository.write((state) => {
      backfillApplicability(state, userId);
      const curation = curateMemories(state, userId, {
        now: this.now(),
        ...(options.activeSessionId ? { activeSessionId: options.activeSessionId } : {}),
        policy: this.policy,
      });
      if (!curation.dueForConsolidation && !options.forceConsolidate) {
        return { curation, consolidation: { ran: false } };
      }
      const report = sleepCycle(state, userId, this.deps());
      return {
        curation,
        consolidation: {
          ran: true,
          status: report.status,
          beliefs: report.beliefs,
        },
      };
    });
  }

  /** The user profile, derived from live claims. No model call. */
  profile(
    userId: string,
    options: {
      asOf?: string;
      scopeIds?: string[];
      activation?: { query: string; mode: import('./types').MemoryMode; partial?: Partial<import('./activation').MemoryActivationContext> };
    } = {},
  ): Promise<UserProfile> {
    return this.repository.read((state) => buildUserProfile(state, userId, options));
  }

  /** Episodes (sessions) for the memory browser, newest first. */
  listEpisodes(userId: string): Promise<import('./types').Episode[]> {
    return this.repository.read((state) =>
      state.episodes
        .filter((episode) => episode.userId === userId)
        .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)),
    );
  }

  /**
   * Delete every learned memory in one retention layer. Evidence (the chat
   * itself) is untouched; the decision is journaled so a rebuild cannot bring
   * the memories back.
   */
  clearTier(userId: string, tier: MemoryTier): Promise<number> {
    return this.repository.write((state) => {
      const targets = state.claims.filter(
        (claim) =>
          claim.userId === userId &&
          (claim.tier ?? 'short_term') === tier &&
          claim.status !== 'invalidated' &&
          claim.status !== 'retracted',
      );
      return this.invalidateClaims(
        state,
        userId,
        targets,
        `Clear ${tier.replace('_', '-')} memory (${targets.length} items)`,
      );
    });
  }

  /** Time-travel convenience: recall as of an event time. */
  async asOf(userId: string, at: string, query: string): Promise<ContextPack> {
    const scopeIds = await this.repository.read((state) => scopesFor(state, userId));
    return this.recall({ userId, scopeIds, query: { text: query }, asOf: at, latency: 'standard' });
  }

  async authorizeAction(input: {
    userId: string;
    tool: string;
    sensitivity: 'low' | 'high';
    params?: unknown;
  }): Promise<ActionDecision> {
    const asOf = this.now();
    return this.repository.read((state) => decideAction({ ...input, state, asOf }));
  }

  /**
   * User sovereignty. Edits become user-trust ledger evidence first, then the
   * affected artifact changes; memory is never edited without provenance.
   */
  async correct(userId: string, op: CorrectOp): Promise<void> {
    await this.repository.write((state) => {
      if (op.op === 'edit_view') {
        const existing = state.views.find((view) => view.userId === userId && view.path === op.path);
        const scopeId = existing?.scopeId ?? this.scopeForUser(state, userId);
        const event = this.recordUserEdit(state, userId, scopeId, `Memory view ${op.path} edited by user`);
        const build = this.ensureViewsBuild(state, userId, op.path, op.newBody);

        if (existing) {
          existing.bodyMarkdown = op.newBody;
          existing.userEdited = true;
          existing.trust = 3;
          existing.buildId = build.id;
          existing.updatedAt = event.occurredAt;
          existing.tokenCount = estimateTokens(op.newBody);
        } else {
          state.views.push({
            id: this.newId(),
            userId,
            scopeId,
            path: op.path,
            bodyMarkdown: op.newBody,
            citations: [],
            tokenCount: estimateTokens(op.newBody),
            trust: 3,
            buildId: build.id,
            userEdited: true,
            updatedAt: event.occurredAt,
          });
        }
        return;
      }

      const claim = state.claims.find((candidate) => candidate.id === op.id && candidate.userId === userId);
      if (!claim) throw new Error(`Unknown memory id ${op.id} for this user`);

      const text =
        op.op === 'pin'
          ? `Pin this memory: ${claim.objectText}`
          : op.op === 'wrong'
            ? `That memory is wrong: ${claim.objectText}${op.note ? ` (${op.note})` : ''}`
            : op.op === 'edit'
              ? `Correct this memory to: ${op.value}`
              : op.op === 'suppress'
                ? `Do not use this memory in this context: ${claim.objectText}${op.note ? ` (${op.note})` : ''}`
                : op.op === 'delete'
                  ? `Delete this memory: ${claim.objectText}`
                  : `I confirm: ${claim.objectText}`;
      const event = this.recordUserEdit(state, userId, claim.scopeId, text);

      // The edit event is provenance; the journal entry is the decision. Replay
      // uses the entry, so a correction survives a rebuild without duplicating
      // the user's message.
      const entry = appendJournal(
        state,
        {
          kind: 'correction',
          id: this.newId(),
          userId,
          createdAt: event.occurredAt,
          scopeId: claim.scopeId,
          claimId: claim.id,
          op: op.op,
          ...(op.op === 'wrong' && op.note ? { note: op.note } : {}),
          ...(op.op === 'edit' ? { newObject: op.value } : {}),
          ...(op.op === 'suppress'
            ? {
                suppressScope: op.scope,
                ...(op.project ? { suppressProject: op.project } : {}),
                ...(op.context ? { suppressContext: op.context } : {}),
                ...(op.domain ? { suppressDomain: op.domain } : {}),
                ...(op.note ? { note: op.note } : {}),
              }
            : {}),
          evidenceEventId: event.id,
        },
        event.occurredAt,
      );
      if (entry.kind !== 'correction') throw new Error('Expected a correction journal entry');
      applyCorrection(state, userId, entry);

      // A deleted memory must stop influencing derived context immediately,
      // even before the next consolidation build rebuilds beliefs.
      if (op.op === 'delete') {
        for (const belief of state.beliefs) {
          if (belief.userId !== userId || belief.invalidated) continue;
          if (!belief.supportClaimIds.includes(claim.id) && !belief.counterClaimIds.includes(claim.id)) continue;
          belief.invalidated = true;
          belief.stage = 'retired';
        }
      }
    });
  }

  /** Evidence for one extraction window, in ledger order. */
  readWindow(userId: string, sessionId: string, fromSeq: number, toSeq: number): Promise<LedgerEvent[]> {
    return this.repository.read((state) =>
      state.events
        .filter(
          (event) =>
            event.userId === userId &&
            event.sessionId === sessionId &&
            event.seq >= fromSeq &&
            event.seq <= toSeq,
        )
        .sort((left, right) => left.seq - right.seq),
    );
  }

  forget(userId: string, selector: ForgetSelector): Promise<ForgetResult> {
    return this.repository.write((state) =>
      forgetSelector(state, userId, selector, { now: this.now() }),
    );
  }

  /** "Why do you think X?" — artifacts plus their provenance chain. */
  inspect(query: InspectQuery): Promise<unknown> {
    return this.repository.read((state) => inspectMemory(state, query));
  }

  recordOutcome(traceId: string, signal: OutcomeSignal): Promise<number> {
    return this.repository.write((state) => {
      const now = this.now();
      const trace = state.traces.find((candidate) => candidate.id === traceId);
      if (!trace) throw new Error(`Unknown recall trace ${traceId}`);
      appendJournal(
        state,
        { kind: 'outcome', id: this.newId(), userId: trace.userId, createdAt: now, traceId, signal },
        now,
      );
      return applyOutcome(state, traceId, signal, now, this.policy);
    });
  }

  /**
   * Rebuild the claim graph by replaying the decision journal. This is the
   * operational proof that derived memory is a projection, not a second truth.
   */
  rebuild(userId: string): Promise<RebuildResult> {
    return this.repository.write((state) =>
      rebuildClaims(state, userId, { ...this.deps(), compilerVersion: CLAIMS_COMPILER_VERSION }),
    );
  }

  /** Consolidate claims into a new audited beliefs/views build (blue-green). */
  sleep(userId: string): Promise<SleepReport> {
    return this.repository.write((state) => sleepCycle(state, userId, this.deps()));
  }

  /** Flip back to the previous beliefs or views build without touching claims. */
  rollback(
    userId: string,
    layer: 'beliefs' | 'views',
  ): Promise<{ ok: boolean; activeBuildId?: string; reason?: string }> {
    return this.repository.write((state) => rollbackBuild(state, userId, layer));
  }

  audit(userId: string): Promise<AuditReport> {
    return this.repository.read((state) => auditState(state, userId));
  }

  /** Memory health diagnostics derived from existing state (no new store). */
  memoryHealth(userId: string): Promise<import('./inspect').MemoryHealthReport> {
    return this.repository.read((state) =>
      inspectMemoryHealth(state, userId, this.now(), { policyVersion: this.policy.version }),
    );
  }

  /** Non-destructive maintenance audit with proposals. */
  doctor(userId: string, options: { apply?: boolean } = {}): Promise<import('./inspect').MemoryDoctorReport> {
    if (options.apply) {
      return this.repository.write((state) => {
        const repairedApplicability = backfillApplicability(state, userId);
        const report = inspectMemoryDoctor(state, userId, this.now());
        return { ...report, applied: { repairedApplicability } };
      });
    }
    return this.repository.read((state) => inspectMemoryDoctor(state, userId, this.now()));
  }

  /** Set the deterministic one-line gist for a session, used by compaction. */
  setEpisodeGist(userId: string, sessionId: string, gist: string): Promise<void> {
    return this.repository.write((state) => {
      const episode = state.episodes.find(
        (candidate) => candidate.userId === userId && candidate.sessionId === sessionId,
      );
      if (episode) episode.gist = redactSensitive(gist.replace(/\s+/g, ' ').trim()).slice(0, 240);
    });
  }

  /** JSONL-ready export: ledger plus derived artifacts and their provenance. */
  export(userId: string): Promise<{
    events: LedgerEvent[];
    journal: JournalEntry[];
    claims: Claim[];
    beliefs: Belief[];
    views: View[];
    patterns: import('./types').Pattern[];
    procedures: import('./types').Procedure[];
    dreamAudits: import('./types').DreamAuditRecord[];
    builds: BuildIdentity[];
  }> {
    return this.repository.read((state) => ({
      events: state.events.filter((event) => event.userId === userId),
      journal: state.journal.filter((entry) => entry.userId === userId),
      claims: state.claims.filter((claim) => claim.userId === userId),
      beliefs: state.beliefs.filter((belief) => belief.userId === userId),
      views: state.views.filter((view) => view.userId === userId),
      patterns: (state.patterns ?? []).filter((pattern) => pattern.userId === userId),
      procedures: (state.procedures ?? []).filter((procedure) => procedure.userId === userId),
      dreamAudits: (state.dreamAudits ?? []).filter((audit) => audit.userId === userId),
      builds: state.builds.filter((build) => build.userId === userId),
    }));
  }

  // ─── Dream ─────────────────────────────────────────────────────

  /**
   * Run one consolidation cycle now.
   *
   * A model-synthesis proposal is produced outside the transaction and only ever
   * supplies wording: the candidate still has to cite real support and pass the
   * same audit as a deterministic pattern.
   */
  async dream(
    userId: string,
    config: DreamConfig = this.dreamConfig,
    synthesizer: DreamSynthesizer | undefined = this.synthesizer,
  ): Promise<DreamRunReport> {
    let proposalsByAxis: Map<string, DreamProposal[]> | undefined;
    if (synthesizer && config.modelSynthesis) {
      try {
        const candidates = await this.repository.read((state) =>
          synthesizeCandidates(state, {
            userId,
            now: this.now(),
            newId: this.newId,
            policy: DREAM_POLICY,
            memoryPolicy: this.policy,
          }).candidates.map((candidate) => ({
            axis: candidate.axis,
            claims: candidate.claims.map((claim) => ({ id: claim.id, text: claim.objectText })),
          })),
        );
        proposalsByAxis = new Map();
        for (const candidate of candidates) {
          proposalsByAxis.set(
            candidate.axis,
            await synthesizer({ axis: candidate.axis, claims: candidate.claims }),
          );
        }
      } catch {
        // A provider failure falls back to deterministic wording; the run still
        // happens, it just does not get richer prose.
        proposalsByAxis = undefined;
      }
    }

    return this.repository.write((state) => runDreamCycle(state, userId, this.dreamDeps(config), proposalsByAxis));
  }

  dreamStatus(userId: string, config: DreamConfig = this.dreamConfig): Promise<DreamStatus> {
    return this.repository.read((state) => {
      const latest = latestDreamJob(state, userId);
      const open = state.dreamJobs.find(
        (job) =>
          job.userId === userId &&
          (job.status === 'pending' || job.status === 'scheduled' || job.status === 'running'),
      );
      return {
        enabled: config.enabled,
        synthesis: config.synthesis,
        nextRunAt: nextDreamRunAt(state, userId, config),
        lastRun: latest
          ? {
              id: latest.id,
              status: latest.status,
              createdAt: latest.createdAt,
              ...(latest.completedAt ? { completedAt: latest.completedAt } : {}),
              ...(latest.summary ? { summary: latest.summary } : {}),
              ...(latest.error ? { error: latest.error } : {}),
            }
          : null,
        activeJob: open ?? null,
        recentJobs: state.dreamJobs
          .filter((job) => job.userId === userId)
          .slice(-10)
          .reverse(),
        changes: latest?.summary?.changes ?? [],
        patterns: activePatterns(state, userId),
        configVersion: dreamConfigVersion(config),
      };
    });
  }

  scheduleDream(
    userId: string,
    trigger: 'schedule' | 'manual' | 'reconcile' = 'schedule',
    config: DreamConfig = this.dreamConfig,
  ): Promise<import('./types').DreamJob | null> {
    return this.repository.write((state) => scheduleDreamJob(state, userId, this.dreamDeps(config), trigger));
  }

  /** Deferred execution: claim the oldest due job and run it. */
  processDueDream(userId: string, config: DreamConfig = this.dreamConfig): Promise<DreamRunReport> {
    return this.repository.write((state) => {
      const job = claimDueDreamJob(state, userId, this.ownerId, this.now());
      if (!job) {
        return {
          status: 'skipped' as const,
          summary: {
            merged: 0,
            superseded: 0,
            synthesized: 0,
            refined: 0,
            contradictions: 0,
            rejected: 0,
            examined: 0,
            changes: [],
            rejectedReasons: [],
          },
          checks: [],
          reason: 'No dream job is due',
        };
      }
      return runDreamCycle(state, userId, this.dreamDeps(config), undefined, job.id);
    });
  }

  cancelDream(jobId: string): Promise<boolean> {
    return this.repository.write((state) => cancelDreamJob(state, jobId, this.now()));
  }

  dreamRollback(userId: string): Promise<{ ok: boolean; activeBuildId?: string; reason?: string }> {
    return this.repository.write((state) => rollbackPatterns(state, userId));
  }

  patterns(userId: string): Promise<import('./types').Pattern[]> {
    return this.repository.read((state) => activePatterns(state, userId));
  }

  // ─── Dense index ────────────────────────────────────────────────

  /**
   * Index a bounded batch of live claims for the dense channel.
   *
   * Called from the background path only: embedding generation must never sit on
   * a chat turn. Returns counts so a caller can report a skipped batch instead of
   * pretending the index is complete.
   */
  async embedClaims(
    userId: string,
    options: { limit?: number } = {},
  ): Promise<{ embedded: number; skipped: number; model?: string }> {
    const embedder = this.embedder;
    if (!embedder) return { embedded: 0, skipped: 0 };
    const limit = Math.max(1, Math.min(256, Math.trunc(options.limit ?? 48)));

    const targets = await this.repository.read((state) => {
      const have = new Set(
        state.embeddings
          .filter(
            (record) =>
              record.userId === userId &&
              record.model === embedder.model &&
              record.dimensions === embedder.dimensions,
          )
          .map((record) => record.claimId),
      );
      return state.claims
        .filter(
          (claim) =>
            claim.userId === userId &&
            !have.has(claim.id) &&
            !claim.flags.sensitive &&
            (claim.status === 'asserted' || claim.status === 'third_party_claim' || claim.status === 'disputed'),
        )
        .slice(0, limit)
        .map((claim) => ({ id: claim.id, text: `${claim.predicate} ${claim.slot ?? ''} ${claim.objectText}` }));
    });

    if (targets.length === 0) {
      if (await this.hasDenseIndex(userId)) this.denseTenants.add(userId);
      return { embedded: 0, skipped: 0, model: embedder.model };
    }

    let vectors: number[][];
    try {
      vectors = assertVectors(
        await embedder.embed(targets.map((target) => target.text)),
        targets.length,
        embedder.dimensions,
      );
    } catch {
      return { embedded: 0, skipped: targets.length, model: embedder.model };
    }

    const now = this.now();
    const result = await this.repository.write((state) => {
      const live = new Set(state.claims.filter((claim) => claim.userId === userId).map((claim) => claim.id));
      // Drop vectors for claims that no longer exist so the index cannot grow
      // unbounded or resurrect a forgotten fact.
      state.embeddings = state.embeddings.filter(
        (record) => record.userId !== userId || live.has(record.claimId),
      );
      const existing = new Set(
        state.embeddings.filter((record) => record.userId === userId).map((record) => record.claimId),
      );
      let embedded = 0;
      let skipped = 0;
      targets.forEach((target, index) => {
        const vector = vectors[index];
        if (!vector || existing.has(target.id) || !live.has(target.id)) {
          skipped += 1;
          return;
        }
        state.embeddings.push({
          claimId: target.id,
          userId,
          model: embedder.model,
          dimensions: embedder.dimensions,
          vector,
          createdAt: now,
        });
        embedded += 1;
      });
      return { embedded, skipped, model: embedder.model };
    });

    if (result.embedded > 0) this.denseTenants.add(userId);
    return result;
  }

  // ─── Inspection ────────────────────────────────────────────────

  listClaims(userId: string, filter: ClaimFilter = {}): Promise<ClaimView[]> {
    return this.repository.read((state) => listClaimViews(state, userId, filter));
  }

  claimHistory(claimId: string): Promise<import('./inspect').ClaimHistory> {
    return this.repository.read((state) => claimHistory(state, claimId));
  }

  overview(userId: string): Promise<MemoryOverview> {
    return this.repository.read((state) => memoryOverview(state, userId));
  }

  /** Forget by predicate (retention layer, axis, category) with a journaled decision. */
  forgetMatching(userId: string, match: (claim: import('./types').Claim) => boolean): Promise<number> {
    return this.repository.write((state) => {
      const targets = state.claims.filter(
        (claim) =>
          claim.userId === userId &&
          claim.status !== 'invalidated' &&
          claim.status !== 'retracted' &&
          match(claim),
      );
      return this.invalidateClaims(state, userId, targets, `Forget ${targets.length} matching memor${targets.length === 1 ? 'y' : 'ies'}`);
    });
  }

  private invalidateClaims(
    state: PalimpsestState,
    userId: string,
    targets: readonly Claim[],
    label: string,
  ): number {
    if (targets.length === 0) return 0;
    const event = this.recordUserEdit(state, userId, this.scopeForUser(state, userId), label);
    for (const claim of targets) {
      claim.status = 'invalidated';
      claim.expiredAt = this.now();
      appendJournal(
        state,
        {
          kind: 'correction',
          id: this.newId(),
          userId,
          createdAt: this.now(),
          scopeId: claim.scopeId,
          claimId: claim.id,
          op: 'delete',
          evidenceEventId: event.id,
        },
        this.now(),
      );
    }
    const invalidatedIds = new Set(targets.map((claim) => claim.id));
    for (const belief of state.beliefs) {
      if (belief.userId !== userId || belief.invalidated) continue;
      if (!belief.supportClaimIds.some((id) => invalidatedIds.has(id)) && !belief.counterClaimIds.some((id) => invalidatedIds.has(id))) {
        continue;
      }
      belief.invalidated = true;
      belief.stage = 'retired';
    }
    // Patterns cite claims, so a forgotten claim invalidates every pattern that
    // rests on it. Leaving them would let a deleted fact survive as an insight.
    for (const pattern of state.patterns) {
      if (pattern.userId !== userId || pattern.invalidated) continue;
      if (pattern.supportClaimIds.some((id) => invalidatedIds.has(id))) pattern.invalidated = true;
    }
    state.claims = state.claims.filter((claim) => !invalidatedIds.has(claim.id));
    return targets.length;
  }

  private async hasDenseIndex(userId: string): Promise<boolean> {
    if (this.denseTenants.has(userId)) return true;
    const present = await this.repository.read((state) =>
      state.embeddings.some((record) => record.userId === userId),
    );
    if (present) this.denseTenants.add(userId);
    return present;
  }

  /**
   * Query vector for the dense channel. A remote embedder is only consulted for
   * non-interactive latency classes, so a chat turn never waits on a network
   * embedding call.
   */
  private async queryVectorFor(
    request: RecallRequest,
  ): Promise<{ model: string; dimensions: number; vector: number[] } | undefined> {
    const embedder = this.embedder;
    if (!embedder) return undefined;
    if (!embedder.local && request.latency === 'interactive') return undefined;
    if (!(await this.hasDenseIndex(request.userId))) return undefined;

    const key = `${embedder.model}:${request.query.text}`;
    const cached = this.embeddingCache.get(key);
    if (cached) return { model: embedder.model, dimensions: embedder.dimensions, vector: cached };

    try {
      const [vector] = await embedder.embed([request.query.text]);
      if (!vector || vector.length !== embedder.dimensions) return undefined;
      this.embeddingCache.set(key, vector);
      return { model: embedder.model, dimensions: embedder.dimensions, vector };
    } catch {
      // A failed query embedding is a performance loss, not a recall failure.
      return undefined;
    }
  }

  private dreamDeps(config: DreamConfig = this.dreamConfig): DreamDeps {
    return {
      now: () => this.now(),
      newId: this.newId,
      policy: this.policy,
      config,
      dreamPolicy: DREAM_POLICY,
      owner: this.ownerId,
    };
  }

  private recordUserEdit(
    state: PalimpsestState,
    userId: string,
    scopeId: string,
    text: string,
  ): LedgerEvent {
    const result = appendEvents(
      state,
      {
        idempotencyKey: `user-edit:${this.newId()}`,
        userId,
        scopeId,
        kind: 'user_edit',
        principal: { kind: 'user' },
        occurredAt: this.now(),
        content: { text },
      },
      this.deps(),
    );
    const event = state.events.find((candidate) => candidate.id === result.eventIds[0]);
    if (!event) throw new Error('Failed to record user edit');
    return event;
  }

  private ensureViewsBuild(
    state: PalimpsestState,
    userId: string,
    path: string,
    body: string,
  ): BuildIdentity {
    const build: BuildIdentity = {
      id: this.newId(),
      userId,
      layer: 'views',
      compilerVersion: 'views-compiler-1',
      policyVersionId: this.policy.version,
      promptIds: { cartographer: 'cartographer.v1' },
      modelIds: {},
      inputDigest: sha256Hex(stableStringify({ path, body })),
      status: 'active',
      createdAt: this.now(),
      promotedAt: this.now(),
    };
    state.builds.push(build);
    state.activeBuilds.views = build.id;
    return build;
  }

  private scopeForUser(state: PalimpsestState, userId: string): string {
    return scopesFor(state, userId)[0] ?? 'personal';
  }

  private deps(): { now: () => string; newId: () => string; policy: PolicyConfig } {
    return { now: () => this.now(), newId: this.newId, policy: this.policy };
  }

  private now(): string {
    return new Date(this.clock()).toISOString();
  }
}

function trimTraces(traces: RecallTrace[], userId: string): void {
  const userTraceIndexes = traces
    .map((trace, index) => ({ trace, index }))
    .filter((entry) => entry.trace.userId === userId);
  const excess = userTraceIndexes.length - MAX_TRACES_PER_USER;
  if (excess <= 0) return;
  const remove = new Set(userTraceIndexes.slice(0, excess).map((entry) => entry.index));
  for (let index = traces.length - 1; index >= 0; index--) {
    if (remove.has(index)) traces.splice(index, 1);
  }
}

function scopesFor(state: PalimpsestState, userId: string): string[] {
  const scopes = new Set<string>();
  for (const event of state.events) if (event.userId === userId) scopes.add(event.scopeId);
  for (const claim of state.claims) if (claim.userId === userId) scopes.add(claim.scopeId);
  return [...scopes];
}

function inspectMemory(state: PalimpsestState, query: InspectQuery): unknown {
  if ('id' in query) {
    const claim = state.claims.find((candidate) => candidate.id === query.id);
    if (claim) {
      return {
        kind: 'claim',
        claim,
        evidence: claim.evidence
          .map((ref) => state.events.find((event) => event.id === ref.eventId))
          .filter((event): event is LedgerEvent => event !== undefined),
        supersedes: state.claims.filter((candidate) => candidate.supersededBy === claim.id).map((candidate) => candidate.id),
      };
    }

    const belief = state.beliefs.find((candidate) => candidate.id === query.id);
    if (belief) {
      const evidence = belief.supportClaimIds.flatMap((claimId) => {
        const support = state.claims.find((candidate) => candidate.id === claimId);
        if (!support) return [];
        return support.evidence.map((ref) => state.events.find((event) => event.id === ref.eventId));
      });
      return {
        kind: 'belief',
        belief,
        claims: belief.supportClaimIds
          .map((id) => state.claims.find((candidate) => candidate.id === id))
          .filter((claim): claim is Claim => claim !== undefined),
        evidence: evidence.filter((event): event is LedgerEvent => event !== undefined),
      };
    }

    const event = state.events.find((candidate) => candidate.id === query.id);
    if (event) return { kind: 'event', event };

    const episode = state.episodes.find((candidate) => candidate.id === query.id);
    if (episode) return { kind: 'episode', episode };

    return { kind: 'not_found', id: query.id };
  }

  const tokens = new Set(tokenize(query.why));
  const matches = state.claims
    .filter((claim) => {
      const haystack = `${claim.predicate} ${claim.objectText}`.toLowerCase();
      return [...tokens].some((token) => haystack.includes(token));
    })
    .slice(0, 10)
    .map((claim) => ({
      claim,
      evidence: claim.evidence
        .map((ref) => state.events.find((event) => event.id === ref.eventId))
        .filter((event): event is LedgerEvent => event !== undefined),
    }));

  return { kind: 'why', query: query.why, matches };
}
