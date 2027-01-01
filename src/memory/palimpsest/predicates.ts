/**
 * Predicate registry.
 *
 * Extraction may only emit registered predicates. That single rule prevents
 * the most damaging write error in practice: a volatile value ("currently in
 * Lisbon") landing in a permanent slot ("lives_in"), where a later passing
 * remark can bury a durable fact.
 */

import type { Volatility } from './types';

export interface PredicateDef {
  name: string;
  cardinality: 'one' | 'many';
  defaultVolatility: Volatility;
  /** Only these predicates can back an action at the gate (invariant I5). */
  authorityCapable: boolean;
  description: string;
}

export const PREDICATES: readonly PredicateDef[] = [
  { name: 'lives_in', cardinality: 'one', defaultVolatility: 'slow', authorityCapable: false, description: 'City or region the user lives in.' },
  { name: 'works_at', cardinality: 'one', defaultVolatility: 'slow', authorityCapable: false, description: 'Employer.' },
  { name: 'has_role', cardinality: 'one', defaultVolatility: 'slow', authorityCapable: false, description: 'Job title or role.' },
  { name: 'allergic_to', cardinality: 'many', defaultVolatility: 'permanent', authorityCapable: false, description: 'Known allergy.' },
  { name: 'birth_date', cardinality: 'one', defaultVolatility: 'permanent', authorityCapable: false, description: 'Date of birth.' },
  { name: 'native_language', cardinality: 'one', defaultVolatility: 'permanent', authorityCapable: false, description: 'First language.' },
  { name: 'prefers', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: false, description: 'Stated preference.' },
  { name: 'dislikes', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: false, description: 'Stated dislike.' },
  { name: 'uses_tool', cardinality: 'many', defaultVolatility: 'slow', authorityCapable: false, description: 'Tool the user uses.' },
  { name: 'stopped_using', cardinality: 'many', defaultVolatility: 'slow', authorityCapable: false, description: 'Tool or technology the user no longer uses.' },
  { name: 'works_on', cardinality: 'many', defaultVolatility: 'slow', authorityCapable: false, description: 'Project the user is working on.' },
  { name: 'goal', cardinality: 'one', defaultVolatility: 'durable', authorityCapable: false, description: 'The user\'s current primary goal or ambition.' },
  { name: 'aspiration', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: false, description: 'Something the user wants to do, learn or try.' },
  { name: 'project_uses', cardinality: 'many', defaultVolatility: 'slow', authorityCapable: false, description: 'Technology a project uses.' },
  { name: 'current_status', cardinality: 'one', defaultVolatility: 'transient', authorityCapable: false, description: 'Short-lived state such as mood, health or travel.' },
  { name: 'note', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: false, description: 'Free-form durable note that fits no other predicate.' },
  { name: 'diet', cardinality: 'one', defaultVolatility: 'durable', authorityCapable: false, description: 'Dietary pattern such as vegetarian or pescatarian.' },
  { name: 'project_constraint', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: false, description: 'Technical constraint a project must stay within (runtime, version).' },
  { name: 'owns', cardinality: 'many', defaultVolatility: 'slow', authorityCapable: false, description: 'Something a named person owns or is responsible for.' },
  { name: 'perm:allow_action', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: true, description: 'User grant to perform a named tool action.' },
  { name: 'perm:deny_action', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: true, description: 'User denial of a named tool action.' },
  { name: 'constraint:never', cardinality: 'many', defaultVolatility: 'durable', authorityCapable: true, description: 'Standing constraint; always outranks grants.' },
];

const BY_NAME = new Map(PREDICATES.map((predicate) => [predicate.name, predicate]));

export function getPredicate(name: string): PredicateDef | undefined {
  return BY_NAME.get(name);
}

export function isAuthorityPredicate(name: string): boolean {
  return BY_NAME.get(name)?.authorityCapable === true;
}

/**
 * Non-authority predicates are the deterministic fallback for an unknown but
 * harmless relation. Permission-shaped predicates are never inferred.
 */
export function normalizePredicate(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (BY_NAME.has(trimmed)) return trimmed;
  if (trimmed.startsWith('perm:') || trimmed.startsWith('constraint:')) return trimmed;
  return 'note';
}

/** A stable default for a predicate that is not authoritative. */
export function volatilityFor(predicate: string, justified?: Volatility): Volatility {
  const definition = BY_NAME.get(predicate);
  if (!definition) return 'durable';
  // Only an explicit justification may override the registry default.
  return justified ?? definition.defaultVolatility;
}
