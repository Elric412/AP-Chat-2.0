/**
 * Experiential reasoning memory.
 *
 * Adopts the transferable part of ReasoningBank and Reflexion: learn a strategy
 * from verified outcomes, on both success and failure, and keep it scoped,
 * evidenced and reversible. It never stores a transcript and never treats an
 * unverified completion as evidence.
 */

import type {
  BeliefScope,
  ExperientialLesson,
  ExperientialOutcomeKind,
  ExperientialRevision,
  FrictionKind,
  InteractionEpisode,
  LearningPolicy,
  TurnContext,
} from './types';
import { clamp01, contentId, decay, hashText, round } from './util';

export interface CounterfactualInput {
  readonly alternative: string;
  readonly evidence: string;
}

export interface ExperientialDraft {
  readonly signature: string;
  readonly kind: ExperientialOutcomeKind;
  readonly lesson: Omit<
    ExperientialLesson,
    'id' | 'alpha' | 'beta' | 'confidence' | 'sampleCount' | 'appliedCount' | 'helpedCount' | 'hurtCount' | 'status' | 'supersedes' | 'supersededBy' | 'createdAt' | 'updatedAt' | 'retiredAt' | 'history'
  >;
}

const POSITIVE_PRIOR = 0.5;

/** Outcome classification that never counts an unverified completion as success. */
export function experientialKind(episode: InteractionEpisode): ExperientialOutcomeKind | null {
  if (episode.outcome.userCorrected) return 'correction';
  if (episode.outcome.verified && episode.outcome.completed) return 'success';
  if (!episode.outcome.completed || episode.outcome.failureKinds.length > 0) return 'failure';
  const expectsVerification = episode.surface === 'agent'
    || episode.surface === 'mission'
    || episode.surface === 'job'
    || episode.components.tools.length > 0;
  if (expectsVerification && !episode.outcome.verified) return 'failure';
  return null;
}

function inferredFailureMode(episode: InteractionEpisode, kind: ExperientialOutcomeKind): FrictionKind | null {
  if (kind === 'success' || kind === 'counterfactual') return null;
  if (episode.outcome.failureKinds.length > 0) return episode.outcome.failureKinds[0];
  if (kind === 'correction') return 'preference_mismatch';
  if (!episode.outcome.completed && episode.components.tools.length === 0) return 'task_understanding';
  if (!episode.outcome.verified && episode.components.tools.length > 0) return 'verification_weakness';
  return 'strategy_problem';
}

const PREVENTION: Readonly<Record<FrictionKind, string>> = Object.freeze({
  preference_mismatch: 'Re-read the explicit instruction for this context before answering; the user already stated a different preference.',
  task_understanding: 'Restate the task and its acceptance criteria before choosing a strategy.',
  context_failure: 'Inspect the relevant external context first instead of relying on memory of it.',
  model_limitation: 'Prefer a component with verified competence for this task category when one is available.',
  tool_failure: 'Check the tool schema and failure before calling it again; use an alternative when it fails twice.',
  skill_mismatch: 'Load only the skill whose trigger matches this task, and verify it fits before following it.',
  strategy_problem: 'Change approach after a failed step; do not repeat the same strategy without new evidence.',
  ui_discoverability: 'Point to the specific workspace control instead of assuming the user can find it.',
  verification_weakness: 'Run the project checks after the last change and report exactly what was verified.',
});

function preventionFor(kind: ExperientialOutcomeKind, failureMode: FrictionKind | null, episode: InteractionEpisode): string {
  if (kind === 'success') {
    return `Use ${episode.components.strategy} for ${episode.taskType} tasks when the same tools and verification apply; it produced verified results.`;
  }
  const failingTools = (episode.toolOutcomes ?? [])
    .filter((tool) => tool.observed && (tool.status === 'error' || tool.status === 'timeout' || tool.status === 'denied'));
  if (failureMode === 'tool_failure' && failingTools.length > 0) {
    const names = [...new Set(failingTools.map((tool) => tool.toolName))].slice(0, 3).join(', ');
    const category = failingTools.find((tool) => tool.errorCategory)?.errorCategory;
    return `Tool ${names} failed${category ? ` (${category})` : ''} during ${episode.taskType}; inspect inputs/schema and use an alternative before retrying.`;
  }
  if (failureMode !== null) return PREVENTION[failureMode];
  return `After a ${episode.taskType} run with ${episode.components.strategy}, confirm the outcome with an independent check before reporting it.`;
}

export function experientialSignature(input: {
  readonly kind: ExperientialOutcomeKind;
  readonly taskType: string;
  readonly projectId: string | null;
  readonly strategy: string;
  readonly failureMode: FrictionKind | null;
}): string {
  return contentId('xp', input.kind, input.taskType, input.projectId ?? 'shared', input.strategy, input.failureMode ?? 'none');
}

export function draftExperiential(
  episode: InteractionEpisode,
  options: { readonly counterfactual?: CounterfactualInput } = {},
): ExperientialDraft | null {
  const baseKind = experientialKind(episode);
  if (baseKind === null) return null;
  const kind: ExperientialOutcomeKind = options.counterfactual && baseKind === 'failure' ? 'counterfactual' : baseKind;
  const failureMode = inferredFailureMode(episode, kind);
  // A counterfactual claim is only recorded when the caller supplies evidence.
  if (kind === 'counterfactual' && !options.counterfactual?.evidence.trim()) return null;
  const signature = experientialSignature({
    kind,
    taskType: episode.taskType,
    projectId: episode.projectId,
    strategy: episode.components.strategy,
    failureMode,
  });
  const scope: BeliefScope = {
    taskType: episode.taskType,
    // A project-specific success never leaks into another project.
    projectId: episode.projectId,
    interactionMode: null,
    executionStage: null,
  };
  const tools = episode.components.tools;
  const skills = episode.components.skills;
  const observed = episode.outcome.completed
    ? `${episode.outcome.verified ? 'verified' : 'unverified'} completion via ${episode.outcome.verificationMethod}`
    : 'did not complete';
  const prevention = kind === 'counterfactual' && options.counterfactual
    ? `Consider ${options.counterfactual.alternative} instead of ${episode.components.strategy} for this situation: ${options.counterfactual.evidence}`
    : preventionFor(kind, failureMode, episode);
  return {
    signature,
    kind,
    lesson: {
      ownerId: episode.ownerId,
      tenantId: episode.tenantId,
      surface: episode.surface,
      taskType: episode.taskType,
      projectId: episode.projectId,
      scope,
      kind,
      strategy: episode.components.strategy,
      decision: `used ${episode.components.strategy} with ${tools.length} tool(s) and ${skills.length} skill(s)`,
      expectedOutcome: `complete the ${episode.taskType} task with a verifiable result`,
      observedOutcome: observed,
      failureMode,
      prevention,
      applicability: [
        `task:${episode.taskType}`,
        `surface:${episode.surface}`,
        `strategy:${episode.components.strategy}`,
        ...(episode.projectId ? [`project:${episode.projectId}`] : []),
        ...tools.slice(0, 6).map((tool) => `tool:${tool}`),
      ],
      evidenceIds: [...episode.evidenceIds],
      verified: episode.outcome.verified,
      relatedIds: [],
      counterfactual: kind === 'counterfactual' && options.counterfactual
        ? { alternative: options.counterfactual.alternative, evidence: options.counterfactual.evidence }
        : null,
    },
  };
}

function evidenceWeight(kind: ExperientialOutcomeKind): number {
  if (kind === 'correction') return 2;
  if (kind === 'success') return 1;
  return 1;
}

function minSamplesFor(kind: ExperientialOutcomeKind): number {
  // Explicit correction outranks weak behavioural inference.
  return kind === 'correction' ? 1 : 2;
}

function makeLesson(draft: ExperientialDraft, at: number): ExperientialLesson {
  const weight = evidenceWeight(draft.kind);
  const alpha = POSITIVE_PRIOR + weight;
  const beta = 1;
  const confidence = round(alpha / (alpha + beta));
  return {
    ...draft.lesson,
    id: contentId('lesson', draft.signature),
    alpha,
    beta,
    confidence,
    sampleCount: 1,
    appliedCount: 0,
    helpedCount: 0,
    hurtCount: 0,
    status: 'candidate',
    supersedes: null,
    supersededBy: null,
    createdAt: at,
    updatedAt: at,
    retiredAt: null,
    history: [{ at, confidence, sampleCount: 1, reason: `observed ${draft.kind}`, evidenceIds: draft.lesson.evidenceIds.slice(-4) }],
  };
}

/**
 * Fold one more observation into an existing lesson. A retired lesson is not
 * resurrected by the same evidence that retired it.
 */
export function applyExperiential(
  existing: ExperientialLesson | null,
  draft: ExperientialDraft,
  policy: LearningPolicy,
  at: number,
): { readonly lesson: ExperientialLesson; readonly created: boolean; readonly promoted: boolean } {
  if (existing === null) {
    const lesson = makeLesson(draft, at);
    const minSamples = minSamplesFor(draft.kind);
    const promoted = lesson.sampleCount >= minSamples && lesson.confidence >= Math.min(0.6, policy.runtimeConfidence);
    return { lesson: promoted ? { ...lesson, status: 'active' } : lesson, created: true, promoted };
  }
  const weight = evidenceWeight(draft.kind);
  const alpha = existing.alpha + weight;
  const beta = existing.beta;
  const confidence = round(alpha / (alpha + beta));
  const sampleCount = existing.sampleCount + 1;
  const minSamples = minSamplesFor(draft.kind);
  const promoted = existing.status === 'candidate'
    && sampleCount >= minSamples
    && confidence >= Math.min(0.6, policy.runtimeConfidence);
  const nextStatus = promoted ? 'active' : existing.status;
  const revision: ExperientialRevision = {
    at,
    confidence,
    sampleCount,
    reason: `observed ${draft.kind} again`,
    evidenceIds: draft.lesson.evidenceIds.slice(-4),
  };
  return {
    created: false,
    promoted,
    lesson: {
      ...existing,
      alpha,
      beta,
      confidence,
      sampleCount,
      status: nextStatus,
      evidenceIds: [...new Set([...existing.evidenceIds, ...draft.lesson.evidenceIds])].slice(-40),
      relatedIds: [...new Set([...existing.relatedIds, ...draft.lesson.relatedIds])].slice(-20),
      counterfactual: existing.counterfactual ?? draft.lesson.counterfactual,
      updatedAt: at,
      history: [...existing.history, revision].slice(-20),
    },
  };
}

export function retireExperiential(lesson: ExperientialLesson, at: number, reason: string): ExperientialLesson {
  if (lesson.status === 'retired') return lesson;
  return {
    ...lesson,
    status: 'retired',
    retiredAt: at,
    updatedAt: at,
    history: [...lesson.history, {
      at,
      confidence: lesson.confidence,
      sampleCount: lesson.sampleCount,
      reason: `retired: ${reason}`,
      evidenceIds: [],
    }].slice(-20),
  };
}

export interface ExperientialQuery {
  readonly taskType: string;
  readonly projectId: string | null;
  readonly surface: string;
  readonly prompt: string;
  readonly tools?: readonly string[];
  readonly now: number;
  readonly limit?: number;
}

function stemWord(word: string): string {
  if (word.length <= 4) return word;
  return word.replace(/(?:ing|tion|ment|ness|ed|er|es|s)$/, '');
}

function tokens(text: string): Set<string> {
  return new Set(
    text.toLowerCase()
      .replace(/[^a-z0-9_]+/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 2)
      .map(stemWord),
  );
}

function overlap(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.min(left.size, right.size);
}

/**
 * Retrieve applicable experiential lessons.
 *
 * Scope is a hard filter: a lesson learned in one project is not offered to
 * another project, and a task-specific lesson is not offered to a different
 * task. Within the eligible set, lexical relevance, tool/surface affinity,
 * empirical application lift, confidence and recency rank.
 */
export function retrieveExperiential(lessons: readonly ExperientialLesson[], query: ExperientialQuery): ExperientialLesson[] {
  const promptWords = tokens(query.prompt);
  const toolSet = new Set(query.tools ?? []);
  const eligible = lessons.filter((lesson) => {
    if (lesson.status !== 'active') return false;
    if (lesson.scope.taskType !== null && lesson.scope.taskType !== query.taskType) return false;
    if (lesson.scope.projectId !== null && lesson.scope.projectId !== query.projectId) return false;
    return true;
  });
  return eligible
    .map((lesson) => {
      const toolAffinity = lesson.applicability.some((item) => item.startsWith('tool:') && toolSet.has(item.slice(5))) ? 0.25 : 0;
      const surfaceAffinity = lesson.surface === query.surface ? 0.08 : 0;
      const scopeSpecificity = (lesson.scope.projectId ? 0.2 : 0) + (lesson.scope.taskType ? 0.1 : 0);
      const textScore = overlap(promptWords, tokens(`${lesson.prevention} ${lesson.strategy}`)) * 0.35;
      const recency = decay(query.now - lesson.updatedAt, 90) * 0.1;
      const empiricalLift = lesson.appliedCount > 0
        ? ((lesson.helpedCount + 1) / (lesson.appliedCount + 2) - 0.5) * 0.2
        : 0;
      return {
        lesson,
        score: round(textScore + toolAffinity + surfaceAffinity + scopeSpecificity + clamp01(lesson.confidence) * 0.3 + recency + empiricalLift),
      };
    })
    .filter((entry) => entry.score >= 0.3)
    .sort((left, right) => right.score - left.score)
    .slice(0, query.limit ?? 3)
    .map((entry) => entry.lesson);
}

/** Outcome feedback for a lesson that was injected into a run. */
export function applyExperientialOutcome(lesson: ExperientialLesson, outcome: 'verified_success' | 'unverified_success' | 'failure' | 'aborted', at: number): ExperientialLesson {
  const helped = outcome === 'verified_success' ? 1 : 0;
  const hurt = outcome === 'failure' || outcome === 'aborted' ? 1 : 0;
  const helpedCount = lesson.helpedCount + helped;
  const hurtCount = lesson.hurtCount + hurt;
  const retired = hurtCount >= 3 && hurtCount > helpedCount * 2;
  return {
    ...lesson,
    appliedCount: lesson.appliedCount + 1,
    helpedCount,
    hurtCount,
    status: retired ? 'retired' : lesson.status,
    retiredAt: retired ? at : lesson.retiredAt,
    updatedAt: at,
    history: [...lesson.history, {
      at,
      confidence: lesson.confidence,
      sampleCount: lesson.sampleCount,
      reason: `applied outcome: ${outcome}`,
      evidenceIds: [],
    }].slice(-20),
  };
}

/** Content digest of a prompt for a record that must not keep the prompt itself. */
export function promptDigestOf(prompt: string): string {
  return hashText(prompt).slice(0, 12);
}

/**
 * When a failure or correction arrives for a (taskType, projectId, strategy)
 * that also has an active success lesson, cross-link them and discount the
 * success posterior so outdated strategies decay gracefully.
 */
export function reconcileContradictingLesson(
  rival: ExperientialLesson,
  newLesson: ExperientialLesson,
  at: number,
): ExperientialLesson {
  if (rival.id === newLesson.id || rival.status !== 'active') return rival;
  if (rival.taskType !== newLesson.taskType || rival.projectId !== newLesson.projectId || rival.strategy !== newLesson.strategy) {
    return rival;
  }
  const opposite = (rival.kind === 'success' && (newLesson.kind === 'failure' || newLesson.kind === 'correction'))
    || ((rival.kind === 'failure' || rival.kind === 'correction') && newLesson.kind === 'success');
  if (!opposite) return rival;
  const beta = rival.beta + (newLesson.kind === 'correction' ? 2 : 1);
  const confidence = round(rival.alpha / (rival.alpha + beta));
  const shouldRetire = rival.kind === 'success' && confidence < 0.45;
  return {
    ...rival,
    beta,
    confidence,
    status: shouldRetire ? 'superseded' : rival.status,
    supersededBy: shouldRetire ? newLesson.id : rival.supersededBy,
    relatedIds: [...new Set([...rival.relatedIds, newLesson.id])].slice(-20),
    updatedAt: at,
    history: [...rival.history, {
      at,
      confidence,
      sampleCount: rival.sampleCount,
      reason: shouldRetire ? `superseded by contradicting ${newLesson.kind} ${newLesson.id}` : `discounted by contradicting ${newLesson.kind} ${newLesson.id}`,
      evidenceIds: newLesson.evidenceIds.slice(-2),
    }].slice(-20),
  };
}

/** Build the context fields a lesson query needs from a turn context. */
export function experientialQueryFor(context: TurnContext, tools?: readonly string[]): ExperientialQuery {
  return {
    taskType: context.taskType,
    projectId: context.projectId,
    surface: context.surface,
    prompt: context.prompt,
    ...(tools ? { tools } : {}),
    now: context.at,
  };
}

