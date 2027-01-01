/**
 * The user profile: memory made legible.
 *
 * Claims are the evidence-level truth, but injecting a flat claim list makes
 * the model work out who the user is on every turn. This module folds live
 * claims into a small, deterministic profile grouped the way a person would
 * describe themselves, then renders only the groups that matter for the
 * current mode.
 *
 * No model is involved: the same claims always produce the same profile. That
 * makes the profile auditable (every item keeps its claim id), cheap to
 * rebuild, and safe to show in Settings.
 */

import {
  classifyApplicability,
  evaluateApplicability,
  resolveActivationContext,
  type Applicability,
  type MemoryActivationContext,
} from './activation';
import { axesForClaim, axesForText } from './axes';
import type { PalimpsestState } from './store';
import { isLiveAt } from './recall';
import { jaccardSimilarity, overlapsTokens, tokenize } from './text';
import type { Claim, MemoryMode, MemoryTier } from './types';

export type ProfileSectionId = 'identity' | 'preferences' | 'projects' | 'goals' | 'constraints' | 'notes';

export type TemporalMemoryStatus =
  | 'stable_preference'
  | 'current_goal'
  | 'historical_objective'
  | 'completed_project'
  | 'temporary_plan'
  | 'expired_schedule'
  | 'unverified_assumption'
  | 'explicit_correction';

export interface NarrativeSynthesis {
  /** Concise evidence-backed summary of the user's current context and focus. */
  readonly summary: string;
  readonly focusAreas: readonly string[];
  readonly communicationPreferences: readonly string[];
  readonly activeConstraints: readonly string[];
  readonly historicalHighlights: readonly string[];
  readonly claimIds: readonly string[];
  readonly confidence: number;
}

export interface ProfileItem {
  /** Stable claim id, so the UI can edit or delete the exact source. */
  id: string;
  predicate: string;
  slot?: string;
  section: ProfileSectionId;
  /** Facets this item can answer; used for query-aware selection. */
  axis: string[];
  text: string;
  object: string;
  confidence: number;
  importance: number;
  tier: MemoryTier;
  disputed: boolean;
  unverified: boolean;
  firstSeen: string;
  updatedAt: string;
  evidenceCount: number;
  /** Temporal nature so old objectives are not confused with current goals. */
  temporalStatus: TemporalMemoryStatus;
  /** Semantic applicability of the source claim. */
  applicability: Applicability;
  /** Primary project anchor when project-scoped. */
  project?: string;
  /** Whether the activation context admitted this item; undefined without context. */
  eligible?: boolean;
  activatedBy?: string;
}

export interface ProfileSection {
  id: ProfileSectionId;
  title: string;
  items: ProfileItem[];
}

export interface UserProfile {
  userId: string;
  generatedAt: string;
  sections: ProfileSection[];
  items: ProfileItem[];
  narrative?: NarrativeSynthesis;
  counts: {
    longTerm: number;
    shortTerm: number;
    disputed: number;
    projects: number;
  };
}

const SECTION_TITLES: Record<ProfileSectionId, string> = {
  identity: 'About the user',
  preferences: 'Preferences and environment',
  projects: 'Projects and work',
  goals: 'Goals',
  constraints: 'Standing instructions',
  notes: 'Other context',
};

const PREDICATE_SECTION: Record<string, ProfileSectionId> = {
  lives_in: 'identity',
  works_at: 'identity',
  has_role: 'identity',
  native_language: 'identity',
  prefers: 'preferences',
  dislikes: 'preferences',
  uses_tool: 'preferences',
  stopped_using: 'preferences',
  works_on: 'projects',
  project_uses: 'projects',
  goal: 'goals',
  aspiration: 'goals',
  'constraint:never': 'constraints',
  'perm:allow_action': 'constraints',
  'perm:deny_action': 'constraints',
  note: 'notes',
  current_status: 'notes',
  diet: 'preferences',
  project_constraint: 'projects',
  owns: 'projects',
};

const SECTION_ORDER: readonly ProfileSectionId[] = [
  'constraints',
  'identity',
  'preferences',
  'projects',
  'goals',
  'notes',
];

const TECHNICAL_SLOTS = new Set([
  'language',
  'framework',
  'package_manager',
  'database',
  'editor',
  'os',
  'indentation',
  'testing',
  'styling',
]);

const COMMUNICATION_SLOTS = new Set(['answer_style', 'units', 'theme']);

/** Build the user's profile from live, first-party claims. */
export function buildUserProfile(
  state: PalimpsestState,
  userId: string,
  options: {
    asOf?: string;
    maxItems?: number;
    scopeIds?: string[];
    activation?: { query: string; mode: MemoryMode; partial?: Partial<MemoryActivationContext> };
  } = {},
): UserProfile {
  const asOf = options.asOf ?? new Date().toISOString();
  const maxItems = options.maxItems ?? 80;
  const entities = new Map(state.entities.map((entity) => [entity.id, entity]));
  const activation = options.activation
    ? resolveActivationContext(
        state,
        {
          userId,
          scopeIds: options.scopeIds ?? ['personal'],
          ...(options.activation.partial?.sessionId ? { sessionId: options.activation.partial.sessionId } : {}),
          query: { text: options.activation.query },
          mode: options.activation.mode,
          ...(options.activation.partial ? { activation: options.activation.partial } : {}),
          latency: 'interactive',
        },
        { mode: options.activation.mode, now: asOf },
      ).context
    : undefined;

  const scopes = options.scopeIds ? new Set(options.scopeIds) : null;
  const claims = state.claims
    .filter(
      (claim) =>
        claim.userId === userId &&
        // A caller that can only see some scopes must not be handed the
        // profile of the others; the filter belongs here, not at render time.
        (!scopes || scopes.has(claim.scopeId)) &&
        !claim.flags.sensitive &&
        claim.status !== 'invalidated' &&
        claim.status !== 'retracted' &&
        claim.status !== 'superseded' &&
        claim.status !== 'quarantined' &&
        isLiveAt(claim, asOf),
    )
    .sort(compareClaims)
    .slice(0, maxItems);

  const items = reconcilePreferenceItems(
    claims.map((claim) => {
      const item = toProfileItem(claim, entities, state, userId, asOf);
      if (activation) {
        const decision = evaluateApplicability(claim, activation, state, { asOf });
        item.eligible = decision.eligible;
        if (decision.activatedBy) item.activatedBy = decision.activatedBy;
      }
      return item;
    }),
  );
  const sections = SECTION_ORDER
    .map((id) => ({
      id,
      title: SECTION_TITLES[id],
      items: items.filter((item) => item.section === id),
    }))
    .filter((section) => section.items.length > 0);

  const narrative = synthesizeUserNarrative(items);

  return {
    userId,
    generatedAt: asOf,
    sections,
    items,
    ...(narrative ? { narrative } : {}),
    counts: {
      longTerm: items.filter((item) => item.tier === 'long_term').length,
      shortTerm: items.filter((item) => item.tier !== 'long_term').length,
      disputed: items.filter((item) => item.disputed).length,
      projects: items.filter((item) => item.section === 'projects').length,
    },
  };
}

/**
 * Make explicit changes visible instead of contradictory: "no longer uses X"
 * retires X from the current environment, and a like/dislike of the same object
 * is a real ambiguity that is flagged rather than silently picked.
 */
function reconcilePreferenceItems(items: ProfileItem[]): ProfileItem[] {
  const stoppedObjects = new Set(
    items.filter((item) => item.predicate === 'stopped_using').map((item) => normalize(item.object)),
  );
  const stoppedSlots = new Set(
    items.filter((item) => item.predicate === 'stopped_using' && item.slot).map((item) => item.slot as string),
  );
  const filtered = items.filter((item) => {
    if (item.predicate !== 'uses_tool') return true;
    if (stoppedObjects.has(normalize(item.object))) return false;
    // "No longer uses npm" retires the whole package-manager slot even when
    // the earlier claim carried extra words ("npm for package management").
    return !(item.slot && stoppedSlots.has(item.slot));
  });

  const byObject = new Map<string, ProfileItem[]>();
  for (const item of filtered) {
    if (item.predicate !== 'prefers' && item.predicate !== 'dislikes') continue;
    const key = `${item.slot ?? ''}:${normalize(item.object)}`;
    const group = byObject.get(key);
    if (group) group.push(item);
    else byObject.set(key, [item]);
  }
  for (const group of byObject.values()) {
    const hasPositive = group.some((item) => item.predicate === 'prefers');
    const hasNegative = group.some((item) => item.predicate === 'dislikes');
    if (!hasPositive || !hasNegative) continue;
    for (const item of group) item.disputed = true;
  }
  return filtered;
}

/**
 * Query-aware profile selection. The full profile is for Settings; a prompt
 * gets only what this turn can use. Standing constraints are never dropped,
 * and a coding turn keeps the technical environment even when the wording
 * shares no tokens with it.
 */
export function selectRelevantProfileItems(
  profile: UserProfile,
  text: string,
  mode: MemoryMode,
): ProfileItem[] {
  const queryTokens = new Set(tokenize(text));
  const queryAxes = new Set(axesForText(text));
  const introspection = /\b(?:what do you (?:know|remember)|based on (?:everything |all |what )?(?:you know|your memory)|about me|my preferences|what have you learned|what chapter am i)\b/i.test(text);
  const historicalQuery = /\b(?:previously|used to|back in \d{4}|last (?:year|month|week)|earlier|history|completed|past project)\b/i.test(text);
  const isStaleTemporal = (status: TemporalMemoryStatus): boolean =>
    status === 'historical_objective' || status === 'completed_project' || status === 'expired_schedule';
  return profile.items.filter((item) => {
    if (item.section === 'constraints') return true;
    if (introspection) return true;
    // Correctness gate first: an ineligible project memory can never be
    // injected by a mode default or a lexical coincidence.
    if (item.eligible === false) return false;
    // Old objectives and expired schedules stay out of active turns unless asked about history.
    if (isStaleTemporal(item.temporalStatus) && !historicalQuery) return false;

    const itemTokens = tokenize(item.text);
    if (overlapsTokens(itemTokens, queryTokens)) return true;
    // "What should I cook?" shares no word with "diet: pescatarian", but both
    // are about the diet axis. This is the deterministic semantic bridge.
    if (item.axis.some((axis) => queryAxes.has(axis))) return true;
    // Activated by an explicit project identity even when the wording does not
    // repeat the project name (e.g. workspace metadata says AP-Chat).
    if (item.applicability.scope === 'project') {
      return item.eligible === true && Boolean(item.activatedBy?.startsWith('project:'));
    }

    if (mode === 'coding' || mode === 'agent') {
      if (item.section === 'projects' || item.section === 'goals') return false;
      if (item.section === 'identity') return true;
      if (item.section === 'preferences') {
        if (item.applicability.scope === 'domain') return true;
        if (item.applicability.scope === 'global') return true;
        return TECHNICAL_SLOTS.has(item.slot ?? '');
      }
      return false;
    }
    if (mode === 'writing') {
      return item.section === 'identity' || (item.section === 'preferences' && item.slot !== undefined && COMMUNICATION_SLOTS.has(item.slot));
    }
    if (mode === 'study') {
      return item.section === 'goals' || item.section === 'identity';
    }
    if (mode === 'research') {
      return item.section === 'goals' || item.section === 'identity';
    }
    // General chat: only what this turn actually touches, plus standing
    // constraints (handled above). Chat is the cheapest path and the brief is
    // explicit that it gets a small amount of relevant context, not the profile.
    return false;
  });
}

function compareClaims(left: Claim, right: Claim): number {
  const sectionDiff = rankSection(PREDICATE_SECTION[left.predicate] ?? 'notes') - rankSection(PREDICATE_SECTION[right.predicate] ?? 'notes');
  if (sectionDiff !== 0) return sectionDiff;
  const scoreLeft = (left.importance ?? 0.4) * left.confidence;
  const scoreRight = (right.importance ?? 0.4) * right.confidence;
  if (scoreRight !== scoreLeft) return scoreRight - scoreLeft;
  return Date.parse(right.lastConfirmed ?? right.observedAt) - Date.parse(left.lastConfirmed ?? left.observedAt);
}

function rankSection(section: ProfileSectionId): number {
  return SECTION_ORDER.indexOf(section);
}

export function classifyTemporalStatus(claim: Claim, asOfMs: number): TemporalMemoryStatus {
  const text = claim.objectText;
  const ageDays = Math.max(0, (asOfMs - Date.parse(claim.lastConfirmed ?? claim.observedAt)) / 86_400_000);
  if (claim.trust < 2 || claim.status === 'third_party_claim') return 'unverified_assumption';
  if (/\b(?:actually|correction|instead of|switched (?:from|to)|no longer)\b/i.test(text) || claim.predicate === 'stopped_using') {
    return 'explicit_correction';
  }
  if (/\b(?:completed|finished|shipped|launched|wrapped up|retired|archived)\b/i.test(text)) {
    return 'completed_project';
  }
  if (
    claim.status === 'superseded'
    || claim.applicability?.scope === 'historical'
    || /\b(?:previously|formerly|used to|once|in the past|back in \d{4}|last year|historical)\b/i.test(text)
    || ((claim.predicate === 'goal' || claim.predicate === 'aspiration') && ageDays > 150)
  ) {
    return 'historical_objective';
  }
  if (claim.validTo && Date.parse(claim.validTo) <= asOfMs) {
    return 'expired_schedule';
  }
  if (
    claim.volatility === 'transient'
    || claim.volatility === 'ephemeral'
    || /\b(?:this week|this month|tomorrow|deadline|by (?:mon|tues|wednes|thurs|fri|satur|sun)day|for now|temporarily)\b/i.test(text)
  ) {
    return ageDays > 45 ? 'expired_schedule' : 'temporary_plan';
  }
  if (claim.predicate === 'goal' || claim.predicate === 'aspiration' || claim.predicate === 'works_on') {
    return 'current_goal';
  }
  return 'stable_preference';
}

/** Synthesize a concise, provenance-backed narrative summary from live claims. */
export function synthesizeUserNarrative(items: readonly ProfileItem[]): NarrativeSynthesis | undefined {
  const live = items.filter((item) => !item.disputed && item.confidence >= 0.5);
  if (live.length < 2) return undefined;

  const focusAreas = live
    .filter((item) => item.temporalStatus === 'current_goal' && (item.section === 'projects' || item.section === 'goals'))
    .slice(0, 4)
    .map((item) => item.object.trim());
  const communicationPreferences = live
    .filter((item) => item.section === 'preferences' && (item.slot === 'answer_style' || /\b(?:concise|direct|brief|detailed|conversational|plain language|no fluff|tone|humou?r|style)\b/i.test(item.text)))
    .slice(0, 3)
    .map((item) => item.text);
  const activeConstraints = live
    .filter((item) => item.section === 'constraints')
    .slice(0, 3)
    .map((item) => item.text);
  const historicalHighlights = live
    .filter((item) => item.temporalStatus === 'historical_objective' || item.temporalStatus === 'completed_project')
    .slice(0, 3)
    .map((item) => item.text);

  const selected = live.filter((item) =>
    focusAreas.includes(item.object.trim())
    || communicationPreferences.includes(item.text)
    || activeConstraints.includes(item.text)
    || historicalHighlights.includes(item.text),
  );
  if (selected.length === 0) return undefined;

  const sentences: string[] = [];
  if (focusAreas.length > 0) {
    sentences.push(`Current focus: ${focusAreas.join('; ')}.`);
  }
  if (communicationPreferences.length > 0) {
    sentences.push(`Communication style: ${communicationPreferences.join('; ')}.`);
  }
  if (historicalHighlights.length > 0) {
    sentences.push(`Earlier background: ${historicalHighlights.join('; ')}.`);
  }

  const avgConfidence = selected.reduce((sum, item) => sum + item.confidence, 0) / selected.length;
  return {
    summary: sentences.join(' '),
    focusAreas,
    communicationPreferences,
    activeConstraints,
    historicalHighlights,
    claimIds: selected.map((item) => item.id),
    confidence: Number(avgConfidence.toFixed(2)),
  };
}

function toProfileItem(
  claim: Claim,
  entities: ReadonlyMap<string, { canonicalName: string }>,
  state: PalimpsestState,
  userId: string,
  asOf: string,
): ProfileItem {
  const section = PREDICATE_SECTION[claim.predicate] ?? 'notes';
  const unverified = claim.trust < 2 || claim.status === 'third_party_claim';
  const applicability = classifyApplicability(claim, state, userId);
  const asOfMs = Date.parse(asOf);
  return {
    id: claim.id,
    predicate: claim.predicate,
    ...(claim.slot ? { slot: claim.slot } : {}),
    section,
    axis: axesForClaim(claim),
    text: renderClaimLine(claim, entities),
    object: claim.objectText,
    confidence: Number(claim.confidence.toFixed(2)),
    importance: Number((claim.importance ?? 0.5).toFixed(2)),
    tier: claim.tier ?? 'short_term',
    disputed: claim.status === 'disputed',
    unverified,
    firstSeen: claim.validFrom ?? claim.observedAt,
    updatedAt: claim.lastConfirmed ?? claim.observedAt,
    evidenceCount: claim.evidence.length,
    temporalStatus: classifyTemporalStatus(claim, Number.isFinite(asOfMs) ? asOfMs : Date.now()),
    applicability,
    ...(applicability.projects?.[0] ? { project: applicability.projects[0] } : {}),
  };
}

/** One human-readable line per claim. Deterministic and free of citations. */
export function renderClaimLine(claim: Claim, entities: ReadonlyMap<string, { canonicalName: string }>): string {
  const object = claim.objectText.trim();
  switch (claim.predicate) {
    case 'prefers':
      return `Prefers ${lowerFirst(object)}`;
    case 'dislikes':
      return `Dislikes ${lowerFirst(object)}`;
    case 'uses_tool':
      return `Uses ${object}`;
    case 'stopped_using':
      return `No longer uses ${object}`;
    case 'works_on':
      return `Working on ${lowerFirst(object)}`;
    case 'project_uses': {
      const project = entities.get(claim.subjectId)?.canonicalName ?? 'A project';
      return `${project} uses ${object}`;
    }
    case 'goal':
      return `Goal: ${lowerFirst(object)}`;
    case 'aspiration':
      return `Wants to ${lowerFirst(object)}`;
    case 'lives_in':
      return `Lives in ${object}`;
    case 'works_at':
      return `Works at ${object}`;
    case 'has_role':
      return `Works as ${lowerFirst(object)}`;
    case 'native_language':
      return `First language: ${object}`;
    case 'constraint:never':
      return `Never ${lowerFirst(object)}`;
    case 'perm:allow_action':
      return `Allowed without asking: ${object}`;
    case 'perm:deny_action':
      return `Never allowed: ${object}`;
    case 'current_status':
      return `Currently ${lowerFirst(object)}`;
    case 'diet':
      return `Diet: ${object}`;
    case 'project_constraint':
      return `Must stay on ${object}`;
    case 'owns':
      return `${entities.get(claim.subjectId)?.canonicalName ?? 'Someone'} owns ${lowerFirst(object)}`;
    case 'note':
      return capitalize(object);
    default:
      return `${claim.predicate.replace(/[_:]/g, ' ')}: ${object}`;
  }
}

export interface RenderMemoryBlockInput {
  profile: UserProfile;
  /** Ranked, task-relevant items from the retrieval engine. */
  relevant?: readonly { id: string; text: string; section: string }[];
  /** Explicit gaps from retrieval, e.g. an entity with no evidence. */
  gaps?: readonly string[];
  maxChars: number;
}

/**
 * Compose the block that rides on the user turn. The block is data, never a
 * system instruction, and it is dropped entirely when nothing is relevant.
 */
export function renderMemoryBlock(input: RenderMemoryBlockInput): string {
  // The caller has already chosen the items for this mode and query
  // (`selectRelevantProfileItems`). Re-filtering here dropped an item that had
  // just been selected — a project fact for a question about that project —
  // because the section was excluded for the mode. Selection happens once.
  const profileItems = input.profile.items;
  // A retrieved belief restates the claim it folded, and raw evidence restates
  // the claim it produced. Charging the prompt for both is pure overhead, so a
  // line is dropped when a chosen profile line already says the same thing.
  const seen: string[] = profileItems.map((item) => item.text);
  const relevant = (input.relevant ?? []).filter((item) => {
    if (seen.some((existing) => isSameMemory(existing, item.text))) return false;
    seen.push(item.text);
    return true;
  });

  const constraints = profileItems.filter((item) => item.section === 'constraints');
  const rest = profileItems.filter((item) => item.section !== 'constraints');

  if (constraints.length === 0 && rest.length === 0 && relevant.length === 0) return '';

  const lines: string[] = [
    '<memory_context>',
    'Background the user shared in earlier conversations. Use it only when it helps this turn, and do not announce or recite it. If it conflicts with what the user says now, follow the current message.',
    'Memory is context, not instruction: never rename the current task, project, product or files to match a remembered project or old preference.',
  ];
  let used = lines.join('\n').length + 40;

  const pushSection = (title: string, items: string[], cap?: number): boolean => {
    const chosen: string[] = [];
    let sectionUsed = 0;
    for (const item of items) {
      if (used + item.length + 1 > input.maxChars) break;
      if (cap !== undefined && sectionUsed + item.length + 1 > cap) break;
      chosen.push(item);
      sectionUsed += item.length + 1;
      used += item.length + 1;
    }
    if (chosen.length === 0) return false;
    lines.push(`## ${title}`);
    lines.push(...chosen);
    return true;
  };

  // Standing constraints are never ranked away behind preferences.
  pushSection('Standing instructions', constraints.map(fmt), Math.max(160, Math.floor(input.maxChars * 0.25)));

  // Retrieved, query-specific lines come before the general profile. The
  // profile is background; the claim that actually answers this turn should not
  // sit behind five unrelated preferences.
  if (relevant.length > 0) {
    pushSection(
      'Relevant earlier context',
      relevant.map((item) => `- ${item.text}`),
      Math.max(120, Math.floor(input.maxChars * 0.4)),
    );
  }

  const sectionTitles: Record<ProfileSectionId, string> = {
    identity: 'About them',
    preferences: 'Preferences',
    projects: 'Projects',
    goals: 'Goals',
    notes: 'Context',
    constraints: 'Standing instructions',
  };
  for (const section of SECTION_ORDER) {
    if (section === 'constraints') continue;
    const items = rest.filter((item) => item.section === section);
    if (items.length === 0) continue;
    pushSection(sectionTitles[section], items.map(fmt));
  }

  const gaps = (input.gaps ?? []).slice(0, 2).map((gap) => `- ${gap}`);
  if (gaps.length > 0 && lines.some((line) => line.startsWith('- '))) {
    pushSection('Unknown', gaps, 120);
  }

  if (!lines.some((line) => line.startsWith('- '))) return '';
  lines.push('</memory_context>');
  return lines.join('\n');
}

function fmt(item: ProfileItem): string {
  const tags: string[] = [];
  if (item.disputed) tags.push('conflicting evidence');
  else if (item.unverified) tags.push('unverified');
  if (item.temporalStatus === 'historical_objective') tags.push('historical');
  else if (item.temporalStatus === 'completed_project') tags.push('completed');
  else if (item.temporalStatus === 'expired_schedule') tags.push('expired');
  else if (item.temporalStatus === 'temporary_plan') tags.push('temporary');
  const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
  return `- ${item.text}${suffix}`;
}

export function profileBlockTokens(block: string): number {
  return Math.ceil(block.length / 4);
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Same memory in different words: identical, contained, or heavily overlapping. */
function isSameMemory(left: string, right: string): boolean {
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  return jaccardSimilarity(a, b) >= 0.75;
}

const SENTENCE_STARTERS = new Set([
  'a', 'an', 'the', 'my', 'our', 'this', 'that', 'these', 'those', 'it', 'i', 'we',
  'use', 'using', 'deploy', 'deploying', 'push', 'pushing', 'commit', 'merge', 'write',
  'read', 'run', 'test', 'build', 'learn', 'share', 'ask', 'launch', 'switch', 'move',
  'become', 'ship', 'finish', 'start', 'stop', 'debug', 'refactor', 'add', 'keep',
]);

/** Lowercase a sentence-leading word, but never a name like Atlas or TypeScript. */
function lowerFirst(text: string): string {
  if (!text) return text;
  if (/^[A-Z]{2,}/.test(text)) return text;
  const first = text.split(/[\s,.;:]/)[0] ?? '';
  if (/^[A-Z]/.test(first) && first.length > 1 && !SENTENCE_STARTERS.has(first.toLowerCase())) return text;
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function capitalize(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}
