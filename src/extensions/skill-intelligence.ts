/**
 * Skill Intelligence Router (Router A).
 *
 * Procedural expertise, domain knowledge, workflows and supporting resources
 * are resolved here, independently from design systems. The router is
 * deterministic and provider-agnostic:
 *
 *   1. Explicit invocation is authoritative. A named skill (`/name`, `@name`,
 *      `$name`, `--skill "name"`, `/skill:name`, "use the X skill") is resolved
 *      exactly; an unavailable name is reported, never substituted.
 *   2. A `skills use/add/install ... --skill` command is command execution, not
 *      a topic for local skill routing.
 *   3. Hybrid retrieval combines exact resolution, BM25 lexical matching,
 *      semantic concept expansion, structured metadata and negative criteria.
 *      Retrieval only produces boosts; activation still needs a real signal.
 *   4. Composition, conflicts, ordering and budgets stay in `composeSkills`.
 *   5. An optional model reranker sees only a small candidate set and must
 *      return structured selections with evidence.
 */

import type { SkillCompositionPlan } from '../engine/skill-composer';
import type { SkillCompositionMeta } from '../types/skills';
import type {
  ExplicitSkillReference,
  SkillCandidateTrace,
  SkillInvocationPolicy,
  SkillRerankCandidate,
  SkillReranker,
  SkillRoutingDecision,
} from '../types/extensions';
import {
  composeSkills,
  compositionForSkill,
  expandSemanticTaskText,
  type ComposeSkillsOptions,
  type ComposableSkill,
} from '../engine/skill-composer';
import { normalizeSkillId } from '../constants/skill-composition';
import {
  extractExplicitCommand,
  extractExplicitSkillRefs,
  extractSkillCliInvocation,
} from '../lib/explicit-request';
import { stemSkillToken, tokenizeSkillText } from '../engine/skill-injector';
import { detectUiIntent, isSkillsCliCommand } from './ui-intent';

export interface SkillIndexEntry {
  readonly skill: ComposableSkill;
  readonly canonicalId: string;
  readonly meta: SkillCompositionMeta;
  readonly policy: SkillInvocationPolicy;
  readonly aliases: readonly string[];
  readonly tokens: readonly string[];
  readonly docLength: number;
}

export interface SkillRoutingIndex {
  readonly entries: readonly SkillIndexEntry[];
  readonly byLookup: ReadonlyMap<string, SkillIndexEntry>;
  readonly df: ReadonlyMap<string, number>;
  readonly avgDocLength: number;
}

function normalizeRef(value: string): string {
  return value
    .trim()
    .replace(/^["'`@$/]+|["'`]+$/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function slugName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function policyForSkill(skill: ComposableSkill, meta: SkillCompositionMeta): SkillInvocationPolicy {
  if (skill.enabled === false) return 'disabled';
  if ((meta.requiresCapabilities?.length ?? 0) > 0) return 'permission-required';
  if (skill.disableModelInvocation === true || meta.autoSelect === 'explicit') return 'manual';
  return 'automatic';
}

function skillAliases(skill: ComposableSkill, meta: SkillCompositionMeta): string[] {
  const aliases = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    const clean = value.trim().toLowerCase();
    if (clean.length >= 2) aliases.add(clean);
    const slug = slugName(value);
    if (slug.length >= 2) aliases.add(slug);
    const compact = slug.replace(/-/g, '');
    if (compact.length >= 3) aliases.add(compact);
  };
  add(skill.name);
  add(skill.id);
  add(skill.id.replace(/^skill-/, ''));
  for (const alias of meta.aliases ?? []) add(alias);
  const owner = (skill.ownerPluginId || skill.packageId || '').trim();
  if (owner) {
    const slug = skill.id.replace(/^skill-/, '');
    const ownerSlug = slugName(owner);
    const bare = slug.startsWith(`${ownerSlug}-`) ? slug.slice(ownerSlug.length + 1) : slug;
    add(`${owner}:${bare}`);
    add(`${owner}/${bare}`);
    add(`${owner}:${skill.name}`);
  }
  return [...aliases];
}

function buildDocTokens(skill: ComposableSkill, meta: SkillCompositionMeta, aliases: readonly string[]): string[] {
  const parts = [
    skill.name,
    skill.description,
    ...(meta.taskCategories ?? []),
    ...(meta.activation ?? []),
    ...(meta.intendedRequests ?? []),
    ...(meta.aliases ?? []),
    ...aliases,
  ];
  const tokens = new Set<string>();
  for (const part of parts) {
    for (const token of tokenizeSkillText(part ?? '')) {
      tokens.add(token);
      tokens.add(stemSkillToken(token));
    }
  }
  return [...tokens];
}

/** Build the routing index over built-in, plugin-owned and external skills. */
export function buildSkillRoutingIndex(skills: readonly ComposableSkill[]): SkillRoutingIndex {
  const entries: SkillIndexEntry[] = [];
  const byLookup = new Map<string, SkillIndexEntry>();
  const df = new Map<string, number>();

  for (const skill of skills) {
    const meta = compositionForSkill(skill);
    const canonicalId = normalizeSkillId(skill.id);
    const aliases = skillAliases(skill, meta);
    const tokens = buildDocTokens(skill, meta, aliases);
    const entry: SkillIndexEntry = {
      skill,
      canonicalId,
      meta,
      policy: policyForSkill(skill, meta),
      aliases,
      tokens,
      docLength: Math.max(1, tokens.length),
    };
    entries.push(entry);
    const seen = new Set<string>();
    for (const token of tokens) {
      if (seen.has(token)) continue;
      seen.add(token);
      df.set(token, (df.get(token) ?? 0) + 1);
    }
    const keys = new Set<string>();
    for (const value of [skill.id, canonicalId, canonicalId.replace(/^skill-/, ''), skill.name, ...aliases]) {
      const norm = normalizeRef(value);
      if (norm) keys.add(norm);
    }
    const owner = (skill.ownerPluginId || skill.packageId || '').trim();
    if (owner) {
      const slug = canonicalId.replace(/^skill-/, '');
      for (const value of [`${owner}:${slug}`, `${owner}/${slug}`, `${owner}:${skill.name}`]) {
        keys.add(normalizeRef(value));
      }
    }
    for (const key of keys) {
      if (!byLookup.has(key)) byLookup.set(key, entry);
    }
  }

  const avgDocLength = entries.length > 0
    ? entries.reduce((sum, entry) => sum + entry.docLength, 0) / entries.length
    : 1;
  return { entries, byLookup, df, avgDocLength: Math.max(1, avgDocLength) };
}

/** Look up one explicit skill reference without any fuzzy substitution. */
export function resolveSkillReference(
  index: SkillRoutingIndex,
  raw: string,
): { entry?: SkillIndexEntry; matchedBy?: 'id' | 'name' | 'alias' | 'namespace' } {
  const norm = normalizeRef(raw);
  if (!norm) return {};
  const entry = index.byLookup.get(norm) ?? index.byLookup.get(`skill-${norm}`);
  if (!entry) return {};
  const rawLower = raw.trim().toLowerCase().replace(/^["'`@$/]+|["'`]+$/g, '');
  const matchedBy = rawLower.includes(':') || rawLower.includes('/')
    ? 'namespace'
    : norm === normalizeRef(entry.skill.id) || norm === normalizeRef(entry.canonicalId) || norm === normalizeRef(entry.canonicalId.replace(/^skill-/, ''))
      ? 'id'
      : norm === normalizeRef(entry.skill.name)
        ? 'name'
        : 'alias';
  return { entry, matchedBy };
}

export interface HybridCandidateScore {
  readonly entry: SkillIndexEntry;
  readonly bm25: number;
  readonly semantic: number;
  readonly metadata: number;
  readonly hybridBoost: number;
  readonly negativeMatches: string[];
}

const K1 = 1.2;
const B = 0.75;

function bm25Score(index: SkillRoutingIndex, entry: SkillIndexEntry, queryTokens: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const token of entry.tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  let score = 0;
  const n = index.entries.length;
  for (const term of queryTokens) {
    const tf = counts.get(term) ?? 0;
    if (tf === 0) continue;
    const df = index.df.get(term) ?? 0;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    const denom = tf + K1 * (1 - B + B * (entry.docLength / index.avgDocLength));
    score += idf * ((tf * (K1 + 1)) / denom);
  }
  return score;
}

function matchPhrase(text: string, phrase: string): boolean {
  const normalized = phrase.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (!normalized) return false;
  const needle = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${needle}(?=$|[^a-z0-9])`, 'i').test(text.toLowerCase().replace(/[-_]+/g, ' '));
}

/**
 * Score every skill with complementary signals. BM25 and semantic expansion
 * produce a small boost for ranking; activation gating stays in the composer.
 */
export function scoreSkillIndex(index: SkillRoutingIndex, task: string): HybridCandidateScore[] {
  const baseTokens = [...tokenizeSkillText(task)];
  const expanded = expandSemanticTaskText(task);
  const expandedTokens = [...tokenizeSkillText(expanded)];
  const queryTokens = [...new Set([...baseTokens, ...expandedTokens, ...expandedTokens.map(stemSkillToken)])];
  const semanticOnly = expandedTokens.filter((token) => !baseTokens.includes(token));
  const tokenSet = new Set(queryTokens);

  return index.entries.map((entry) => {
    const bm25Raw = bm25Score(index, entry, queryTokens);
    const bm25 = Math.round((bm25Raw / (bm25Raw + 4)) * 1000) / 1000;
    const entryTokenSet = new Set(entry.tokens);
    let semanticHits = 0;
    for (const token of semanticOnly) {
      if (entryTokenSet.has(token) || entryTokenSet.has(stemSkillToken(token))) semanticHits += 1;
    }
    const semantic = semanticOnly.length > 0
      ? Math.round(Math.min(1, semanticHits / Math.max(2, Math.min(6, semanticOnly.length))) * 1000) / 1000
      : 0;
    let metadata = 0;
    for (const part of [...(entry.meta.taskCategories ?? []), ...(entry.skill.tags ?? [])]) {
      const partTokens = tokenizeSkillText(part.replace(/[-_]+/g, ' '));
      for (const token of partTokens) {
        if (tokenSet.has(token)) {
          metadata += 1;
          break;
        }
      }
    }
    metadata = Math.round(Math.min(1, metadata / 4) * 1000) / 1000;
    const hybridBoost = Math.round(Math.min(1.5, bm25 * 0.6 + semantic * 0.5 + metadata * 0.3) * 100) / 100;
    const negativeMatches = (entry.meta.negativeCriteria ?? []).filter((cue) => matchPhrase(task, cue));
    return {
      entry,
      bm25,
      semantic,
      metadata,
      hybridBoost,
      negativeMatches,
    };
  }).sort((a, b) =>
    b.hybridBoost - a.hybridBoost
    || b.entry.skill.name.localeCompare(a.entry.skill.name));
}

export interface SkillIntelligenceOptions extends ComposeSkillsOptions {
  /** Provider id, recorded for diagnostics only; never changes policy. */
  provider?: string;
  /** Optional model reranker over a small candidate set. */
  rerank?: SkillReranker;
  /** Additional roots pinned by the UI (treated as explicit). */
  pinnedIds?: readonly string[];
}

export interface SkillIntelligenceResult {
  readonly plan: SkillCompositionPlan;
  readonly decision: SkillRoutingDecision;
}

function taskIntentFor(task: string, explicitCount: number, commandDetected: boolean): string {
  if (commandDetected) return 'explicit-command';
  if (explicitCount > 0) return 'explicit-skill';
  const ui = detectUiIntent(task);
  if (ui.isUi) return ui.surface ? `ui-${ui.surface}` : 'ui-implementation';
  if (/\b(?:research|investigate|literature|evidence|study|studies|paper|papers)\b/i.test(task)) return 'research';
  if (/\b(?:debug|bug|fix|error|failing|test)\b/i.test(task)) return 'debugging';
  return 'general';
}

interface PreparedSkillRoute {
  index: SkillRoutingIndex;
  scored: HybridCandidateScore[];
  explicitReferences: ExplicitSkillReference[];
  commandExecution: SkillRoutingDecision['commandExecution'];
  suppressAutomatic: boolean;
  plan: SkillCompositionPlan;
  rerankCandidates: SkillRerankCandidate[];
  rerankEvidence: Map<string, string>;
}

function prepareSkillRoute(
  skills: readonly ComposableSkill[],
  task: string,
  options: SkillIntelligenceOptions,
): PreparedSkillRoute {
  const index = buildSkillRoutingIndex(skills);
  const trimmed = task.trim();
  const rawRefs = extractExplicitSkillRefs(trimmed);
  const explicitReferences: ExplicitSkillReference[] = [];
  const resolvedExplicit = new Map<string, ExplicitSkillReference>();

  // 1. Explicit invocation from the message, resolved exactly.
  for (const raw of rawRefs) {
    const { entry, matchedBy } = resolveSkillReference(index, raw);
    const ref: ExplicitSkillReference = entry
      ? {
          raw,
          normalized: normalizeRef(raw),
          source: 'message',
          status: 'resolved',
          resolvedId: entry.skill.id,
          ...(matchedBy ? { matchedBy } : {}),
        }
      : { raw, normalized: normalizeRef(raw), source: 'message', status: 'not-found' };
    explicitReferences.push(ref);
    if (entry && !resolvedExplicit.has(entry.skill.id)) resolvedExplicit.set(entry.skill.id, ref);
  }

  // 2. Explicit selections from the UI or a caller pin.
  for (const pinned of [...(options.pinnedIds ?? []), ...(options.explicitIds ?? [])]) {
    const { entry, matchedBy } = resolveSkillReference(index, pinned);
    if (!entry) {
      const ref: ExplicitSkillReference = {
        raw: pinned,
        normalized: normalizeRef(pinned),
        source: 'ui-selection',
        status: 'not-found',
      };
      if (!explicitReferences.some((item) => item.normalized === ref.normalized)) {
        explicitReferences.push(ref);
      }
      continue;
    }
    if (resolvedExplicit.has(entry.skill.id)) continue;
    const ref: ExplicitSkillReference = {
      raw: pinned,
      normalized: normalizeRef(pinned),
      source: 'ui-selection',
      status: 'resolved',
      resolvedId: entry.skill.id,
      ...(matchedBy ? { matchedBy } : {}),
    };
    explicitReferences.push(ref);
    resolvedExplicit.set(entry.skill.id, ref);
  }

  // 3. Explicit command detection.
  const command = extractExplicitCommand(trimmed);
  const cli = command
    ? extractSkillCliInvocation(command.command)
    : isSkillsCliCommand(trimmed)
      ? extractSkillCliInvocation(trimmed)
      : null;
  const skillsCli = Boolean(cli) || isSkillsCliCommand(trimmed);
  if (cli) {
    for (const skillName of cli.skills) {
      const { entry, matchedBy } = resolveSkillReference(index, skillName);
      if (entry && !resolvedExplicit.has(entry.skill.id)) {
        const ref: ExplicitSkillReference = {
          raw: skillName,
          normalized: normalizeRef(skillName),
          source: 'command-argument',
          status: 'resolved',
          resolvedId: entry.skill.id,
          ...(matchedBy ? { matchedBy } : {}),
        };
        explicitReferences.push(ref);
        resolvedExplicit.set(entry.skill.id, ref);
      }
    }
  }
  const commandExecution: SkillRoutingDecision['commandExecution'] = {
    detected: Boolean(command) || skillsCli,
    ...(command ? { command: command.command } : trimmed && skillsCli ? { command: trimmed } : {}),
    ...(cli?.repository ? { repository: cli.repository } : {}),
    skills: [...new Set([...(cli?.skills ?? []), ...rawRefs])],
    externalWorkflow: skillsCli,
    ...(skillsCli
      ? {
          note: 'Explicit skills CLI command: execute the exact command and resolve the named skill from its source. Do not substitute a local skill with a similar description.',
        }
      : {}),
  };

  // 4. Hybrid retrieval boosts.
  const scored = scoreSkillIndex(index, trimmed);
  const routingBoosts = new Map<string, number>();
  for (const candidate of scored) {
    routingBoosts.set(candidate.entry.skill.id, candidate.hybridBoost);
  }

  // 5. Composition. Automatic selection is suppressed when the user named a
  // skill that is not available locally or ran a skills CLI command that does
  // not resolve to a local skill.
  const explicitIds = [...resolvedExplicit.keys()];
  const unmatchedExplicit = explicitReferences.some((ref) => ref.status === 'not-found');
  const suppressAutomatic = (skillsCli && explicitIds.length === 0) || (unmatchedExplicit && explicitIds.length === 0);
  const plan = composeSkills(skills, trimmed, {
    ...options,
    explicitIds,
    routingBoosts,
    autoSelect: suppressAutomatic ? false : options.autoSelect,
  });

  return {
    index,
    scored,
    explicitReferences,
    commandExecution,
    suppressAutomatic,
    plan,
    rerankCandidates: buildRerankCandidateSet(scored, plan),
    rerankEvidence: new Map(),
  };
}

function finalizeSkillRoute(
  task: string,
  prepared: PreparedSkillRoute,
  plan: SkillCompositionPlan,
  rerankReasoning: string,
): SkillIntelligenceResult {
  const trimmed = task.trim();
  const { scored, explicitReferences, commandExecution, suppressAutomatic } = prepared;
  const planSelectionById = new Map(plan.selections.map((entry) => [entry.skill.id, entry]));
  const planOmittedById = new Map(plan.omitted.map((entry) => [entry.id, entry]));
  const scoreById = new Map(scored.map((entry) => [entry.entry.skill.id, entry]));
  const candidateTraces: SkillCandidateTrace[] = [];
  const seenIds = new Set<string>();
  const addTrace = (id: string, name: string) => {
    if (seenIds.has(id)) return;
    seenIds.add(id);
    const signal = scoreById.get(id);
    const selected = planSelectionById.get(id);
    const omitted = planOmittedById.get(id);
    const policy = signal?.entry.policy ?? 'automatic';
    candidateTraces.push({
      id,
      name,
      bm25: signal?.bm25 ?? 0,
      semantic: signal?.semantic ?? 0,
      metadata: signal?.metadata ?? 0,
      hybridBoost: signal?.hybridBoost ?? 0,
      lexical: selected?.score ?? omitted?.score ?? 0,
      negativeMatches: signal?.negativeMatches ?? [],
      policy,
      outcome: selected ? 'selected' : omitted ? 'abstained' : 'rejected',
      ...(omitted ? { reason: omitted.reason } : {}),
    });
  };
  for (const entry of plan.selections) addTrace(entry.skill.id, entry.skill.name);
  for (const entry of plan.omitted.slice(0, 12)) addTrace(entry.id, entry.name);
  for (const entry of scored.slice(0, 6)) addTrace(entry.entry.skill.id, entry.entry.skill.name);

  const selected = plan.selections.map((entry) => {
    const skill = entry.skill;
    const explicit = entry.explicit;
    const meta = entry.meta;
    const policy: SkillInvocationPolicy = explicit ? 'explicit' : policyForSkill(skill, meta);
    const evidence = prepared.rerankEvidence.get(skill.id);
    return {
      id: skill.id,
      name: skill.name,
      invocation: explicit ? 'explicit' as const : 'automatic' as const,
      policy,
      score: entry.score,
      reasons: [
        ...entry.reasons,
        ...(evidence ? [`rerank evidence: ${evidence}`] : []),
      ],
      resources: entry.resources,
      requiredCapabilities: [...(meta.requiresCapabilities ?? []), ...(skill.capabilities ?? [])]
        .filter((value, index, all) => all.indexOf(value) === index),
      ...(skill.ownerPluginId ? { ownerPluginId: skill.ownerPluginId } : {}),
      ...(skill.packageId ? { packageId: skill.packageId } : {}),
      source: skill.packageId
        ? `builtin-package:${skill.packageId}`
        : skill.ownerPluginId
          ? `plugin:${skill.ownerPluginId}`
          : 'local',
    };
  });

  const rejected = [
    ...plan.omitted.map((entry) => ({
      id: entry.id,
      reason: entry.reason,
      score: entry.score,
    })),
    ...explicitReferences
      .filter((ref) => ref.status === 'not-found')
      .map((ref) => ({ id: ref.normalized, reason: 'explicit-skill-not-found' })),
  ];

  const abstained = selected.length === 0;
  const abstainReason = !abstained
    ? undefined
    : suppressAutomatic
      ? commandExecution.externalWorkflow
        ? 'explicit-command-execution'
        : 'explicit-skill-not-found'
      : plan.reasoning;

  const decision: SkillRoutingDecision = {
    taskIntent: taskIntentFor(trimmed, explicitReferences.length, commandExecution.detected),
    explicitReferences,
    selected,
    rejected,
    candidates: candidateTraces.slice(0, 12),
    abstained,
    ...(abstainReason ? { abstainReason } : {}),
    commandExecution,
    policy: {
      authority: selected.some((entry) => entry.invocation === 'explicit')
        ? 'explicit'
        : selected.length > 0
          ? 'automatic'
          : 'none',
      autoSelectAllowed: !suppressAutomatic,
    },
    workflow: plan.selections.map((entry) => `${entry.phase}:${entry.skill.name}`),
  };
  void rerankReasoning;
  return { plan, decision };
}

/**
 * Resolve the skill decision for one turn. Deterministic; the same skills,
 * task and options always produce the same decision and trace.
 */
export function resolveSkillIntelligence(
  skills: readonly ComposableSkill[],
  task: string,
  options: SkillIntelligenceOptions = {},
): SkillIntelligenceResult {
  const prepared = prepareSkillRoute(skills, task, options);
  let plan = prepared.plan;
  let rerankReasoning = '';
  if (options.rerank && prepared.rerankCandidates.length > 1 && prepared.rerankCandidates.length <= 8) {
    const maybe = options.rerank({ task: task.trim(), candidates: prepared.rerankCandidates });
    if (!(maybe instanceof Promise)) {
      plan = applyRerankDecision(plan, maybe, prepared.rerankCandidates);
      for (const item of maybe.selected) prepared.rerankEvidence.set(item.id, item.evidence);
      rerankReasoning = maybe.reasoning;
    }
  }
  return finalizeSkillRoute(task, prepared, plan, rerankReasoning);
}

/** Async variant for model-backed rerankers over the small candidate set. */
export async function resolveSkillIntelligenceAsync(
  skills: readonly ComposableSkill[],
  task: string,
  options: SkillIntelligenceOptions = {},
): Promise<SkillIntelligenceResult> {
  if (!options.rerank) return resolveSkillIntelligence(skills, task, options);
  const prepared = prepareSkillRoute(skills, task, options);
  let plan = prepared.plan;
  let rerankReasoning = '';
  if (prepared.rerankCandidates.length > 1 && prepared.rerankCandidates.length <= 8) {
    try {
      const decision = await options.rerank({ task: task.trim(), candidates: prepared.rerankCandidates });
      plan = applyRerankDecision(plan, decision, prepared.rerankCandidates);
      for (const item of decision.selected) prepared.rerankEvidence.set(item.id, item.evidence);
      rerankReasoning = decision.reasoning;
    } catch {
      // A reranker failure never breaks deterministic routing; keep the plan.
    }
  }
  return finalizeSkillRoute(task, prepared, plan, rerankReasoning);
}

/** Small candidate set for an optional structured reranker (never the catalog). */
export function buildRerankCandidateSet(
  scored: readonly HybridCandidateScore[],
  plan: SkillCompositionPlan,
): SkillRerankCandidate[] {
  const ids = new Set<string>();
  for (const entry of plan.selections) ids.add(entry.skill.id);
  for (const entry of plan.omitted.slice(0, 4)) ids.add(entry.id);
  for (const entry of scored.slice(0, 6)) ids.add(entry.entry.skill.id);
  const byId = new Map(scored.map((entry) => [entry.entry.skill.id, entry.entry]));
  const planById = new Map(plan.selections.map((entry) => [entry.skill.id, entry]));
  const out: SkillRerankCandidate[] = [];
  for (const id of ids) {
    if (out.length >= 8) break;
    const entry = byId.get(id);
    if (!entry) continue;
    const selection = planById.get(id);
    out.push({
      id,
      name: entry.skill.name,
      description: entry.skill.description,
      activation: entry.meta.activation ?? [],
      negativeCriteria: entry.meta.negativeCriteria ?? [],
      score: selection?.score ?? 0,
      ...(entry.skill.ownerPluginId ? { ownerPluginId: entry.skill.ownerPluginId } : {}),
    });
  }
  return out;
}

/** Prompt for a provider-agnostic structured reranker over the small set. */
export function buildSkillRerankPrompt(
  task: string,
  candidates: readonly SkillRerankCandidate[],
): { system: string; user: string } {
  return {
    system:
      'You rerank a SMALL candidate set of procedural skills for one task. ' +
      'Choose only skills that are genuinely required; return an empty list when none applies. ' +
      'Never choose a skill that matches a negative criterion. ' +
      'Output STRICT JSON: {"selected":[{"id":"<id>","evidence":"<quote from candidate metadata>"}],"abstain":boolean,"reasoning":"<one sentence>"}. ' +
      'Use only ids from the candidate list. No commentary.',
    user: [
      `Task: ${task}`,
      '',
      'Candidates:',
      ...candidates.map((candidate) => JSON.stringify({
        id: candidate.id,
        name: candidate.name,
        description: candidate.description.slice(0, 240),
        activation: candidate.activation.slice(0, 8),
        negativeCriteria: candidate.negativeCriteria.slice(0, 6),
        ownerPluginId: candidate.ownerPluginId,
      })),
    ].join('\n'),
  };
}

/** Apply a structured rerank decision; unknown ids are ignored, never invented. */
export function applyRerankDecision(
  plan: SkillCompositionPlan,
  decision: { selected: ReadonlyArray<{ id: string; evidence: string }>; abstain: boolean; reasoning: string },
  candidates: readonly SkillRerankCandidate[],
): SkillCompositionPlan {
  const allowed = new Set(candidates.map((candidate) => candidate.id));
  const chosenIds = new Set(
    decision.selected
      .filter((entry) => allowed.has(entry.id))
      .map((entry) => entry.id),
  );
  const selected = decision.abstain ? [] : plan.selections.filter((entry) => chosenIds.has(entry.skill.id));
  const omitted = [
    ...plan.omitted,
    ...plan.selections
      .filter((entry) => !selected.includes(entry))
      .map((entry) => ({
        id: entry.skill.id,
        name: entry.skill.name,
        reason: decision.abstain ? `rerank-abstain: ${decision.reasoning}` : 'rerank-not-selected',
        score: entry.score,
      })),
  ];
  return {
    ...plan,
    selections: selected,
    order: selected.map((entry) => entry.skill.id),
    omitted,
    tokenEstimate: selected.reduce((sum, entry) => sum + entry.tokens, 0),
    reasoning: selected.length === 0
      ? `rerank-abstain: ${decision.reasoning}`
      : `reranked:${selected.map((entry) => entry.skill.name).join(' -> ')}`,
  };
}
