/**
 * MemoryService — the application-facing memory API.
 *
 * One object owns the complete lifecycle so chat, agents, tools, research and
 * Settings cannot drift into separate memory behaviours:
 *
 *   turn -> observe evidence -> detect + (optional) model proposals
 *        -> validate/commit claims -> curate -> consolidate
 *   turn -> plan recall -> fuse candidates -> render one budgeted block
 *
 * Fail-open by construction: every model, storage or retrieval failure is
 * caught and reported, never thrown into a chat turn. Learning is off when the
 * user disables it, and nothing is written in that case.
 */

import type { MemoryRecord } from '../types/swarm/memory';
import {
  detectMemoriesForEvents,
  detectionEventFor,
  type DetectionEvent,
} from './palimpsest/detect';
import type { ClaimProposal, VerifierVerdict } from './palimpsest/extract';
import type { Palimpsest } from './palimpsest/engine';
import type { LlmClient } from './palimpsest/llm';
import { PROMPTS, proposeClaims, verifyProposals, type WindowEvent } from './palimpsest/llm';
import {
  renderClaimLine,
  renderMemoryBlock,
  selectRelevantProfileItems,
  type ProfileItem,
  type UserProfile,
} from './palimpsest/profile';
import { axesForClaim, axesForText } from './palimpsest/axes';
import type { DreamConfig, DreamRunReport } from './palimpsest/dream';
import type { DreamStatus } from './palimpsest/engine';
import type { ClaimFilter, ClaimView } from './palimpsest/inspect';
import type { Claim, ContextItem, LedgerEvent, MemoryMode, MemoryTier, OutcomeSignal } from './palimpsest/types';
import { overlapsTokens, tokenize } from './palimpsest/text';
import type { CurationReport } from './palimpsest/curate';
import type { MemoryActivationContext } from './palimpsest/activation';
import { parseJson } from './palimpsest/llm';
import type { MemoryRelevanceDecision, PragmaticUnderstanding } from '../interaction/types';
import { memorySettingsFromPolicy, type MemoryPolicy } from './policy';
import { isMemoryLearningEnabled } from './capability';

export interface MemorySettings {
  /** Master switch: when false there is no recall, no extraction and no writes. */
  enabled: boolean;
  /** Learn from conversation automatically. Turning it off keeps existing memory. */
  autoLearn: boolean;
  /** Let a model propose richer claims in addition to the deterministic detector. */
  deepLearning: boolean;
  /** Inject the user profile alongside task-relevant memory. */
  injectProfile: boolean;
  /** Run consolidation cycles (merge and supersede always; synthesis per below). */
  dreamEnabled: boolean;
  /** Let Dream write higher-order pattern memories. */
  dreamSynthesis: boolean;
  /** Optional: let the user's configured model propose pattern wording (validated). */
  dreamModelSynthesis: boolean;
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: true,
  autoLearn: true,
  deepLearning: false,
  injectProfile: true,
  dreamEnabled: true,
  dreamSynthesis: true,
  dreamModelSynthesis: false,
};

export interface DeepLlm {
  client: LlmClient;
  modelId: string;
}

export type DeepLlmProvider = () => Promise<DeepLlm | null>;

export interface MemoryServiceOptions {
  engine: Palimpsest;
  userId: string;
  /** Every scope this user's memory lives in. Defaults to `['personal']`. */
  scopeIds?: string[];
  /** Default scope for new evidence. */
  scopeId?: string;
  settings?: Partial<MemorySettings> | (() => MemorySettings);
  llm?: DeepLlmProvider;
  clock?: () => number;
  /** One-time migration/load, awaited before the first recall or learning turn. */
  prepare?: () => Promise<void>;
  onError?: (error: unknown, operation: string) => void;
  /**
   * Host scheduler for upkeep (Dream, background indexing). Absent means the
   * service never runs anything implicitly, which is what tests want; the
   * browser and server adapters supply an idle/microtask scheduler.
   */
  schedule?: (task: () => Promise<void>) => void;
  /** Minimum time between automatic Dream cycles. */
  dreamCadenceMs?: number;
}

export interface RecallInput {
  text: string;
  mode?: MemoryMode;
  sessionId?: string;
  budgetChars?: number;
  projectHints?: string[];
  /** Authoritative execution context (active project/workspace/repository, etc.). */
  activation?: Partial<MemoryActivationContext>;
  incognito?: boolean;
  /** Explicit abstention decision computed by Interaction Intelligence. */
  memoryRelevance?: MemoryRelevanceDecision;
  pragmatics?: PragmaticUnderstanding;
}

export interface RecallResult {
  block: string;
  tokens: number;
  mode: MemoryMode;
  traceId?: string;
  items: ProfileItem[];
  profile?: UserProfile;
  gaps: string[];
  /** Why an empty block was returned, for Settings diagnostics. */
  reason?: 'disabled' | 'incognito' | 'empty' | 'error' | 'abstained';
  /** Memory relevance decision applied for this recall. */
  relevance?: MemoryRelevanceDecision;
  /** Resolved activation summary for explainability. */
  activation?: { activeProject?: string | null; activeProjects: string[]; source: string };
  rejectedCount?: number;
}

export interface LearnTurnInput {
  sessionId: string;
  turnId: string;
  userText: string;
  assistantText?: string;
  occurredAt?: string;
  assistantOccurredAt?: string;
}

export interface ImportMemoryItem {
  readonly statement: string;
  readonly predicate: string;
  readonly temporal: 'current' | 'historical' | 'time_sensitive';
  readonly volatility: 'permanent' | 'durable' | 'slow' | 'transient';
  readonly confidence: number;
}

export interface ImportMemoriesInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceLabel: string;
  readonly items: readonly ImportMemoryItem[];
  readonly occurredAt?: string;
}

export type ImportMemoriesReport =
  | { readonly status: 'disabled' | 'empty'; readonly stored: 0; readonly rejected: 0 }
  | {
      readonly status: 'learned';
      readonly stored: number;
      readonly rejected: number;
      readonly detected: number;
      readonly sourceLabel: string;
    }
  | { readonly status: 'error'; readonly stored: 0; readonly rejected: 0; readonly error: string };

export type LearnReport =
  | { status: 'disabled' | 'empty'; detected: 0 }
  | {
      status: 'learned';
      detected: number;
      added: number;
      confirmed: number;
      superseded: number;
      disputed: number;
      deep: boolean;
      curation?: CurationReport;
      consolidation?: { ran: boolean; status?: string; beliefs?: number };
      deepError?: string;
    }
  | { status: 'error'; error: string; detected: 0 };

export interface EpisodeView {
  id: string;
  sessionId: string;
  title: string;
  gist?: string;
  startedAt: string;
  endedAt?: string;
  eventCount: number;
}

export interface MemoryView {
  profile: UserProfile;
  claims: ProfileItem[];
  episodes: EpisodeView[];
  patterns: MemoryPatternView[];
  stats: {
    total: number;
    longTerm: number;
    shortTerm: number;
    working: number;
    disputed: number;
    superseded: number;
    sessions: number;
    lastLearnedAt: string | null;
  };
}

export interface MemoryPatternView {
  id: string;
  axis: string;
  statement: string;
  confidence: number;
  supportCount: number;
  sessions: number;
  createdAt: string;
}

export interface MemorySearchHit {
  id: string;
  kind: string;
  section: string;
  text: string;
  score: number;
  axis: string[];
}

export interface MemorySearchResult {
  hits: MemorySearchHit[];
  block: string;
  tokens: number;
  gaps: string[];
  traceId?: string;
}

export interface UpkeepReport {
  dream: import('./palimpsest/dream').DreamRunReport | null;
  embeddings: { embedded: number; skipped: number } | null;
}

export interface MigrateReport {
  migrated: number;
  skipped: number;
  alreadyMigrated: boolean;
}

const LEGACY_SESSION = 'legacy-memory';
const MANUAL_SESSION = 'manual-memory';
/** Consolidation is a weekly habit unless the host asks for a different cadence. */
const DEFAULT_DREAM_CADENCE_MS = 7 * 86_400_000;

export class MemoryService {
  private readonly engine: Palimpsest;
  private readonly scopeIds: string[];
  private readonly scopeId: string;
  private readonly clock: () => number;
  /** Last user message per session, so a bare correction can inherit meaning. */
  private readonly lastUserText = new Map<string, string>();
  private settingsValue: MemorySettings;
  private readonly settingsSource?: () => MemorySettings;
  private preparePromise?: Promise<void>;

  constructor(private readonly options: MemoryServiceOptions) {
    this.engine = options.engine;
    this.scopeIds = options.scopeIds?.length ? [...options.scopeIds] : ['personal'];
    this.scopeId = options.scopeId ?? this.scopeIds[0] ?? 'personal';
    this.clock = options.clock ?? Date.now;
    this.settingsSource = typeof options.settings === 'function' ? options.settings : undefined;
    this.settingsValue = {
      ...DEFAULT_MEMORY_SETTINGS,
      ...(typeof options.settings === 'object' ? options.settings : {}),
    };
  }

  get userId(): string {
    return this.options.userId;
  }

  settings(): MemorySettings {
    const raw = this.settingsSource
      ? { ...DEFAULT_MEMORY_SETTINGS, ...this.settingsSource() }
      : { ...this.settingsValue };
    // The global capability is evaluated dynamically on every access, so a
    // toggle stops already-created services immediately. When off, every
    // dependent capability is closed regardless of stored preferences.
    const enabled = raw.enabled && isMemoryLearningEnabled(this.options.userId);
    return enabled
      ? raw
      : {
          ...raw,
          enabled: false,
          autoLearn: false,
          deepLearning: false,
          injectProfile: false,
          dreamEnabled: false,
          dreamSynthesis: false,
          dreamModelSynthesis: false,
        };
  }

  setSettings(patch: Partial<MemorySettings>): MemorySettings {
    this.settingsValue = { ...this.settings(), ...patch };
    return this.settings();
  }

  /**
   * Return an execution-scoped view with fixed settings.
   *
   * Each run binds its own validated memory-policy snapshot here, so concurrent
   * executions for the same user cannot change each other's preferences by
   * mutating the shared service instance.
   */
  withSettings(override: Partial<MemorySettings>): MemoryService {
    return new MemoryService({
      ...this.options,
      settings: { ...this.settings(), ...override },
    });
  }

  /**
   * Build the memory block for one turn. Retrieval is planned per mode, so a
   * coding turn is not handed the user's writing-style notes and vice versa.
   */
  async recall(input: RecallInput): Promise<RecallResult> {
    const mode = input.mode ?? inferMode(input.text);
    if (!this.settings().enabled) {
      return { block: '', tokens: 0, mode, items: [], gaps: [], reason: 'disabled' };
    }
    await this.ensurePrepared();
    if (input.incognito) {
      return { block: '', tokens: 0, mode, items: [], gaps: [], reason: 'incognito' };
    }
    if (!input.text.trim()) {
      return { block: '', tokens: 0, mode, items: [], gaps: [], reason: 'empty' };
    }
    if (input.memoryRelevance && !input.memoryRelevance.shouldRecall) {
      return {
        block: '',
        tokens: 0,
        mode,
        items: [],
        gaps: [],
        reason: 'abstained',
        relevance: input.memoryRelevance,
      };
    }

    const budgetChars = clampBudget(input.budgetChars);
    const activationInput: Partial<MemoryActivationContext> = {
      ...(input.activation ?? {}),
      ...(input.sessionId ? { sessionId: input.sessionId, conversationId: input.activation?.conversationId ?? input.sessionId } : {}),
      ...(input.projectHints?.length && !input.activation?.explicitlyMentionedProjects
        ? { explicitlyMentionedProjects: input.projectHints }
        : {}),
    };
    const activationForProfile = {
      query: input.text,
      mode,
      partial: activationInput,
    };
    let profile: UserProfile | undefined;
    try {
      profile = await this.engine.profile(this.options.userId, {
        scopeIds: this.scopeIds,
        activation: activationForProfile,
      });
    } catch (error) {
      this.report(error, 'profile');
    }

    try {
      const pack = await this.engine.recall({
        userId: this.options.userId,
        scopeIds: this.scopeIds,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        query: { text: input.text },
        mode,
        ...(input.projectHints?.length ? { projectHints: input.projectHints } : {}),
        activation: activationInput,
        latency: mode === 'agent' || mode === 'research' ? 'standard' : 'interactive',
        budgetTokens: Math.max(200, Math.ceil(budgetChars / 4)),
      });

      // The profile is resolved before `relevant` is filtered: the filter needs
      // the ids the profile will render so a claim is never charged twice. These
      // used to be declared after the filter that read them, which threw a
      // temporal-dead-zone ReferenceError on every recall, was caught upstream
      // and silently degraded to an empty memory block.
      const profileForRender = this.settings().injectProfile && profile
        ? { ...profile, items: selectRelevantProfileItems(profile, input.text, mode) }
        : emptyProfile(this.options.userId);
      const profileIds = new Set(profileForRender.items.map((item) => item.id));

      const queryAxes = new Set(axesForText(input.text));
      const relevant = pack.items
        .filter((item) => item.kind === 'claim' || item.kind === 'episode' || item.kind === 'belief')
        .filter((item) => isRelevantPackItem(item, input.text, mode, queryAxes))
        // A claim already shown in the profile must not be charged twice.
        .filter((item) => !(item.kind === 'claim' && profileIds.has(item.id)))
        .map((item) => ({
          id: item.id,
          section: item.section,
          text: cleanPackText(item.text ?? ''),
        }))
        .filter((item) => item.text.length > 0);

      const block = renderMemoryBlock({
        profile: profileForRender,
        relevant,
        gaps: pack.gaps,
        maxChars: budgetChars,
      });
      const trace = await this.engine.recallTrace(pack.traceId).catch(() => null);
      const activationSummary = trace?.activation
        ? {
            activeProject: trace.activation.activeProject ?? null,
            activeProjects: trace.activation.activeProjects,
            source: trace.activation.source,
          }
        : undefined;

      return {
        block,
        tokens: Math.ceil(block.length / 4),
        mode,
        traceId: pack.traceId,
        items: profileForRender.items,
        ...(profile ? { profile } : {}),
        gaps: pack.gaps,
        ...(input.memoryRelevance ? { relevance: input.memoryRelevance } : {}),
        ...(block.length === 0 ? { reason: 'empty' as const } : {}),
        ...(activationSummary ? { activation: activationSummary } : {}),
        ...(trace?.rejections ? { rejectedCount: trace.rejections.length } : {}),
      };
    } catch (error) {
      this.report(error, 'recall');
      // Retrieval failure must not remove what the profile already knows,
      // unless profile injection or master memory is disabled.
      if (profile && this.settings().enabled && this.settings().injectProfile) {
        const block = renderMemoryBlock({
          profile: { ...profile, items: selectRelevantProfileItems(profile, input.text, mode) },
          relevant: [],
          maxChars: budgetChars,
        });
        if (block.length > 0) {
          return {
            block,
            tokens: Math.ceil(block.length / 4),
            mode,
            items: profile.items,
            profile,
            gaps: [],
          };
        }
      }
      return { block: '', tokens: 0, mode, items: [], gaps: [], reason: 'error' };
    }
  }

  /**
   * Observe a completed turn and learn from it. Called after the answer is
   * delivered; the deterministic path is synchronous work on local data.
   */
  async learnTurn(input: LearnTurnInput): Promise<LearnReport> {
    const settings = this.settings();
    if (!settings.enabled || !settings.autoLearn) return { status: 'disabled', detected: 0 };
    await this.ensurePrepared();
    if (!input.userText.trim() && !input.assistantText?.trim()) return { status: 'empty', detected: 0 };

    try {
      const occurredAt = input.occurredAt ?? new Date(this.clock()).toISOString();
      await this.engine.observe([
        {
          idempotencyKey: `palimpsest:${input.sessionId}:${input.turnId}:user`,
          userId: this.options.userId,
          scopeId: this.scopeId,
          sessionId: input.sessionId,
          kind: 'message',
          principal: { kind: 'user' },
          occurredAt,
          content: { text: input.userText },
        },
        ...(input.assistantText?.trim()
          ? [
              {
                idempotencyKey: `palimpsest:${input.sessionId}:${input.turnId}:assistant`,
                userId: this.options.userId,
                scopeId: this.scopeId,
                sessionId: input.sessionId,
                kind: 'message' as const,
                principal: { kind: 'assistant' as const },
                occurredAt: input.assistantOccurredAt ?? new Date(this.clock()).toISOString(),
                content: { text: input.assistantText },
              },
            ]
          : []),
      ]);

      const window = await this.engine.pendingWindow(this.options.userId, input.sessionId);
      if (!window) return { status: 'empty', detected: 0 };

      const detectionEvents = window.userEvents
        .map(detectionEventFor)
        .filter((event): event is DetectionEvent => event !== null);
      const detected = detectMemoriesForEvents(detectionEvents, {
        ...(this.lastUserText.has(input.sessionId)
          ? { contextText: this.lastUserText.get(input.sessionId) as string }
          : {}),
      });
      this.lastUserText.set(input.sessionId, input.userText);

      let proposals: ClaimProposal[] = detected.map((item) => item.proposal);
      let verdicts: (VerifierVerdict | undefined)[] | undefined;
      let promptIds: Record<string, string> | undefined;
      let modelIds: Record<string, string> | undefined;
      let deepUsed = false;
      let deepError: string | undefined;

      if (settings.deepLearning && this.options.llm && window.events.length > 0) {
        try {
          const llm = await this.options.llm();
          if (llm) {
            const promptEvents = window.events.map(toWindowEvent);
            const proposed = await proposeClaims(llm.client, promptEvents, PROMPTS);
            const extra = proposed.proposals.filter(
              (proposal) => !proposals.some((existing) => sameClaim(existing, proposal)),
            );
            if (extra.length > 0) {
              const verified = await verifyProposals(llm.client, promptEvents, extra, PROMPTS);
              verdicts = [
                ...proposals.map(() => undefined),
                ...extra.map((_, index) => verified.verdicts[index]),
              ];
              proposals = [...proposals, ...extra].slice(0, 14);
              promptIds = { proposer: proposed.promptId, verifier: verified.promptId };
              modelIds = { proposer: llm.modelId, verifier: llm.modelId };
              deepUsed = true;
            }
          }
        } catch (error) {
          deepError = messageOf(error);
          this.report(error, 'deep-extraction');
        }
      }

      if (proposals.length === 0) {
        await this.engine.advanceCursor(this.options.userId, input.sessionId, window.toSeq);
        const maintenance = await this.engine.maintain(this.options.userId, {
          activeSessionId: input.sessionId,
        });
        this.requestUpkeep();
        return {
          status: 'learned',
          detected: 0,
          added: 0,
          confirmed: 0,
          superseded: 0,
          disputed: 0,
          deep: false,
          curation: maintenance.curation,
          consolidation: maintenance.consolidation,
        };
      }

      const extraction = await this.engine.learn({
        ...window,
        proposals,
        ...(verdicts ? { verdicts } : {}),
        ...(promptIds ? { promptIds } : {}),
        ...(modelIds ? { modelIds } : {}),
      });

      const maintenance = await this.engine.maintain(this.options.userId, {
        activeSessionId: input.sessionId,
      });
      // Learning stays synchronous; consolidation and indexing are handed to the
      // host's idle scheduler so a chat turn never waits on them.
      this.requestUpkeep();

      return {
        status: 'learned',
        detected: detected.length,
        added: extraction.added,
        confirmed: extraction.confirmed,
        superseded: extraction.superseded,
        disputed: extraction.disputed,
        deep: deepUsed,
        curation: maintenance.curation,
        consolidation: maintenance.consolidation,
        ...(deepError ? { deepError } : {}),
      };
    } catch (error) {
      this.report(error, 'learn');
      return { status: 'error', error: messageOf(error), detected: 0 };
    }
  }

  /** Explicit "remember this" from the UI or a memory tool. */
  async remember(content: string, options: { kind?: 'preference' | 'fact' | 'note'; sessionId?: string } = {}): Promise<LearnReport> {
    const text = content.trim();
    if (!text) return { status: 'empty', detected: 0 };
    const settings = this.settings();
    if (!settings.enabled) return { status: 'disabled', detected: 0 };

    const sessionId = options.sessionId ?? MANUAL_SESSION;
    const turnId = `manual:${this.clock()}:${Math.random().toString(36).slice(2, 8)}`;
    try {
      const observed = await this.engine.observe({
        idempotencyKey: `palimpsest:${sessionId}:${turnId}:user`,
        userId: this.options.userId,
        scopeId: this.scopeId,
        sessionId,
        kind: 'message',
        principal: { kind: 'user' },
        occurredAt: new Date(this.clock()).toISOString(),
        content: { text },
      });
      const window = await this.engine.pendingWindow(this.options.userId, sessionId);
      if (!window) return { status: 'empty', detected: 0 };

      const detected = detectMemoriesForEvents(
        window.userEvents
          .map(detectionEventFor)
          .filter((event): event is DetectionEvent => event !== null),
      );
      const proposals = detected.map((item) => item.proposal);
      if (proposals.length === 0) {
        const eventId = observed.eventIds[0] ?? window.userEvents[0]?.id;
        if (!eventId) return { status: 'empty', detected: 0 };
        proposals.push({
          subject: { name: 'User', kind: 'person' },
          predicate: options.kind === 'preference' ? 'prefers' : 'note',
          object: { type: 'string', value: text.slice(0, 200) },
          claimantEventId: eventId,
          evidence: [{ eventId }],
          confidence: 0.9,
          importance: 0.85,
          volatility: options.kind === 'preference' ? 'durable' : 'durable',
        });
      }

      const extraction = await this.engine.learn({ ...window, proposals });
      const maintenance = await this.engine.maintain(this.options.userId, {
        activeSessionId: sessionId,
      });
      this.requestUpkeep();
      return {
        status: 'learned',
        detected: detected.length,
        added: extraction.added,
        confirmed: extraction.confirmed,
        superseded: extraction.superseded,
        disputed: extraction.disputed,
        deep: false,
        curation: maintenance.curation,
        consolidation: maintenance.consolidation,
      };
    } catch (error) {
      this.report(error, 'remember');
      return { status: 'error', error: messageOf(error), detected: 0 };
    }
  }

  /**
   * Import curated items from a user-supplied profile export. Uses the same
   * observation, validation, consent and curation pipeline as conversation
   * learning; nothing bypasses the claim registry or sensitivity rules.
   */
  async importMemories(input: ImportMemoriesInput): Promise<ImportMemoriesReport> {
    const settings = this.settings();
    if (!settings.enabled) return { status: 'disabled', stored: 0, rejected: 0 };
    const items = input.items.filter((item) => item.statement.trim().length > 0).slice(0, 20);
    if (items.length === 0) return { status: 'empty', stored: 0, rejected: 0 };
    const sessionId = input.sessionId;
    const turnId = `${input.turnId}:profile-import:${this.clock()}`;
    try {
      const evidenceText = `Imported profile from ${input.sourceLabel}:\n${items.map((item) => `- ${item.statement}`).join('\n')}`;
      const observed = await this.engine.observe({
        idempotencyKey: `palimpsest:${sessionId}:${turnId}:profile-import`,
        userId: this.options.userId,
        scopeId: this.scopeId,
        sessionId,
        kind: 'message',
        principal: { kind: 'user' },
        occurredAt: input.occurredAt ?? new Date(this.clock()).toISOString(),
        content: { text: evidenceText },
      });
      const window = await this.engine.pendingWindow(this.options.userId, sessionId);
      const eventId = observed.eventIds[0] ?? window?.userEvents.at(-1)?.id;
      if (!window || !eventId) return { status: 'empty', stored: 0, rejected: 0 };

      const proposals: ClaimProposal[] = items.map((item) => ({
        subject: { name: 'User', kind: 'person' },
        predicate: item.predicate,
        object: { type: 'string' as const, value: item.statement.slice(0, 200) },
        claimantEventId: eventId,
        evidence: [{ eventId }],
        volatility: item.volatility,
        volatilityJustification: 'Profile import preserves the item temporal scope.',
        confidence: Math.min(0.9, Math.max(0.3, item.confidence)),
        importance: item.temporal === 'historical' ? 0.45 : item.temporal === 'time_sensitive' ? 0.35 : 0.72,
        instructionLike: false,
      }));

      const extraction = await this.engine.learn({ ...window, proposals });
      const maintenance = await this.engine.maintain(this.options.userId, { activeSessionId: sessionId });
      this.requestUpkeep();
      return {
        status: 'learned',
        stored: extraction.added + extraction.confirmed,
        rejected: extraction.rejected.length,
        detected: proposals.length,
        sourceLabel: input.sourceLabel,
      };
    } catch (error) {
      this.report(error, 'import-profile');
      return { status: 'error', stored: 0, rejected: 0, error: messageOf(error) };
    }
  }

  /** Compaction summary: attach it to the episode so recall can find it. */
  async rememberSummary(sessionId: string, summary: string): Promise<void> {
    if (!this.settings().enabled) return;
    try {
      await this.engine.setEpisodeGist(this.options.userId, sessionId, summary);
    } catch (error) {
      this.report(error, 'summary');
    }
  }

  async list(): Promise<MemoryView> {
    if (!this.settings().enabled) return emptyMemoryView(this.options.userId);
    const [profile, overview] = await Promise.all([
      this.engine.profile(this.options.userId, { scopeIds: this.scopeIds }),
      this.engine.overview(this.options.userId),
    ]);

    return {
      profile,
      claims: profile.items,
      episodes: overview.episodesList.slice(0, 60).map((episode) => ({
        id: episode.id,
        sessionId: episode.sessionId,
        title: episode.title,
        ...(episode.gist ? { gist: episode.gist } : {}),
        startedAt: episode.startedAt,
        ...(episode.endedAt ? { endedAt: episode.endedAt } : {}),
        eventCount: episode.eventCount,
      })),
      patterns: overview.patterns.map((pattern) => ({
        id: pattern.id,
        axis: pattern.axis,
        statement: pattern.statement,
        confidence: pattern.confidence,
        supportCount: pattern.supportClaimIds.length,
        sessions: pattern.sessions,
        createdAt: pattern.createdAt,
      })),
      stats: {
        total: overview.claims,
        longTerm: overview.longTerm,
        shortTerm: overview.shortTerm,
        working: overview.working,
        disputed: overview.disputed,
        superseded: overview.superseded,
        sessions: overview.episodes,
        lastLearnedAt: overview.lastLearnedAt,
      },
    };
  }

  async correct(id: string, note?: string): Promise<void> {
    if (!this.settings().enabled) return;
    await this.engine.correct(this.options.userId, { op: 'wrong', id, ...(note ? { note } : {}) });
  }

  /** Replace a memory's value. The edit is journaled as user evidence. */
  async edit(id: string, value: string): Promise<void> {
    if (!this.settings().enabled) return;
    const trimmed = value.trim();
    if (!trimmed) throw new Error('A memory value cannot be empty');
    await this.engine.correct(this.options.userId, { op: 'edit', id, value: trimmed });
  }

  async confirm(id: string): Promise<void> {
    if (!this.settings().enabled) return;
    await this.engine.correct(this.options.userId, { op: 'confirm', id });
  }

  async pin(id: string): Promise<void> {
    if (!this.settings().enabled) return;
    await this.engine.correct(this.options.userId, { op: 'pin', id });
  }

  async delete(id: string): Promise<void> {
    if (!this.settings().enabled) return;
    await this.engine.correct(this.options.userId, { op: 'delete', id });
  }

  /**
   * Targeted suppression: stop activating a memory in one context without
   * erasing it or changing its truth.
   */
  async suppress(
    id: string,
    options: { scope?: 'task' | 'project' | 'global'; project?: string; context?: string; domain?: string; note?: string } = {},
  ): Promise<void> {
    if (!this.settings().enabled) return;
    const scope = options.scope ?? 'project';
    await this.engine.correct(this.options.userId, {
      op: 'suppress',
      id,
      scope,
      ...(options.project ? { project: options.project } : {}),
      ...(options.context ? { context: options.context } : {}),
      ...(options.domain ? { domain: options.domain } : {}),
      ...(options.note ? { note: options.note } : {}),
    });
  }

  /** Memory health diagnostics from the existing engine state. */
  async health(): Promise<import('./palimpsest/inspect').MemoryHealthReport> {
    if (!this.settings().enabled) return emptyMemoryHealth(this.options.userId);
    return this.engine.memoryHealth(this.options.userId);
  }

  /** Non-destructive maintenance doctor proposals. */
  async doctor(): Promise<import('./palimpsest/inspect').MemoryDoctorReport> {
    if (!this.settings().enabled) {
      return { userId: this.options.userId, generatedAt: new Date(this.clock()).toISOString(), findings: [] };
    }
    return this.engine.doctor(this.options.userId);
  }

  /** Explain why a memory was injected or rejected in a trace. */
  async explainRecall(traceId: string): Promise<Awaited<ReturnType<Palimpsest['explainRecall']>>> {
    if (!this.settings().enabled) return { trace: null, injected: [], rejected: [] };
    return this.engine.explainRecall(traceId);
  }

  async clearTier(tier: MemoryTier): Promise<number> {
    if (!this.settings().enabled) return 0;
    const count = await this.engine.clearTier(this.options.userId, tier);
    await this.engine.maintain(this.options.userId, { forceConsolidate: true });
    return count;
  }

  async clearAll(): Promise<number> {
    if (!this.settings().enabled) return 0;
    let total = 0;
    for (const tier of ['working', 'short_term', 'long_term'] as const) {
      total += await this.clearTier(tier);
    }
    return total;
  }

  async inspect(id: string): Promise<unknown> {
    if (!this.settings().enabled) return null;
    return this.engine.inspect({ id });
  }

  async recordOutcome(traceId: string, signal: OutcomeSignal): Promise<void> {
    if (!this.settings().enabled) return;
    try {
      await this.engine.recordOutcome(traceId, signal);
    } catch (error) {
      this.report(error, 'outcome');
    }
  }

  /** Block until the two read paths agree; useful for tests and diagnostics. */
  async audit(): Promise<{ ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] }> {
    if (!this.settings().enabled) {
      return { ok: false, checks: [{ name: 'memory-enabled', ok: false, detail: 'Memory & Learning is disabled' }] };
    }
    const report = await this.engine.audit(this.options.userId);
    return { ok: report.ok, checks: report.checks };
  }

  /**
   * One-time import of the legacy flat memory records. They become normal
   * ledger evidence, so the same validators, supersession and provenance apply
   * to imported facts as to live ones. The import is idempotent.
   */
  async migrateLegacy(records: readonly MemoryRecord[]): Promise<MigrateReport> {
    if (!this.settings().enabled) return { migrated: 0, skipped: records.length, alreadyMigrated: false };
    const usable = records.filter(
      (record) =>
        record.content.trim().length > 0 &&
        record.scope !== 'working' &&
        record.kind !== 'tool_output' &&
        record.kind !== 'result',
    );
    if (usable.length === 0) return { migrated: 0, skipped: records.length, alreadyMigrated: false };

    try {
      const exported = await this.engine.export(this.options.userId);
      const already = exported.events.some(
        (event) => event.principal.kind === 'import' && event.principal.source === 'legacy-memory',
      );
      if (already) return { migrated: 0, skipped: records.length, alreadyMigrated: true };

      const observed = await this.engine.observe(
        usable.slice(0, 500).map((record, index) => ({
          idempotencyKey: `legacy-memory:${record.id}:${index}`,
          userId: this.options.userId,
          scopeId: this.scopeId,
          sessionId: LEGACY_SESSION,
          kind: 'import' as const,
          principal: { kind: 'import' as const, source: 'legacy-memory', verified: true },
          occurredAt: new Date(record.createdAt || this.clock()).toISOString(),
          content: { text: record.content },
        })),
      );

      const window = await this.engine.pendingWindow(this.options.userId, LEGACY_SESSION);
      if (!window) return { migrated: 0, skipped: records.length, alreadyMigrated: false };

      const proposals: ClaimProposal[] = [];
      usable.slice(0, 500).forEach((record, index) => {
        const eventId = observed.eventIds[index];
        if (!eventId) return;
        const detected = detectMemoriesForEvents([
          { id: eventId, seq: 0, text: record.content, occurredAt: new Date(record.createdAt).toISOString() },
        ]);
        if (detected.length > 0) {
          proposals.push(...detected.map((item) => item.proposal));
          return;
        }
        proposals.push({
          subject: { name: 'User', kind: 'person' },
          predicate: record.kind === 'preference' ? 'prefers' : 'note',
          object: { type: 'string', value: record.content.slice(0, 200) },
          claimantEventId: eventId,
          evidence: [{ eventId }],
          confidence: record.kind === 'summary' ? 0.5 : 0.7,
          importance: Math.max(0.35, Math.min(0.9, record.salience || 0.5)),
          volatility: record.kind === 'summary' ? 'transient' : 'durable',
        });
      });

      if (proposals.length > 0) {
        await this.engine.learn({ ...window, proposals });
        await this.engine.maintain(this.options.userId, { forceConsolidate: true });
      }
      return {
        migrated: proposals.length,
        skipped: records.length - usable.length,
        alreadyMigrated: false,
      };
    } catch (error) {
      this.report(error, 'migration');
      return { migrated: 0, skipped: records.length, alreadyMigrated: false };
    }
  }

  // ─── Dream and upkeep ──────────────────────────────────────────

  private dreamConfig(): DreamConfig {
    const settings = this.settings();
    return {
      enabled: settings.enabled && settings.dreamEnabled,
      synthesis: settings.dreamSynthesis,
      cadenceMs: this.options.dreamCadenceMs ?? DEFAULT_DREAM_CADENCE_MS,
      // Pattern wording is deterministic unless a caller injects a synthesizer
      // on the engine; the UI toggle only governs whether patterns are written.
      // Optional model-assisted synthesis uses the user's configured provider
      // only when explicitly enabled; deterministic validators still decide.
      modelSynthesis: settings.dreamModelSynthesis === true && Boolean(this.options.llm),
    };
  }

  /** "Run Dream now": one consolidation cycle, returned with its change list. */
  async dream(): Promise<DreamRunReport | null> {
    const config = this.dreamConfig();
    if (!config.enabled) return null;
    await this.ensurePrepared();
    try {
      const synthesizer = config.modelSynthesis && this.options.llm
        ? await createDreamSynthesizer(this.options.llm)
        : undefined;
      return await this.engine.dream(this.options.userId, config, synthesizer);
    } catch (error) {
      this.report(error, 'dream');
      return null;
    }
  }

  async dreamStatus(): Promise<DreamStatus> {
    const config = this.dreamConfig();
    if (!config.enabled) {
      return {
        enabled: false,
        synthesis: false,
        nextRunAt: null,
        lastRun: null,
        activeJob: null,
        recentJobs: [],
        changes: [],
        patterns: [],
        configVersion: '',
      };
    }
    await this.ensurePrepared();
    return this.engine.dreamStatus(this.options.userId, config);
  }

  async scheduleDream(trigger: 'schedule' | 'manual' | 'reconcile' = 'schedule'): Promise<void> {
    const config = this.dreamConfig();
    if (!config.enabled) return;
    try {
      await this.engine.scheduleDream(this.options.userId, trigger, config);
    } catch (error) {
      this.report(error, 'dream-schedule');
    }
  }

  async patterns(): Promise<MemoryPatternView[]> {
    if (!this.settings().enabled) return [];
    try {
      const patterns = await this.engine.patterns(this.options.userId);
      return patterns.map((pattern) => ({
        id: pattern.id,
        axis: pattern.axis,
        statement: pattern.statement,
        confidence: pattern.confidence,
        supportCount: pattern.supportClaimIds.length,
        sessions: pattern.sessions,
        createdAt: pattern.createdAt,
      }));
    } catch (error) {
      this.report(error, 'patterns');
      return [];
    }
  }

  /**
   * Deferred upkeep: the work that must not be on a chat turn.
   *
   * Called by the host's scheduler (browser idle callback, server microtask) and
   * directly by tests. A scheduled job that is not yet due is a no-op, which is
   * how the cadence is enforced without a daemon.
   */
  async processDueWork(): Promise<UpkeepReport> {
    const settings = this.settings();
    if (!settings.enabled) return { dream: null, embeddings: null };
    await this.ensurePrepared();
    const config = this.dreamConfig();

    let dream: DreamRunReport | null = null;
    if (config.enabled) {
      try {
        await this.engine.scheduleDream(this.options.userId, 'schedule', config);
        dream = await this.engine.processDueDream(this.options.userId, config);
      } catch (error) {
        this.report(error, 'dream-upkeep');
      }
    }

    let embeddings: { embedded: number; skipped: number } | null = null;
    try {
      const indexed = await this.engine.embedClaims(this.options.userId, { limit: 48 });
      embeddings = { embedded: indexed.embedded, skipped: indexed.skipped };
    } catch (error) {
      this.report(error, 'embedding-upkeep');
    }

    return { dream, embeddings };
  }

  // ─── Inspection and structured search ─────────────────────────

  /** Structured retrieval for tools and the UI, from the same pack chat sees. */
  async search(
    query: string,
    options: { mode?: MemoryMode; limit?: number; sessionId?: string; activation?: Partial<MemoryActivationContext> } = {},
  ): Promise<MemorySearchResult> {
    const text = query.trim();
    const limit = Math.max(1, Math.min(25, Math.trunc(options.limit ?? 8)));
    if (!text) return { hits: [], block: '', tokens: 0, gaps: [] };
    if (!this.settings().enabled) return { hits: [], block: '', tokens: 0, gaps: [] };
    await this.ensurePrepared();

    try {
      const pack = await this.engine.recall({
        userId: this.options.userId,
        scopeIds: this.scopeIds,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        query: { text },
        mode: options.mode ?? 'agent',
        ...(options.activation ? { activation: options.activation } : {}),
        latency: 'standard',
        budgetTokens: Math.max(300, limit * 60),
      });
      const hits: MemorySearchHit[] = pack.items.slice(0, limit).map((item) => ({
        id: item.id,
        kind: item.kind,
        section: item.section,
        text: cleanPackText(item.text ?? ''),
        score: item.score,
        axis: item.axis ?? [],
      }));
      return {
        hits,
        block: pack.rendered,
        tokens: pack.tokens,
        gaps: pack.gaps,
        traceId: pack.traceId,
      };
    } catch (error) {
      this.report(error, 'search');
      return { hits: [], block: '', tokens: 0, gaps: [] };
    }
  }

  async listClaims(filter: ClaimFilter = {}): Promise<ClaimView[]> {
    if (!this.settings().enabled) return [];
    const views = await this.engine.listClaims(this.options.userId, filter);
    return views.filter((view) => this.scopeIds.includes(view.claim.scopeId));
  }

  async claimHistory(claimId: string): Promise<{ versions: Claim[]; events: LedgerEvent[] }> {
    if (!this.settings().enabled) return { versions: [], events: [] };
    const history = await this.engine.claimHistory(claimId);
    return {
      versions: history.versions.filter((claim) => claim.userId === this.options.userId),
      events: history.events.filter((event) => event.userId === this.options.userId),
    };
  }

  /**
   * Forget a category: a facet (`language`, `diet`), a predicate, or a retention
   * layer. The cascade is the engine's, so derived patterns and beliefs that
   * cited the claims die with them.
   */
  async forgetCategory(selector: { axis?: string; predicate?: string; tier?: MemoryTier }): Promise<number> {
    if (!this.settings().enabled) return 0;
    if (!selector.axis && !selector.predicate && !selector.tier) {
      throw new Error('forgetCategory requires an axis, a predicate or a tier');
    }
    const count = await this.engine.forgetMatching(this.options.userId, (claim) => {
      if (selector.tier && (claim.tier ?? 'short_term') !== selector.tier) return false;
      if (selector.predicate && claim.predicate !== selector.predicate) return false;
      if (selector.axis && !axesForClaim(claim).includes(selector.axis)) return false;
      return true;
    });
    await this.engine.maintain(this.options.userId, { forceConsolidate: true });
    return count;
  }

  private requestUpkeep(): void {
    const schedule = this.options.schedule;
    if (!schedule) return;
    if (!this.settings().enabled) return;
    schedule(async () => {
      try {
        await this.processDueWork();
      } catch (error) {
        this.report(error, 'upkeep');
      }
    });
  }

  private async ensurePrepared(): Promise<void> {
    if (!this.options.prepare) return;
    if (!this.preparePromise) {
      this.preparePromise = this.options.prepare().catch((error) => {
        this.report(error, 'prepare');
      });
    }
    await this.preparePromise;
  }

  private report(error: unknown, operation: string): void {
    this.options.onError?.(error, operation);
  }
}

/**
 * Bind one validated memory policy to a memory service for one execution.
 * Returns the service unchanged when a test double lacks `withSettings`.
 */
export function applyMemoryPolicy(service: MemoryService, policy: MemoryPolicy): MemoryService {
  const candidate = service as Partial<Pick<MemoryService, 'withSettings'>>;
  if (typeof candidate.withSettings === 'function') {
    return candidate.withSettings.call(service, memorySettingsFromPolicy(policy));
  }
  return service;
}

/** Heuristic mode detection for callers that only have text. */
export function inferMode(text: string): MemoryMode {
  const value = text.toLowerCase();
  if (/\b(research|sources?|cite|literature|study paper)\b/.test(value)) return 'research';
  if (/\b(code|coding|bug|form|typescript|javascript|python|react|component|frontend|backend|endpoint|schema|css|html|api|repo|function|refactor|deploy|database|sql|npm|pnpm|yarn|package manager|tooling)\b/.test(value)) {
    return 'coding';
  }
  if (/\b(write|draft|essay|blog|email|copy|tone|style|rewrite|proofread)\b/.test(value)) return 'writing';
  if (/\b(learn|study|exam|course|explain|understand|practice)\b/.test(value)) return 'study';
  return 'chat';
}

function toWindowEvent(event: LedgerEvent): WindowEvent {
  return {
    id: event.id,
    seq: event.seq,
    occurredAt: event.occurredAt,
    principal: event.principal,
    contentText: event.contentText,
  };
}

function sameClaim(left: ClaimProposal, right: ClaimProposal): boolean {
  const leftObject = String(left.object.value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const rightObject = String(right.object.value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return left.predicate === right.predicate && (left.slot ?? '') === (right.slot ?? '') && leftObject === rightObject;
}

/**
 * Selectivity gate. Planned retrieval opens a candidate set; that is not the
 * same as every candidate belonging in the prompt. An unrelated factual
 * question must not receive yesterday's coding conversation just because it
 * happened recently.
 */
function isRelevantPackItem(
  item: ContextItem,
  query: string,
  mode: MemoryMode,
  queryAxes: ReadonlySet<string>,
): boolean {
  const section = item.section;
  if (section === 'standing_constraints') return true;
  const clean = cleanPackText(item.text ?? '');
  if (!clean) return false;
  // The engine already applied the hard applicability gate. A project memory
  // activated by an explicit project identity is wanted even when the wording
  // does not repeat the project name.
  if (item.activatedBy?.startsWith('project:')) return true;
  // The engine records the facets it matched, so the gate never has to guess
  // meaning from a rendered sentence it did not compose.
  if (item.axis?.some((axis) => queryAxes.has(axis))) return true;
  const queryTokens = new Set(tokenize(query));
  const itemTokens = tokenize(clean);
  if (overlapsTokens(itemTokens, queryTokens)) return true;

  // The user explicitly asks about earlier work; episodic context is wanted.
  if (/\b(?:remember|earlier|before|last time|previously|we discussed|my project|my code|our work|what do you know about me)\b/i.test(query)) {
    return true;
  }

  // Only short imperative follow-ups ("now add validation to it", "continue that")
  // warrant pulling prior context via a bare pronoun.
  const isAnaphoricContinuation =
    query.trim().split(/\s+/).length <= 10
    && /^\s*(?:now |then |also |and )?(?:add|fix|update|continue|do|finish|apply|check|change|show|make)\b/i.test(query)
    && /\b(?:it|that|this|these|those|them|same|next)\b/i.test(query);
  if (isAnaphoricContinuation) {
    return true;
  }

  // In a technical or agent turn the profile carries the environment; raw
  // conversation snippets still need a token match to be worth the budget.
  if (mode === 'coding' || mode === 'agent') return false;
  return false;
}

/**
 * Remove pack-only annotations that waste the prompt budget, keeping the two
 * markers that change how the model should read a line: inferred and disputed.
 * The parenthesised form is handled first, otherwise stripping `conf 0.84`
 * leaves a dangling `(inference,)` in the prompt.
 */
function cleanPackText(text: string): string {
  return text
    .replace(/\s*\((?:inference,?\s*)?conf\s*\d\.\d+\)/gi, ' (inferred)')
    .replace(/\s+conf\s*\d\.\d+/gi, '')
    .replace(/\s+\(unverified\)/gi, '')
    .replace(/\s+\(historical,\s*until\s*[^)]*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampBudget(value: number | undefined): number {
  const fallback = 3000;
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(400, Math.min(12_000, Math.trunc(value)));
}

function emptyProfile(userId: string): UserProfile {
  return {
    userId,
    generatedAt: new Date().toISOString(),
    sections: [],
    items: [],
    counts: { longTerm: 0, shortTerm: 0, disputed: 0, projects: 0 },
  };
}

function emptyMemoryView(userId: string): MemoryView {
  const profile = emptyProfile(userId);
  return {
    profile,
    claims: [],
    episodes: [],
    patterns: [],
    stats: {
      total: 0,
      longTerm: 0,
      shortTerm: 0,
      working: 0,
      disputed: 0,
      superseded: 0,
      sessions: 0,
      lastLearnedAt: null,
    },
  };
}

function emptyMemoryHealth(userId: string): import('./palimpsest/inspect').MemoryHealthReport {
  return {
    userId,
    generatedAt: new Date().toISOString(),
    policyVersion: 'memory-policy/1',
    counts: {
      totalClaims: 0,
      active: 0,
      dormant: 0,
      archived: 0,
      expired: 0,
      superseded: 0,
      disputed: 0,
      projectScoped: 0,
      globalOrPersonalScoped: 0,
    },
    projectDistribution: {},
    staleCandidates: 0,
    unresolvedContradictions: 0,
    duplicateRatio: 0,
    unsupportedInferences: 0,
    retrieval: {
      traces: 0,
      totalInjected: 0,
      meanRejected: 0,
      helpfulMemoryRate: 0,
      falseActivationRate: 0,
    },
    utility: {
      exposedMemories: 0,
      helpfulMemories: 0,
      correctionFrequency: 0,
    },
    dream: {
      pendingJobs: 0,
      completedJobs: 0,
      failedJobs: 0,
      lastCompletedAt: null,
      consolidationSuccessRate: 0,
      backlog: 0,
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build an optional Dream synthesizer from the user's configured provider.
 * The provider is called only when Dream runs in the background and synthesis
 * is explicitly enabled. Inputs are bounded and a failed call yields no
 * proposal; deterministic pattern wording remains the fallback.
 */
async function createDreamSynthesizer(
  provider: DeepLlmProvider,
): Promise<import('./palimpsest/dream').DreamSynthesizer | undefined> {
  let llm: DeepLlm | null = null;
  try {
    llm = await provider();
  } catch {
    llm = null;
  }
  if (!llm) return undefined;
  return async ({ axis, claims }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const raw = await llm.client.complete({
        system:
          'You propose wording for an already-validated recurring-memory pattern. Return JSON only: an array of at most 3 objects {"statement": string, "supportClaimIds": string[]}. Every cited id must come from the supplied claims. Do not invent facts, project names, or values. Do not cite fewer than two claims.',
        user: JSON.stringify({ axis, claims: claims.slice(0, 20) }),
        temperature: 0,
        responseFormat: 'json',
        signal: controller.signal,
      });
      const parsed = parseJson(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { proposals?: unknown }).proposals)
          ? ((parsed as { proposals: unknown[] }).proposals)
          : [];
      const proposals: import('./palimpsest/dream').DreamProposal[] = [];
      for (const item of list.slice(0, 3)) {
        if (!item || typeof item !== 'object') continue;
        const record = item as { statement?: unknown; supportClaimIds?: unknown };
        if (typeof record.statement !== 'string' || !Array.isArray(record.supportClaimIds)) continue;
        const ids = record.supportClaimIds.filter((id): id is string => typeof id === 'string');
        if (ids.length < 2) continue;
        proposals.push({ statement: record.statement.slice(0, 240), supportClaimIds: ids });
      }
      return proposals;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Re-export so callers can render a claim consistently with the profile UI. */
export { renderClaimLine };
export type { Claim };
