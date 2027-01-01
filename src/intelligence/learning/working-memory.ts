/**
 * Short-term working memory for the active task.
 *
 * This is *not* replayed conversation history. It holds the small set of facts
 * a long run needs in front of it: what the user is trying to do, the
 * constraints they stated, the current plan, recent observations and what is
 * still unresolved. It is bounded, updated in place, and rendered compactly —
 * so a twelve-step agent run does not re-inject twelve steps of transcript.
 */

import { bounded, extractConstraints, goalKeyFor, tokenize } from '../text';
import type { WorkingState } from '../types';

const MAX_OBSERVATIONS = 12;
const MAX_OPEN_QUESTIONS = 6;
/**
 * Task identity between a stored state and the current goal.
 *
 * Jaccard overlap is too strict for a follow-up turn ("Continue refactoring
 * the auth module" against "Refactor the auth module; must keep the existing
 * API" shares two of four salient words). Containment against the shorter goal
 * plus a minimum shared-token count distinguishes a continuation from a new
 * task without resuming state that was never about this work.
 */
const SAME_TASK_CONTAINMENT = 0.5;
const SAME_TASK_MIN_SHARED = 2;

function sharedTokens(left: string, right: string): number {
  const rightTokens = new Set(tokenize(right));
  let shared = 0;
  for (const token of new Set(tokenize(left))) if (rightTokens.has(token)) shared += 1;
  return shared;
}

function sameTaskAs(seedKey: string, seedIntent: string, goalKey: string, goal: string): boolean {
  if (seedKey === goalKey) return true;
  for (const [left, right] of [[seedKey, goalKey], [seedIntent, goal], [seedIntent, goalKey]] as const) {
    const leftSize = new Set(tokenize(left)).size;
    const rightSize = new Set(tokenize(right)).size;
    const smaller = Math.min(leftSize, rightSize);
    if (smaller === 0) continue;
    const shared = sharedTokens(left, right);
    if (shared >= SAME_TASK_MIN_SHARED && shared / smaller >= SAME_TASK_CONTAINMENT) return true;
  }
  return false;
}

export class WorkingMemory {
  private intent: string;
  private readonly constraints: string[];
  private plan: string[] = [];
  private observations: string[] = [];
  private openQuestions: string[] = [];
  private goalKey: string;

  constructor(
    private readonly scope: string,
    goal: string,
    seed?: WorkingState | null,
  ) {
    this.goalKey = goalKeyFor(goal);
    this.intent = bounded(goal, 400);
    this.constraints = [...new Set([...(seed?.constraints ?? []), ...extractConstraints(goal)])].slice(0, 8);
    /*
     * Only resume plan, observations and open questions when the stored state
     * belongs to the same task. Rendered unconditionally, the previous task's
     * questions and "recent" findings were presented as context for an
     * unrelated request — contamination that looked like memory.
     *
     * Stated constraints are the exception: they are durable user preferences,
     * so carrying them forward is correct even across tasks.
     */
    const sameTask = seed ? sameTaskAs(seed.goalKey, seed.intent, this.goalKey, goal) : false;
    if (seed && sameTask) {
      this.plan = seed.plan.slice(0, 10);
      this.observations = seed.observations.slice(-MAX_OBSERVATIONS);
      this.openQuestions = seed.openQuestions.slice(0, MAX_OPEN_QUESTIONS);
    }
  }

  /** True when this instance resumed earlier state for the same task. */
  get resumed(): boolean {
    return this.plan.length > 0 || this.observations.length > 0 || this.openQuestions.length > 0;
  }

  /** Called when the host publishes a durable task plan. */
  setPlan(steps: readonly string[]): void {
    if (steps.length === 0) return;
    this.plan = steps.map((step) => bounded(step, 140)).slice(0, 10);
  }

  observe(entry: string): void {
    const clean = bounded(entry, 200);
    if (!clean) return;
    if (this.observations[this.observations.length - 1] === clean) return;
    this.observations.push(clean);
    if (this.observations.length > MAX_OBSERVATIONS) this.observations.shift();
  }

  question(text: string): void {
    const clean = bounded(text, 180);
    if (!clean || this.openQuestions.includes(clean)) return;
    this.openQuestions.push(clean);
    if (this.openQuestions.length > MAX_OPEN_QUESTIONS) this.openQuestions.shift();
  }

  resolve(text: string): void {
    this.openQuestions = this.openQuestions.filter((question) => !question.includes(text));
  }

  get state(): WorkingState {
    return {
      id: `${this.scope}:working`,
      scope: this.scope,
      goalKey: this.goalKey,
      intent: this.intent,
      constraints: [...this.constraints],
      plan: [...this.plan],
      observations: [...this.observations],
      openQuestions: [...this.openQuestions],
      updatedAt: Date.now(),
    };
  }

  /**
   * Render for the prompt. Empty when there is nothing beyond the current
   * request, so a fresh one-shot turn gets no block at all.
   */
  render(maxChars = 900): string {
    const lines: string[] = [];
    if (this.constraints.length > 0) lines.push(`Constraints: ${this.constraints.join('; ')}`);
    if (this.plan.length > 0) lines.push(`Plan: ${this.plan.map((step, index) => `${index + 1}. ${step}`).join(' → ')}`);
    if (this.openQuestions.length > 0) lines.push(`Unresolved: ${this.openQuestions.join('; ')}`);
    if (this.observations.length > 0) lines.push(`Recent: ${this.observations.slice(-6).join('; ')}`);
    if (lines.length === 0) return '';
    return bounded(`[working state]\n${lines.join('\n')}`, maxChars);
  }
}

/** Working state is short-term: a stale one is not "context", it is noise. */
export const WORKING_STATE_TTL_MS = 6 * 60 * 60 * 1000;

export function isWorkingStateFresh(state: WorkingState, now = Date.now()): boolean {
  return now - state.updatedAt <= WORKING_STATE_TTL_MS;
}
