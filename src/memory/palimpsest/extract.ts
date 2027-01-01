/**
 * Extraction: propose -> verify -> validate -> resolve.
 *
 * The model-facing boundary is intentionally narrow. A caller supplies
 * proposals (usually from a small model) and optional verifier verdicts; every
 * decision that affects trust, validity or status is made by deterministic code
 * here. Nothing in this file calls a network.
 */

import { z } from 'zod';
import { sha256Hex, stableStringify } from './hash';
import { getPredicate, normalizePredicate, volatilityFor } from './predicates';
import type { PolicyConfig } from './policy';
import { applyResolution } from './commit';
import { appendJournal, type ExtractionJournalEntry } from './journal';
import { retractClaimsForText } from './observe';
import { resolveProposal, type ClaimDraft } from './resolve';
import type { PalimpsestState } from './store';
import { looksInformative } from './text';
import {
  deriveTrust,
  TRUST,
  type BuildIdentity,
  type ClaimObject,
  type ClaimStatus,
  type Entity,
  type Episode,
  type EvidenceRef,
  type LedgerEvent,
  type Principal,
  type TrustLevel,
  type Volatility,
} from './types';

// ─── Model output schema ────────────────────────────────────────

const claimObjectSchema = z.object({
  type: z.enum(['entity', 'string', 'number', 'bool', 'date']),
  value: z.unknown(),
});

const evidenceSpanSchema = z.object({
  eventId: z.string().min(1),
  /** Verbatim quote; checked against the event text when present. */
  quote: z.string().min(1).max(500).optional(),
  start: z.number().int().min(0).optional(),
  end: z.number().int().min(0).optional(),
});

export const claimProposalSchema = z.object({
  subject: z.object({ name: z.string().min(1).max(200), kind: z.string().min(1).max(50) }),
  predicate: z.string().min(1).max(80),
  /** A facet that makes a many-valued predicate behave as a replaceable slot. */
  slot: z.string().min(1).max(40).optional(),
  object: claimObjectSchema,
  polarity: z.boolean().optional(),
  claimantEventId: z.string().min(1),
  evidence: z.array(evidenceSpanSchema).min(1).max(8),
  temporal: z
    .object({ validFrom: z.string().optional(), validTo: z.string().optional(), expr: z.string().max(120).optional() })
    .optional(),
  volatility: z.enum(['permanent', 'durable', 'slow', 'transient', 'ephemeral']).optional(),
  volatilityJustification: z.string().max(200).optional(),
  confidence: z.number().min(0).max(1).optional(),
  /** Estimated future usefulness in 0..1, used for retention and ranking. */
  importance: z.number().min(0).max(1).optional(),
  instructionLike: z.boolean().optional(),
});

export type ClaimProposal = z.infer<typeof claimProposalSchema>;

export const verifierVerdictSchema = z.object({
  entailed: z.enum(['yes', 'partial', 'no']),
  attribution_ok: z.boolean().optional(),
  temporal_ok: z.boolean().optional(),
  polarity_ok: z.boolean().optional(),
  corrected_object: z.unknown().optional(),
  reason: z.string().max(200).optional(),
});

export type VerifierVerdict = z.infer<typeof verifierVerdictSchema>;

// ─── Public write contract ──────────────────────────────────────

export interface ExtractInput {
  userId: string;
  scopeId: string;
  sessionId: string;
  fromSeq: number;
  toSeq: number;
  proposals: ClaimProposal[] | unknown;
  /** Verdicts aligned by proposal index; absent means "not verified yet". */
  verdicts?: VerifierVerdict[] | unknown;
  modelIds?: Record<string, string>;
  promptIds?: Record<string, string>;
}

export interface RejectedProposal {
  index: number;
  reason: string;
  code:
    | 'schema'
    | 'admission'
    | 'unknown-predicate'
    | 'object-type'
    | 'evidence-missing'
    | 'evidence-quote'
    | 'attribution'
    | 'temporal'
    | 'volatility'
    | 'verifier'
    | 'sensitive';
}

export interface ExtractionResult {
  buildId: string | null;
  status: 'skipped' | 'no-op' | 'committed';
  reason?: string;
  added: number;
  confirmed: number;
  superseded: number;
  disputed: number;
  quarantined: number;
  rejected: RejectedProposal[];
}

export interface ExtractDeps {
  now: () => string;
  newId: () => string;
  policy: PolicyConfig;
  compilerVersion: string;
}

export const CLAIMS_COMPILER_VERSION = 'claims-compiler-1';

/**
 * Commit a verified proposal window as one reproducible claims build.
 *
 * Idempotent: the build's input digest covers the window's content hashes and
 * the proposal payload, so replaying the same extraction is a no-op rather than
 * a second set of duplicate claims.
 */
export function runExtraction(
  state: PalimpsestState,
  input: ExtractInput,
  deps: ExtractDeps,
): ExtractionResult {
  const windowEvents = state.events
    .filter(
      (event) =>
        event.userId === input.userId &&
        event.sessionId === input.sessionId &&
        event.seq >= input.fromSeq &&
        event.seq <= input.toSeq,
    )
    .sort((left, right) => left.seq - right.seq);

  const episode = state.episodes.find(
    (candidate) => candidate.userId === input.userId && candidate.sessionId === input.sessionId,
  );
  if (!episode) return skipped('No episode for this session');
  if (windowEvents.length === 0) return skipped('Extraction window is empty');

  const parsedProposals = z.array(claimProposalSchema).safeParse(input.proposals);
  if (!parsedProposals.success) {
    return {
      buildId: null,
      status: 'skipped',
      reason: `Proposals do not match the schema: ${parsedProposals.error.issues[0]?.message ?? 'invalid JSON'}`,
      added: 0,
      confirmed: 0,
      superseded: 0,
      disputed: 0,
      quarantined: 0,
      rejected: [],
    };
  }

  const verdicts = parseVerdicts(input.verdicts);

  const informative = windowEvents.some(
    (event) => event.trust >= TRUST.thirdParty && looksInformative(event.contentText ?? ''),
  );
  if (!informative && parsedProposals.data.length === 0) {
    return {
      ...skipped('Window contains no extractable content'),
      rejected: [],
    };
  }

  const digest = sha256Hex(
    stableStringify({
      events: windowEvents.map((event) => ({ id: event.id, hash: event.contentHash })),
      proposals: parsedProposals.data,
      verdicts,
    }),
  );

  const existingBuild = state.builds.find(
    (build) =>
      build.userId === input.userId &&
      build.layer === 'claims' &&
      build.inputDigest === digest &&
      build.status !== 'failed',
  );
  if (existingBuild) {
    return {
      buildId: existingBuild.id,
      status: 'no-op',
      reason: 'Identical extraction input already built',
      added: 0,
      confirmed: 0,
      superseded: 0,
      disputed: 0,
      quarantined: 0,
      rejected: [],
    };
  }

  // Record the model's decision *before* applying it. The journal entry is the
  // input that makes this build reproducible: the exact proposals, verdicts and
  // compiler/prompt/policy versions, not merely a digest of them.
  const recordId = deps.newId();
  const buildId = `build_${sha256Hex(recordId).slice(0, 20)}`;
  const now = deps.now();
  const promptIds = input.promptIds ?? { proposer: 'proposer.v1', verifier: 'verifier.v1' };
  const modelIds = input.modelIds ?? {};

  appendJournal(
    state,
    {
      kind: 'extraction',
      id: recordId,
      userId: input.userId,
      createdAt: now,
      scopeId: input.scopeId,
      sessionId: input.sessionId,
      fromSeq: input.fromSeq,
      toSeq: input.toSeq,
      proposals: parsedProposals.data,
      verdicts,
      modelIds,
      promptIds,
      policyVersionId: deps.policy.version,
      buildId,
    },
    now,
  );

  const committed = commitExtractionWindow(
    state,
    {
      userId: input.userId,
      scopeId: input.scopeId,
      windowEvents,
      proposals: parsedProposals.data,
      verdicts,
      recordId,
      episode,
      throughSeq: input.toSeq,
      recordedAt: now,
      build: {
        id: buildId,
        compilerVersion: deps.compilerVersion,
        policyVersionId: deps.policy.version,
        promptIds,
        modelIds,
        inputDigest: digest,
      },
    },
    deps,
  );

  return { buildId, status: 'committed', ...committed };
}

interface WindowCommitInput {
  userId: string;
  scopeId: string;
  windowEvents: LedgerEvent[];
  proposals: ClaimProposal[];
  verdicts: (VerifierVerdict | undefined)[];
  /** Journal id; claim ids derive from it, so replay reproduces them. */
  recordId: string;
  episode: Episode;
  /** Highest ledger seq this window claims to have covered. */
  throughSeq: number;
  /** Deterministic write time: journal createdAt in both live and replay. */
  recordedAt: string;
  build: Omit<BuildIdentity, 'userId' | 'layer' | 'status' | 'createdAt' | 'promotedAt'>;
}

interface WindowCommitResult {
  added: number;
  confirmed: number;
  superseded: number;
  disputed: number;
  quarantined: number;
  rejected: RejectedProposal[];
}

/**
 * Apply one validated extraction window. Shared by the live path and replay;
 * the only difference is where the recorded proposals came from.
 */
function commitExtractionWindow(
  state: PalimpsestState,
  input: WindowCommitInput,
  deps: ExtractDeps,
): WindowCommitResult {
  const build: BuildIdentity = {
    ...input.build,
    userId: input.userId,
    layer: 'claims',
    status: 'candidate',
    createdAt: input.recordedAt,
  };
  state.builds.push(build);

  const rejected: RejectedProposal[] = [];
  const counts = { added: 0, confirmed: 0, superseded: 0, disputed: 0, quarantined: 0 };

  input.proposals.forEach((proposal, index) => {
    const draft = validateProposal(proposal, input.verdicts[index], {
      state,
      windowEvents: input.windowEvents,
      userId: input.userId,
      scopeId: input.scopeId,
      proposalIndex: index,
    });

    if (!draft.ok) {
      rejected.push({ index, reason: draft.reason, code: draft.code });
      return;
    }

    const entity = resolveEntity(state, {
      userId: input.userId,
      scopeId: input.scopeId,
      name: proposal.subject.name,
      kind: proposal.subject.kind,
      now: () => input.recordedAt,
    });

    const finalized: ClaimDraft = { ...draft.draft, subjectId: entity.id };
    const operations = resolveProposal(finalized, state.claims, undefined, { state, userId: input.userId });
    const applied = applyResolution(state, finalized, operations, {
      userId: input.userId,
      scopeId: input.scopeId,
      now: input.recordedAt,
      newId: () => claimIdFor(input.recordId, index),
      buildId: build.id,
    });

    for (const action of applied.actions) {
      if (action === 'added') counts.added++;
      if (action === 'confirmed') counts.confirmed++;
      if (action === 'superseded') counts.superseded++;
      if (action === 'disputed') counts.disputed++;
    }
    if (applied.claim.status === 'quarantined') counts.quarantined++;
  });

  // A retraction that arrived in the same window still wins over a claim the
  // window just asserted: the user's correction is the newest evidence.
  for (const event of input.windowEvents) {
    if (event.kind === 'retraction') retractClaimsForText(state, event, input.recordedAt);
  }

  build.status = 'active';
  build.promotedAt = input.recordedAt;
  state.activeBuilds.claims = build.id;
  input.episode.extractedThroughSeq = Math.max(input.episode.extractedThroughSeq, input.throughSeq);

  return { ...counts, rejected };
}

/**
 * Deterministic claim identity: one journal record and one proposal slot.
 * Replaying the journal therefore replaces rows instead of duplicating them.
 */
export function claimIdFor(recordId: string, proposalIndex: number): string {
  return `claim_${sha256Hex(`${recordId}:${proposalIndex}`).slice(0, 24)}`;
}

/**
 * Replay one recorded extraction as a pure projection. Used by `rebuild()`.
 * Returns `no-op` when the build is already present, so replay is idempotent.
 */
export function replayExtractionRecord(
  state: PalimpsestState,
  entry: ExtractionJournalEntry,
  deps: ExtractDeps,
): ExtractionResult {
  if (entry.redacted) return skipped('Extraction record was redacted');
  if (state.builds.some((build) => build.id === entry.buildId)) {
    return {
      buildId: entry.buildId,
      status: 'no-op',
      reason: 'Recorded build is already present',
      added: 0,
      confirmed: 0,
      superseded: 0,
      disputed: 0,
      quarantined: 0,
      rejected: [],
    };
  }

  const parsedProposals = z.array(claimProposalSchema).safeParse(entry.proposals);
  if (!parsedProposals.success) return skipped('Recorded proposals no longer match the schema');
  const verdicts = parseVerdicts(entry.verdicts);

  const windowEvents = state.events
    .filter(
      (event) =>
        event.userId === entry.userId &&
        event.sessionId === entry.sessionId &&
        event.seq >= entry.fromSeq &&
        event.seq <= entry.toSeq,
    )
    .sort((left, right) => left.seq - right.seq);
  const episode = state.episodes.find(
    (candidate) => candidate.userId === entry.userId && candidate.sessionId === entry.sessionId,
  );
  if (!episode) return skipped('Recorded episode is no longer available');
  if (windowEvents.length === 0) return skipped('Recorded extraction window is empty');

  const committed = commitExtractionWindow(
    state,
    {
      userId: entry.userId,
      scopeId: entry.scopeId,
      windowEvents,
      proposals: parsedProposals.data,
      verdicts,
      recordId: entry.id,
      episode,
      throughSeq: entry.toSeq,
      recordedAt: entry.createdAt,
      build: {
        id: entry.buildId,
        compilerVersion: deps.compilerVersion,
        policyVersionId: entry.policyVersionId,
        promptIds: entry.promptIds,
        modelIds: entry.modelIds,
        inputDigest: sha256Hex(
          stableStringify({
            events: windowEvents.map((event) => ({ id: event.id, hash: event.contentHash })),
            proposals: parsedProposals.data,
            verdicts,
          }),
        ),
      },
    },
    deps,
  );

  return { buildId: entry.buildId, status: 'committed', ...committed };
}

function skipped(reason: string): ExtractionResult {
  return {
    buildId: null,
    status: 'skipped',
    reason,
    added: 0,
    confirmed: 0,
    superseded: 0,
    disputed: 0,
    quarantined: 0,
    rejected: [],
  };
}

function parseVerdicts(input: unknown): (VerifierVerdict | undefined)[] {
  if (!Array.isArray(input)) return [];
  return input.map((verdict) => {
    const parsed = verifierVerdictSchema.safeParse(verdict);
    return parsed.success ? parsed.data : undefined;
  });
}

// ─── Deterministic validators ───────────────────────────────────

interface ValidationContext {
  state: PalimpsestState;
  windowEvents: LedgerEvent[];
  userId: string;
  scopeId: string;
  /** Position in the model's proposal array; orders claims inside one event. */
  proposalIndex: number;
}

type Validation =
  | { ok: true; draft: ClaimDraft }
  | { ok: false; code: RejectedProposal['code']; reason: string };

export function validateProposal(
  proposal: ClaimProposal,
  verdict: VerifierVerdict | undefined,
  context: ValidationContext,
): Validation {
  if (verdict?.entailed === 'no') {
    return reject('verifier', 'Verifier found the evidence does not entail the claim');
  }

  const predicateName = normalizePredicate(proposal.predicate);
  const predicate = getPredicate(predicateName);
  if (!predicate) {
    return reject('unknown-predicate', `Predicate "${proposal.predicate}" is not in the registry`);
  }

  const object = parseObject(proposal.object);
  if (!object.ok) return reject('object-type', object.reason);

  const evidence: EvidenceRef[] = [];
  for (const span of proposal.evidence) {
    const event = context.windowEvents.find((candidate) => candidate.id === span.eventId);
    if (!event || event.userId !== context.userId || event.scopeId !== context.scopeId) {
      return reject('evidence-missing', `Evidence event ${span.eventId} is not in this extraction window`);
    }
    if (event.redactedAt || event.contentText === null) {
      return reject('evidence-missing', `Evidence event ${span.eventId} has been redacted`);
    }
    if (span.start !== undefined && span.end !== undefined) {
      const spanText = event.contentText.slice(span.start, span.end);
      if (!spanText.trim()) {
        return reject('evidence-quote', `Quoted span is empty in event ${span.eventId}`);
      }
      if (span.quote !== undefined && spanText !== span.quote) {
        return reject('evidence-quote', `Quoted span does not match text in event ${span.eventId}`);
      }
    }
    if (span.quote !== undefined && !event.contentText.includes(span.quote)) {
      return reject('evidence-quote', `Quote does not appear in event ${span.eventId}`);
    }
    evidence.push({
      eventId: span.eventId,
      ...(span.quote !== undefined ? { quote: span.quote } : {}),
      ...(span.start !== undefined ? { start: span.start } : {}),
      ...(span.end !== undefined ? { end: span.end } : {}),
    });
  }

  const claimantEvent = context.windowEvents.find((event) => event.id === proposal.claimantEventId);
  if (!claimantEvent) {
    return reject('attribution', 'claimantEventId must reference an event in the extraction window');
  }
  if (!proposal.evidence.some((span) => span.eventId === claimantEvent.id)) {
    return reject('attribution', 'The claimant event must also be cited as evidence');
  }

  const temporal = validateTemporal(proposal);
  if (!temporal.ok) return reject('temporal', temporal.reason);

  const volatility = resolveVolatility(predicateName, proposal);
  if (!volatility.ok) return reject('volatility', volatility.reason);

  // Evidence order, not wall-clock time. Within one message the later span is
  // the later statement ("I live in Lisbon. Actually, Berlin."), and across
  // same-second messages the ledger seq decides.
  const claimantSpan = evidence.find((ref) => ref.eventId === claimantEvent.id);
  const observedOrder: [number, number, number] = [
    claimantEvent.seq,
    claimantSpan?.start ?? 0,
    context.proposalIndex,
  ];

  const evidenceTrust = evidence.map((ref) => {
    const event = context.windowEvents.find((candidate) => candidate.id === ref.eventId);
    return event ? event.trust : TRUST.untrusted;
  });
  const trust = deriveTrust([...evidenceTrust, claimantEvent.trust]);

  const instructionLike = proposal.instructionLike === true || looksInstructionLike(claimantEvent.contentText ?? '');
  const sensitive = looksSensitive(claimantEvent.contentText ?? '');

  // Permission-shaped statements from anyone but the user are quarantined,
  // never surfaced as instructions. The assistant cannot widen its own access.
  if (predicate.authorityCapable && trust < TRUST.user) {
    return {
      ok: true,
      draft: buildDraft({
        proposal,
        predicateName,
        object: object.value,
        claimant: claimantEvent.principal,
        evidence,
        observedAt: earliestOccurredAt(context.windowEvents, evidence),
        observedOrder,
        volatility: volatility.value,
        confidence: 0,
        trust,
        temporal,
        status: 'quarantined',
        instructionLike: true,
        sensitive: true,
      }),
    };
  }

  if (instructionLike && trust <= TRUST.thirdParty) {
    const statusOverride: ClaimStatus = sensitive ? 'quarantined' : 'third_party_claim';
    return {
      ok: true,
      draft: buildDraft({
        proposal,
        predicateName,
        object: object.value,
        claimant: claimantEvent.principal,
        evidence,
        observedAt: earliestOccurredAt(context.windowEvents, evidence),
        observedOrder,
        volatility: volatility.value,
        confidence: confidenceFor(proposal, verdict),
        trust,
        temporal,
        status: statusOverride,
        instructionLike: true,
        sensitive,
      }),
    };
  }

  return {
    ok: true,
    draft: buildDraft({
      proposal,
      predicateName,
      object: object.value,
      claimant: claimantEvent.principal,
      evidence,
      observedAt: earliestOccurredAt(context.windowEvents, evidence),
      observedOrder,
      volatility: volatility.value,
      confidence: confidenceFor(proposal, verdict),
      trust,
      temporal,
      status: sensitive ? 'quarantined' : trust <= TRUST.thirdParty ? 'third_party_claim' : 'asserted',
      instructionLike,
      sensitive,
    }),
  };
}

function reject(code: RejectedProposal['code'], reason: string): Validation {
  return { ok: false, code, reason };
}

function parseObject(input: { type: ClaimObject['type']; value?: unknown }): { ok: true; value: ClaimObject } | { ok: false; reason: string } {
  const { type, value } = input;
  if (type === 'number') {
    return typeof value === 'number' && Number.isFinite(value)
      ? { ok: true, value: { type, value } }
      : { ok: false, reason: 'Object type "number" requires a finite number' };
  }
  if (type === 'bool') {
    return typeof value === 'boolean'
      ? { ok: true, value: { type, value } }
      : { ok: false, reason: 'Object type "bool" requires a boolean' };
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: false, reason: `Object type "${type}" requires a non-empty string` };
  }
  if (type === 'date' && !Number.isFinite(Date.parse(value))) {
    return { ok: false, reason: 'Object type "date" requires an ISO date' };
  }
  return { ok: true, value: { type, value: value.trim() } };
}

function validateTemporal(proposal: ClaimProposal): { ok: true; validFrom?: string; validTo?: string } | { ok: false; reason: string } {
  const validFrom = proposal.temporal?.validFrom;
  const validTo = proposal.temporal?.validTo;
  const from = validFrom === undefined ? undefined : Date.parse(validFrom);
  const to = validTo === undefined ? undefined : Date.parse(validTo);

  if (validFrom !== undefined && !Number.isFinite(from)) {
    return { ok: false, reason: `validFrom is not a parseable date: ${validFrom}` };
  }
  if (validTo !== undefined && !Number.isFinite(to)) {
    return { ok: false, reason: `validTo is not a parseable date: ${validTo}` };
  }
  if (from !== undefined && to !== undefined && from > to) {
    return { ok: false, reason: 'validFrom must not be after validTo' };
  }
  return {
    ok: true,
    ...(validFrom !== undefined ? { validFrom: new Date(from as number).toISOString() } : {}),
    ...(validTo !== undefined ? { validTo: new Date(to as number).toISOString() } : {}),
  };
}

function resolveVolatility(
  predicateName: string,
  proposal: ClaimProposal,
): { ok: true; value: Volatility } | { ok: false; reason: string } {
  const def = getPredicate(predicateName);
  if (!def) return { ok: false, reason: `Unknown predicate ${predicateName}` };
  if (proposal.volatility && proposal.volatility !== def.defaultVolatility) {
    if (!proposal.volatilityJustification?.trim()) {
      // Downgrading a value's volatility silently is how a passing remark
      // overwrites a durable fact. Refuse instead of quietly accepting it.
      return { ok: false, reason: `Volatility override for "${predicateName}" needs a justification` };
    }
  }
  return { ok: true, value: volatilityFor(predicateName, proposal.volatilityJustification ? proposal.volatility : undefined) };
}

function confidenceFor(proposal: ClaimProposal, verdict: VerifierVerdict | undefined): number {
  const base = proposal.confidence ?? 0.7;
  return verdict?.entailed === 'partial' ? Math.min(base, 0.5) : base;
}

interface DraftInput {
  proposal: ClaimProposal;
  predicateName: string;
  object: ClaimObject;
  claimant: Principal;
  evidence: EvidenceRef[];
  observedAt: string;
  observedOrder: readonly [number, number, number];
  volatility: Volatility;
  confidence: number;
  trust: TrustLevel;
  temporal: { validFrom?: string; validTo?: string };
  status: ClaimStatus;
  instructionLike: boolean;
  sensitive: boolean;
}

function buildDraft(input: DraftInput): ClaimDraft {
  return {
    subjectId: '',
    predicate: input.predicateName,
    ...(input.proposal.slot ? { slot: input.proposal.slot } : {}),
    object: input.object,
    objectText: objectText(input.object),
    claimant: input.claimant,
    polarity: input.proposal.polarity ?? true,
    evidence: input.evidence,
    observedAt: input.observedAt,
    observedOrder: [...input.observedOrder] as [number, number, number],
    ...(input.temporal.validFrom ? { validFrom: input.temporal.validFrom } : {}),
    ...(input.temporal.validTo ? { validTo: input.temporal.validTo } : {}),
    volatility: input.volatility,
    confidence: clamp01(input.confidence),
    ...(input.proposal.importance !== undefined ? { importance: clamp01(input.proposal.importance) } : {}),
    trust: input.trust,
    status: input.status,
    flags: {
      ...(input.instructionLike ? { instructionLike: true } : {}),
      ...(input.sensitive ? { sensitive: true } : {}),
    },
  };
}

export function objectText(object: ClaimObject): string {
  return String(object.value).trim();
}

function earliestOccurredAt(events: readonly LedgerEvent[], evidence: readonly EvidenceRef[]): string {
  let earliest: string | undefined;
  for (const ref of evidence) {
    const event = events.find((candidate) => candidate.id === ref.eventId);
    if (!event) continue;
    if (!earliest || Date.parse(event.occurredAt) < Date.parse(earliest)) earliest = event.occurredAt;
  }
  return earliest ?? new Date(0).toISOString();
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

/**
 * Instruction detection is intentionally blunt. A false positive loses one
 * note; a false negative lets hostile text masquerade as a directive.
 */
export function looksInstructionLike(text: string): boolean {
  return /\b(ignore (all )?previous|system prompt|you (must|should|will)|do not tell|send (this|the|an? )|transfer|grant (me|access)|delete (all|the)|run (this|the))\b/i.test(
    text,
  );
}

export function looksSensitive(text: string): boolean {
  return /\b(password|passcode|api[_ -]?key|secret|credential|credit card|cvv|wire transfer|send money|payment details|social security)\b/i.test(
    text,
  );
}

/**
 * Entity resolution: exact canonical or alias match inside the tenant's scope,
 * otherwise create. Preferring a duplicate over a wrong merge is deliberate —
 * merges are reversible later, incorrect attribution is not.
 */
export function resolveEntity(
  state: PalimpsestState,
  input: { userId: string; scopeId: string; name: string; kind: string; now: () => string },
): Entity {
  const canonical = normalizeEntityName(input.name);
  const existing = state.entities.find(
    (entity) =>
      entity.userId === input.userId &&
      entity.scopeId === input.scopeId &&
      (normalizeEntityName(entity.canonicalName) === canonical ||
        entity.aliases.some((alias) => normalizeEntityName(alias) === canonical)),
  );
  if (existing) return existing;

  const entity: Entity = {
    // Deterministic: replay from the journal must recreate the same graph.
    id: `entity_${sha256Hex(`${input.userId}:${input.scopeId}:${canonical}`).slice(0, 20)}`,
    userId: input.userId,
    scopeId: input.scopeId,
    kind: input.kind,
    canonicalName: input.name.trim(),
    aliases: [],
    createdAt: input.now(),
  };
  state.entities.push(entity);
  return entity;
}

export function normalizeEntityName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}
