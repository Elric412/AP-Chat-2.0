/**
 * Multi-skill composition.
 *
 * Selects zero, one or several relevant skills for one task, orders them by
 * phase and declared dependencies, resolves conflicts under a fixed precedence
 * model, and produces a trace that says why each skill was chosen, what was
 * left out, and which resources should be loaded lazily.
 *
 * This is a selection/composition layer over the existing library — it does
 * not discover, store or load skills itself. Discovery and loading stay in
 * `server/skills/loader.ts`, the catalog bridge stays in `skill-injector.ts`.
 */

import type { SkillCategory, SkillCompositionMeta, SkillPhase } from '../types/skills';
import { SKILL_COMPOSITION_METADATA, normalizeSkillId } from '../constants/skill-composition';
import {
  categorySignalBoost,
  isSkillMentioned,
  isSkillNegated,
  scoreSkillsForTask,
  stemSkillToken,
  tokenizeSkillText,
} from './skill-injector';
import { detectUiIntent, isSkillsCliCommand } from '../extensions/ui-intent';

/** Structural shape accepted by the composer (Skill, LoadedSkill or CustomSkill). */
export interface ComposableSkill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  category?: SkillCategory;
  tags?: string[];
  enabled?: boolean;
  missingResources?: string[];
  resources?: ReadonlyArray<{ path: string; bytes: number; content: string }>;
  composition?: SkillCompositionMeta;
  /** Compatibility warnings from the built-in catalog (dependencies/tools). */
  compatibilityWarnings?: string[];
  /** Host capabilities the skill's declared operations use. */
  capabilities?: string[];
  /** Stable package identity, when the skill came from a built-in package. */
  packageId?: string;
  /** Owning plugin id, when contributed by an installed or built-in plugin. */
  ownerPluginId?: string;
  /** Frontmatter `disable-model-invocation`: explicit user requests still work. */
  disableModelInvocation?: boolean;
}

export type CompositionMode = 'chat' | 'agent' | 'research' | 'swarm';

export interface ComposeSkillsOptions {
  /** Hide skills the task does not genuinely need. */
  maxSkills?: number;
  /** Minimum relevance score for a non-explicit selection. */
  minScore?: number;
  /** Budget for instruction bodies, in approximate tokens. */
  tokenBudget?: number;
  mode?: CompositionMode;
  /** Capabilities available to this run, e.g. ['sandbox', 'web_search']. */
  capabilities?: readonly string[];
  /** Skill ids or names the user asked for by name or pinned in the UI. */
  explicitIds?: readonly string[];
  /** Skill ids excluded by a user constraint. */
  excludeIds?: readonly string[];
  /**
   * Recent user messages, oldest first or joined. Consulted only when the
   * current message is an elliptical follow-up ("fix it", "continue", "do the
   * same for the API"), so stale context never overrides a new domain request.
   */
  contextText?: string;
  /**
   * Optional per-skill hybrid-retrieval boost (BM25 + semantic + metadata).
   * Boosts only supplement an existing strong signal; they never activate a
   * skill on their own.
   */
  routingBoosts?: ReadonlyMap<string, number>;
  /**
   * False when the turn must not fall back to automatic selection (explicit
   * command execution, or an explicit reference to an unavailable skill).
   */
  autoSelect?: boolean;
}

export type SkillMatchKind = 'explicit' | 'activation' | 'name' | 'tag' | 'synergy';

export interface ComposedSkill {
  skill: ComposableSkill;
  meta: SkillCompositionMeta;
  score: number;
  confidence: number;
  matchKind: SkillMatchKind;
  matchedCues: string[];
  reasons: string[];
  phase: SkillPhase;
  explicit: boolean;
  tokens: number;
  /** Companion files available on demand (never inlined by the selector). */
  resources: string[];
  /** Honest compatibility warnings for this selected skill. */
  warnings?: string[];
}

export interface SkillConflict {
  skillIds: [string, string];
  topic: string;
  resolution: string;
  /** False when the lower-priority skill had to be left out entirely. */
  keptBoth: boolean;
}

export interface SkillOverlap {
  skillIds: [string, string];
  sharedGoal: string;
}

export interface SkillOmission {
  id: string;
  name: string;
  reason: string;
  score: number;
}

export interface SkillCompositionPlan {
  mode: CompositionMode;
  /** Selected skills, in execution order. */
  selections: ComposedSkill[];
  order: string[];
  conflicts: SkillConflict[];
  overlaps: SkillOverlap[];
  omitted: SkillOmission[];
  /** Resource paths offered by more than one selected skill. */
  sharedResources: string[];
  tokenEstimate: number;
  tokenBudget: number;
  /** True when an explicitly requested skill alone exceeded the budget. */
  budgetOverflow: boolean;
  /** True when declared dependencies formed a cycle and were ignored. */
  dependencyCycle: boolean;
  reasoning: string;
}

export const DEFAULT_MAX_COMPOSED_SKILLS = 3;
export const DEFAULT_SKILL_TOKEN_BUDGET = 32_000;

/**
 * Byte budget for companion resources returned by one `load_skill` call.
 * Large reference sets stay reachable through `read_skill_file` instead of
 * being paid for on every load.
 */
export const LOAD_SKILL_RESOURCE_BYTE_BUDGET = 24_000;

/**
 * Pick the companion files worth inlining on load: files the instructions
 * explicitly mention first, then the rest in path order, until the budget.
 */
export function selectSkillResourcesForLoad<T extends { path: string; bytes: number; content: string }>(
  resources: readonly T[],
  instructions: string,
  budgetBytes = LOAD_SKILL_RESOURCE_BYTE_BUDGET,
): { include: T[]; omitted: T[] } {
  if (resources.length === 0) return { include: [], omitted: [] };
  const referenced = (resource: T) => instructions.includes(resource.path);
  const ordered = [...resources].sort((a, b) => {
    const refDiff = Number(referenced(b)) - Number(referenced(a));
    if (refDiff !== 0) return refDiff;
    return a.path.localeCompare(b.path);
  });

  const include: T[] = [];
  const omitted: T[] = [];
  let used = 0;
  for (const resource of ordered) {
    const size = resource.bytes || resource.content.length;
    if (used + size > budgetBytes && include.length > 0) {
      omitted.push(resource);
      continue;
    }
    used += size;
    include.push(resource);
  }
  return { include, omitted };
}

const PHASE_ORDER: Record<SkillPhase, number> = {
  analysis: 0,
  implementation: 1,
  verification: 2,
};

/**
 * Fixed precedence model. Skill text can never outrank anything above it.
 */
export const SKILL_PRECEDENCE_MODEL =
  'system and developer instructions > the user request and its explicit constraints > ' +
  'this app\'s security, execution and permission policy > project and repository conventions > ' +
  'the selected skill instructions > general model preference';

/**
 * Composition metadata for a skill: explicit metadata, else the curated overlay,
 * else a minimal overlay that carries the skill's category (tags keep flowing
 * through the shared tag fallback in `evaluateSignal`).
 */
export function compositionForSkill(skill: {
  id?: string;
  name?: string;
  category?: SkillCategory;
  composition?: SkillCompositionMeta;
}): SkillCompositionMeta {
  if (skill.composition) return skill.composition;
  const id = skill.id ? normalizeSkillId(skill.id) : '';
  const byId = id ? SKILL_COMPOSITION_METADATA[id] : undefined;
  if (byId) return byId;
  if (skill.name) {
    const byName = SKILL_COMPOSITION_METADATA[normalizeSkillId(skill.name)];
    if (byName) return byName;
  }
  // Namespaced compatibility: a packaged skill `skill-<package>-<slug>` may
  // reuse curated composition metadata for `<slug>` without package-specific
  // rules. Match the longest suffix key so specific entries win.
  if (id) {
    let bestKey = '';
    let bestMeta: SkillCompositionMeta | undefined;
    for (const [key, meta] of Object.entries(SKILL_COMPOSITION_METADATA)) {
      if (!key.startsWith('skill-')) continue;
      const bare = key.slice('skill-'.length);
      if ((id === key || id.endsWith(`-${bare}`)) && bare.length > bestKey.length) {
        bestKey = bare;
        bestMeta = meta;
      }
    }
    if (bestMeta) return bestMeta;
  }
  if (!skill.category || skill.category === 'general') return {};
  return { taskCategories: [skill.category], phase: 'implementation' };
}

/** Approximate context cost of a skill's instruction body. */
export function estimateSkillTokens(skill: { instructions: string; composition?: SkillCompositionMeta }): number {
  const instructions = Math.ceil(skill.instructions.length / 4);
  const declared = skill.composition?.contextCostTokens ?? 0;
  return Math.max(instructions, declared);
}

function matchesPhrase(text: string, phrase: string): boolean {
  const needle = phrase.trim().toLowerCase();
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(text);
}

function referenceIds(refs: readonly string[] | undefined): Set<string> {
  return new Set((refs ?? []).map(normalizeSkillId).filter(Boolean));
}

/**
 * Action words that appear in many skill names and do not identify a domain
 * on their own. "Code", "review" or "design" alone must not activate a skill.
 */
const GENERIC_NAME_TOKENS = new Set([
  'design', 'designs', 'review', 'reviews', 'code', 'coding',
  'write', 'writes', 'writing', 'build', 'building', 'create', 'creating',
  'make', 'making', 'use', 'using', 'apply', 'applying',
  'best', 'practice', 'practices', 'guide', 'guides', 'guidance',
  'rule', 'rules', 'skill', 'skills', 'expert', 'assistant', 'helper',
  'tool', 'tools', 'system', 'systems', 'pattern', 'patterns', 'quality',
  'improve', 'improving', 'fix', 'fixing', 'develop', 'developer', 'development',
  'plugin', 'plugins', 'custom', 'builtin', 'built-in',
  // Words that appear in many unrelated research, market and grant skills.
  'research', 'source', 'sources', 'multi', 'analysis', 'report', 'reports',
]);

const DOMAIN_VOCABULARY: Readonly<Record<string, RegExp>> = {
  scientific: /\b(?:[a-z]{3,}(?:logy|logies|science|sciences|physics|chemistry|biology|genetics|genomics|informatics|statistics|mechanics|dynamics|optics|acoustics|metry|graphy))\b|\b(?:scientific|scholarly|academic|empirical|theoretical|experimental|peer-?reviewed|preprint|hypothesis|literature review|systematic review|meta-?analysis|methodology)\b/i,
  biomedical: /\b(?:biomedical|clinical|medical|medicine|patient|patients|disease|therapy|treatment|pharmacology|drug|epidemiology|pathology|immunology|genomic|genetics|cellular|molecular|cancer|cardiac|diagnosis|biomarker|neuroscience|neurology|physiology|psychiatry|anatomy|microbiology|virology)\b/i,
  community: /\b(?:reddit|subreddit|hacker\s*news|hackernews|twitter|x\.com|app\s*store|community|forum|forums|sentiment|what people (?:are )?saying|user reviews?|customers? (?:say|complain)|launch reactions?)\b/i,
  technical: /\b(?:codebase|source code|typescript|javascript|python|rust|golang|react|next\.?js|node(?:\.js)?|api|sdk|library|framework|package|cli|repository|repo|github|changelog|docs|documentation|stack trace|bug|debug|deploy(?:ment)?|sql|database schema)\b/i,
  news: /\b(?:breaking\s+news|latest\s+news|news\s+about|news\s+on|headlines?|announcement|announced|today'?s\s+news)\b/i,
  business: /\b(?:market|markets|market\s+research|pricing|competitor|competitors|competition|revenue|startup|business|customers?|industry|industries|swot|tam|sam|som|go-to-market|buyers?|procurement|investment thesis)\b/i,
  grants: /\b(?:grant|grants|grant\s+proposal|grant\s+writing|funding\s+opportunit(?:y|ies)|funding\s+proposal|fellowship|nsf|nih\s+grant|research\s+proposal|sponsor)\b/i,
};

/** Generic domains a task touches, used only to gate declared-domain skills. */
function detectTaskDomains(text: string): Set<string> {
  const domains = new Set<string>();
  for (const [domain, pattern] of Object.entries(DOMAIN_VOCABULARY)) {
    if (pattern.test(text)) domains.add(domain);
  }
  return domains;
}

function aspectMatches(
  rawNormalized: string,
  taskTokens: Set<string>,
  taskStems: Set<string>,
  aspects: readonly string[] | undefined,
): string[] {
  if (!aspects || aspects.length === 0) return [];
  return aspects.filter((aspect) => activationCueMatches(rawNormalized, taskTokens, taskStems, aspect));
}

function activationCueMatches(
  rawNormalized: string,
  taskTokens: Set<string>,
  taskStems: Set<string>,
  cue: string,
): boolean {
  const normalized = cue.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (!normalized) return false;
  // File extensions such as .tsx appear inside names like app.tsx, not as words.
  if (normalized.startsWith('.')) return rawNormalized.includes(normalized);
  if (matchesPhrase(rawNormalized, normalized)) return true;
  const tokens = normalized.split(' ').filter(Boolean);
  if (tokens.length === 1) {
    const token = tokens[0];
    if (taskTokens.has(token)) return true;
    return token.length >= 4 && taskStems.has(stemSkillToken(token));
  }
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const last = tokens[tokens.length - 1];
  const lastPattern = /^[a-z]+y$/.test(last)
    ? `${escaped[escaped.length - 1].slice(0, -1)}(?:y|ies)`
    : `${escaped[escaped.length - 1]}(?:s|es)?`;
  const body = [...escaped.slice(0, -1), lastPattern].join('\\s+');
  return new RegExp(`(^|[^a-z0-9])${body}(?=$|[^a-z0-9])`, 'i').test(rawNormalized);
}

const SEMANTIC_EXPANSIONS: ReadonlyArray<{ re: RegExp; cues: string }> = [
  { re: /\b(?:accessib\w*|a11y|wcag|screen readers?|keyboard[- ]only|contrast ratios?|focus (?:states?|rings?|visible)|aria)\b/i, cues: 'accessibility focus contrast aria' },
  { re: /\b(?:responsive|mobile[- ]friendly|works? on (?:phones?|mobile|tablets?)|adapts? to (?:screens?|mobile)|breakpoints?|small screens?|touch targets?)\b/i, cues: 'responsive mobile layout' },
  { re: /\b(?:animat(?:e|ed|ion|ions)|motion|transitions?|micro[- ]?interactions?|springs?|easing|feels? (?:smooth|fluid|janky)|stutters?)\b/i, cues: 'animation motion transition spring' },
  { re: /\b(?:bug|broken|fails?|failing|failure|crash(?:es)?|throws?|exception|errors?|regressions?|flaky|not working|stuck|wrong output|unexpected behavior|why (?:is|does).{0,40}(?:fail|break))\b/i, cues: 'debugging bug root cause error' },
  { re: /\b(?:security|vulnerab\w*|owasp|xss|csrf|injections?|secrets?|leaks?|harden(?:ing)?|secure[- ]by[- ]default)\b/i, cues: 'security vulnerability owasp' },
  { re: /\b(?:database|sql|postgres(?:ql)?|mysql|sqlite|schema|migrations?|index(?:es|ing)?|queries|query plan|normaliz\w*)\b/i, cues: 'database schema migration index' },
  { re: /\b(?:architecture|system design|module boundar\w*|data model|entities|relationships?|scalab\w*|technical debt|dead code)\b/i, cues: 'architecture data model refactor' },
  { re: /\b(?:review (?:this |the |my )?(?:code|pr|pull request|diff|changes?)|code review|critique (?:this |the )?(?:code|implementation))\b/i, cues: 'code review' },
  { re: /\b(?:document(?:ation|ing)?|readme|api docs|docstrings?|document the)\b/i, cues: 'documentation readme docs' },
  { re: /\b(?:literature review|systematic review|scoping review|evidence synthesis|research synthesis|literature search|find sources|gather sources|sources? comparison|compare sources)\b/i, cues: 'literature review systematic evidence synthesis scholarly sources' },
  { re: /\b(?:research|investigate|investigation|survey|deep dive)\b/i, cues: 'research investigation' },
  { re: /\b(?:roadmap|milestones?|break (?:it|this) down|implementation plan|step[- ]by[- ]step plan)\b/i, cues: 'planning roadmap' },
  { re: /\b(?:landing page|dashboard|design system|visual polish|restyle|redesign|looks? (?:bad|generic|dated|ai[- ]generated)|clean up this ui|ui polish)\b/i, cues: 'frontend ui design visual' },
  { re: /\b(?:typescript|ts types?|type safety|generics?)\b/i, cues: 'typescript types' },
  { re: /\b(?:unit tests?|integration tests?|test coverage|write tests?|testing strategy)\b/i, cues: 'testing tests' },
  { re: /\b(?:brainstorm\w*|explore (?:approaches|ideas|options)|what should we build|new feature concept)\b/i, cues: 'brainstorm explore approaches' },
  { re: /\b(?:refine (?:this|my) idea|ideat(?:e|ion)|is this worth building|poke holes|other angles|raw idea|pre[- ]brief)\b/i, cues: 'refine this idea ideate' },
  { re: /\b(?:grill me|stress[- ]test (?:the|my) plan|interrogate (?:my|the) design|decision tree)\b/i, cues: 'grill me stress-test the plan' },
  { re: /\b(?:review feedback|pr feedback|reviewer comments?|review comments?|address (?:pr |review )?(?:feedback|comments?)|respond to review|push back on review)\b/i, cues: 'review feedback receiving code review' },
  { re: /\b(?:sound effect|sound design|create a sound|design a sound|web audio|audio sprite|sfx|ui sound|wav preview|sounddefinition)\b/i, cues: 'sound design web audio' },
  { re: /\b(?:workflow yaml|maintenance workflow|create a workflow|scaffold a workflow|new workflow definition)\b/i, cues: 'create a workflow workflow yaml' },
  { re: /\b(?:skill\.md|create a skill|author (?:a )?skill|agent skill|audit skill|skill description|turn this into a skill)\b/i, cues: 'create a skill skill.md agent skill' },
  { re: /\b(?:context engineering|system prompt|rules file|working context|memory injection|context bloat|token budget)\b/i, cues: 'context engineering system prompt token budget' },
  { re: /\b(?:official docs?|rfc|openapi|graphql spec|api spec|major version upgrade|canonical reference|verify api)\b/i, cues: 'official docs rfc api spec' },
  { re: /\b(?:parallel agents?|subagents?|fan out|concurrent workers?|independent tasks?|delegate)\b/i, cues: 'parallel agents subagents swarm' },
  { re: /\b(?:rust|cargo|crate|tokio|axum|serde|borrow checker|lifetimes?)\b/i, cues: 'rust cargo tokio' },
  { re: /\b(?:animate (?:an? |the )?icons?|icon animations?|hover animations?|svg icons?|lucide|phosphor|hugeicons)\b/i, cues: 'animate icon icon animation svg icon' },
  { re: /\b(?:thermo[- ]?nuclear|thermos|maintainability review|spaghetti|giant files?|god objects?|branch audit|pr diff audit)\b/i, cues: 'thermo nuclear maintainability review' },
  { re: /\b(?:three\.?js|webgl|3d scene|shaders?|gltf|orbit controls?)\b/i, cues: 'threejs webgl 3d' },
  { re: /\b(?:terminal|pty|ansi|scrollback|shell prompt|interactive shell|command[- ]?line|cli tool)\b/i, cues: 'terminal pty ansi shell cli' },
  { re: /\b(?:shell script|bash script|automation script|python script|node script|script execution|pipes?|redirects?)\b/i, cues: 'shell scripting bash automation python node' },
  { re: /\b(?:git (?:branch|commit|merge|rebase|diff|status|log|worktree|stash)|pull request|merge conflict)\b/i, cues: 'git branch commit worktree diff' },
  { re: /\b(?:performance|profil(?:e|ing)|latency|bottleneck|memory leak|bundle size|slow query|optimi[sz]e)\b/i, cues: 'performance profiling latency optimization' },
  { re: /\b(?:tdd|test[- ]driven|failing test|assertion|e2e test|playwright|regression test|verif(?:y|ication))\b/i, cues: 'tdd testing verification regression' },
  { re: /\b(?:plugin|mcp server|model context protocol|extension|tool routing|skill routing)\b/i, cues: 'plugin mcp extension routing' },
  { re: /(?:^|\s)\/btw(?=$|[^a-z0-9_-])/i, cues: 'btw quick side question' },
];

/**
 * Map natural task wording to the concepts skills declare. This is a semantic
 * hint for ranking only; it never bypasses the relevance threshold and never
 * substitutes for explicit skill selection.
 */
export function expandSemanticTaskText(task: string): string {
  const cues: string[] = [];
  for (const entry of SEMANTIC_EXPANSIONS) {
    if (entry.re.test(task)) cues.push(entry.cues);
  }
  return cues.length > 0 ? `${task} ${cues.join(' ')}` : task;
}

interface SignalEvaluation {
  weight: number;
  matchedCues: string[];
  matchKind: SkillMatchKind | null;
}

/**
 * Relevance signals stronger than generic word overlap. Collects all distinct
 * matched cues with diminishing returns so multi-cue tasks rank above single-word hits.
 */
function evaluateSignal(
  skill: ComposableSkill,
  meta: SkillCompositionMeta,
  taskTokens: Set<string>,
  taskStems: Set<string>,
  rawLower: string,
): SignalEvaluation {
  let weight = 0;
  const matchedCues: string[] = [];
  let matchKind: SkillMatchKind | null = null;
  const rawNormalized = rawLower.replace(/[-_]+/g, ' ');
  const fullName = skill.name.trim().toLowerCase().replace(/[-_]+/g, ' ');
  if (fullName.length >= 6 && matchesPhrase(rawNormalized, fullName)) {
    weight += 3;
    matchedCues.push(skill.name);
    matchKind = 'name';
  } else {
    for (const token of tokenizeSkillText(skill.name)) {
      if (token.length < 5 || GENERIC_NAME_TOKENS.has(token)) continue;
      if (taskTokens.has(token) || taskStems.has(stemSkillToken(token))) {
        weight += 3;
        matchedCues.push(token);
        matchKind = 'name';
        break;
      }
    }
  }
  const ownerId = (skill.ownerPluginId || skill.packageId || '').trim().toLowerCase().replace(/[-_]+/g, ' ');
  if (ownerId.length >= 3 && matchesPhrase(rawNormalized, ownerId)) {
    weight += 2;
    matchedCues.push(skill.ownerPluginId || skill.packageId || ownerId);
    if (!matchKind) matchKind = 'tag';
  }
  const cueHits: string[] = [];
  for (const cue of meta.activation ?? []) {
    if (activationCueMatches(rawNormalized, taskTokens, taskStems, cue)) {
      cueHits.push(cue);
    }
  }
  if (cueHits.length > 0) {
    const hasPhraseCue = cueHits.some((cue) => cue.trim().includes(' '));
    const extraBonus = Math.min(4, (cueHits.length - 1) * 1.5);
    weight += 4 + extraBonus + (hasPhraseCue ? 1 : 0);
    matchedCues.push(...cueHits.slice(0, 6));
    matchKind = 'activation';
  }
  if ((meta.activation?.length ?? 0) === 0) {
    let tagBonus = 0;
    for (const tag of skill.tags ?? []) {
      const clean = tag.trim().toLowerCase();
      if (!clean || (/^[a-z0-9]+$/i.test(clean) && GENERIC_NAME_TOKENS.has(clean))) continue;
      const isPhrase = /[\s_-]/.test(clean);
      const needle = clean.replace(/[_-]+/g, ' ').trim();
      const matched = isPhrase
        ? matchesPhrase(rawLower, needle)
        : clean.length >= 3 && (taskTokens.has(clean) || (clean.length >= 4 && taskStems.has(stemSkillToken(clean))));
      if (matched) {
        tagBonus += tagBonus === 0 ? 2 : 0.75;
        matchedCues.push(tag.trim());
        if (!matchKind) matchKind = 'tag';
        if (tagBonus >= 3.5) break;
      }
    }
    weight += tagBonus;
  }
  return {
    weight: Math.round(weight * 100) / 100,
    matchedCues: [...new Set(matchedCues)].slice(0, 6),
    matchKind,
  };
}

function computeSkillConfidence(entry: {
  explicit: boolean;
  score: number;
  matchedCues: string[];
  synergy?: boolean;
}): number {
  if (entry.explicit) return 0.98;
  const base = Math.min(0.92, 0.35 + entry.score * 0.032 + Math.min(3, entry.matchedCues.length) * 0.06);
  const adjusted = entry.synergy ? Math.max(base, 0.58) : base;
  return Math.round(Math.min(0.95, Math.max(0.35, adjusted)) * 100) / 100;
}

function capabilityGap(
  meta: SkillCompositionMeta,
  available: Set<string> | null,
): string[] {
  if (!available) return [];
  return (meta.requiresCapabilities ?? []).filter((cap) => !available.has(cap));
}

/** Topological order across declared dependencies, with phase as the tiebreak. */
function orderByDependencies(selections: ComposedSkill[]): {
  ordered: ComposedSkill[];
  cycle: boolean;
} {
  if (selections.length <= 1) return { ordered: selections, cycle: false };
  const ids = new Set(selections.map((entry) => normalizeSkillId(entry.skill.id)));
  const edges = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    const targets = edges.get(from) ?? new Set<string>();
    targets.add(to);
    edges.set(from, targets);
  };
  for (const entry of selections) {
    const from = normalizeSkillId(entry.skill.id);
    addEdge(from, from);
    const meta = entry.meta;
    for (const dep of referenceIds(meta.follows)) {
      if (!ids.has(dep) || dep === from) continue;
      // dep runs before this skill.
      addEdge(dep, from);
    }
    for (const next of referenceIds(meta.precedes)) {
      if (!ids.has(next) || next === from) continue;
      addEdge(from, next);
    }
  }
  // A self-edge above would inflate indegree for skills with no dependencies.
  for (const [from, targets] of edges) targets.delete(from);

  const byId = new Map(selections.map((entry) => [normalizeSkillId(entry.skill.id), entry]));
  const compare = (a: ComposedSkill, b: ComposedSkill) => {
    if (PHASE_ORDER[a.phase] !== PHASE_ORDER[b.phase]) return PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase];
    if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.skill.name.localeCompare(b.skill.name);
  };

  const indegree = new Map<string, number>();
  for (const id of ids) indegree.set(id, 0);
  for (const targets of edges.values()) {
    for (const target of targets) indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }

  const ordered: ComposedSkill[] = [];
  const ready = [...ids]
    .filter((id) => (indegree.get(id) ?? 0) === 0)
    .map((id) => byId.get(id))
    .filter((entry): entry is ComposedSkill => Boolean(entry))
    .sort(compare);

  while (ready.length > 0) {
    const next = ready.shift() as ComposedSkill;
    ordered.push(next);
    const from = normalizeSkillId(next.skill.id);
    for (const target of edges.get(from) ?? []) {
      const remaining = (indegree.get(target) ?? 1) - 1;
      indegree.set(target, remaining);
      if (remaining === 0) {
        const entry = byId.get(target);
        if (entry) {
          ready.push(entry);
          ready.sort(compare);
        }
      }
    }
  }

  if (ordered.length !== selections.length) {
    return { ordered: [...selections].sort(compare), cycle: true };
  }
  return { ordered, cycle: false };
}

function collectResourcePaths(skill: ComposableSkill): string[] {
  return (skill.resources ?? []).map((resource) => resource.path);
}

const FOLLOW_UP_START_RE = /^(?:and|also|then|now|next|plus|but|so)\b/i;
const FOLLOW_UP_REFERENCE_RE = /\b(?:continue|keep going|go on|carry on|proceed|what about|same (?:for|as|with|thing)|do (?:the )?same|apply (?:it|that|this)|use (?:it|that|this)|like that|as above|finish (?:it|that)|it|this|that|these|those|them|above|earlier)\b/i;
const FOLLOW_UP_ACTION_WORDS = new Set([
  'fix', 'fixing', 'improve', 'improving', 'update', 'updating', 'change', 'changing',
  'refactor', 'refactoring', 'optimize', 'optimizing', 'test', 'testing', 'check',
  'checking', 'review', 'ship', 'clean', 'polish', 'redo', 'try', 'apply', 'use',
  'do', 'make', 'finish', 'handle', 'address', 'debug', 'verify', 'adjust', 'tweak',
  'rewrite', 'extend', 'continue', 'proceed', 'keep', 'go',
]);

/**
 * True for elliptical follow-ups that cannot be routed from their own words:
 * "fix it", "continue", "do the same for the API". A fresh request with a new
 * domain ("improve the terminal") is intentionally excluded.
 */
export function isFollowUpTask(task: string, tokens: ReadonlySet<string>): boolean {
  const trimmed = task.trim().toLowerCase();
  if (!trimmed) return false;
  const words = trimmed.replace(/[^a-z0-9\s-]+/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length <= 3 && words.some((word) => FOLLOW_UP_ACTION_WORDS.has(word))) return true;
  if (!FOLLOW_UP_START_RE.test(trimmed) && !FOLLOW_UP_REFERENCE_RE.test(trimmed)) return false;
  const domainTokens = [...tokens].filter((token) => token.length >= 4 && !FOLLOW_UP_ACTION_WORDS.has(token));
  return domainTokens.length <= 4;
}

/** Earlier @mentions/slash commands are context, not fresh explicit requests. */
function neutralizeSkillMentions(text: string): string {
  return text.replace(/(^|\s)[@/]([a-z0-9][\w:/-]*)/gi, '$1$2');
}

/**
 * Compose the skill set for one task. Deterministic: the same skills, task and
 * options always produce the same plan.
 */
export function composeSkills(
  skills: readonly ComposableSkill[],
  task: string,
  options: ComposeSkillsOptions = {},
): SkillCompositionPlan {
  const mode = options.mode ?? 'chat';
  const maxSkills = Math.max(1, options.maxSkills ?? DEFAULT_MAX_COMPOSED_SKILLS);
  const minScore = options.minScore ?? 3;
  const tokenBudget = options.tokenBudget ?? DEFAULT_SKILL_TOKEN_BUDGET;
  const availableCapabilities = options.capabilities ? new Set(options.capabilities) : null;
  const excluded = referenceIds(options.excludeIds);
  const pinned = referenceIds(options.explicitIds);

  const emptyPlan = (reasoning: string, omitted: SkillOmission[] = []): SkillCompositionPlan => ({
    mode,
    selections: [],
    order: [],
    conflicts: [],
    overlaps: [],
    omitted,
    sharedResources: [],
    tokenEstimate: 0,
    tokenBudget,
    budgetOverflow: false,
    dependencyCycle: false,
    reasoning,
  });

  if (skills.length === 0) return emptyPlan('no-skills-available');
  const trimmedTask = task.trim();
  if (!trimmedTask && pinned.size === 0) return emptyPlan('empty-task');
  // An explicit `skills use/add/install ... --skill <name>` command is a
  // command-execution task. Local skills must not be substituted for the skill
  // named in the command unless that exact skill is pinned/resolved locally.
  if (isSkillsCliCommand(trimmedTask) && pinned.size === 0) {
    return emptyPlan('explicit-command-execution');
  }

  const taskTokens = tokenizeSkillText(trimmedTask);
  const taskStems = new Set(
    Array.from(taskTokens)
      .filter((token) => token.length >= 4)
      .map(stemSkillToken),
  );
  const expandedTask = expandSemanticTaskText(trimmedTask);
  const signalTokens = expandedTask === trimmedTask ? taskTokens : new Set([...taskTokens, ...tokenizeSkillText(expandedTask)]);
  const signalStems = expandedTask === trimmedTask
    ? taskStems
    : new Set([...taskStems, ...Array.from(tokenizeSkillText(expandedTask)).filter((token) => token.length >= 4).map(stemSkillToken)]);
  const signalRawLower = expandedTask.toLowerCase();
  const signalRawNormalized = signalRawLower.replace(/[-_]+/g, ' ');
  const detectedDomains = detectTaskDomains(trimmedTask);

  // Follow-up context: only elliptical turns look back at earlier messages,
  // with mentions neutralized so an old @mention is never treated as explicit.
  const contextSnippet = options.contextText?.trim().slice(-1600) ?? '';
  const followUp = contextSnippet.length > 0 && isFollowUpTask(trimmedTask, taskTokens);
  const contextNeutral = followUp ? neutralizeSkillMentions(contextSnippet) : '';
  const contextTokens = contextNeutral ? tokenizeSkillText(contextNeutral) : new Set<string>();
  const contextStems = new Set(
    Array.from(contextTokens).filter((token) => token.length >= 4).map(stemSkillToken),
  );
  const contextExpanded = contextNeutral ? expandSemanticTaskText(contextNeutral) : '';
  const contextSignalTokens = contextExpanded === contextNeutral
    ? contextTokens
    : new Set([...contextTokens, ...tokenizeSkillText(contextExpanded)]);
  const contextSignalStems = contextExpanded === contextNeutral
    ? contextStems
    : new Set([...contextStems, ...Array.from(tokenizeSkillText(contextExpanded)).filter((token) => token.length >= 4).map(stemSkillToken)]);
  const contextRawLower = contextExpanded.toLowerCase();
  const contextScoreById = followUp
    ? new Map(scoreSkillsForTask(skills, contextNeutral).map((entry) => [entry.skill.id, entry.score]))
    : new Map<string, number>();

  const omitted: SkillOmission[] = [];
  const candidates: Array<{
    skill: ComposableSkill;
    meta: SkillCompositionMeta;
    score: number;
    lexicalScore: number;
    explicit: boolean;
    strong: boolean;
    taskStrong: boolean;
    taskSignal: number;
    contextWeight: number;
    categoryWeight: number;
    domainWeight: number;
    aspectWeight: number;
    synergy: boolean;
    matchKind: SkillMatchKind;
    matchedCues: string[];
    mentions: string[];
    derivedCapabilityGap: string[];
  }> = [];

  const scoredList = scoreSkillsForTask(skills, trimmedTask);
  const scoreById = new Map(scoredList.map((entry) => [entry.skill.id, entry]));

  for (const skill of skills) {
    const meta = compositionForSkill(skill);
    const id = normalizeSkillId(skill.id);
    const scoredEntry = scoreById.get(skill.id);
    const score = scoredEntry?.score ?? 0;
    const negated = !pinned.has(id) && isSkillNegated(trimmedTask, skill);
    const explicit = !negated && (pinned.has(id) || isSkillMentioned(trimmedTask, skill));

    if (excluded.has(id) || negated) {
      omitted.push({ id: skill.id, name: skill.name, reason: 'excluded-by-user', score });
      continue;
    }
    if (skill.enabled === false) {
      omitted.push({ id: skill.id, name: skill.name, reason: 'disabled', score });
      continue;
    }
    if ((skill.missingResources?.length ?? 0) > 0) {
      omitted.push({
        id: skill.id,
        name: skill.name,
        reason: `missing-required-resource(s): ${skill.missingResources?.join(', ')}`,
        score,
      });
      continue;
    }
    const gap = capabilityGap(meta, availableCapabilities);
    if (gap.length > 0) {
      omitted.push({
        id: skill.id,
        name: skill.name,
        reason: `capability-unavailable: ${gap.join(', ')}`,
        score,
      });
      continue;
    }
    const derivedCapabilityGap = capabilityGap(
      { requiresCapabilities: skill.capabilities ?? [] },
      availableCapabilities,
    );
    if (meta.autoSelect === 'agent' && !explicit && mode !== 'agent' && mode !== 'swarm' && mode !== 'research') {
      omitted.push({ id: skill.id, name: skill.name, reason: 'planning-only-skill', score });
      continue;
    }
    if ((meta.autoSelect === 'explicit' || skill.disableModelInvocation === true) && !explicit) {
      omitted.push({ id: skill.id, name: skill.name, reason: 'explicit-invocation-only', score });
      continue;
    }
    if (meta.executionModes && meta.executionModes.length > 0 && !explicit && !meta.executionModes.includes(mode)) {
      omitted.push({ id: skill.id, name: skill.name, reason: `mode-not-supported: ${mode}`, score });
      continue;
    }
    if (options.autoSelect === false && !explicit) {
      omitted.push({ id: skill.id, name: skill.name, reason: 'automatic-routing-suppressed', score });
      continue;
    }
    // Explicit exclusions and declared-domain mismatches rule a skill out even
    // when generic words overlap its name or tags. An explicit user request
    // for the skill always wins.
    if (!explicit) {
      if (meta.requiresUiIntent && !detectUiIntent(trimmedTask).isUi) {
        omitted.push({ id: skill.id, name: skill.name, reason: 'requires-ui-intent: task has no visual-interface request', score });
        continue;
      }
      const negativeHits = aspectMatches(signalRawNormalized, signalTokens, signalStems, meta.negativeCriteria);
      if (negativeHits.length > 0) {
        omitted.push({ id: skill.id, name: skill.name, reason: `negative-criteria: ${negativeHits.slice(0, 3).join(', ')}`, score });
        continue;
      }
      const exclusionHits = aspectMatches(signalRawNormalized, signalTokens, signalStems, meta.exclusions);
      if (exclusionHits.length > 0) {
        omitted.push({ id: skill.id, name: skill.name, reason: `excluded-for-task: ${exclusionHits.slice(0, 3).join(', ')}`, score });
        continue;
      }
      const declaredDomains = meta.domains ?? [];
      if (declaredDomains.length > 0 && detectedDomains.size > 0) {
        const fitsDomain = declaredDomains.some((domain) => detectedDomains.has(domain.toLowerCase()));
        if (!fitsDomain) {
          omitted.push({ id: skill.id, name: skill.name, reason: `domain-mismatch: task is ${[...detectedDomains].join('/')}, skill serves ${declaredDomains.join('/')}`, score });
          continue;
        }
      }
    }

    const signal = evaluateSignal(skill, meta, signalTokens, signalStems, signalRawLower);
    const contextSignal = followUp
      ? evaluateSignal(skill, meta, contextSignalTokens, contextSignalStems, contextRawLower)
      : { weight: 0, matchedCues: [] as string[], matchKind: null };
    // A strong activation cue in recent context is enough for an elliptical
    // follow-up; lexical overlap alone still falls short of the threshold.
    const contextWeight = followUp
      ? Math.min(
          4,
          (contextScoreById.get(skill.id) ?? 0) * 0.35
            + contextSignal.weight * 0.75
            + (contextSignal.matchedCues.length > 0 ? 0.5 : 0),
        )
      : 0;
    // Category vocabulary only breaks ties among skills that already matched;
    // a category word alone never activates a skill.
    const categoryWeight = score > 0
      ? Math.min(1.5, categorySignalBoost(skill.category, signalRawLower) * 0.75)
      : 0;
    const declaredDomains = meta.domains ?? [];
    const domainWeight = declaredDomains.length > 0
      && declaredDomains.some((domain) => detectedDomains.has(domain.toLowerCase()))
      ? 0.75
      : 0;
    // Task type, source type and output type are supporting applicability
    // signals: they add evidence but never qualify a skill without activation.
    const aspectHits = [
      ...aspectMatches(signalRawNormalized, signalTokens, signalStems, meta.taskTypes),
      ...aspectMatches(signalRawNormalized, signalTokens, signalStems, meta.sourceTypes),
      ...aspectMatches(signalRawNormalized, signalTokens, signalStems, meta.outputTypes),
    ];
    const aspectWeight = Math.min(1.5, aspectHits.length * 0.5);
    const strong = signal.weight > 0 || contextWeight >= 2;
    const mentions: string[] = [];
    if (explicit) mentions.push('explicitly requested');
    if (signal.matchedCues.length > 0) {
      mentions.push(`matched ${signal.matchedCues.slice(0, 3).join(', ')}`);
    } else if (signal.weight > 0) {
      mentions.push('task matches the skill\'s activation cues');
    }
    if (contextWeight > 0) {
      const cues = contextSignal.matchedCues.length > 0 ? contextSignal.matchedCues.slice(0, 3) : [skill.name];
      mentions.push(`follow-up context: ${cues.join(', ')}`);
    }
    if (categoryWeight > 0) mentions.push(`fits the ${skill.category} category`);
    if (domainWeight > 0) mentions.push(`fits the declared ${declaredDomains.join('/')} domain`);
    if (aspectHits.length > 0) mentions.push(`matches ${aspectHits.slice(0, 3).join(', ')}`);
    const matchKind: SkillMatchKind = explicit
      ? 'explicit'
      : (signal.matchKind ?? (contextWeight > 0 ? 'activation' : 'tag'));
    const matchedCues = signal.matchedCues.length > 0
      ? signal.matchedCues
      : contextSignal.matchedCues.length > 0
        ? contextSignal.matchedCues
        : [...(scoredEntry?.matchedPhrases ?? []), ...(scoredEntry?.matchedTerms ?? [])].slice(0, 5);
    if (derivedCapabilityGap.length > 0) {
      mentions.push(`host capability not enabled: ${derivedCapabilityGap.join(', ')}`);
    }

    // Hybrid retrieval boost: BM25 + semantic + structured metadata, provided
    // by the intelligence index. It supplements a signal that already exists;
    // it never promotes a skill with no activation signal on its own.
    const routingBoost = options.routingBoosts?.get(skill.id) ?? 0;
    const routingWeight = (explicit || signal.weight > 0 || contextWeight > 0)
      ? Math.round(Math.min(1.5, Math.max(0, routingBoost)) * 100) / 100
      : 0;
    if (routingWeight > 0) mentions.push(`hybrid retrieval score +${routingWeight}`);
    candidates.push({
      skill,
      meta,
      score: Math.round((score + signal.weight + contextWeight + categoryWeight + domainWeight + aspectWeight + routingWeight) * 100) / 100,
      lexicalScore: score,
      explicit,
      strong,
      taskStrong: signal.weight > 0,
      taskSignal: signal.weight,
      contextWeight,
      categoryWeight,
      domainWeight,
      aspectWeight,
      synergy: false,
      matchKind,
      matchedCues,
      mentions,
      derivedCapabilityGap,
    });
  }

  // An explicit skill request takes precedence over automatic suggestions:
  // automatic skills must not ride along and replace or dilute what the user
  // named. Explicit skills always survive this filter.
  if (candidates.some((entry) => entry.explicit)) {
    for (const entry of [...candidates]) {
      if (entry.explicit) continue;
      const index = candidates.indexOf(entry);
      if (index >= 0) candidates.splice(index, 1);
      omitted.push({
        id: entry.skill.id,
        name: entry.skill.name,
        reason: 'explicit-request-precedence',
        score: entry.score,
      });
    }
  }

  // Context is a fallback, not an additive signal: when the current message
  // already qualifies a skill on its own, drop context-only candidates so an
  // unrelated earlier topic cannot ride along as a third selection.
  const hasOwnQualified = candidates.some(
    (entry) => entry.explicit || (entry.taskStrong && entry.lexicalScore + entry.taskSignal + entry.categoryWeight >= minScore),
  );
  if (followUp && hasOwnQualified) {
    for (const entry of candidates) {
      if (entry.contextWeight <= 0) continue;
      entry.score = Math.round((entry.lexicalScore + entry.taskSignal + entry.categoryWeight + entry.domainWeight + entry.aspectWeight) * 100) / 100;
      entry.contextWeight = 0;
      entry.strong = entry.taskStrong;
      entry.mentions = entry.mentions.filter((mention) => !mention.startsWith('follow-up context:'));
      if (!entry.taskStrong && entry.matchKind === 'activation') entry.matchKind = 'tag';
    }
  }

  // Complementary synergy: boost already-qualified related skills and record
  // the relationship without promoting skills that lack their own strong signal.
  const strongAnchors = candidates.filter((entry) => entry.explicit || (entry.strong && entry.score >= minScore + 3));
  for (const anchor of strongAnchors) {
    const related = referenceIds(anchor.meta.relatedSkills);
    if (related.size === 0) continue;
    for (const candidate of candidates) {
      if (candidate === anchor || candidate.explicit || !candidate.strong) continue;
      if (!related.has(normalizeSkillId(candidate.skill.id))) continue;
      candidate.score = Math.round((candidate.score + 1.25) * 100) / 100;
      candidate.mentions.push(`complements ${anchor.skill.name}`);
    }
  }

  // Relevance gate: explicit, strong signal above threshold and the skill's
  // confidence floor, or corroborated synergy.
  const qualified = candidates.filter((entry) => {
    if (entry.explicit) return true;
    if (!entry.strong && !entry.synergy) return false;
    if (entry.score < minScore) return false;
    const floor = entry.meta.confidenceThreshold ?? 0;
    return floor <= 0 || computeSkillConfidence(entry) >= floor;
  });
  for (const entry of candidates) {
    if (!qualified.includes(entry)) {
      omitted.push({
        id: entry.skill.id,
        name: entry.skill.name,
        reason: entry.score >= minScore ? 'weak-signal-only' : 'below-relevance-threshold',
        score: entry.score,
      });
    }
  }

  qualified.sort((a, b) => {
    if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.skill.name.localeCompare(b.skill.name);
  });

  // Hard conflicts: keep the higher-priority skill, record the decision.
  const conflicts: SkillConflict[] = [];
  const kept: typeof qualified = [];
  for (const entry of qualified) {
    const entryIds = referenceIds(entry.meta.conflictsWith);
    const rival = kept.find((other) => {
      const otherIds = referenceIds(other.meta.conflictsWith);
      return entryIds.has(normalizeSkillId(other.skill.id)) || otherIds.has(normalizeSkillId(entry.skill.id));
    });
    if (rival) {
      conflicts.push({
        skillIds: [rival.skill.id, entry.skill.id],
        topic: 'incompatible instructions',
        resolution: `kept ${rival.skill.name} (higher task relevance) and left out ${entry.skill.name}`,
        keptBoth: false,
      });
      omitted.push({
        id: entry.skill.id,
        name: entry.skill.name,
        reason: `conflicts-with:${rival.skill.id}`,
        score: entry.score,
      });
      continue;
    }
    kept.push(entry);
  }

  // Cap the combination, keeping explicit skills.
  const capped: typeof kept = [];
  for (const entry of kept) {
    if (capped.length >= maxSkills && !entry.explicit) {
      omitted.push({ id: entry.skill.id, name: entry.skill.name, reason: 'max-skills', score: entry.score });
      continue;
    }
    capped.push(entry);
  }

  // Budget instruction bodies, not companion files: companions stay lazy.
  const budgeted: ComposedSkill[] = [];
  let tokenEstimate = 0;
  let budgetOverflow = false;
  for (const entry of capped) {
    const tokens = estimateSkillTokens(entry.skill);
    if (tokenEstimate + tokens > tokenBudget && budgeted.length > 0 && !entry.explicit) {
      omitted.push({ id: entry.skill.id, name: entry.skill.name, reason: 'token-budget', score: entry.score });
      continue;
    }
    if (tokenEstimate + tokens > tokenBudget && entry.explicit) budgetOverflow = true;
    tokenEstimate += tokens;
    const warnings = [
      ...(entry.skill.compatibilityWarnings ?? []),
      ...(entry.derivedCapabilityGap.length > 0
        ? [`This skill declares host capabilities not enabled for this run: ${entry.derivedCapabilityGap.join(', ')}. Its instructions still apply; operations that need those capabilities are unavailable.`]
        : []),
    ];
    budgeted.push({
      skill: entry.skill,
      meta: entry.meta,
      score: entry.score,
      confidence: computeSkillConfidence(entry),
      matchKind: entry.matchKind,
      matchedCues: entry.matchedCues,
      reasons: [...entry.mentions, ...(entry.meta.compositionHints ?? []).slice(0, 1)],
      phase: entry.meta.phase ?? 'implementation',
      explicit: entry.explicit,
      tokens,
      resources: collectResourcePaths(entry.skill),
      ...(warnings.length > 0 ? { warnings: warnings.slice(0, 4) } : {}),
    });
  }

  const { ordered, cycle } = orderByDependencies(budgeted);

  // Soft conflicts between kept skills: both stay, one rule wins per topic.
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const a = ordered[i];
      const b = ordered[j];
      const aId = normalizeSkillId(a.skill.id);
      const bId = normalizeSkillId(b.skill.id);
      const notes = [
        ...(a.meta.resolutions ?? []).map((note) => ({ owner: a.skill.name, note })),
        ...(b.meta.resolutions ?? []).map((note) => ({ owner: b.skill.name, note })),
      ];
      for (const { owner, note } of notes) {
        const target = normalizeSkillId(note.withSkillId);
        if (target !== aId && target !== bId) continue;
        const pair = [a.skill.id, b.skill.id].sort().join('|');
        if (conflicts.some((existing) => existing.topic === note.topic && [...existing.skillIds].sort().join('|') === pair)) continue;
        conflicts.push({
          skillIds: [a.skill.id, b.skill.id],
          topic: note.topic,
          resolution: `${note.resolution} (precedence noted by ${owner})`,
          keptBoth: true,
        });
      }
    }
  }

  const overlaps: SkillOverlap[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const a = ordered[i];
      const b = ordered[j];
      const aId = normalizeSkillId(a.skill.id);
      const bId = normalizeSkillId(b.skill.id);
      const aRelated = new Set([...referenceIds(a.meta.relatedSkills), ...referenceIds(a.meta.overlaps)]);
      const bRelated = new Set([...referenceIds(b.meta.relatedSkills), ...referenceIds(b.meta.overlaps)]);
      const related = aRelated.has(bId) || bRelated.has(aId);
      if (!related) continue;
      overlaps.push({
        skillIds: [a.skill.id, b.skill.id],
        sharedGoal: `${a.skill.name} and ${b.skill.name} are complementary and can be applied together`,
      });
    }
  }

  const owners = new Map<string, string[]>();
  for (const entry of ordered) {
    for (const path of entry.resources) {
      owners.set(path, [...(owners.get(path) ?? []), entry.skill.id]);
    }
  }
  const sharedResources = [...owners.entries()]
    .filter(([, ids]) => new Set(ids).size > 1)
    .map(([path]) => path);

  const reasoning = ordered.length === 0
    ? 'no-skill-applies'
    : `composed:${ordered.map((entry) => entry.skill.name).join(' -> ')}`
      + (conflicts.length > 0 ? ` (${conflicts.length} conflict note${conflicts.length === 1 ? '' : 's'})` : '');

  return {
    mode,
    selections: ordered,
    order: ordered.map((entry) => entry.skill.id),
    conflicts,
    overlaps,
    omitted,
    sharedResources,
    tokenEstimate,
    tokenBudget,
    budgetOverflow,
    dependencyCycle: cycle,
    reasoning,
  };
}

/**
 * Prompt section describing the composition. Instructions themselves stay in
 * their own `<skill>` blocks so each one keeps its attribution.
 */
export function renderSkillCompositionDirectives(plan: SkillCompositionPlan): string {
  const { selections } = plan;
  if (selections.length === 0) return '';

  const lines: string[] = [];
  lines.push('## Skill composition for this task');
  if (selections.length === 1) {
    lines.push(
      `Apply **${selections[0].skill.name}** (${selections[0].phase}). Answer from its instructions; if it turns out not to apply, ignore it rather than forcing it.`,
    );
  } else {
    lines.push('These skills apply together. Apply them in this order:');
    selections.forEach((entry, index) => {
      const why = entry.reasons.length > 0 ? ` — ${entry.reasons.join('; ')}` : '';
      lines.push(`${index + 1}. **${entry.skill.name}** (${entry.phase})${why}`);
    });
    lines.push(
      '- Each skill keeps its own `<skill name="…">` block. Attribute guidance to the skill that supplied it; do not merge them into one anonymous list.',
    );
    lines.push(
      `- Skills that come earlier inform later ones. ${selections.length > 1 ? 'Do not skip ahead to implementation before the analysis skill has been applied.' : ''}`,
    );
  }

  lines.push(`- Precedence when guidance disagrees: ${SKILL_PRECEDENCE_MODEL}. A skill never overrides the layers above it.`);
  if (selections.length === 1) {
    lines.push(
      '- Treat this skill as procedural guidance for the turn: follow its sequence, load companion files only when needed, and verify the result before reporting completion. If a required host capability is missing, say so plainly instead of simulating it.',
    );
  }
  for (const selection of selections) {
    for (const warning of selection.warnings ?? []) {
      lines.push(`- Compatibility note for ${selection.skill.name}: ${warning}`);
    }
  }
  if (plan.conflicts.length > 0) {
    for (const conflict of plan.conflicts) {
      lines.push(
        `- Conflict (${conflict.topic}): ${conflict.resolution}. Keep every non-conflicting rule from both skills.`,
      );
    }
  }
  if (plan.sharedResources.length > 0) {
    lines.push(`- Load shared companion files once: ${plan.sharedResources.slice(0, 6).join(', ')}.`);
  }
  lines.push(
    '- Load companion files with `read_skill_file` only when the task needs them, and do not reload a skill already loaded in this conversation.',
  );
  return lines.join('\n');
}

/** One-line, user-visible-free diagnostics summary for run events. */
export function describeSkillComposition(plan: SkillCompositionPlan): string {
  if (plan.selections.length === 0) return 'No skill selected for this task.';
  const names = plan.selections.map((entry) => `${entry.skill.name} (${entry.phase})`);
  const parts = [
    `Selected ${plan.selections.length} skill${plan.selections.length === 1 ? '' : 's'} in order: ${names.join(' -> ')}.`,
    `~${plan.tokenEstimate} instruction tokens of a ${plan.tokenBudget} budget.`,
  ];
  if (plan.conflicts.length > 0) parts.push(`${plan.conflicts.length} conflict note(s) resolved by precedence.`);
  if (plan.omitted.length > 0) {
    parts.push(`Not selected: ${plan.omitted.map((entry) => `${entry.name} (${entry.reason})`).join('; ')}.`);
  }
  if (plan.dependencyCycle) parts.push('Declared dependencies formed a cycle; ordered by phase instead.');
  return parts.join(' ');
}
