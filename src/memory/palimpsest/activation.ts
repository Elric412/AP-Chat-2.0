/**
 * Memory Activation Context and semantic applicability.
 *
 * Storage scope is who may read a memory; semantic scope is which tasks the
 * memory may legitimately influence. This module owns the second concept.
 *
 * Retrieval receives a typed `MemoryActivationContext` built only from
 * authoritative signals (explicit workspace/project metadata, conversation
 * association, or an explicit project name in the current user request). It is
 * never guessed from the general nature of a task. Applicability is then a hard
 * gate evaluated before any similarity ranking: an ineligible project memory is
 * removed, not merely down-weighted.
 */

import { axesForClaim, axesForText } from './axes';
import type { PalimpsestState } from './store';
import { normalizeEntityName } from './extract';
import { tokenize } from './text';
import type { Claim, MemoryMode, RecallRequest } from './types';

export type ApplicabilityScope =
  | 'global'
  | 'personal'
  | 'domain'
  | 'project'
  | 'workspace'
  | 'repository'
  | 'conversation'
  | 'session'
  | 'task'
  | 'historical';

export interface Applicability {
  scope: ApplicabilityScope;
  /** Normalised project anchors. Empty on a project row means "unknown project". */
  projects?: string[];
  workspaces?: string[];
  domains?: string[];
  modes?: MemoryMode[];
  taskCategories?: string[];
  /** Required contextual anchors (any-of) when a memory needs an explicit cue. */
  anchors?: string[];
  excludedProjects?: string[];
  excludedContexts?: string[];
  /** Only retrieve when the user explicitly asks about it. */
  requireExplicit?: boolean;
  validFrom?: string;
  validTo?: string;
}

export interface MemorySuppression {
  globally?: boolean;
  projects?: string[];
  domains?: string[];
  contexts?: string[];
  note?: string;
  updatedAt?: string;
}

export type ExecutionSurface = MemoryMode | 'swarm' | 'mission' | 'tool';

export interface MemoryActivationContext {
  userId: string;
  tenantId?: string;
  conversationId?: string;
  sessionId?: string;
  executionMode?: ExecutionSurface;
  taskCategory?: string;
  objective?: string;
  /** Project selected by the host or established by this request. */
  activeProject?: string | null;
  /** Every project explicitly active in this request (cross-project is allowed). */
  activeProjects?: string[];
  activeWorkspace?: string | null;
  repository?: string | null;
  missionId?: string;
  objectiveId?: string;
  mentionedEntities?: string[];
  explicitlyMentionedProjects?: string[];
  constraints?: string[];
  crossProjectReferences?: string[];
  excludedProjects?: string[];
  temporal?: { asOf?: string; historical?: boolean };
  autonomy?: 'low' | 'medium' | 'high';
  privacy?: { sensitiveAllowed?: boolean };
  /** Current request text and resolved mode, always present. */
  query: string;
  mode: MemoryMode;
  questionType?: string;
  /** Where the active project identity came from. */
  projectIdentitySource?: 'explicit' | 'workspace' | 'repository' | 'conversation' | 'mention' | 'unknown';
}

export interface ApplicabilityDecision {
  eligible: boolean;
  code:
    | 'accepted-global'
    | 'accepted-personal'
    | 'accepted-domain'
    | 'accepted-project'
    | 'accepted-project-constraint'
    | 'accepted-workspace'
    | 'accepted-repository'
    | 'accepted-conversation'
    | 'accepted-session'
    | 'accepted-task'
    | 'accepted-historical'
    | 'accepted-dormant-explicit'
    | 'rejected-suppressed'
    | 'rejected-lifecycle'
    | 'rejected-project-mismatch'
    | 'rejected-no-project-context'
    | 'rejected-workspace-mismatch'
    | 'rejected-repository-mismatch'
    | 'rejected-scope-mismatch'
    | 'rejected-domain-mismatch'
    | 'rejected-mode-mismatch'
    | 'rejected-not-explicit'
    | 'rejected-archived'
    | 'rejected-expired';
  reason: string;
  activatedBy?: string;
}

export interface ActivationResolution {
  context: MemoryActivationContext;
  knownProjects: string[];
  mentionedProjects: string[];
}

// The coding domain covers the technical preference facets.
const CODING_AXES = new Set([
  'language',
  'runtime',
  'framework',
  'package_manager',
  'database',
  'editor',
  'testing',
  'styling',
  'os',
]);

const TECHNICAL_PREDICATES = new Set(['works_on', 'project_uses', 'project_constraint']);
const TECHNICAL_SCOPED_PREDICATES = new Set(['uses_tool', 'stopped_using']);

const GENERIC_PROJECT_WORDS = new Set([
  'ai',
  'api',
  'app',
  'the',
  'a',
  'an',
  'this',
  'that',
  'my',
  'our',
  'your',
  'new',
  'website',
  'plugin',
  'component',
  'feature',
  'tool',
  'service',
  'project',
  'application',
  'frontend',
  'backend',
  'dashboard',
  'library',
  'package',
  'module',
  'code',
  'codebase',
  'repo',
  'repository',
  'workspace',
  'debugger',
  'form',
  'page',
  'ui',
]);

export function normalizeProject(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** The project name part of a `works_on` object such as "Atlas, a billing service". */
export function extractProjectName(objectText: string): string {
  const head = objectText.split(/[,;:\u2014\u2013-]\s*/)[0]?.trim() ?? objectText.trim();
  const withoutArticle = head.replace(/^(?:a|an|the|my|our)\s+/i, '').trim();
  return normalizeProject(withoutArticle || head);
}

/** Project names the ledger already knows about. Never the list of all entities. */
export function knownProjectNames(state: PalimpsestState, userId: string): string[] {
  const names = new Set<string>();
  const entityName = new Map(state.entities.filter((e) => e.userId === userId).map((e) => [e.id, e.canonicalName]));
  for (const entity of state.entities) {
    if (entity.userId !== userId) continue;
    if (/\b(project|app|service|product|platform|tool|harness|workspace|repo)\b/i.test(entity.kind)) {
      names.add(normalizeProject(entity.canonicalName));
    }
  }
  for (const claim of state.claims) {
    if (claim.userId !== userId) continue;
    if (claim.status === 'invalidated' || claim.status === 'retracted') continue;
    if (claim.predicate === 'works_on') {
      const name = extractProjectName(claim.objectText);
      if (name.length >= 2) names.add(name);
    } else if (claim.predicate === 'project_uses' || claim.predicate === 'project_constraint') {
      const subject = entityName.get(claim.subjectId);
      if (subject && normalizeEntityName(subject) !== 'user' && subject.length >= 2) {
        names.add(normalizeProject(subject));
      }
    }
  }
  return [...names].filter((name) => name.length >= 2 && !GENERIC_PROJECT_WORDS.has(name)).sort();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function queryMentionsName(query: string, name: string): boolean {
  const normalized = normalizeProject(name);
  if (!normalized) return false;
  const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegex(normalized.replace(/ /g, '[\\s_-]+'))}([^a-z0-9]|$)`, 'i');
  return pattern.test(query);
}

/**
 * Explicit project names in the current request.
 *
 * Known projects match by name. Unknown proper nouns only count when a project
 * cue sits next to them ("in Detent", "for AP-Chat", "AP-Chat's"), and generic
 * words are rejected. No inference from task type ever happens here.
 */
export function extractExplicitProjectMentions(query: string, knownProjects: readonly string[]): string[] {
  const mentioned = new Set<string>();
  for (const project of knownProjects) {
    if (queryMentionsName(query, project)) mentioned.add(project);
  }

  const cuePatterns = [
    /\b(?:in|for|inside|within|on|of|to|with|about)\s+([A-Z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*)\b/g,
    /\b([A-Z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*)(?:'s|\u2019s)\b/g,
  ];
  for (const pattern of cuePatterns) {
    for (const match of query.matchAll(pattern)) {
      const candidate = normalizeProject(match[1] ?? '');
      if (!candidate || candidate.length < 2) continue;
      if (GENERIC_PROJECT_WORDS.has(candidate)) continue;
      if (/^(?:i|we|you|it|this|that|these|those|they|he|she)$/i.test(candidate)) continue;
      // Only keep names with an uppercase letter in the original token.
      const original = match[1] ?? '';
      if (!/[A-Z]/.test(original)) continue;
      mentioned.add(candidate);
    }
  }
  return [...mentioned];
}

export function resolveActivationContext(
  state: PalimpsestState,
  request: RecallRequest,
  options: { mode: MemoryMode; questionType?: string; now: string },
): ActivationResolution {
  const partial = request.activation ?? {};
  const knownProjects = knownProjectNames(state, request.userId);
  const query = request.query.text.trim();
  const mentioned = new Set<string>();

  for (const project of extractExplicitProjectMentions(query, knownProjects)) mentioned.add(project);
  for (const project of partial.explicitlyMentionedProjects ?? []) {
    const normalized = normalizeProject(project);
    if (normalized) mentioned.add(normalized);
  }
  for (const project of partial.activeProjects ?? []) {
    // Active projects supplied by an authoritative caller are treated as explicit.
    const normalized = normalizeProject(project);
    if (normalized) mentioned.add(normalized);
  }

  const conversationId = partial.conversationId ?? request.sessionId;
  const sessionId = partial.sessionId ?? request.sessionId;
  const excludedProjects = new Set((partial.excludedProjects ?? []).map(normalizeProject).filter(Boolean));

  // Conversation-to-project association is authoritative only when this request
  // carries no competing explicit mention.
  let associated: string | undefined;
  const associations = state.conversationProjects ?? {};
  if (mentioned.size === 0 && conversationId && associations[conversationId]) {
    associated = normalizeProject(associations[conversationId].project);
  }

  let activeProjects: string[];
  let source: MemoryActivationContext['projectIdentitySource'] = 'unknown';
  if (mentioned.size > 0) {
    activeProjects = [...mentioned].filter((project) => !excludedProjects.has(project));
    source = 'mention';
  } else if (associated) {
    activeProjects = excludedProjects.has(associated) ? [] : [associated];
    source = 'conversation';
  } else if (partial.activeProject) {
    const normalized = normalizeProject(partial.activeProject);
    activeProjects = normalized && !excludedProjects.has(normalized) ? [normalized] : [];
    source = 'explicit';
  } else if (partial.activeWorkspace) {
    activeProjects = [];
    source = 'workspace';
  } else if (partial.repository) {
    activeProjects = [];
    source = 'repository';
  } else {
    activeProjects = [];
    source = 'unknown';
  }

  if ((partial.activeProject || partial.activeWorkspace || partial.repository) && activeProjects.length > 0 && source === 'mention') {
    // Prefer the explicit metadata label when it matches an explicit mention.
    const provided = normalizeProject(partial.activeProject ?? partial.activeWorkspace ?? partial.repository ?? '');
    if (provided && activeProjects.includes(provided) && partial.activeProject) source = 'explicit';
    else if (partial.repository && activeProjects.includes(normalizeProject(partial.repository))) source = 'repository';
    else if (partial.activeWorkspace && activeProjects.includes(normalizeProject(partial.activeWorkspace))) source = 'workspace';
  }

  const historical =
    partial.temporal?.historical === true ||
    options.questionType === 'historical' ||
    options.questionType === 'episodic' ||
    Boolean(request.asOf) ||
    /\b(?:before|previously|used to|historically|back then|old(?:er)? version|what was|was the|earlier)\b/i.test(query);

  return {
    knownProjects,
    mentionedProjects: [...mentioned],
    context: {
      userId: request.userId,
      ...(partial.tenantId ? { tenantId: partial.tenantId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(sessionId ? { sessionId } : {}),
      executionMode: partial.executionMode ?? options.mode,
      ...(partial.taskCategory ? { taskCategory: partial.taskCategory } : {}),
      ...(partial.objective ? { objective: partial.objective } : {}),
      activeProject: activeProjects[0] ?? null,
      activeProjects,
      activeWorkspace: partial.activeWorkspace ? normalizeProject(partial.activeWorkspace) : null,
      repository: partial.repository ? normalizeProject(partial.repository) : null,
      ...(partial.missionId ? { missionId: partial.missionId } : {}),
      ...(partial.objectiveId ? { objectiveId: partial.objectiveId } : {}),
      ...(partial.mentionedEntities ? { mentionedEntities: partial.mentionedEntities } : {}),
      explicitlyMentionedProjects: [...mentioned],
      ...(partial.constraints ? { constraints: partial.constraints } : {}),
      ...(partial.crossProjectReferences ? { crossProjectReferences: partial.crossProjectReferences } : {}),
      ...(excludedProjects.size > 0 ? { excludedProjects: [...excludedProjects] } : {}),
      ...(partial.temporal ? { temporal: partial.temporal } : {}),
      ...(partial.autonomy ? { autonomy: partial.autonomy } : {}),
      ...(partial.privacy ? { privacy: partial.privacy } : {}),
      query,
      mode: options.mode,
      ...(options.questionType ? { questionType: options.questionType } : {}),
      projectIdentitySource: source,
    },
  };
}

/**
 * Classify a claim's semantic applicability.
 *
 * Project-shaped predicates and technology facts that name a project are
 * project-scoped. Technical preferences are domain-scoped to coding. Standing
 * instructions are global. Everything else is personal. Existing persisted
 * applicability wins; this function is deterministic and additive.
 */
export function classifyApplicability(
  claim: Pick<Claim, 'predicate' | 'slot' | 'objectText' | 'subjectId' | 'applicability'> & { userId?: string },
  state: PalimpsestState,
  userId = claim.userId ?? '',
): Applicability {
  if (claim.applicability) return claim.applicability;
  const entityName = state.entities.find((entity) => entity.id === claim.subjectId && entity.userId === userId)?.canonicalName;
  const known = knownProjectNames(state, userId);
  const inlineProject = /\b(?:in|for|inside|on)\s+([A-Z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*)\b/.exec(claim.objectText)?.[1];
  const inlineNormalized = inlineProject ? normalizeProject(inlineProject) : undefined;
  const projectInObject = known.find((project) => queryMentionsName(`${claim.predicate} ${claim.slot ?? ''} ${claim.objectText}`, project)) ??
    (inlineNormalized && !GENERIC_PROJECT_WORDS.has(inlineNormalized) && inlineNormalized.length >= 2 ? inlineNormalized : undefined);

  switch (claim.predicate) {
    case 'works_on': {
      const project = extractProjectName(claim.objectText);
      return { scope: 'project', projects: project ? [project] : [] };
    }
    case 'project_uses': {
      const subject = entityName && normalizeEntityName(entityName) !== 'user' ? normalizeProject(entityName) : undefined;
      return { scope: 'project', ...(subject ? { projects: [subject] } : {}) };
    }
    case 'project_constraint':
      return { scope: 'project', projects: [] };
    case 'constraint:never':
    case 'perm:allow_action':
    case 'perm:deny_action':
      return { scope: 'global' };
    case 'uses_tool':
    case 'stopped_using':
    case 'prefers':
    case 'dislikes': {
      if (projectInObject) return { scope: 'project', projects: [projectInObject] };
      if (TECHNICAL_SCOPED_PREDICATES.has(claim.predicate) || isTechnicalSlot(claim.slot)) {
        return { scope: 'domain', domains: ['coding'] };
      }
      return { scope: 'personal' };
    }
    default:
      return { scope: 'personal' };
  }
}

function isTechnicalSlot(slot: string | undefined): boolean {
  if (!slot) return false;
  return (
    slot === 'language' ||
    slot === 'framework' ||
    slot === 'package_manager' ||
    slot === 'database' ||
    slot === 'editor' ||
    slot === 'indentation' ||
    slot === 'runtime' ||
    slot === 'testing' ||
    slot === 'styling' ||
    slot === 'os'
  );
}

export function claimProjectAnchors(claim: Pick<Claim, 'predicate' | 'slot' | 'objectText' | 'subjectId' | 'applicability'>, state: PalimpsestState, userId?: string): string[] {
  const applicability = classifyApplicability(claim, state, userId);
  if (applicability.projects?.length) return applicability.projects;
  if (claim.predicate === 'works_on') return [extractProjectName(claim.objectText)];
  const entityName = state.entities.find((entity) => entity.id === claim.subjectId)?.canonicalName;
  if (claim.predicate === 'project_uses' && entityName && normalizeEntityName(entityName) !== 'user') {
    return [normalizeProject(entityName)];
  }
  return [];
}

/** Does this claim name or touch a project the user explicitly expects? */
export function claimTouchesProject(claim: Claim, state: PalimpsestState, project: string): boolean {
  const normalized = normalizeProject(project);
  return claimProjectAnchors(claim, state).includes(normalized) || queryMentionsName(claim.objectText, normalized);
}

function decision(eligible: boolean, code: ApplicabilityDecision['code'], reason: string, activatedBy?: string): ApplicabilityDecision {
  return { eligible, code, reason, ...(activatedBy ? { activatedBy } : {}) };
}

function intersects(left: readonly string[] | undefined, right: ReadonlySet<string>): boolean {
  return (left ?? []).some((value) => right.has(value));
}

/**
 * Hard applicability gate. Runs before relevance scoring and never consults
 * similarity scores; a high dense/lexical score cannot override it.
 */
export function evaluateApplicability(
  claim: Claim,
  ctx: MemoryActivationContext,
  state: PalimpsestState,
  options: { asOf?: string; questionType?: string } = {},
): ApplicabilityDecision {
  const applicability = classifyApplicability(claim, state, ctx.userId);
  const query = ctx.query;
  const queryAxes = new Set(axesForText(query));
  const queryTokens = new Set(tokenize(query));
  const activeProjects = new Set((ctx.activeProjects ?? []).map(normalizeProject));
  const mentioned = new Set([...(ctx.explicitlyMentionedProjects ?? []), ...activeProjects].map(normalizeProject));
  const anchors = claimProjectAnchors(claim, state, ctx.userId);
  const explicitAnchor = anchors.some((anchor) => mentioned.has(anchor) || queryMentionsName(query, anchor));
  const historical =
    ctx.temporal?.historical === true ||
    ctx.questionType === 'historical' ||
    ctx.questionType === 'episodic' ||
    /^(?:historical|episodic)$/.test(options.questionType ?? '');

  // 1. Targeted suppression changes activation, not the memory itself.
  const suppression = claim.suppression;
  if (suppression) {
    if (suppression.globally && !explicitAnchor) {
      return decision(false, 'rejected-suppressed', 'Memory is globally suppressed by the user');
    }
    if (suppression.projects && [...activeProjects].some((project) => suppression.projects?.includes(project)) && !explicitAnchor) {
      return decision(false, 'rejected-suppressed', `Memory is suppressed for project ${[...activeProjects].join(', ')}`);
    }
    if (suppression.domains && intersects(suppression.domains, new Set([ctx.mode, ...queryAxes]))) {
      if (!explicitAnchor) return decision(false, 'rejected-suppressed', 'Memory is suppressed for this domain');
    }
    if (suppression.contexts && intersects(suppression.contexts, new Set([ctx.mode, ctx.taskCategory ?? '']))) {
      if (!explicitAnchor) return decision(false, 'rejected-suppressed', 'Memory is suppressed for this context');
    }
  }

  // 2. Lifecycle states that must never be activated without explicit intent.
  const lifecycle = claim.lifecycle;
  if (lifecycle === 'retracted' || lifecycle === 'expired' || claim.status === 'retracted' || claim.status === 'invalidated') {
    return decision(false, 'rejected-expired', `Memory lifecycle is ${lifecycle ?? claim.status}`);
  }
  const asOf = options.asOf ?? ctx.temporal?.asOf;
  if (applicability.validFrom && asOf && Date.parse(applicability.validFrom) > Date.parse(asOf)) {
    return decision(false, 'rejected-expired', 'Memory applicability window has not started');
  }
  if (applicability.validTo && asOf && Date.parse(applicability.validTo) <= Date.parse(asOf)) {
    return decision(false, 'rejected-expired', 'Memory applicability window ended');
  }
  if (lifecycle === 'archived' && !explicitAnchor && !historical) {
    return decision(false, 'rejected-archived', 'Memory is archived; ask for it explicitly to retrieve');
  }
  if (lifecycle === 'dormant' && applicability.scope !== 'project') {
    const relevant =
      historical ||
      explicitAnchor ||
      axesForText(query).some((axis) => axesForClaim(claim).includes(axis)) ||
      overlapsTokens(`${claim.predicate} ${claim.objectText}`, queryTokens);
    if (!relevant) {
      return decision(false, 'rejected-lifecycle', 'Memory is dormant and this request does not ask for it');
    }
  }

  // 3. Explicit exclusions from the context always win.
  if (applicability.excludedProjects && [...activeProjects].some((project) => applicability.excludedProjects?.includes(project))) {
    return decision(false, 'rejected-project-mismatch', 'Project is excluded from this context');
  }
  if (applicability.excludedContexts?.includes(ctx.mode)) {
    return decision(false, 'rejected-scope-mismatch', `Memory excludes execution mode ${ctx.mode}`);
  }
  if (applicability.modes && !applicability.modes.includes(ctx.mode)) {
    return decision(false, 'rejected-mode-mismatch', `Memory applies to ${applicability.modes.join(', ')}, not ${ctx.mode}`);
  }
  if (applicability.taskCategories && ctx.taskCategory && !applicability.taskCategories.includes(ctx.taskCategory)) {
    return decision(false, 'rejected-scope-mismatch', `Memory excludes task category ${ctx.taskCategory}`);
  }

  // 4. Scope-specific matching.
  switch (applicability.scope) {
    case 'global':
      return decision(true, 'accepted-global', 'Globally applicable memory', 'global');
    case 'personal':
      return decision(true, 'accepted-personal', 'Personal memory applicable to the user', 'personal');
    case 'domain': {
      const domains = applicability.domains ?? [];
      const domainMatch =
        domains.length === 0 ||
        domains.some((domain) => (domain === 'coding' && isCodingContext(ctx.mode, queryAxes))) ||
        domains.includes(ctx.mode);
      if (!domainMatch) {
        return decision(false, 'rejected-domain-mismatch', `Memory applies to domain ${domains.join(', ') || 'unspecified'}`);
      }
      if (applicability.anchors?.length && !historical) {
        const anchorMatch = applicability.anchors.some((anchor) => queryTokens.has(anchor.toLowerCase()) || queryMentionsName(query, anchor));
        if (!anchorMatch) return decision(false, 'rejected-scope-mismatch', 'Required contextual anchor is missing');
      }
      return decision(true, 'accepted-domain', `Domain memory (${domains.join(', ') || ctx.mode})`, 'domain');
    }
    case 'project': {
      const projects = (applicability.projects ?? []).map(normalizeProject).filter(Boolean);
      if (projects.length > 0) {
        const matched = projects.filter((project) => activeProjects.has(project) || queryMentionsName(query, project));
        if (matched.length === 0) {
          if (activeProjects.size === 0) {
            return decision(false, 'rejected-no-project-context', `Project memory for ${projects.join(', ')} needs an active project`);
          }
          return decision(false, 'rejected-project-mismatch', `Project scope mismatch: memory is for ${projects.join(', ')}, context is ${[...activeProjects].join(', ')}`);
        }
        if (lifecycle === 'dormant') {
          return decision(true, 'accepted-dormant-explicit', `Dormant project memory activated by explicit project ${matched[0]}`, `project:${matched[0]}`);
        }
        return decision(true, 'accepted-project', `Project scope match: ${matched[0]}`, `project:${matched[0]}`);
      }
      // Unknown project anchor: conservative. Never apply inside a known,
      // different project. Without an active project, only a direct technical
      // cue (e.g. "which Node version?") may activate it.
      if (activeProjects.size > 0) {
        return decision(false, 'rejected-project-mismatch', 'Project memory has no anchor matching the active project');
      }
      const directTechnical =
        isCodingContext(ctx.mode, queryAxes) &&
        (queryAxes.has('constraints') ||
          queryAxes.has('runtime') ||
          overlapsTokens(claim.objectText, queryTokens));
      if (directTechnical) {
        return decision(true, 'accepted-project-constraint', 'Unanchored project constraint matches a direct technical question', 'project-constraint');
      }
      return decision(false, 'rejected-no-project-context', 'Project memory has no active project anchor');
    }
    case 'workspace': {
      const workspaces = (applicability.workspaces ?? []).map(normalizeProject);
      if (!ctx.activeWorkspace || !workspaces.includes(ctx.activeWorkspace)) {
        return decision(false, 'rejected-workspace-mismatch', 'Workspace scope mismatch');
      }
      return decision(true, 'accepted-workspace', `Workspace scope match: ${ctx.activeWorkspace}`, 'workspace');
    }
    case 'repository': {
      const repos = (applicability.workspaces ?? []).map(normalizeProject);
      if (!ctx.repository || !repos.includes(ctx.repository)) {
        return decision(false, 'rejected-repository-mismatch', 'Repository scope mismatch');
      }
      return decision(true, 'accepted-repository', `Repository scope match: ${ctx.repository}`, 'repository');
    }
    case 'conversation': {
      const target = applicability.anchors?.[0];
      if (!target || target !== ctx.conversationId) {
        return decision(false, 'rejected-scope-mismatch', 'Conversation-scoped memory is not from this conversation');
      }
      return decision(true, 'accepted-conversation', 'Conversation scope match', 'conversation');
    }
    case 'session': {
      const target = applicability.anchors?.[0];
      if (!target || target !== ctx.sessionId) {
        return decision(false, 'rejected-scope-mismatch', 'Session-scoped memory is not from this session');
      }
      return decision(true, 'accepted-session', 'Session scope match', 'session');
    }
    case 'task': {
      const target = applicability.anchors?.[0];
      if (!target || target !== (ctx.objectiveId ?? ctx.missionId) || !target) {
        return decision(false, 'rejected-scope-mismatch', 'Task-scoped memory is not from this task');
      }
      return decision(true, 'accepted-task', 'Task scope match', 'task');
    }
    case 'historical': {
      if (!historical && !explicitAnchor) {
        return decision(false, 'rejected-not-explicit', 'Historical memory requires a historical or explicit request');
      }
      return decision(true, 'accepted-historical', 'Historical memory requested explicitly', 'historical');
    }
  }
}

export function isCodingContext(mode: MemoryMode, queryAxes: ReadonlySet<string>): boolean {
  if (mode === 'coding' || mode === 'agent') return true;
  for (const axis of queryAxes) if (CODING_AXES.has(axis)) return true;
  return false;
}

export function overlapsTokens(text: string, queryTokens: ReadonlySet<string>): boolean {
  const tokens = tokenize(text);
  return tokens.some((token) => queryTokens.has(token));
}

/**
 * Applicability for derived rows (beliefs, patterns, views). A derived row can
 * only be as broadly applicable as its support: if any support is project-bound,
 * the derived row is project-bound (or explicitly mixed-project, never silently
 * global).
 */
export function applicabilityForDerived(
  state: PalimpsestState,
  supportClaimIds: readonly string[],
  axis?: string,
): Applicability {
  const claims = supportClaimIds
    .map((id) => state.claims.find((claim) => claim.id === id))
    .filter((claim): claim is Claim => claim !== undefined);
  if (claims.length === 0) return { scope: 'personal' };
  const scopes = claims.map((claim) => classifyApplicability(claim, state));
  const projectScopes = scopes.filter((item) => item.scope === 'project');
  if (projectScopes.length === 0) {
    if (scopes.every((item) => item.scope === 'global' || item.scope === 'personal' || item.scope === 'domain')) {
      if (scopes.some((item) => item.scope === 'global')) return { scope: 'global' };
      if (scopes.every((item) => item.scope === 'domain')) return { scope: 'domain', domains: ['coding'] };
      return { scope: 'personal' };
    }
    return scopes[0] ?? { scope: 'personal' };
  }
  const projects = [...new Set(projectScopes.flatMap((item) => item.projects ?? []).filter(Boolean))];
  // A recurring project theme lists distinct projects; it is not a fact about
  // any single project and carries no project-specific constraint.
  if (axis === 'projects' && projects.length >= 2) {
    return { scope: 'personal' };
  }
  if (projects.length === 1 && projectScopes.length === claims.length) {
    return { scope: 'project', projects: [projects[0] as string] };
  }
  if (projects.length > 0) return { scope: 'project', projects };
  return { scope: 'project', projects: [] };
}

export function evaluateDerivedApplicability(
  supportClaimIds: readonly string[],
  ctx: MemoryActivationContext,
  state: PalimpsestState,
  axis?: string,
): ApplicabilityDecision {
  const synthetic: Claim = {
    id: '__derived__',
    userId: ctx.userId,
    scopeId: 'personal',
    subjectId: '',
    predicate: 'note',
    object: { type: 'string', value: '' },
    objectText: '',
    claimant: { kind: 'user' },
    polarity: true,
    evidence: [],
    observedOrder: [0, 0, 0],
    observedAt: new Date(0).toISOString(),
    recordedAt: new Date(0).toISOString(),
    volatility: 'durable',
    confidence: 0.5,
    trust: 2,
    status: 'asserted',
    flags: {},
    buildId: '',
    utility: { alpha: 1, beta: 1 },
    applicability: applicabilityForDerived(state, supportClaimIds, axis),
  };
  return evaluateApplicability(synthetic, ctx, state);
}

export function isProjectScopedClaim(claim: Claim, state: PalimpsestState): boolean {
  return classifyApplicability(claim, state).scope === 'project';
}

/** Legacy rows that predate applicability metadata gain it without losing data. */
export function backfillApplicability(state: PalimpsestState, userId: string): number {
  let updated = 0;
  for (const claim of state.claims) {
    if (claim.userId !== userId) continue;
    if (claim.applicability) continue;
    const derived = classifyApplicability(claim, state, userId);
    claim.applicability = derived;
    updated += 1;
  }
  for (const pattern of state.patterns) {
    if (pattern.userId !== userId || pattern.applicability) continue;
    pattern.applicability = applicabilityForDerived(state, pattern.supportClaimIds, pattern.axis);
    updated += 1;
  }
  return updated;
}

/** Record an explicit conversation-to-project association for later turns. */
export function rememberConversationProject(
  state: PalimpsestState,
  conversationId: string | undefined,
  ctx: MemoryActivationContext,
  now: string,
): void {
  const activeProjects = ctx.activeProjects ?? [];
  if (!conversationId || activeProjects.length !== 1) return;
  const project = activeProjects[0];
  if (!project) return;
  // Only explicit/authoritative sources establish an association.
  if (ctx.projectIdentitySource !== 'mention' && ctx.projectIdentitySource !== 'explicit' && ctx.projectIdentitySource !== 'workspace' && ctx.projectIdentitySource !== 'repository') {
    return;
  }
  if (!state.conversationProjects) state.conversationProjects = {};
  state.conversationProjects[conversationId] = { project, updatedAt: now };
}
