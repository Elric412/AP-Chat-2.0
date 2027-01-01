/**
 * Deterministic intent analysis.
 *
 * The compiler extracts requirements; this module asks whether those
 * requirements can be pursued at all. Two cases need a human answer before a
 * plan is worth building:
 *
 * - the request both requires and forbids the same thing;
 * - the request authorizes a destructive action with no bounded target.
 *
 * Both are ambiguities, not model judgments, so a paraphrase of the request
 * cannot resolve them. A model may propose wording elsewhere, but only the
 * user's answer clears one of these.
 */

import type { Ambiguity, Requirement } from './types';

/** A negation that changes what is allowed, not just how a sentence reads. */
const NEGATION_RE = /\b(must not|do not|don't|does not|never|without|avoid|cannot|can't|no longer)\b/i;

const DESTRUCTIVE_RE =
  /\b(delete|remove|drop|reset|wipe|overwrite|purge|send|publish|deploy|purchase|pay|transfer|revoke|rotate)\b/i;

const UNBOUNDED_RE =
  /\b(everything|everywhere|all files|all data|all of|entire|whole|anything|any file|any user|all users)\b/i;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'then', 'also', 'only', 'exactly', 'must', 'should',
  'shall', 'will', 'would', 'can', 'could', 'may', 'might', 'please', 'ensure', 'make', 'sure',
  'do', 'does', 'did', "don't", 'dont', 'not', 'never', 'without', 'avoid', 'no', 'longer',
  'it', 'its', "it's", 'this', 'that', 'these', 'those', 'to', 'of', 'in', 'on', 'for', 'with',
  'at', 'by', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'both', 'all',
  'any', 'each', 'per', 'into', 'out', 'up', 'down', 'if', 'so', 'than', 'we', 'you', 'i',
]);

interface Clause {
  /** Normalized, order-independent subject used to compare two clauses. */
  key: string;
  negated: boolean;
  destructive: boolean;
  text: string;
}

function parseClause(text: string): Clause | null {
  const negated = NEGATION_RE.test(text);
  const destructive = DESTRUCTIVE_RE.test(text);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0 && !STOPWORDS.has(token));
  if (tokens.length < 2) return null;
  return {
    key: [...tokens].sort().join(' '),
    negated,
    destructive,
    text: text.trim(),
  };
}

export interface IntentAnalysis {
  /** The same subject is required by one sentence and forbidden by another. */
  contradictions: Ambiguity[];
  /** A destructive action has no bounded target, so its authority is unclear. */
  authorizationAmbiguities: Ambiguity[];
  /** Both lists, in the order they should be answered. */
  ambiguities: Ambiguity[];
  /** An unresolved ambiguity that changes what is authorized or delivered. */
  blocksCompilation: boolean;
}

/**
 * Inspect requirement sentences. Requirements already carry provenance, so a
 * conflict is reported between two pieces of user text rather than invented.
 */
export function analyzeIntent(requirements: readonly Requirement[]): IntentAnalysis {
  const clauses = requirements
    .map((requirement) => parseClause(requirement.text))
    .filter((clause): clause is Clause => clause !== null);

  const byKey = new Map<string, Clause[]>();
  for (const clause of clauses) {
    const bucket = byKey.get(clause.key);
    if (bucket) bucket.push(clause);
    else byKey.set(clause.key, [clause]);
  }

  const contradictions: Ambiguity[] = [];
  const authorizationAmbiguities: Ambiguity[] = [];
  let conflictIndex = 0;
  for (const bucket of byKey.values()) {
    const positive = bucket.find((clause) => !clause.negated);
    const negative = bucket.find((clause) => clause.negated);
    if (!positive || !negative) continue;
    conflictIndex += 1;
    const destructive = positive.destructive || negative.destructive;
    contradictions.push({
      id: `ambiguity_conflict_${conflictIndex}`,
      question: `The request both requires and forbids "${negative.text}". Which of the two holds? Nothing will run until this is resolved.`,
      impact: destructive ? 'both' : 'deliverable',
      resolved: false,
    });
  }

  let scopeIndex = 0;
  for (const clause of clauses) {
    if (!clause.destructive || !UNBOUNDED_RE.test(clause.text)) continue;
    scopeIndex += 1;
    authorizationAmbiguities.push({
      id: `ambiguity_scope_${scopeIndex}`,
      question: `"${clause.text}" changes data or causes an external effect but names no bounded target. Which exact files, records or recipients are in scope?`,
      impact: 'authorization',
      resolved: false,
    });
  }

  const ambiguities = [...contradictions, ...authorizationAmbiguities];
  return {
    contradictions,
    authorizationAmbiguities,
    ambiguities,
    blocksCompilation: ambiguities.some((ambiguity) => !ambiguity.resolved),
  };
}
