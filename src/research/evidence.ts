/**
 * Evidence analysis.
 *
 * Three jobs, all deterministic and checkable:
 *  1. extract atomic claims as exact spans of a retrieved document;
 *  2. re-read those spans and decide whether they support the claim;
 *  3. compare claims for genuine contradiction, not topic overlap.
 *
 * Nothing here invents a claim, a citation or a source. A claim is always a
 * quotation of a passage that the runtime actually stored.
 */

import type {
  ClaimStatus,
  ContradictionKind,
  ContradictionRecord,
  ResearchClaim,
  ResearchContract,
  ResearchSource,
  ResearchTrustTier,
  SourceCategory,
} from './types';
import { domainOf } from '../web/url-policy';
import { detectConceptConfusion } from './concepts';

/* ── Source assessment ──────────────────────────────────────────────────── */

const ACADEMIC_DOMAINS = [
  'arxiv.org', 'doi.org', 'pubmed.ncbi.nlm.nih.gov', 'ncbi.nlm.nih.gov', 'europepmc.org',
  'nature.com', 'science.org', 'acm.org', 'ieee.org', 'springer.com', 'link.springer.com',
  'sciencedirect.com', 'jstor.org', 'ssrn.com', 'openreview.net', 'semanticscholar.org',
  'plos.org', 'biorxiv.org', 'medrxiv.org', 'tandfonline.com', 'sagepub.com', 'oup.com',
  'cambridge.org', 'frontiersin.org', 'mdpi.com', 'wiley.com', 'cell.com', 'lww.com',
  'jamanetwork.com', 'bmj.com', 'nejm.org', 'thelancet.com', 'pnas.org', 'elifesciences.org',
  'embopress.org', 'annualreviews.org', 'crossref.org',
];

const TECHNICAL_DOMAINS = [
  'github.com', 'gitlab.com', 'bitbucket.org', 'readthedocs.io', 'developer.mozilla.org',
  'npmjs.com', 'pypi.org', 'crates.io', 'huggingface.co', 'stackoverflow.com',
  'docs.python.org', 'kubernetes.io', 'docker.com', 'nodejs.org',
];

const NEWS_DOMAINS = [
  'reuters.com', 'apnews.com', 'bbc.com', 'bbc.co.uk', 'nytimes.com', 'theguardian.com',
  'ft.com', 'bloomberg.com', 'wsj.com', 'techcrunch.com', 'theverge.com', 'arstechnica.com',
  'wired.com', 'economist.com', 'cnbc.com', 'aljazeera.com',
];

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function sourceCategoryFor(url: string, domain: string, title = ''): SourceCategory {
  const host = (domain || domainOf(url)).toLowerCase();
  if (ACADEMIC_DOMAINS.some((item) => matchesDomain(host, item)) || /(^|\.)edu$/.test(host) || host.endsWith('.ac.uk')) {
    return 'academic';
  }
  if (TECHNICAL_DOMAINS.some((item) => matchesDomain(host, item)) || /^(docs|developer|api)\./.test(host)) {
    return 'technical';
  }
  if (NEWS_DOMAINS.some((item) => matchesDomain(host, item))) return 'news';
  if (/(^|\.)(gov|mil)$/.test(host) || host.endsWith('.gov.uk') || host.endsWith('.europa.eu') || host === 'who.int' || host === 'un.org') {
    return 'official';
  }
  if (/(^|\.)wikipedia\.org$/.test(host) || host === 'britannica.com') return 'reference';
  if (/\/(docs?|documentation|spec|reference)\//i.test(url) || /\b(documentation|specification|reference)\b/i.test(title)) {
    return 'primary';
  }
  return 'primary';
}

export interface SourceAssessmentInput {
  url: string;
  domain: string;
  title: string;
  trust: ResearchTrustTier;
  publishedAt?: string;
  fetchedAt: number;
  text: string;
}

export interface SourceAssessment {
  category: SourceCategory;
  extractionQuality: number;
  selfInterested: boolean;
  assessment: string[];
}

const SELF_INTERESTED_PATH = /\/(pricing|product|products|about|company|press|newsroom|blog|marketing|solutions)\b/i;

export function assessSource(input: SourceAssessmentInput): SourceAssessment {
  const category = sourceCategoryFor(input.url, input.domain, input.title);
  const assessment: string[] = [];
  const textLength = input.text.replace(/\s+/g, ' ').trim().length;
  let quality = 0.4;
  if (textLength >= 1200) quality += 0.2;
  else if (textLength < 300) {
    quality -= 0.15;
    assessment.push('Extracted text is short; extraction may be incomplete.');
  }
  if (input.publishedAt) quality += 0.1;
  else assessment.push('No publication date was extracted.');
  if (category === 'academic' || category === 'official') quality += 0.15;
  if (category === 'technical') quality += 0.1;
  if (input.trust === 'low') {
    quality -= 0.2;
    assessment.push('Domain is not a recognized publisher; treated with lower confidence.');
  }

  // A vendor's own page documents what the vendor says. That is evidence about
  // the claim, not independent confirmation of it.
  const vendorOwned =
    (category === 'primary' || category === 'technical') &&
    !/(^|\.)(gov|mil|edu)$/.test(input.domain) &&
    !input.domain.endsWith('.ac.uk') &&
    (SELF_INTERESTED_PATH.test(input.url) || /\b(pricing|plans?|our|we|case study)\b/i.test(input.title));
  if (vendorOwned) {
    quality -= 0.05;
    assessment.push('First-party source: authoritative for what it states, not independent corroboration.');
  }

  if (!input.title.trim()) assessment.push('Page title was missing.');

  return {
    category,
    extractionQuality: Math.max(0, Math.min(1, Number(quality.toFixed(2)))),
    selfInterested: vendorOwned,
    assessment,
  };
}

/* ── Atomic claim extraction ────────────────────────────────────────────── */

export interface AtomicClaimCandidate {
  statement: string;
  charRange: [number, number];
  critical: boolean;
}

const SKIP_PATTERNS = [
  /^(cookie|we use cookies|this (web)?site uses|subscribe|sign in|log in|all rights reserved)/i,
  /^(privacy policy|terms of service|advertisement|share this|related articles?)/i,
  /^(accept all|reject all|manage (preferences|cookies)|skip to (main )?content)/i,
  /^(!\[|\[image|https?:\/\/)/i,
];

/**
 * Extraction residue that is never a claim. Wikipedia infoboxes and template
 * parameters survive some extractors as sentences with digits in them, which
 * would otherwise be quoted as evidence. Reject markup instead of quoting it.
 */
const MARKUP_RESIDUE = /(\{\{|\}\}|\[\[|\]\]|<\/?[a-z][a-z0-9]*\b[^>]*>|\|\s*[a-z_-]+\s*=|"\s*:\s*"|\\u[0-9a-f]{4}|\bdata-[a-z-]+=|https?:\/\/|\/wiki\/|\]\()/i;

function hasVerbLike(statement: string): boolean {
  return /\b(is|are|was|were|has|have|had|can|could|will|would|should|may|might|must|do|does|did|reports?|reported|shows?|showed|finds?|found|supports?|claims?|states?|says?|said|uses?|used|costs?|cost|requires?|includes?|provides?|offers?|outperforms?|beats?|grew|grows?|fell|falls?|rose|rises?|increased?|decreased?|launched?|released?|became?|remains?|marks?|owns?|acquired?|announced?|estimates?|measured?|scored?|ranks?|leads?|trails?|allows?|enables?|prevents?|blocks?|improved?|declined?|dropped?|reached?|implements?|writes?|stores?|reads?|keeps?|sends?|returns?|defines?|defined?|describes?|described?|documents?|documented?|lists?|listed?|records?|recorded?|covers?|covered?|replays?|handles?|creates?|created?|adds?|added?|removes?|removed?|changed?|started?|expanded?|completed?|passed?|reduced?|attributed?|recommends?|recommended?|identified?|required?|requires?|used?|included?|includes?|provided?|offered?|measured?|cited?|noted?|stated?|contained?|allowed?|enabled?|prevented?|blocked?|improved?|declined?|dropped?|reached?|implemented?|wrote?|stored?|read?|kept?|sent?|returned?)\b/i.test(statement)
    || /\d/.test(statement);
}

function isCriticalStatement(statement: string): boolean {
  return /\d/.test(statement)
    || /\b(first|largest|smallest|fastest|slowest|most|least|only|never|always|released|launched|acquired|founded|announced|according to)\b/i.test(statement);
}

function cleanStatement(raw: string): { text: string; leading: number } {
  const leading = raw.length - raw.replace(/^[\s>#*\-•|]+/, '').length;
  const text = raw
    .replace(/^[\s>#*\-•|]+/, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
  return { text, leading };
}

/**
 * Extract precise claims from one passage. Offsets are relative to the passage
 * text; the caller adds the passage's document offset so the claim can be
 * re-read from the stored source.
 */
export function extractAtomicClaims(passageText: string): AtomicClaimCandidate[] {
  const claims: AtomicClaimCandidate[] = [];
  // Dots inside tokens ("X.509", "v1.2", "en.wikipedia.org") do not end a
  // sentence. Swap them 1:1 so offsets stay valid, then restore the statements.
  const scanned = passageText.replace(/([A-Za-z0-9])\.(?=[0-9A-Za-z])/g, '$1\u0000');
  const sentence = /[^.!?\n]+[.!?]+(?:["'’”)\]]+)?/g;
  let match: RegExpExecArray | null;

  const add = (raw: string, start: number, end: number): void => {
    const cleaned = cleanStatement(raw);
    const text = cleaned.text.split('\u0000').join('.');
    const leading = cleaned.leading;
    if (text.length < 34 || text.length > 380) return;
    if (text.split(' ').length < 5) return;
    if (SKIP_PATTERNS.some((pattern) => pattern.test(text))) return;
    if (MARKUP_RESIDUE.test(text)) return;
    if (!hasVerbLike(text)) return;
    const relativeStart = start + leading;
    const relativeEnd = relativeStart + text.length;
    if (relativeEnd > passageText.length) return;
    // A span that begins mid-token ("509 certificate…" after "X.") is a
    // sentence-splitter artifact, not a claim about the subject.
    const boundary = relativeStart === 0 ? '' : scanned[relativeStart - 1];
    if (boundary && !/[\s\n>•*"'([;:]/.test(boundary)) return;
    claims.push({
      statement: text,
      charRange: [relativeStart, relativeEnd],
      critical: isCriticalStatement(text),
    });
  };

  while ((match = sentence.exec(scanned)) !== null) {
    const raw = match[0];
    const start = match.index;
    const clauses = raw.split(/;\s+| — /);
    let cursor = 0;
    for (const clause of clauses) {
      const clauseStart = raw.indexOf(clause, cursor);
      if (clauseStart < 0) continue;
      cursor = clauseStart + clause.length;
      add(clause, start + clauseStart, start + clauseStart + clause.length);
    }
  }

  return claims;
}

/* ── Claim verification ─────────────────────────────────────────────────── */

export interface ClaimVerification {
  accessible: boolean;
  relevant: boolean;
  passageSupports: boolean;
  narrower: boolean;
  outdated: boolean;
  /** Explicitly equates incompatible measurement categories (e.g. fMRI = EEG). */
  conceptConfusion: boolean;
  independentOrigins: number;
  issues: string[];
  qualifications: string[];
}

const HEDGE_PATTERN = /\b(may|could|might|likely|possibly|preliminary|estimated|approximately|up to|planned|expected|allegedly|reportedly)\b/i;
const RECENCY_CLAIM = /\b(?:recent(?:ly)?|latest|new(?:ly)?|this\s+year|current(?:ly)?|just\s+(?:announced|released)|newly\s+(?:announced|released))\b/i;

function normalizeForComparison(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").trim();
}

function numbersOf(text: string): string[] {
  return (text.match(/\b\d[\d,]*(?:\.\d+)?%?\b/g) ?? []).map((value) => value.replace(/,/g, ''));
}

/**
 * Citation-to-passage integrity: the stored passage still contains the quoted
 * assertion. This is one input to claim verification, not verification itself.
 */
export function passageSupportsClaim(claim: ResearchClaim, passageText: string): boolean {
  const normalizedSpan = normalizeForComparison(passageText);
  const normalizedClaim = normalizeForComparison(claim.statement);
  return normalizedClaim.length > 20 && normalizedSpan.includes(normalizedClaim);
}

/**
 * Citation integrity: the source is reachable, the passage is about the
 * question, and the exact stored span actually contains the claim.
 */
export function verifyClaimAgainstPassage(
  claim: ResearchClaim,
  passageText: string,
  source: ResearchSource | undefined,
  options: {
    questionTerms?: readonly string[];
    independentOrigins: number;
    timeSensitive: boolean;
    now?: number;
  },
): ClaimVerification {
  const issues: string[] = [];
  const qualifications: string[] = [];
  const accessible = Boolean(source?.accessible);
  if (!accessible) issues.push('The source could not be retrieved during this run.');

  const normalizedSpan = normalizeForComparison(passageText);
  const passageSupports = passageSupportsClaim(claim, passageText);
  if (!passageSupports) issues.push('The stored passage no longer contains the quoted assertion.');

  const claimNumbers = numbersOf(claim.statement);
  if (passageSupports) {
    const missingNumbers = claimNumbers.filter((number) => !normalizedSpan.includes(number));
    if (missingNumbers.length > 0) {
      issues.push(`Numbers not present in the cited passage: ${missingNumbers.join(', ')}.`);
    }
  }

  const questionTerms = (options.questionTerms ?? []).filter((term) => term.length >= 4);
  const haystack = `${claim.statement} ${source?.title ?? ''}`.toLowerCase();
  const relevant = questionTerms.length === 0 || questionTerms.some((term) => haystack.includes(term));
  if (!relevant) {
    issues.push('The passage does not mention the subject of the investigated question.');
  }

  const narrower = HEDGE_PATTERN.test(claim.statement)
    || /\b(some|many|several|one|a few|in some cases|at least)\b/i.test(claim.statement);
  if (narrower) {
    qualifications.push('The source states this with a qualifier; the claim is narrower than a universal statement.');
  }

  let outdated = false;
  const now = options.now ?? Date.now();
  if (options.timeSensitive && source?.publishedAt) {
    const published = Date.parse(source.publishedAt);
    if (Number.isFinite(published) && now - published > 18 * 30 * 24 * 60 * 60_000) {
      outdated = true;
      qualifications.push('The source is more than 18 months old and this question is time-sensitive.');
    }
  } else if (options.timeSensitive && !source?.publishedAt) {
    qualifications.push('The source has no publication date; recency cannot be established.');
  }
  // A source found through a "latest" search does not make an old publication
  // recent. Claims that frame themselves as current are checked against the
  // publication date, independently of the question's freshness.
  if (source?.publishedAt && RECENCY_CLAIM.test(claim.statement)) {
    const published = Date.parse(source.publishedAt);
    if (Number.isFinite(published) && now - published > 12 * 30 * 24 * 60 * 60_000) {
      outdated = true;
      qualifications.push('The claim uses recent or current wording, but the source is more than 12 months old; present it as historical or foundational.');
    }
  }

  const concept = detectConceptConfusion(claim.statement);
  if (concept.confused) {
    issues.push(concept.reason ?? 'The claim conflates incompatible measurement techniques.');
    qualifications.push('Terminology check: the claim conflates distinct measurement categories; do not present it as an established equivalence.');
  }

  if (options.independentOrigins < 2) {
    qualifications.push('Only one independent origin currently supports this claim.');
  }

  return {
    accessible,
    relevant,
    passageSupports,
    narrower,
    outdated,
    conceptConfusion: concept.confused,
    independentOrigins: options.independentOrigins,
    issues,
    qualifications,
  };
}

export interface ClaimStatusInput {
  verification: ClaimVerification;
  contradictionCount: number;
  critical: boolean;
  independentRequired: number;
}

/** Deterministic status. Uncertainty is preserved, never upgraded to "fact". */
export function statusForClaim(input: ClaimStatusInput): ClaimStatus {
  const { verification, contradictionCount, critical, independentRequired } = input;
  if (!verification.accessible || !verification.passageSupports) return 'unresolved';
  if (verification.conceptConfusion) return 'unresolved';
  if (contradictionCount > 0 && verification.independentOrigins < independentRequired) return 'contested';
  if (verification.outdated) return 'stale';
  if (!verification.relevant) return 'unresolved';
  if (!critical) return 'supported';
  return verification.independentOrigins >= independentRequired ? 'verified' : 'supported';
}

/* ── Contradiction detection ────────────────────────────────────────────── */

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'has', 'have',
  'had', 'not', 'but', 'you', 'your', 'its', 'our', 'their', 'they', 'them', 'what', 'when',
  'where', 'which', 'who', 'how', 'why', 'into', 'about', 'than', 'then', 'also', 'been',
  'does', 'did', 'can', 'could', 'would', 'should', 'will', 'may', 'might', 'all', 'any',
  'more', 'most', 'some', 'such', 'only', 'own', 'same', 'too', 'very', 'just', 'over',
  'according', 'report', 'reports', 'said', 'says', 'stated', 'source', 'sources',
  'however', 'while', 'there', 'these', 'those', 'each', 'other', 'both', 'between', 'under',
]);

function normalizeTerm(term: string): string {
  if (!/^[a-z]+$/.test(term) || term.length <= 3) return term;
  if (term.endsWith('ies') && term.length > 4) return `${term.slice(0, -3)}y`;
  if (/(?:s|x|z|ch|sh)es$/.test(term)) return term.slice(0, -2);
  if (term.endsWith('s') && !term.endsWith('ss')) return term.slice(0, -1);
  if (term.endsWith('ed') && term.length > 5) return term.slice(0, -2);
  return term;
}

export function claimTerms(statement: string): string[] {
  return [...new Set(
    statement
      .toLowerCase()
      .replace(/[^a-z0-9\s%.-]/g, ' ')
      .split(/\s+/)
      .filter((term) => term.length >= 3 && !STOP_WORDS.has(term))
      .map(normalizeTerm),
  )];
}

function subjectOverlap(a: string, b: string): number {
  const left = new Set(claimTerms(a));
  const right = new Set(claimTerms(b));
  if (left.size < 3 || right.size < 3) return 0;
  let shared = 0;
  for (const term of left) if (right.has(term)) shared += 1;
  return shared / Math.min(left.size, right.size);
}

interface Quantity {
  value: number;
  unit: string;
}

const UNIT_ALIASES: Record<string, string> = {
  percent: '%',
  pct: '%',
  dollars: 'usd',
  dollar: 'usd',
  usd: 'usd',
  eur: 'eur',
  euros: 'eur',
  gbp: 'gbp',
  pound: 'gbp',
  seconds: 's',
  second: 's',
  minutes: 'min',
  minute: 'min',
  hours: 'h',
  hour: 'h',
  days: 'd',
  years: 'y',
  year: 'y',
  users: 'users',
  seats: 'seats',
  tokens: 'tokens',
  stars: 'stars',
};

function quantitiesOf(statement: string): Quantity[] {
  const output: Quantity[] = [];
  const pattern = /(?:[$€£]\s*)?(\d[\d,]*(?:\.\d+)?)\s*(%|percent|pct|dollars?|usd|eur|euros?|gbp|pounds?|seconds?|minutes?|hours?|days?|years?|users?|seats?|tokens?|stars?)?/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(statement)) !== null) {
    const raw = match[1].replace(/,/g, '');
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    const unitRaw = (match[2] ?? '').toLowerCase();
    const unit = unitRaw ? (UNIT_ALIASES[unitRaw] ?? unitRaw) : '';
    output.push({ value, unit });
  }
  return output;
}

const POSITIVE = /\b(increased?|increases?|grew|grows?|higher|rise[sn]?|rose|improved?|improves?|faster|better|supports?|enables?|available|gains?|outperforms?|leads?|dominant)\b/i;
const NEGATIVE = /\b(decreased?|decreases?|declined?|declines?|fell|falls?|lower|dropped?|drops?|worse|slower|blocks?|prevents?|unavailable|loss(es)?|lags?|fails?|failed|outdated)\b/i;

function polarity(statement: string): 0 | 1 | -1 {
  const positive = POSITIVE.test(statement);
  const negative = NEGATIVE.test(statement);
  if (positive && !negative) return 1;
  if (negative && !positive) return -1;
  return 0;
}

function hasNegation(statement: string): boolean {
  return /\b(not|no longer|never|cannot|can't|doesn't|does not|didn't|did not|isn't|is not|no evidence)\b/i.test(statement);
}

/**
 * Compare claims that share a subject. Conservative by design: a contradiction
 * needs either the same measured unit with conflicting values, or opposite
 * polarity/negation on nearly identical statements.
 */
export function detectContradictions(claims: readonly ResearchClaim[]): Array<Omit<ContradictionRecord, 'id'>> {
  const output: Array<Omit<ContradictionRecord, 'id'>> = [];
  const seen = new Set<string>();

  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i];
      const b = claims[j];
      if (a.sourceId === b.sourceId) continue;
      if (a.statement === b.statement) continue;

      const overlap = subjectOverlap(a.statement, b.statement);
      if (overlap < 0.55) continue;

      const key = [a.id, b.id].sort().join('|');
      const push = (kind: ContradictionKind, description: string): void => {
        if (seen.has(`${key}|${kind}`)) return;
        seen.add(`${key}|${kind}`);
        output.push({ claimIds: [a.id, b.id], kind, description, resolved: false });
      };

      const qa = quantitiesOf(a.statement);
      const qb = quantitiesOf(b.statement);
      const sharedUnits = qa
        .map((quantity) => quantity.unit)
        .filter((unit) => unit && qb.some((other) => other.unit === unit));
      if (sharedUnits.length > 0) {
        for (const unit of [...new Set(sharedUnits)]) {
          const valuesA = qa.filter((quantity) => quantity.unit === unit).map((quantity) => quantity.value);
          const valuesB = qb.filter((quantity) => quantity.unit === unit).map((quantity) => quantity.value);
          if (valuesA.length === 0 || valuesB.length === 0) continue;
          const conflict = valuesA.some((value) => valuesB.every((other) => {
            const scale = Math.max(Math.abs(value), Math.abs(other), 1);
            return Math.abs(value - other) / scale > 0.05;
          }));
          if (conflict) {
            push('numeric', `Sources give different values for the same measure (${unit}): ${valuesA.join(', ')} vs ${valuesB.join(', ')}.`);
            break;
          }
        }
      }

      if (overlap >= 0.72) {
        const pa = polarity(a.statement);
        const pb = polarity(b.statement);
        if (pa !== 0 && pb !== 0 && pa !== pb) {
          push('polarity', 'Sources describe the same subject with opposite direction or polarity.');
        }
        if (hasNegation(a.statement) !== hasNegation(b.statement)) {
          push('negation', 'One source negates what the other asserts.');
        }
      }

      const yearsA = [...new Set(a.statement.match(/\b(?:19|20)\d{2}\b/g) ?? [])].sort();
      const yearsB = [...new Set(b.statement.match(/\b(?:19|20)\d{2}\b/g) ?? [])].sort();
      if (yearsA.length > 0 && yearsB.length > 0 && yearsA.join(',') !== yearsB.join(',')) {
        push('temporal', `Sources describe different periods (${yearsA.join(', ')} vs ${yearsB.join(', ')}); this may reflect change rather than disagreement.`);
      }
    }
  }

  return output;
}

/**
 * Mark claims stale when a newer, independent claim covers the same subject
 * with different numbers/dates. This is time validity, not contradiction.
 */
export function markSupersededClaims(claims: readonly ResearchClaim[], sources: readonly ResearchSource[]): string[] {
  const byId = new Map(sources.map((source) => [source.id, source]));
  const superseded: string[] = [];
  const sorted = [...claims].sort((a, b) => {
    const dateA = Date.parse(byId.get(a.sourceId)?.publishedAt ?? '') || 0;
    const dateB = Date.parse(byId.get(b.sourceId)?.publishedAt ?? '') || 0;
    return dateB - dateA;
  });
  const newestBySubject = new Map<string, ResearchClaim>();
  for (const claim of sorted) {
    const subject = claimTerms(claim.statement).slice(0, 8).sort().join(' ');
    if (!subject) continue;
    const newer = newestBySubject.get(subject);
    if (newer) {
      if (newer.sourceId !== claim.sourceId && claim.critical) {
        superseded.push(claim.id);
      }
    } else {
      newestBySubject.set(subject, claim);
    }
  }
  return superseded;
}

export function isTimeSensitiveContract(contract: ResearchContract): boolean {
  const boundary = contract.scope.temporalBoundary?.toLowerCase() ?? '';
  return /\bas of\b|current|latest|recent|today|now|20\d{2}/.test(boundary)
    || /current|latest|recent|today|now|state of/i.test(contract.objective);
}
