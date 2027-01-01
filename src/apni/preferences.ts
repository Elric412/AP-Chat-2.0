/**
 * User intelligence: contextual preference beliefs.
 *
 * A preference is a belief with provenance, scope, confidence and a revision
 * history — never a fact about a person. Two rules shape every function here:
 *
 *  1. Explicit instructions outrank anything inferred. A learned belief can
 *     strengthen a hypothesis; it can never silently replace what the user said.
 *  2. A missing observation is not negative evidence. Confidence only moves
 *     when something was actually observed.
 */

import {
  FREE_TEXT_DIMENSIONS,
  PREFERENCE_DIMENSIONS,
  PREFERENCE_TIER_RANK,
  PREFERENCE_VALUES,
  type BeliefRevision,
  type BeliefScope,
  type PreferenceBelief,
  type PreferenceDimension,
  type PreferenceOrigin,
  type PreferenceQuery,
  type PreferenceTier,
  type ResolvedPreference,
} from './types';
import { clamp01, contentId, decay, round } from './util';
import type { LearningPolicy } from './types';

export interface ScopeMatchResult {
  readonly match: 'exact' | 'partial' | 'global';
  readonly specificity: number;
}

/**
 * A belief applies when it agrees with the query on every field it declares.
 * A belief that declares nothing is global and applies everywhere.
 */
export function matchScope(belief: BeliefScope, query: BeliefScope): ScopeMatchResult | null {
  let declared = 0;
  let agreed = 0;
  const fields: (keyof BeliefScope)[] = ['taskType', 'projectId', 'interactionMode', 'executionStage'];
  for (const field of fields) {
    const wanted = belief[field];
    if (wanted === null) continue;
    declared += 1;
    if (query[field] === wanted) agreed += 1;
  }
  if (agreed !== declared) return null;
  if (declared === 0) return { match: 'global', specificity: 0 };
  const queried = fields.filter((field) => query[field] !== null).length;
  return {
    match: declared >= queried ? 'exact' : 'partial',
    specificity: declared,
  };
}

/** Canonicalise a value to the dimension's vocabulary. Free text passes through. */
export function normalizePreferenceValue(dimension: PreferenceDimension, raw: string): string | null {
  const text = raw.trim().toLowerCase().replace(/\s+/g, '_');
  if (text.length === 0) return null;
  if (FREE_TEXT_DIMENSIONS.has(dimension)) return raw.trim();
  const allowed = PREFERENCE_VALUES[dimension];
  if (!allowed) return null;
  if (allowed.includes(text)) return text;
  const spaced = text.replace(/_/g, ' ');
  return allowed.find((value) => value.replace(/_/g, ' ') === spaced) ?? null;
}

export function beliefKey(ownerId: string, dimension: PreferenceDimension, scope: BeliefScope): string {
  return contentId(
    'belief',
    ownerId,
    dimension,
    scope.taskType ?? '-',
    scope.projectId ?? '-',
    scope.interactionMode ?? '-',
    scope.executionStage ?? '-',
  );
}

// ── Explicit instruction parsing ─────────────────────────────────────────

export interface ExtractedPreference {
  readonly dimension: PreferenceDimension;
  readonly value: string;
  /** The user's own words. Stored as evidence so the belief is explainable. */
  readonly quote: string;
  readonly confidence: number;
}

interface Rule {
  readonly dimension: PreferenceDimension;
  readonly value: string;
  readonly pattern: RegExp;
  /** A hint that makes a generic phrasing ("be concise") explicit. */
  readonly requiresHint?: boolean;
}

const EXPLICIT_HINT = /\b(always|never|from now on|going forward|prefer|i want|please use|don't|do not|stop|keep|make sure|for (this|all) (project|task|conversation)|remember to)\b/i;

/**
 * Deterministic, narrow extraction of explicit preferences.
 *
 * This is intentionally not an LLM: an explicit instruction is high-authority
 * evidence, so a parser that hallucinates one is worse than a parser that
 * misses a phrasing. A miss leaves the belief unlearned, not wrong.
 */
const NEGATION_PREFIX = /\b(?:don'?t|do not|never|avoid|stop|not|no longer|instead of|rather than|quit|skip)\s+(?:(?:being|be|giving|give|using|use|making|make|writing|write|adding|add|asking|ask|want|need|doing|do)\s+)?(?:(?:me|it|us)\s+)?(?:(?:a|an|the|any|some)\s+)?$/i;

const RULES: readonly Rule[] = [
  { dimension: 'detail_level', value: 'exhaustive', pattern: /\b(extremely detailed|exhaustive|every detail|comprehensive breakdown)\b/i, requiresHint: true },
  { dimension: 'detail_level', value: 'detailed', pattern: /\b(detailed|in depth|in-depth|thorough) (explanations?|answers?|breakdown|responses?)\b|\bexplain (everything|in detail)\b|\bdeep dive\b/i, requiresHint: true },
  { dimension: 'detail_level', value: 'concise', pattern: /\b(concise|brief|short) (answers?|responses?|explanations?|replies)\b|\bbe concise\b|\bkeep (it|answers?|responses?|replies) (short|brief|concise)\b/i, requiresHint: false },
  { dimension: 'conciseness', value: 'terse', pattern: /\b(as short as possible|one line|single paragraph|tl;?dr|no fluff|zero fluff|cut the (preamble|intro|filler))\b/i, requiresHint: true },
  { dimension: 'explanation_style', value: 'step_by_step', pattern: /\b(step[- ]by[- ]step|walk me through)\b/i, requiresHint: true },
  { dimension: 'explanation_style', value: 'examples_first', pattern: /\b(show (me )?(an )?example first|examples? first|lead with (an )?example|code example first)\b/i, requiresHint: true },
  { dimension: 'explanation_style', value: 'conceptual', pattern: /\b(concept first|high[- ]level first|explain the (concept|idea) first)\b/i, requiresHint: true },
  { dimension: 'technical_depth', value: 'expert', pattern: /\b(assume i( a|')?m (an )?expert|expert[- ]level|no basics|skip the basics)\b/i, requiresHint: true },
  { dimension: 'technical_depth', value: 'deep', pattern: /\b(implementation details|go deep|under the hood)\b/i, requiresHint: true },
  { dimension: 'technical_depth', value: 'surface', pattern: /\b(keep it simple|no jargon|explain like i( a|')?m (five|new)|eli5|plain english)\b/i, requiresHint: true },
  { dimension: 'tone', value: 'formal', pattern: /\b(formal|professional) (tone|language)\b|\bbe formal\b/i, requiresHint: false },
  { dimension: 'tone', value: 'casual', pattern: /\b(casual|relaxed|conversational) (tone|language)\b|\bbe casual\b/i, requiresHint: false },
  { dimension: 'tone', value: 'neutral', pattern: /\b(no emojis?|without emojis?|avoid emojis?)\b/i, requiresHint: false },
  { dimension: 'output_structure', value: 'bullets', pattern: /\b(bullet points?|bulleted list|use bullets)\b/i, requiresHint: true },
  { dimension: 'output_structure', value: 'headings', pattern: /\b(use headings|with headings|sectioned)\b/i, requiresHint: true },
  { dimension: 'output_structure', value: 'tables', pattern: /\b(in a table|use tables?|markdown table|tabular format)\b/i, requiresHint: true },
  { dimension: 'output_structure', value: 'prose', pattern: /\b(in prose|plain paragraphs|no bullets)\b/i, requiresHint: true },
  { dimension: 'clarification_frequency', value: 'never', pattern: /\b(don'?t ask( me)? (questions|for clarification)|no clarifying questions?|stop asking)\b/i, requiresHint: false },
  { dimension: 'clarification_frequency', value: 'when_blocking', pattern: /\b(only ask (if|when) (you('re| are) )?(blocked|stuck)|ask only when necessary|ask only when blocking)\b/i, requiresHint: true },
  { dimension: 'clarification_frequency', value: 'often', pattern: /\b(ask (me )?(before|first)|check with me first|confirm before)\b/i, requiresHint: true },
  { dimension: 'progress_updates', value: 'frequent', pattern: /\b(keep me updated|progress updates?|tell me (what|as) you('re| are) doing)\b/i, requiresHint: true },
  { dimension: 'progress_updates', value: 'none', pattern: /\b(no progress updates?|don'?t narrate|skip the running commentary)\b/i, requiresHint: false },
  { dimension: 'explore_alternatives', value: 'always', pattern: /\b(always (give|show|offer) (me )?(options|alternatives)|compare (the )?options)\b/i, requiresHint: true },
  { dimension: 'planning_preference', value: 'detailed_plan', pattern: /\b(plan (first|before)|give me a plan|outline the plan|detailed plan)\b/i, requiresHint: true },
  { dimension: 'planning_preference', value: 'no_plan', pattern: /\b(skip the plan|no plan|just do it)\b/i, requiresHint: true },
  { dimension: 'independent_execution', value: 'execute_within_scope', pattern: /\b(just (do|make) (it|the change)|go ahead and (do|implement)|don'?t wait for approval|work autonomously)\b/i, requiresHint: true },
  { dimension: 'independent_execution', value: 'ask_first', pattern: /\b(ask before (you )?(change|edit|write|run)|check before (changing|editing)|don'?t change anything without asking)\b/i, requiresHint: true },
  { dimension: 'verification_expectations', value: 'always', pattern: /\b(always (run|add) (the )?tests?|verify (everything|every change)|test (it )?before (you )?(say|claim)|never skip verification)\b/i, requiresHint: true },
  { dimension: 'verification_expectations', value: 'none', pattern: /\b(no (need to|need for) tests?|skip (the )?tests?)\b/i, requiresHint: true },
  { dimension: 'checkpoints', value: 'every_stage', pattern: /\b(checkpoint (at )?every (stage|step)|pause (at|after) each step)\b/i, requiresHint: true },
  { dimension: 'delivery_style', value: 'summary_first', pattern: /\b(summary first|lead with (a|the) summary|bottom line up front|bluf)\b/i, requiresHint: true },
  { dimension: 'coding_approach', value: 'test_first', pattern: /\b(test[- ]driven|tdd|write (the )?(unit )?tests? first)\b/i, requiresHint: true },
  { dimension: 'coding_approach', value: 'minimal_diff', pattern: /\b(minimal (diff|change|edits?)|smallest (possible )?change|don'?t refactor)\b/i, requiresHint: true },
  { dimension: 'coding_approach', value: 'refactor_first', pattern: /\b(refactor first|clean up first|restructure first)\b/i, requiresHint: true },
  { dimension: 'research_methodology', value: 'primary_sources', pattern: /\b(primary sources?|cite (your )?sources|with citations?|primary docs)\b/i, requiresHint: true },
  { dimension: 'debugging_preference', value: 'reproduce_first', pattern: /\b(reproduce (it )?first|write a failing test first|debug by reproducing)\b/i, requiresHint: true },
  { dimension: 'design_preference', value: 'minimal', pattern: /\b(minimal (design|ui)|less (visual )?noise|keep the ui clean)\b/i, requiresHint: true },
  { dimension: 'design_preference', value: 'systematic', pattern: /\b(use (the )?design (system|tokens)|follow the design system)\b/i, requiresHint: true },
  { dimension: 'proactive_assistance', value: 'silent', pattern: /\b(no (suggestions|proactive (help|suggestions))|don'?t suggest)\b/i, requiresHint: false },
  { dimension: 'proactive_assistance', value: 'important_only', pattern: /\b(only (tell|suggest|interrupt) me (if|when) (it('s| is) )?important)\b/i, requiresHint: true },
  { dimension: 'delegation', value: 'none', pattern: /\b(no (sub-?agents?|delegation)|do it yourself)\b/i, requiresHint: true },
  { dimension: 'delegation', value: 'when_parallel', pattern: /\b(use (sub-?agents?|parallel agents?) when)\b/i, requiresHint: true },
];

const MAX_QUOTE = 240;

const NEGATIVE_RULE_VALUES = new Set(['never', 'none', 'no_plan', 'minimal_diff', 'silent', 'neutral']);

function isRuleNegated(text: string, matchIndex: number, rule: Rule): boolean {
  // Rules whose own pattern already encodes negation ("don't ask", "no emojis") must not be filtered out.
  if (NEGATIVE_RULE_VALUES.has(rule.value) || /^(no |don'?t |never |avoid |stop |skip )/i.test(text.slice(matchIndex, matchIndex + 12))) {
    return false;
  }
  const before = text.slice(Math.max(0, matchIndex - 28), matchIndex);
  return NEGATION_PREFIX.test(before);
}

/**
 * Phrases that tell the system the *previous* answer was wrong. Deliberately
 * narrow: a new request, a follow-up question or silence is not a correction.
 */
const CORRECTION_PATTERN = /^\s*(?:no[,.]?\s+(?:that('s| is) (?:wrong|incorrect|not right)|you('re| are) wrong)|that('s| is) (?:wrong|incorrect|not what i (?:asked|meant)|too (?:robotic|long|verbose|stiff|formal|literal))|wrong[,.]|incorrect[,.]|actually[,]? (?:i said|i meant|no)|not what i (?:asked|meant)|you('re| are) (?:wrong|being too (?:robotic|literal|verbose|formal))|you (?:didn'?t|did not) (?:do|follow|listen)|you sound like a robot|too robotic|talk (?:more )?naturally|be more natural|i (?:just )?wanted (?:a )?(?:discussion|conversation|to talk|chat)|don'?t (?:automatically )?execute when i (?:just )?ask|why did you (?:check|search|use|bring up) (?:my )?memory|irrelevant memory|wrong (?:perspective|skill)|stop doing that|redo (it|that)|try again)\b/i;

export function detectCorrection(text: string): boolean {
  return CORRECTION_PATTERN.test(text.slice(0, 200));
}

export function extractExplicitPreferences(text: string): ExtractedPreference[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  const hinted = EXPLICIT_HINT.test(trimmed);
  const found: ExtractedPreference[] = [];
  for (const rule of RULES) {
    if (rule.requiresHint === true && !hinted) continue;
    const match = rule.pattern.exec(trimmed);
    if (!match) continue;
    if (found.some((item) => item.dimension === rule.dimension)) continue;
    if (isRuleNegated(trimmed, match.index, rule)) continue;
    const start = Math.max(0, match.index - 40);
    const quote = trimmed.slice(start, Math.min(trimmed.length, match.index + match[0].length + 40)).slice(0, MAX_QUOTE);
    // Avoid recording a pure question ("should we use bullets?") as an explicit instruction.
    const looksLikeQuestion = /\?\s*$/.test(quote) && /^\s*(why|how|should|could|would|do you|can you|is it|are we)\b/i.test(trimmed);
    if (looksLikeQuestion && !/\b(always|from now on|going forward|prefer)\b/i.test(trimmed)) continue;
    found.push({
      dimension: rule.dimension,
      value: rule.value,
      quote,
      confidence: match[0].length > 0 && /\?/.test(quote) ? 0.5 : 0.9,
    });
  }
  return found;
}

// ── Belief updates ───────────────────────────────────────────────────────

export interface BeliefEvidence {
  readonly value: string;
  readonly origin: PreferenceOrigin;
  /** Evidence weight before authority multiplication. */
  readonly weight: number;
  readonly at: number;
  readonly evidenceId: string;
  readonly reason: string;
  /** Free-text fields keep the user's words; structured fields use tokens. */
  readonly raw?: string;
}

export function newBelief(
  ownerId: string,
  dimension: PreferenceDimension,
  scope: BeliefScope,
  evidence: BeliefEvidence,
  policy: LearningPolicy,
): PreferenceBelief {
  const value = FREE_TEXT_DIMENSIONS.has(dimension)
    ? (evidence.raw ?? evidence.value)
    : (normalizePreferenceValue(dimension, evidence.value) ?? evidence.value);
  const alpha = policy.priorAlpha + evidence.weight;
  const beta = policy.priorBeta;
  const confidence = round(alpha / (alpha + beta));
  const revision: BeliefRevision = {
    at: evidence.at,
    value,
    confidence,
    reason: evidence.reason,
    evidenceIds: [evidence.evidenceId],
    policyVersion: policy.version,
  };
  return {
    id: beliefKey(ownerId, dimension, scope),
    ownerId,
    dimension,
    value,
    scope,
    origin: evidence.origin,
    evidenceIds: [evidence.evidenceId],
    alpha,
    beta,
    confidence,
    sampleCount: 1,
    createdAt: evidence.at,
    updatedAt: evidence.at,
    lastValidatedAt: evidence.at,
    expiresAt: evidence.origin === 'explicit' ? null : evidence.at + policy.beliefHalfLifeDays * 2 * 86_400_000,
    status: evidence.origin === 'explicit' ? 'active' : 'candidate',
    supersededBy: null,
    disputedBy: [],
    revision: 1,
    history: [revision],
  };
}

export interface BeliefUpdate {
  readonly belief: PreferenceBelief;
  readonly outcome: 'strengthened' | 'contradicted' | 'superseded' | 'unchanged';
  readonly note: string;
}

/**
 * Apply one piece of evidence.
 *
 * - The same value adds support to the posterior.
 * - A different value adds a contradiction. One contradiction does not erase a
 *   belief; repeated contradictions dispute it, and the caller decides whether
 *   this is drift or a context-specific variant.
 * - Explicit evidence always wins at the same scope and supersedes the record.
 */
export function applyBeliefEvidence(
  belief: PreferenceBelief,
  evidence: BeliefEvidence,
  policy: LearningPolicy,
): BeliefUpdate {
  const candidate = FREE_TEXT_DIMENSIONS.has(belief.dimension)
    ? (evidence.raw ?? evidence.value)
    : (normalizePreferenceValue(belief.dimension, evidence.value) ?? evidence.value);

  if (candidate === belief.value) {
    const alpha = belief.alpha + evidence.weight;
    const confidence = round(alpha / (alpha + belief.beta));
    const sampleCount = belief.sampleCount + 1;
    const recovered = belief.status === 'disputed' && confidence >= policy.runtimeConfidence && sampleCount >= policy.activationSamples;
    const status = (belief.status === 'candidate' && sampleCount >= policy.activationSamples) || recovered
      ? 'active'
      : belief.status;
    const next: PreferenceBelief = {
      ...belief,
      alpha,
      beta: belief.beta,
      confidence,
      sampleCount,
      evidenceIds: [...new Set([...belief.evidenceIds, evidence.evidenceId])].slice(-40),
      updatedAt: evidence.at,
      lastValidatedAt: evidence.at,
      status,
      disputedBy: recovered ? [] : belief.disputedBy,
      revision: belief.revision + 1,
      history: [...belief.history, {
        at: evidence.at,
        value: belief.value,
        confidence,
        reason: evidence.reason,
        evidenceIds: [evidence.evidenceId],
        policyVersion: policy.version,
      }].slice(-30),
    };
    return { belief: next, outcome: 'strengthened', note: `supported ${belief.dimension}=${belief.value}` };
  }

  if (evidence.origin === 'explicit') {
    const alpha = policy.priorAlpha + evidence.weight;
    const confidence = round(alpha / (alpha + policy.priorBeta));
    const next: PreferenceBelief = {
      ...belief,
      value: candidate,
      origin: 'explicit',
      alpha,
      beta: policy.priorBeta,
      confidence,
      sampleCount: 1,
      evidenceIds: [...new Set([...belief.evidenceIds, evidence.evidenceId])].slice(-40),
      updatedAt: evidence.at,
      lastValidatedAt: evidence.at,
      expiresAt: null,
      status: 'active',
      supersededBy: null,
      disputedBy: [],
      revision: belief.revision + 1,
      history: [...belief.history, {
        at: evidence.at,
        value: candidate,
        confidence,
        reason: `explicit override: ${evidence.reason}`,
        evidenceIds: [evidence.evidenceId],
        policyVersion: policy.version,
      }].slice(-30),
    };
    return { belief: next, outcome: 'superseded', note: `explicit ${belief.dimension}=${candidate} replaces ${belief.value}` };
  }

  const beta = belief.beta + evidence.weight;
  const confidence = round(belief.alpha / (belief.alpha + beta));
  const disputeCount = belief.disputedBy.length + 1;
  const disputed = disputeCount >= policy.disputeThreshold;
  const next: PreferenceBelief = {
    ...belief,
    beta,
    confidence,
    evidenceIds: [...new Set([...belief.evidenceIds, evidence.evidenceId])].slice(-40),
    updatedAt: evidence.at,
    status: disputed ? 'disputed' : belief.status,
    disputedBy: [...new Set([...belief.disputedBy, candidate])].slice(-5),
    revision: belief.revision + 1,
    history: [...belief.history, {
      at: evidence.at,
      value: belief.value,
      confidence,
      reason: `contradicted by ${candidate}: ${evidence.reason}`,
      evidenceIds: [evidence.evidenceId],
      policyVersion: policy.version,
    }].slice(-30),
  };
  return { belief: next, outcome: 'contradicted', note: `${candidate} contradicts ${belief.value}` };
}

// ── Resolution ───────────────────────────────────────────────────────────

export interface ResolvePreferenceInput {
  readonly query: PreferenceQuery;
  readonly beliefs: readonly PreferenceBelief[];
  readonly policy: LearningPolicy;
  readonly disabledDimensions: readonly PreferenceDimension[];
}

function tierFor(belief: PreferenceBelief, policy: LearningPolicy): PreferenceTier {
  if (belief.origin === 'explicit') {
    return FREE_TEXT_DIMENSIONS.has(belief.dimension) ? 'explicit_instruction' : 'explicit_preference';
  }
  const validated = belief.confidence >= policy.runtimeConfidence
    && belief.sampleCount >= policy.activationSamples
    && belief.status === 'active';
  return validated ? 'validated_learned' : 'weak_inferred';
}

/**
 * Pick the winning belief for one dimension.
 *
 * Tie-breaks are explicit: tier, then confidence, then scope specificity, then
 * recency. A disputed belief never wins a runtime lever — it can only inform a
 * clarification prompt.
 */
export function resolvePreference(input: ResolvePreferenceInput): ResolvedPreference | null {
  const { query, beliefs, policy, disabledDimensions } = input;
  if (disabledDimensions.includes(query.dimension)) return null;
  const scored: { belief: PreferenceBelief; tier: PreferenceTier; match: ScopeMatchResult }[] = [];
  for (const belief of beliefs) {
    if (belief.dimension !== query.dimension) continue;
    if (belief.ownerId.length === 0) continue;
    if (belief.status === 'retracted' || belief.status === 'superseded') continue;
    if (belief.expiresAt !== null && belief.expiresAt <= query.at) continue;
    const match = matchScope(belief.scope, query.scope);
    if (match === null) continue;
    scored.push({ belief, tier: tierFor(belief, policy), match });
  }
  if (scored.length === 0) return null;

  const recency = (belief: PreferenceBelief): number => decay(query.at - belief.updatedAt, policy.beliefHalfLifeDays);
  scored.sort((a, b) => {
    const byTier = PREFERENCE_TIER_RANK[a.tier] - PREFERENCE_TIER_RANK[b.tier];
    if (byTier !== 0) return byTier;
    if (b.belief.confidence !== a.belief.confidence) return b.belief.confidence - a.belief.confidence;
    if (b.match.specificity !== a.match.specificity) return b.match.specificity - a.match.specificity;
    return recency(b.belief) - recency(a.belief);
  });
  const winner = scored[0];
  if (winner.tier === 'weak_inferred' && winner.belief.status === 'disputed') return null;
  return {
    dimension: query.dimension,
    value: winner.belief.value,
    tier: winner.tier,
    confidence: winner.belief.confidence,
    beliefId: winner.belief.id,
    beliefRevision: winner.belief.revision,
    scopeMatch: winner.match.match,
    why: `${winner.tier} from ${winner.belief.origin} belief ${winner.belief.id} (n=${winner.belief.sampleCount}, confidence ${winner.belief.confidence.toFixed(2)})`,
  };
}

export interface PreferenceResolutionTable {
  readonly resolved: readonly ResolvedPreference[];
  readonly unresolvedDimensions: readonly PreferenceDimension[];
}

export function resolvePreferences(
  query: PreferenceQuery,
  beliefs: readonly PreferenceBelief[],
  policy: LearningPolicy,
  disabledDimensions: readonly PreferenceDimension[] = [],
): PreferenceResolutionTable {
  const resolved: ResolvedPreference[] = [];
  const unresolved: PreferenceDimension[] = [];
  for (const dimension of PREFERENCE_DIMENSIONS) {
    const result = resolvePreference({
      query: { ...query, dimension },
      beliefs,
      policy,
      disabledDimensions,
    });
    if (result) resolved.push(result);
    else unresolved.push(dimension);
  }
  return { resolved, unresolvedDimensions: unresolved };
}

// ── Drift and conflict ───────────────────────────────────────────────────

export interface Observation {
  readonly value: string;
  readonly at: number;
  readonly evidenceId: string;
}

export interface DriftSignal {
  readonly drifted: boolean;
  readonly from: string;
  readonly to: string;
  readonly recentShare: number;
  readonly recentSamples: number;
  readonly reason: string;
}

/**
 * Change-point style drift check over one dimension's recent observations.
 *
 * Deliberately conservative: it needs a repeated, recent majority that differs
 * from the belief. One unusual request is not drift, and a user switching style
 * for a single task must not rewrite their global preference.
 */
export function detectDrift(
  belief: PreferenceBelief,
  observations: readonly Observation[],
  now: number,
  policy: LearningPolicy,
): DriftSignal {
  const windowMs = 30 * 86_400_000;
  const recent = observations.filter((item) => item.at <= now && now - item.at <= windowMs);
  const counts = new Map<string, number>();
  for (const item of recent) {
    const value = FREE_TEXT_DIMENSIONS.has(belief.dimension) ? item.value : (normalizePreferenceValue(belief.dimension, item.value) ?? item.value);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let topValue = belief.value;
  let topCount = 0;
  for (const [value, count] of counts) {
    if (count > topCount) {
      topValue = value;
      topCount = count;
    }
  }
  const share = recent.length === 0 ? 0 : topCount / recent.length;
  const drifted = topValue !== belief.value
    && recent.length >= policy.activationSamples
    && share >= 0.5 + policy.driftThreshold / 2;
  return {
    drifted,
    from: belief.value,
    to: topValue,
    recentShare: round(share),
    recentSamples: recent.length,
    reason: drifted
      ? `${topCount}/${recent.length} recent observations favour ${topValue} over ${belief.value}`
      : `no drift: ${topValue} at ${round(share)} of ${recent.length} recent observations`,
  };
}

/**
 * Derive real drift observations from a belief's revision history and matching
 * feedback events. Contradiction entries in history carry the rival value in
 * their reason field (`contradicted by <value>: ...`).
 */
export function extractDriftObservations(
  belief: PreferenceBelief,
  feedbackEvents: readonly {
    readonly at: number;
    readonly id: string;
    readonly targetIds: readonly string[];
    readonly payload: { readonly preferenceDimension: PreferenceDimension | null; readonly preferenceValue: string | null };
  }[],
): Observation[] {
  const seen = new Set<string>();
  const observations: Observation[] = [];
  for (const event of feedbackEvents) {
    if (event.payload.preferenceDimension !== belief.dimension) continue;
    if (event.payload.preferenceValue === null) continue;
    if (event.targetIds.length > 0 && !event.targetIds.includes(belief.id)) continue;
    const key = `${event.at}:${event.payload.preferenceValue}`;
    if (seen.has(key)) continue;
    seen.add(key);
    observations.push({ value: event.payload.preferenceValue, at: event.at, evidenceId: event.id });
  }
  for (const entry of belief.history) {
    const contra = /^contradicted by ([^:]+):/.exec(entry.reason);
    const value = contra ? contra[1].trim() : entry.value;
    const key = `${entry.at}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    observations.push({ value, at: entry.at, evidenceId: entry.evidenceIds[0] ?? belief.id });
  }
  return observations.sort((a, b) => a.at - b.at);
}

/** Group beliefs that disagree for one dimension and scope key. */
export interface PreferenceConflict {
  readonly dimension: PreferenceDimension;
  readonly scope: BeliefScope;
  readonly values: readonly string[];
  readonly beliefIds: readonly string[];
  readonly note: string;
}

export function findConflicts(beliefs: readonly PreferenceBelief[]): PreferenceConflict[] {
  const groups = new Map<string, PreferenceBelief[]>();
  for (const belief of beliefs) {
    if (belief.status === 'retracted' || belief.status === 'superseded') continue;
    const key = [belief.dimension, belief.scope.taskType ?? '-', belief.scope.projectId ?? '-', belief.scope.interactionMode ?? '-', belief.scope.executionStage ?? '-'].join('|');
    const list = groups.get(key) ?? [];
    list.push(belief);
    groups.set(key, list);
  }
  const conflicts: PreferenceConflict[] = [];
  for (const list of groups.values()) {
    const values = [...new Set(list.map((belief) => belief.value))];
    if (values.length < 2) continue;
    conflicts.push({
      dimension: list[0].dimension,
      scope: list[0].scope,
      values,
      beliefIds: list.map((belief) => belief.id),
      note: `Same dimension and scope has ${values.length} values; explicit evidence ranks first and disputed beliefs are excluded from runtime levers.`,
    });
  }
  return conflicts;
}

export function retractBelief(belief: PreferenceBelief, at: number, reason: string): PreferenceBelief {
  return {
    ...belief,
    status: 'retracted',
    confidence: 0,
    updatedAt: at,
    revision: belief.revision + 1,
    history: [...belief.history, {
      at,
      value: belief.value,
      confidence: 0,
      reason: `retracted: ${reason}`,
      evidenceIds: [],
      policyVersion: belief.history.at(-1)?.policyVersion ?? 1,
    }].slice(-30),
  };
}

/** A user correction is the strongest evidence, so it resets the posterior. */
export function correctBelief(
  belief: PreferenceBelief,
  value: string,
  at: number,
  policy: LearningPolicy,
  evidenceId: string,
): PreferenceBelief {
  const normalized = FREE_TEXT_DIMENSIONS.has(belief.dimension) ? value.trim() : (normalizePreferenceValue(belief.dimension, value) ?? value);
  const alpha = policy.priorAlpha + 6;
  const confidence = round(alpha / (alpha + policy.priorBeta));
  return {
    ...belief,
    value: normalized,
    origin: 'explicit',
    alpha,
    beta: policy.priorBeta,
    confidence,
    sampleCount: 1,
    status: 'active',
    disputedBy: [],
    supersededBy: null,
    expiresAt: null,
    updatedAt: at,
    lastValidatedAt: at,
    revision: belief.revision + 1,
    evidenceIds: [...new Set([...belief.evidenceIds, evidenceId])].slice(-40),
    history: [...belief.history, {
      at,
      value: normalized,
      confidence,
      reason: 'user correction',
      evidenceIds: [evidenceId],
      policyVersion: policy.version,
    }].slice(-30),
  };
}

/** Confidence is bounded below by evidence count, never inflated by silence. */
export function effectiveConfidence(belief: PreferenceBelief, at: number, policy: LearningPolicy): number {
  const freshness = decay(at - belief.updatedAt, policy.beliefHalfLifeDays);
  return round(clamp01(belief.confidence * (0.6 + 0.4 * freshness)));
}
