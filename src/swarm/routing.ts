/**
 * Swarm routing.
 *
 * Swarm mode used to run for every task it was given, including single
 * questions an ordinary Agent turn answers for a fraction of the tokens.
 * This decides, deterministically and explainably, whether a task actually
 * decomposes into independent parts. No model call is spent on the decision:
 * a cheap classifier that is wrong is worse than a rule the user can read.
 */

import { classifyTaskIntent, isDefaultDirectClassification } from '../context-integrity';

export interface SwarmRoutingDecision {
  swarm: boolean;
  /** Why, in the user's language. Shown before the run starts. */
  reason: string;
  /** How many independent parts the task appears to have. */
  estimatedParallelism: number;
}

const MULTI_TARGET = /\b(compare|versus|vs\.?|contrast)\b/i;
const EACH = /\b(for each|for every|each of|per (?:file|target|item|option))\b/i;
const ENUMERATED = /^\s*(?:\d+[.)]|[-*])\s+\S+/;

/** Distinct URLs or file paths in the task. */
function distinctTargets(task: string): number {
  const matches = task.match(/(?:https?:\/\/[^\s)]+|[\w./-]+\.(?:ts|tsx|js|jsx|py|md|json|css|html))/g) ?? [];
  return new Set(matches.map((match) => match.toLowerCase())).size;
}

function enumeratedItems(task: string): number {
  return task.split(/\r?\n/).filter((line) => ENUMERATED.test(line)).length;
}

export function shouldSwarm(task: string, options: { force?: boolean } = {}): SwarmRoutingDecision {
  if (options.force) {
    return { swarm: true, reason: 'Swarm was requested explicitly.', estimatedParallelism: 1 };
  }

  const intent = classifyTaskIntent(task);
  // The classifier falls back to "conversation" with a default_direct signal
  // when it recognises nothing; that is not evidence the task is a single
  // conversational answer, so structural swarm signals must still win.
  const defaultDirect = isDefaultDirectClassification(intent);
  if (!defaultDirect && intent.intent === 'creative_writing' && intent.complexity !== 'complex') {
    return { swarm: false, reason: 'Single creative deliverable; one writer answers directly.', estimatedParallelism: 1 };
  }
  if (
    !defaultDirect
    && (intent.intent === 'conversation' || intent.intent === 'explanation_tutoring' || intent.intent === 'math_problem' || intent.intent === 'planning_brainstorming')
    && intent.complexity !== 'complex'
  ) {
    return { swarm: false, reason: 'Single-intent request; one agent answers directly.', estimatedParallelism: 1 };
  }

  const items = enumeratedItems(task);
  if (items >= 3) {
    return {
      swarm: true,
      reason: `The task lists ${items} separate items.`,
      estimatedParallelism: items,
    };
  }

  if (EACH.test(task)) {
    return { swarm: true, reason: 'The task asks for the same work on several targets.', estimatedParallelism: 3 };
  }

  const targets = distinctTargets(task);
  if (targets >= 3) {
    return {
      swarm: true,
      reason: `The task names ${targets} distinct targets.`,
      estimatedParallelism: targets,
    };
  }

  // "Compare A, B and C" — three comma/and-separated targets after the verb.
  if (MULTI_TARGET.test(task)) {
    const tail = task.replace(/^.*?\b(?:compare|versus|vs\.?|contrast)\b/i, '');
    const parts = tail
      .split(/,|\band\b|&/i)
      .map((part) => part.replace(/[.?!].*$/, '').trim())
      .filter((part) => part.length > 1);
    if (parts.length >= 3) {
      return {
        swarm: true,
        reason: `The task compares ${parts.length} things in parallel.`,
        estimatedParallelism: parts.length,
      };
    }
  }

  return {
    swarm: false,
    reason: 'This looks like one question; an Agent turn answers it for far fewer tokens.',
    estimatedParallelism: 1,
  };
}
