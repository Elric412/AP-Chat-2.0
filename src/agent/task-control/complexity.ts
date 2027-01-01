/**
 * Complexity classification — how much task machinery a request deserves.
 *
 * Deterministic on purpose: heuristics over the goal plus the capabilities
 * the run actually has. No extra model call is made to decide whether a
 * to-do list is needed, because a classifier that costs a round trip would
 * make every trivial request slower than the status quo it replaces.
 *
 * Level 0 and 1 skip the structured plan entirely; Level 2 gets an explicit
 * dependency-checked plan; Level 3 additionally allows independent tasks to
 * be scheduled in parallel.
 */

export type ComplexityLevel = 0 | 1 | 2 | 3;

export type ExecutionStrategy = 'direct' | 'sequential' | 'graph' | 'parallel';

export interface ComplexityHints {
  /** Deliverables the user named, when the caller can count them. */
  deliverables?: number;
  /** The request explicitly allows concurrent work ("in parallel"). */
  parallel?: boolean;
  /** Whether the run can research, execute code and use files. */
  capabilities?: { webSearch?: boolean; executeCode?: boolean; files?: boolean };
}

export interface ComplexityAssessment {
  level: ComplexityLevel;
  strategy: ExecutionStrategy;
  /** One sentence naming the signals, shown in diagnostics only. */
  rationale: string;
  /** Whether the caller should publish a structured plan at all. */
  needsPlan: boolean;
}

const RESEARCH_RE = /\b(latest|current|recent|today|news|price|release notes|research|search the web|market|compare|trend)\b/i;
const EXECUTION_RE = /\b(run|execute|test|build|compile|script|install|deploy|benchmark)\b/i;
const FILE_WORK_RE = /\b(file|files|write|edit|create|patch|rename|directory|folder|report|readme|csv|json|markdown)\b/i;
const SEQUENCE_RE = /\b(then|after that|afterwards|followed by|next|first|finally|once)\b/i;
const PARALLEL_RE = /\b(in parallel|parallel|meanwhile|at the same time|simultaneously)\b/i;
const MULTI_DELIVERABLE_RE = /\b(and|plus|also|as well as)\b/gi;
const DELIVERABLE_NOUN_RE = /\b(report|file|script|summary|brief|page|document|table|chart|app|tests?|answer)\b/gi;

function countMatches(text: string, re: RegExp): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const matches = text.match(new RegExp(re.source, flags));
  return matches ? matches.length : 0;
}

/**
 * Classify one request. Level 0 answers directly, Level 1 keeps a short
 * sequential to-do list, Level 2 needs dependencies, Level 3 may parallelise.
 */
export function classifyComplexity(goal: string, hints: ComplexityHints = {}): ComplexityAssessment {
  const text = goal.trim();
  if (text.length === 0) {
    return { level: 0, strategy: 'direct', rationale: 'Empty goal; nothing to plan.', needsPlan: false };
  }

  const clauses = text.split(/[.;]\s+|\n+/).filter((clause) => clause.trim().length > 0);
  const deliverableNouns = countMatches(text, DELIVERABLE_NOUN_RE);
  const namedDeliverables = hints.deliverables ?? 0;
  const deliverableCount = Math.max(deliverableNouns, namedDeliverables);
  const conjunctions = countMatches(text, MULTI_DELIVERABLE_RE);
  const hasSequence = SEQUENCE_RE.test(text);
  const hasParallel = hints.parallel === true || PARALLEL_RE.test(text);
  const needsResearch = RESEARCH_RE.test(text);
  const needsExecution = EXECUTION_RE.test(text);
  const needsFiles = FILE_WORK_RE.test(text);
  const capabilities = hints.capabilities ?? {};
  const usableResearch = needsResearch && capabilities.webSearch !== false;
  const usableExecution = needsExecution && (capabilities.executeCode !== false || capabilities.files !== false);

  // One short sentence with no workflow verb is a direct answer.
  const workflowSignals =
    (usableResearch ? 1 : 0) + (usableExecution ? 1 : 0) + (needsFiles ? 1 : 0) + (hasSequence ? 1 : 0);

  if (clauses.length <= 1 && deliverableCount <= 1 && conjunctions === 0 && workflowSignals === 0) {
    return {
      level: 0,
      strategy: 'direct',
      rationale: 'One short request with no workflow verb.',
      needsPlan: false,
    };
  }

  const level2 =
    deliverableCount >= 2
    || conjunctions >= 2
    || hasSequence
    || workflowSignals >= 2
    || (usableResearch && usableExecution);

  if (!level2) {
    return {
      level: 1,
      strategy: 'sequential',
      rationale: 'A small related set of steps.',
      needsPlan: false,
    };
  }

  if (hasParallel || deliverableCount >= 4 || (clauses.length >= 4 && workflowSignals >= 2)) {
    return {
      level: 3,
      strategy: 'parallel',
      rationale: 'Several independent deliverables, with concurrency explicitly allowed or implied.',
      needsPlan: true,
    };
  }

  return {
    level: 2,
    strategy: 'graph',
    rationale: 'Multiple deliverables with ordering or dependencies between them.',
    needsPlan: true,
  };
}
