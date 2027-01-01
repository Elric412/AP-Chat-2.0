/**
 * Semantic axes: the facets a question and a memory can share.
 *
 * Pure lexical overlap fails the most ordinary recall question in the product:
 * "what should I cook for dinner?" shares no token with "diet = pescatarian",
 * yet the dietary fact is exactly what the turn needs. Embeddings solve this,
 * but they cost a provider call and are unavailable on a fresh install.
 *
 * An axis is a small, versioned, human-readable facet (`diet`, `language`,
 * `runtime`, `location`, ...). Both directions are deterministic:
 *
 *   question -> axes it is about        (a curated synonym lexicon)
 *   claim    -> axes it can answer      (predicate + slot, plus object terms)
 *
 * The axis channel therefore retrieves on *meaning the app already models*, not
 * on a learned similarity, and it is cheap enough to run on every turn. It is
 * deliberately conservative: an axis only fires on an explicit cue word, which
 * is what keeps it from turning into a "inject everything" channel.
 */

import { tokenize } from './text';
import type { Claim } from './types';

export interface AxisDefinition {
  /** Stable id; also the slot name used by preference facets. */
  name: string;
  /** Words that make a question *about* this axis. */
  cues: RegExp;
  /** Predicates that answer this axis regardless of slot. */
  predicates?: readonly string[];
  description: string;
}

export const AXES: readonly AxisDefinition[] = [
  {
    name: 'diet',
    cues: /\b(?:diet|diets|dietary|eat|eats|eating|food|foods|cook|cooking|meal|meals|dinner|lunch|breakfast|restaurant|recipe|recipes|allerg\w*|vegetarian|vegan|pescatarian|omnivore|carnivore|halal|kosher|keto|meat|fish|gluten|dairy)\b/i,
    predicates: ['diet', 'allergic_to'],
    description: 'Food, diet and allergies.',
  },
  {
    name: 'language',
    cues: /\b(?:language|languages|programming|code|coding|coded|codebase|typescript|javascript|python|rust|golang|gopher|java|ruby|php|swift|kotlin|elixir|scala|haskell|clojure|c\+\+|c#)\b/i,
    description: 'Programming language choices.',
  },
  {
    name: 'runtime',
    cues: /\b(?:runtime|node|nodejs|node\.js|deno|bun|engine version)\b/i,
    description: 'Runtime and platform version constraints.',
  },
  {
    name: 'framework',
    cues: /\b(?:framework|frameworks|react|vue|svelte|angular|next\.?js|nuxt|astro|solidjs|remix|express|hono|django|rails|laravel)\b/i,
    description: 'Framework choices.',
  },
  {
    name: 'package_manager',
    cues: /\b(?:package manager|package managers|dependenc\w*|install|installing|pnpm|npm|yarn|bun|pip|poetry|cargo)\b/i,
    description: 'Dependency and package tooling.',
  },
  {
    name: 'database',
    cues: /\b(?:database|databases|db|postgres|postgresql|mysql|sqlite|mongo\w*|redis|dynamodb|supabase|firebase|schema|migration|query)\b/i,
    description: 'Storage and database choices.',
  },
  {
    name: 'editor',
    cues: /\b(?:editor|ide|vim|neovim|emacs|jetbrains|intellij|zed|vs ?code|visual studio code)\b/i,
    description: 'Editor and IDE.',
  },
  {
    name: 'testing',
    cues: /\b(?:test|tests|testing|vitest|jest|playwright|cypress|pytest|mocha|coverage)\b/i,
    description: 'Testing tools and habits.',
  },
  {
    name: 'styling',
    cues: /\b(?:css|styling|style|styles|tailwind|scss|sass|styled[- ]components|design system)\b/i,
    description: 'Styling approach.',
  },
  {
    name: 'os',
    cues: /\b(?:os|operating system|macos|mac|linux|windows|ubuntu|arch|fedora|debian|wsl)\b/i,
    description: 'Operating system.',
  },
  {
    name: 'theme',
    cues: /\b(?:theme|dark mode|light mode|appearance)\b/i,
    description: 'Visual theme preference.',
  },
  {
    name: 'units',
    cues: /\b(?:units|metric|imperial|celsius|fahrenheit|kilomet\w*|miles)\b/i,
    description: 'Measurement units.',
  },
  {
    name: 'answer_style',
    cues: /\b(?:concise|brief|short|detailed|thorough|bullets?|bullet points?|step by step|tone|format|formatting|answer style|verbosity)\b/i,
    description: 'How the user wants answers written.',
  },
  {
    name: 'location',
    cues: /\b(?:live|lives|living|city|location|located|based|moved|moving|country|timezone|time zone|travel)\b/i,
    predicates: ['lives_in'],
    description: 'Where the user is or has been based.',
  },
  {
    name: 'identity',
    cues: /\b(?:who am i|my role|job|job title|work as|employer|company|profession|background|name)\b/i,
    predicates: ['has_role', 'works_at', 'native_language'],
    description: 'Role, employer and background.',
  },
  {
    name: 'people',
    cues: /\b(?:who|teammate|teammates|team|colleague|colleagues|coworker|owns|own|leads|lead|responsible|manager|boss|reports?|maintains?)\b/i,
    predicates: ['owns', 'relationship', 'team_member'],
    description: 'People, ownership and responsibilities.',
  },
  {
    name: 'constraints',
    cues: /\b(?:must|constraint|constraints|requirement|requirements|require|required|never|allowed|forbidden|target|version|compatib\w*|locked)\b/i,
    predicates: ['constraint:never', 'project_constraint', 'perm:deny_action'],
    description: 'Standing rules and hard constraints.',
  },
  {
    name: 'goals',
    cues: /\b(?:goal|goals|aspiration|aspirations|aim|aims|plan|plans|planning|objective|roadmap|achieve)\b/i,
    predicates: ['goal', 'aspiration'],
    description: 'Goals and aspirations.',
  },
  {
    name: 'projects',
    cues: /\b(?:project|projects|working on|building|ship|shipping|app|service|repo|repository|codebase|product|feature)\b/i,
    predicates: ['works_on', 'project_uses', 'project_constraint'],
    description: 'Current projects and their shape.',
  },
  {
    name: 'preferences',
    cues: /\b(?:prefer|prefers|preference|preferences|like|likes|dislike|dislikes|favourite|favorite|rather)\b/i,
    predicates: ['prefers', 'dislikes', 'uses_tool', 'stopped_using'],
    description: 'General stated preferences.',
  },
];

const BY_NAME = new Map(AXES.map((axis) => [axis.name, axis]));
/** Slots whose name is itself an axis (language, framework, diet, ...). */
const SLOT_AXES = new Set(AXES.map((axis) => axis.name));

export function axisByName(name: string): AxisDefinition | undefined {
  return BY_NAME.get(name);
}

/** Axes a question is about. Order follows `AXES` so it is reproducible. */
export function axesForText(text: string): string[] {
  if (!text.trim()) return [];
  const found: string[] = [];
  for (const axis of AXES) {
    if (axis.cues.test(text)) found.push(axis.name);
  }
  return found;
}

/**
 * Axes a claim can answer.
 *
 * A facet slot is authoritative (`slot: language` answers the language axis even
 * when the object is "TypeScript"). Otherwise the predicate registry decides,
 * and finally the object's own words: "Priya owns the billing service" answers a
 * question about people because its predicate says so, not because "Priya"
 * happens to appear in the question.
 */
export function axesForClaim(claim: Pick<Claim, 'predicate' | 'slot' | 'objectText'>): string[] {
  const axes = new Set<string>();
  if (claim.slot && SLOT_AXES.has(claim.slot)) axes.add(claim.slot);
  for (const axis of AXES) {
    if (axis.predicates?.includes(claim.predicate)) axes.add(axis.name);
  }
  const objectAxes = axesForText(claim.objectText);
  for (const name of objectAxes) axes.add(name);
  return [...axes];
}

/**
 * Terms a query implies, for the retrieval gate.
 *
 * The gate used to compare the query against rendered prose only, so a claim
 * that answered "which language?" via its `language` slot looked unrelated. The
 * expansion keeps the gate conservative (same information, different words)
 * instead of loosening it.
 */
export function expandQueryTerms(text: string): string[] {
  const terms = new Set(tokenize(text));
  for (const axis of axesForText(text)) {
    terms.add(axis);
    const definition = BY_NAME.get(axis);
    if (!definition) continue;
    for (const predicate of definition.predicates ?? []) terms.add(predicate);
  }
  return [...terms];
}
