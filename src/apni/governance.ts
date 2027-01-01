/**
 * Governance, privacy and learning-quality metrics.
 *
 * APNI learns from scoped evidence. This module gives callers one typed way to
 * inspect what is retained, export it, delete it, and propagate a withdrawal
 * to derived records. It reads and mutates only the existing APNI store; it is
 * not a second store and it never adds records.
 */

import type { ApniEngine } from './engine';
import type {
  ApniCollectionName,
  ApniMutableState,
  ContextFeedbackRecord,
  ExperientialLesson,
  InteractionEpisode,
  PreferenceBelief,
  RlmStrategyOutcome,
} from './types';
import { contentId, round } from './util';

export const APNI_EXPORTABLE_COLLECTIONS: readonly ApniCollectionName[] = Object.freeze([
  'beliefs', 'relationships', 'competence', 'episodes', 'feedback', 'friction',
  'proposals', 'policies', 'recipes', 'history', 'experiential', 'rlm', 'context', 'children',
]);

export interface ApniExport {
  readonly schemaVersion: number;
  readonly exportedAt: number;
  readonly ownerId: string;
  readonly controls: ApniMutableState['controls'];
  readonly learningPolicy: ApniMutableState['learningPolicy'];
  readonly records: Readonly<Record<string, unknown>>;
  readonly note: string;
}

export interface ApniLearningQuality {
  readonly episodes: { readonly total: number; readonly verified: number; readonly completed: number; readonly failed: number; readonly aborted: number; readonly unverified: number };
  /** Fraction of completed episodes backed by independent verification. Measured, null when no episode completed. */
  readonly verifiedShare: number | null;
  readonly lessons: { readonly active: number; readonly candidate: number; readonly retired: number; readonly superseded: number };
  /** Lessons whose posterior confidence fell below 0.5 after promotion (invalid belief proxy). */
  readonly invalidActiveLessons: number;
  readonly contradictions: number;
  readonly context: { readonly records: number; readonly judged: number; readonly useful: number; readonly stale: number };
  readonly rlm: { readonly runs: number; readonly recursiveRuns: number; readonly verifiedRecursive: number; readonly verifiedDirect: number };
  readonly preferences: { readonly explicit: number; readonly inferred: number; readonly active: number; readonly retracted: number; readonly conflicts: number };
  readonly children: { readonly total: number; readonly independentlyVerified: number; readonly parentSynthesisVerified: number };
  readonly note: string;
}

const STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

/** Measured counts from retained records. Missing measurements stay null, never zero-filled. */
export function learningQuality(engine: ApniEngine, ownerId: string, now: number): ApniLearningQuality {
  const episodes = engine.episodes(ownerId);
  const verified = episodes.filter((episode) => episode.outcome.verified && episode.outcome.completed).length;
  const terminalNonSuccess = new Set(['aborted', 'interrupted', 'partial', 'unknown']);
  const aborted = episodes.filter((episode) => episode.outcome.lifecycle === 'aborted').length;
  const failed = episodes.filter((episode) => {
    const lifecycle = episode.outcome.lifecycle;
    if (lifecycle === 'failed') return true;
    return !episode.outcome.completed && lifecycle !== 'aborted' && (lifecycle === undefined || !terminalNonSuccess.has(lifecycle));
  }).length;
  const completed = episodes.filter((episode) => episode.outcome.completed && episode.outcome.lifecycle !== 'failed' && episode.outcome.lifecycle !== 'aborted' && !(episode.outcome.lifecycle && terminalNonSuccess.has(episode.outcome.lifecycle))).length;
  const unverified = completed - verified;

  const lessons = engine.experientialLessons(ownerId);
  const invalidActiveLessons = lessons.filter((lesson) => lesson.status === 'active' && lesson.confidence < 0.5).length;

  const beliefs = engine.beliefs(ownerId);
  const conflicts = new Set<string>();
  for (const belief of beliefs) {
    if (belief.status !== 'active') continue;
    for (const other of beliefs) {
      if (other.id <= belief.id || other.status !== 'active') continue;
      if (other.dimension !== belief.dimension || other.value === belief.value) continue;
      if (overlapScope(belief, other)) {
        conflicts.add(belief.id);
        conflicts.add(other.id);
      }
    }
  }

  const contextRecords = engine.contextRecords(ownerId);
  const judgedContext = contextRecords.filter((record) => record.useful !== null);
  const rlmRuns = engine.rlmOutcomes(ownerId);
  const recursive = rlmRuns.filter((run) => run.strategy !== 'direct');
  const children = engine.childOutcomes(ownerId);

  return {
    episodes: {
      total: episodes.length,
      verified,
      completed,
      failed,
      aborted,
      unverified,
    },
    verifiedShare: completed === 0 ? null : round(verified / completed),
    lessons: {
      active: lessons.filter((lesson) => lesson.status === 'active').length,
      candidate: lessons.filter((lesson) => lesson.status === 'candidate').length,
      retired: lessons.filter((lesson) => lesson.status === 'retired').length,
      superseded: lessons.filter((lesson) => lesson.status === 'superseded').length,
    },
    invalidActiveLessons,
    contradictions: conflicts.size,
    context: {
      records: contextRecords.length,
      judged: judgedContext.length,
      useful: judgedContext.filter((record) => record.useful === true).length,
      stale: contextRecords.filter((record) => now - record.at > STALE_AFTER_MS).length,
    },
    rlm: {
      runs: rlmRuns.length,
      recursiveRuns: recursive.length,
      verifiedRecursive: recursive.filter((run) => run.verified && run.completion === 'completed').length,
      verifiedDirect: rlmRuns.filter((run) => run.strategy === 'direct' && run.verified && run.completion === 'completed').length,
    },
    preferences: {
      explicit: beliefs.filter((belief) => belief.origin === 'explicit').length,
      inferred: beliefs.filter((belief) => belief.origin !== 'explicit').length,
      active: beliefs.filter((belief) => belief.status === 'active').length,
      retracted: beliefs.filter((belief) => belief.status === 'retracted').length,
      conflicts: conflicts.size,
    },
    children: {
      total: children.length,
      independentlyVerified: children.filter((child) => child.independentlyVerified).length,
      parentSynthesisVerified: children.filter((child) => child.parentSynthesisVerified).length,
    },
    note: 'Measured from retained APNI records only. Null means the measurement has no data; zero is a measured zero.',
  };
}

function overlapScope(left: PreferenceBelief, right: PreferenceBelief): boolean {
  const sameTask = left.scope.taskType === null || right.scope.taskType === null || left.scope.taskType === right.scope.taskType;
  const sameProject = left.scope.projectId === null || right.scope.projectId === null || left.scope.projectId === right.scope.projectId;
  const sameMode = left.scope.interactionMode === null || right.scope.interactionMode === null || left.scope.interactionMode === right.scope.interactionMode;
  return sameTask && sameProject && sameMode;
}

/** Export everything APNI retains for one owner, including the learning policy used. */
export function exportOwnerData(engine: ApniEngine, ownerId: string, now: number): ApniExport {
  const records: Record<string, unknown> = {};
  for (const collection of APNI_EXPORTABLE_COLLECTIONS) {
    // The engine exposes curated read models; list through them to avoid reaching into the store.
    records[collection] = readCollection(engine, collection, ownerId);
  }
  return {
    schemaVersion: 1,
    exportedAt: now,
    ownerId,
    controls: engine.controls,
    learningPolicy: engine.learningPolicy,
    records,
    note: 'Contains only records owned by this user. Observer content (prompts, answers) is not stored; episodes keep a prompt digest.',
  };
}

function readCollection(engine: ApniEngine, collection: ApniCollectionName, ownerId: string): readonly unknown[] {
  switch (collection) {
    case 'beliefs': return engine.beliefs(ownerId);
    case 'relationships': return engine.relationships(ownerId);
    case 'competence': return engine.competence(ownerId);
    case 'episodes': return engine.episodes(ownerId);
    case 'friction': return engine.friction(ownerId).events;
    case 'proposals': return engine.proposals(ownerId);
    case 'policies': return engine.policies(ownerId);
    case 'recipes': return engine.recipes(ownerId);
    case 'history': return engine.timeline(ownerId, Number.MAX_SAFE_INTEGER);
    case 'experiential': return engine.experientialLessons(ownerId);
    case 'rlm': return engine.rlmOutcomes(ownerId);
    case 'context': return engine.contextRecords(ownerId);
    case 'children': return engine.childOutcomes(ownerId);
    case 'feedback':
    case 'meta':
      return readAux(engine, collection, ownerId);
  }
}

type AuxReadable = {
  auxiliaryRecords?(collection: 'feedback' | 'meta', ownerId: string): readonly unknown[];
};

function readAux(engine: ApniEngine, collection: 'feedback' | 'meta', ownerId: string): readonly unknown[] {
  const withAux = engine as ApniEngine & AuxReadable;
  return withAux.auxiliaryRecords ? withAux.auxiliaryRecords(collection, ownerId) : [];
}

/**
 * Delete all retained APNI records for one owner. Policies are retracted and
 * kept only as audit shells, exactly like the existing reset flow.
 */
export function deleteOwnerData(engine: ApniEngine, ownerId: string): { readonly removed: number; readonly note: string } {
  const removed = engine.resetPersonalization(ownerId);
  return { removed, note: 'Learned records removed and policies retracted. The reset is journalled.' };
}

/**
 * Propagate an explicit withdrawal of one derived item id.
 *
 * - a belief id: retracts the belief;
 * - an experiential lesson id: retires the lesson;
 * - a context feedback record id: removes the record;
 * - an rlm outcome id: removes the outcome.
 *
 * Returns what was affected so the caller can show it.
 */
export function withdrawDerivedItem(engine: ApniEngine, ownerId: string, kind: 'belief' | 'lesson' | 'context' | 'rlm', id: string): { readonly affected: boolean; readonly note: string } {
  if (kind === 'belief') {
    const belief = engine.retractPreference(id, ownerId, 'withdrawn by user');
    return { affected: belief !== null, note: belief === null ? 'belief not found' : 'belief retracted; derived policies are rebuilt on the next turn' };
  }
  return engine.withdrawRecord(ownerId, kind, id);
}

/** Stable id helper for callers that need to reference an exported item. */
export function derivedItemId(kind: 'belief' | 'lesson' | 'context' | 'rlm', ownerId: string, id: string): string {
  return contentId('apni', kind, ownerId, id);
}

/** Types re-exported for governance tests without importing the whole APNI surface. */
export type { ContextFeedbackRecord, ExperientialLesson, InteractionEpisode, RlmStrategyOutcome };
