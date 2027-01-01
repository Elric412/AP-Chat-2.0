/**
 * Profile and memory-export interpretation.
 *
 * Turns a pasted personal profile into a small curated list of durable memory
 * candidates. It does not write memory itself: the existing Palimpsest service
 * owns persistence, consent, validation and contradiction handling.
 */

import type { ProfileImportCategory, ProfileImportItem, ProfileImportPredicate } from './types';

const SENSITIVE_LINE =
  /\b(?:password|passphrase|api[_ ]?key|secret|token|ssn|social security|credit card|card number|bank account|routing number|pin code|private key|recovery phrase|seed phrase)\b\s*[:=]?\s*\S+/i;

const HISTORICAL_LINE =
  /\b(?:previously|formerly|used to|once|in the past|back in \d{4}|last year|years ago|earlier|historical|past projects?|worked on [^.,;]{1,60}\s+in\s+\d{4}|no longer)\b/i;

const TEMPORARY_LINE =
  /\b(?:this week|this month|this weekend|right now|currently (?:working on|focused on|busy)|for now|temporarily|temporary|next week|next month|by (?:mon|tues|wednes|thurs|fri|satur|sun)day|by (?:january|february|march|april|may|june|july|august|september|october|november|december)|due (?:date|by)|deadline|until (?:friday|monday|tomorrow|end of))\b/i;

const COMMUNICATION_PREFERENCE =
  /\b(?:concise|conversational|direct|blunt|verbose|detailed|thorough|brief|short (?:answers?|responses?|replies?)|no fluff|straight to the point|bullet points?|avoid (?:jargon|fluff|filler)|plain language|humou?r|formal|casual|tone|writing style|answer style|communication style|explain (?:simply|briefly|in detail)|prefer(?:s)? (?:examples?|diagrams?|step[- ]by[- ]step|clear explanations?))\b/i;

const LEARNING_PREFERENCE =
  /\b(?:learn(?:s|ing)? (?:best )?by|hands[- ]on|learning style|prefers? (?:to learn|examples?|exercises?|reading|watching)|tutorials?|from first principles)\b/i;

const CONSTRAINT_LINE =
  /\b(?:must (?:use|not|stay|support|run)|never (?:use|commit|deploy|push)|do not use|don'?t use|constraint|only (?:uses?|supports?)|locked to|required? (?:stack|framework|runtime)|cannot use|no (?:external|third[- ]party|telemetry|tracking))\b/i;

const CORRECTION_LINE =
  /\b(?:correction|actually|no longer|stopped using|moved (?:away )?from|instead of|switched (?:from|to)|not anymore|has changed|is now)\b/i;

const GOAL_LINE =
  /\b(?:goal|ambition|long[- ]term|aiming to|aims to|wants? to|hopes? to|plan(?:s|ning)? to|working towards|eventually|aspir(?:e|es|ing))\b/i;

const PROJECT_LINE =
  /\b(?:project|app|application|website|platform|product|service|tool|library|codebase|engine|framework|built|building|developing|maintaining|shipping|working on)\b/i;

const INTEREST_LINE =
  /\b(?:interested in|interests?|hobb(?:y|ies)|enjoys? (?:reading|writing|drawing|music|games?|sports?|film|photography|cooking|travel)|likes? (?:reading|music|games?|sports?|film|photography|cooking|travel|design|art)|fascinated by|passionate about)\b/i;

const CATEGORY_PREDICATE: Record<ProfileImportCategory, ProfileImportPredicate> = {
  communication_preference: 'prefers',
  interest: 'note',
  current_project: 'works_on',
  historical_project: 'note',
  long_term_goal: 'goal',
  temporary_objective: 'note',
  project_constraint: 'project_constraint',
  learning_preference: 'prefers',
  correction: 'note',
  time_sensitive: 'note',
};

const CATEGORY_VOLATILITY: Record<ProfileImportCategory, ProfileImportItem['volatility']> = {
  communication_preference: 'durable',
  interest: 'durable',
  current_project: 'slow',
  historical_project: 'slow',
  long_term_goal: 'durable',
  temporary_objective: 'transient',
  project_constraint: 'durable',
  learning_preference: 'durable',
  correction: 'durable',
  time_sensitive: 'transient',
};

const CATEGORY_CONFIDENCE: Record<ProfileImportCategory, number> = {
  communication_preference: 0.82,
  interest: 0.7,
  current_project: 0.78,
  historical_project: 0.68,
  long_term_goal: 0.74,
  temporary_objective: 0.6,
  project_constraint: 0.78,
  learning_preference: 0.76,
  correction: 0.8,
  time_sensitive: 0.58,
};

/** Maximum durable claims taken from one import; profiles are curated, not copied. */
const MAX_IMPORT_ITEMS = 14;

export interface ProfileImportParseResult {
  readonly items: readonly ProfileImportItem[];
  readonly skipped: number;
}

function headingOf(line: string): string | null {
  const match = /^\s{0,3}#{1,4}\s+(.+?)\s*$/.exec(line) ?? /^\s{0,3}\*\*([^*]{2,60})\*\*\s*:?\s*$/.exec(line);
  return match ? match[1]!.trim().toLowerCase() : null;
}

function categoryFromHeading(heading: string): ProfileImportCategory | null {
  if (/communication|style|preference|tone|writing/.test(heading)) return 'communication_preference';
  if (/learning/.test(heading)) return 'learning_preference';
  if (/historical|past project|previous/.test(heading)) return 'historical_project';
  if (/project|work/.test(heading)) return 'current_project';
  if (/goal|ambition|aspiration/.test(heading)) return 'long_term_goal';
  if (/constraint|requirement|rule/.test(heading)) return 'project_constraint';
  if (/interest|hobb|about me/.test(heading)) return 'interest';
  return null;
}

function categorize(statement: string, headingCategory: ProfileImportCategory | null): ProfileImportCategory {
  if (TEMPORARY_LINE.test(statement)) return 'time_sensitive';
  if (CORRECTION_LINE.test(statement)) return 'correction';
  if (HISTORICAL_LINE.test(statement)) {
    return PROJECT_LINE.test(statement) ? 'historical_project' : 'historical_project';
  }
  if (CONSTRAINT_LINE.test(statement)) return 'project_constraint';
  if (LEARNING_PREFERENCE.test(statement)) return 'learning_preference';
  if (COMMUNICATION_PREFERENCE.test(statement)) return 'communication_preference';
  if (GOAL_LINE.test(statement)) return 'long_term_goal';
  if (PROJECT_LINE.test(statement)) {
    if (headingCategory === 'historical_project') return 'historical_project';
    return 'current_project';
  }
  if (INTEREST_LINE.test(statement) || headingCategory === 'interest') return 'interest';
  if (headingCategory) return headingCategory;
  return 'interest';
}

function normalizeStatement(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;,]+$/, '');
}

function looksLikeStatement(text: string): boolean {
  if (text.length < 8 || text.length > 220) return false;
  if (!/[a-z]{3}/i.test(text)) return false;
  if (/^(?:name|age|location|source|exported|imported|generated|version|date)\s*:/i.test(text)) return false;
  return true;
}

/**
 * Extract curated durable memory candidates from a profile body.
 * Time-sensitive and historical items keep their temporal qualifier instead of
 * becoming permanent current facts.
 */
export function parseProfileImport(profileText: string): ProfileImportParseResult {
  const lines = profileText.split(/\r?\n/);
  let headingCategory: ProfileImportCategory | null = null;
  const items: ProfileImportItem[] = [];
  const seen = new Set<string>();
  let skipped = 0;

  for (const line of lines) {
    const heading = headingOf(line);
    if (heading) {
      const next = categoryFromHeading(heading);
      if (next) headingCategory = next;
      continue;
    }
    const cleaned = normalizeStatement(line);
    if (!cleaned) continue;

    // A heading-only line without markdown markers.
    if (cleaned.length <= 28 && categoryFromHeading(cleaned) && !/[.!?]/.test(line)) {
      headingCategory = categoryFromHeading(cleaned);
      continue;
    }

    const candidates = line.includes(';') ? cleaned.split(/;\s*/) : [cleaned];
    for (const candidate of candidates) {
      if (!looksLikeStatement(candidate)) {
        if (candidate.length > 0) skipped += 1;
        continue;
      }
      if (SENSITIVE_LINE.test(candidate)) {
        skipped += 1;
        continue;
      }
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (items.length >= MAX_IMPORT_ITEMS) {
        skipped += 1;
        continue;
      }

      const category = categorize(candidate, headingCategory);
      const temporal: ProfileImportItem['temporal'] =
        category === 'time_sensitive' || category === 'temporary_objective'
          ? 'time_sensitive'
          : category === 'historical_project'
            ? 'historical'
            : 'current';
      const statement =
        temporal === 'historical' && !/\b(?:previously|formerly|used to|once)\b/i.test(candidate)
          ? `Previously: ${candidate}`
          : candidate;

      items.push({
        statement: statement.slice(0, 200),
        category,
        predicate: CATEGORY_PREDICATE[category],
        temporal,
        volatility: CATEGORY_VOLATILITY[category],
        confidence: CATEGORY_CONFIDENCE[category],
      });
    }
  }

  return { items, skipped };
}
