/**
 * Authoritative source metadata and publication dates.
 *
 * Search snippets are not bibliographic records. This module resolves dates
 * from arXiv identifiers and explicit publication metadata, and labels a
 * source as a preprint, peer-reviewed paper or aggregator copy instead of
 * treating every search hit as equivalent evidence.
 */

import type { PeerReviewStatus, ResearchSourceType } from './types';

export interface PublicationMetadataInput {
  readonly url?: string;
  readonly title?: string;
  readonly publishedAt?: string;
  readonly updatedAt?: string;
  readonly hitPublished?: string;
  readonly authors?: readonly string[];
  readonly journal?: string;
  readonly venue?: string;
  readonly doi?: string;
  readonly publicationTypes?: readonly string[];
  readonly accessType?: 'metadata' | 'abstract' | 'full_text';
  readonly textLength?: number;
  readonly now?: number;
}

export interface PublicationMetadata {
  readonly publishedAt?: string;
  readonly updatedAt?: string;
  readonly submittedAt?: string;
  readonly authors?: string[];
  readonly venue?: string;
  readonly doi?: string;
  readonly peerReviewStatus: PeerReviewStatus;
  readonly sourceType: ResearchSourceType;
  readonly aggregator: boolean;
  readonly fullTextRetrieved: boolean;
  readonly accessType?: 'metadata' | 'abstract' | 'full_text';
  readonly familyKey?: string;
  readonly arxivId?: string;
  readonly dateNotes: string[];
}

const AGGREGATOR_DOMAINS = [
  'news.google.com', 'news.yahoo.com', 'flipboard.com', 'msn.com', 'feedly.com', 'newsnow.co.uk',
  'sciencedaily.com', 'phys.org', 'medicalxpress.com', 'techxplore.com', 'eurekalert.org',
  'researchgate.net', 'semanticscholar.org', 'scholar.google.com', 'connectedpapers.com',
  'paperdigest.org', 'arxiv-sanity.com', 'paperswithcode.com', 'reddit.com', 'news.ycombinator.com',
];

const PREPRINT_HOSTS = [
  'arxiv.org', 'export.arxiv.org', 'biorxiv.org', 'medrxiv.org', 'chemrxiv.org', 'ssrn.com',
  'preprints.org', 'researchsquare.com', 'osf.io', 'psyarxiv.com', 'eartharxiv.org',
];

const PEER_REVIEWED_TYPES = new Set([
  'journal-article', 'journal_article', 'article', 'review', 'review-article', 'clinical-trial',
  'clinical_trial', 'randomized-controlled-trial', 'meta-analysis', 'systematic-review',
]);

const PREPRINT_TYPES = new Set(['preprint', 'posted-content', 'working-paper', 'manuscript']);

export function isValidIsoDate(value: string | undefined): boolean {
  if (!value) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && /^\d{4}-\d{2}(?:-\d{2})?/.test(value.trim());
}

export function normalizeDomain(value: string): string {
  return value.toLowerCase().replace(/^www\./, '');
}

export function isAggregatorHost(domainOrUrl: string): boolean {
  const host = normalizeDomain(domainOrUrl.includes('://') ? safeHostname(domainOrUrl) : domainOrUrl);
  return AGGREGATOR_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function isPreprintHost(domainOrUrl: string): boolean {
  const host = normalizeDomain(domainOrUrl.includes('://') ? safeHostname(domainOrUrl) : domainOrUrl);
  return PREPRINT_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.replace(/^https?:\/\//, '').split('/')[0] ?? url;
  }
}

/**
 * Extract an arXiv identifier from a URL, DOI or bare identifier.
 * Supports both modern (2012.06753) and legacy (hep-th/9901001) forms.
 */
export function extractArxivId(urlOrId: string | undefined): string | undefined {
  if (!urlOrId) return undefined;
  const value = urlOrId.trim();
  const modernUrl = /arxiv\.org\/(?:abs|pdf|html)\/((?:\d{4}\.\d{4,5})(?:v\d+)?)/i.exec(value);
  if (modernUrl) return modernUrl[1]!.replace(/v\d+$/i, '');
  const doiMatch = /10\.48550\/arxiv\.((?:\d{4}\.\d{4,5})(?:v\d+)?)/i.exec(value);
  if (doiMatch) return doiMatch[1]!.replace(/v\d+$/i, '');
  const bare = /^((?:\d{4}\.\d{4,5})(?:v\d+)?)$/i.exec(value);
  if (bare) return bare[1]!.replace(/v\d+$/i, '');
  const legacyUrl = /arxiv\.org\/(?:abs|pdf|html)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7})/i.exec(value);
  if (legacyUrl) return legacyUrl[1]!;
  return undefined;
}

/**
 * Parse the submission month encoded in an arXiv identifier.
 * 2012.06753 -> 2020-12, 2411.14666 -> 2024-11, 2411.09211 -> 2024-11.
 * A wrong guess is returned as undefined, never as a date.
 */
export function parseArxivDate(urlOrId: string | undefined): string | undefined {
  const id = extractArxivId(urlOrId);
  if (!id) return undefined;
  let year: number;
  let month: number;
  const modern = /^(\d{2})(\d{2})\.\d{4,5}$/.exec(id);
  if (modern) {
    const yy = Number(modern[1]);
    month = Number(modern[2]);
    // arXiv's modern identifier scheme started in 2007-04; 91-99 map to 1991-1999.
    year = yy >= 91 ? 1900 + yy : 2000 + yy;
  } else {
    const legacy = /^[a-z-]+(?:\.[A-Z]{2})?\/(\d{2})(\d{2})\d{3}$/i.exec(id);
    if (!legacy) return undefined;
    const yy = Number(legacy[1]);
    month = Number(legacy[2]);
    year = yy >= 91 ? 1900 + yy : 2000 + yy;
  }
  if (month < 1 || month > 12 || year < 1991 || year > 2100) return undefined;
  return `${year}-${String(month).padStart(2, '0')}-01T00:00:00.000Z`;
}

export function sourceFamilyKey(url: string, doi?: string): string | undefined {
  const arxiv = extractArxivId(doi ?? url) ?? extractArxivId(url);
  if (arxiv) return `arxiv:${arxiv.toLowerCase()}`;
  if (doi) return `doi:${doi.toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '')}`;
  try {
    const parsed = new URL(url);
    return `${normalizeDomain(parsed.hostname)}${parsed.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return undefined;
  }
}

function normalizePublicationTypes(types: readonly string[] | undefined): string[] {
  return (types ?? []).map((type) => type.trim().toLowerCase()).filter(Boolean);
}

function hasJournalVenue(journal: string | undefined): boolean {
  if (!journal) return false;
  const lower = journal.toLowerCase();
  return !/(?:arxiv|biorxiv|medrxiv|chemrxiv|ssrn|preprint|research square)/.test(lower);
}

/**
 * Resolve the authoritative metadata for one source. arXiv IDs are parsed,
 * never guessed from title text; an extracted date that contradicts the ID is
 * recorded as a correction instead of being silently trusted.
 */
export function resolvePublicationMetadata(input: PublicationMetadataInput): PublicationMetadata {
  const dateNotes: string[] = [];
  const url = input.url ?? '';
  const host = url ? safeHostname(url) : '';
  const arxivId = extractArxivId(input.doi) ?? extractArxivId(url);
  const arxivDate = parseArxivDate(arxivId ?? url);
  const explicitDate = isValidIsoDate(input.publishedAt) ? input.publishedAt : undefined;
  const hitDate = isValidIsoDate(input.hitPublished) ? input.hitPublished : undefined;

  let publishedAt: string | undefined;
  if (arxivDate) {
    const arxivYear = new Date(arxivDate).getUTCFullYear();
    const explicitYear = explicitDate ? new Date(explicitDate).getUTCFullYear() : undefined;
    const journalVenue = input.journal?.trim() || input.venue?.trim();
    if (explicitDate && explicitYear !== undefined && explicitYear === arxivYear) {
      publishedAt = explicitDate;
    } else if (explicitDate && explicitYear !== undefined && explicitYear > arxivYear && hasJournalVenue(journalVenue)) {
      publishedAt = explicitDate;
    } else {
      publishedAt = arxivDate;
      if (explicitDate && explicitYear !== arxivYear) {
        dateNotes.push(`Extracted date ${explicitDate.slice(0, 10)} conflicts with arXiv ID ${arxivId} (${arxivDate.slice(0, 7)}); arXiv ID date used.`);
      } else if (hitDate && new Date(hitDate).getUTCFullYear() !== arxivYear) {
        dateNotes.push(`Search-result date ${hitDate.slice(0, 10)} conflicts with arXiv ID ${arxivId}; arXiv ID date used.`);
      }
    }
  } else {
    publishedAt = explicitDate ?? hitDate;
  }

  const updatedAt = isValidIsoDate(input.updatedAt) && input.updatedAt !== publishedAt
    ? input.updatedAt
    : undefined;

  const authors = (input.authors ?? []).map((author) => author.trim()).filter(Boolean);
  const journal = input.journal?.trim() || input.venue?.trim() || undefined;
  const types = normalizePublicationTypes(input.publicationTypes);
  const hasPreprintType = types.some((type) => PREPRINT_TYPES.has(type) || type.includes('preprint'));
  const hasPeerType = types.some((type) => PEER_REVIEWED_TYPES.has(type));
  const aggregator = isAggregatorHost(host || url);
  const preprintHost = isPreprintHost(host || url);

  let peerReviewStatus: PeerReviewStatus = 'unknown';
  if (hasJournalVenue(journal) || (hasPeerType && !hasPreprintType)) peerReviewStatus = 'peer_reviewed';
  else if (preprintHost || hasPreprintType) peerReviewStatus = 'preprint';
  else if (input.doi && !/arxiv/i.test(input.doi)) peerReviewStatus = 'peer_reviewed';

  let sourceType: ResearchSourceType = 'unknown';
  if (aggregator) sourceType = 'aggregator';
  else if (preprintHost || arxivId) sourceType = 'primary_research';
  else if (hasJournalVenue(journal) || input.doi || hasPeerType) sourceType = 'primary_research';
  else if (host) sourceType = 'primary';

  const textLength = input.textLength ?? 0;
  const accessType = input.accessType
    ?? (textLength > 1500 ? 'full_text' : textLength > 200 ? 'abstract' : undefined);
  const fullTextRetrieved = accessType === 'full_text'
    || (textLength >= 1500 && input.accessType !== 'abstract' && input.accessType !== 'metadata');

  return {
    ...(publishedAt ? { publishedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(arxivDate ? { submittedAt: arxivDate } : {}),
    ...(authors.length > 0 ? { authors } : {}),
    ...(journal ? { venue: journal } : {}),
    ...(input.doi ? { doi: input.doi } : {}),
    peerReviewStatus,
    sourceType,
    aggregator,
    fullTextRetrieved,
    ...(accessType ? { accessType } : {}),
    ...(sourceFamilyKey(url, input.doi) ? { familyKey: sourceFamilyKey(url, input.doi) } : {}),
    ...(arxivId ? { arxivId } : {}),
    dateNotes,
  };
}

/**
 * Recency boost for ranking "recent advances" style investigations. Uses the
 * current date and the parsed publication date; a two-year-old paper is never
 * treated as current.
 */
export function publicationRecencyBoost(publishedAt: string | undefined, now = Date.now()): number {
  if (!publishedAt || !isValidIsoDate(publishedAt)) return -0.1;
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time)) return -0.1;
  const ageDays = (now - time) / 86_400_000;
  if (ageDays < -60) return 0;
  const months = ageDays / 30.44;
  if (months <= 18) return 0.9;
  if (months <= 30) return 0.5;
  if (months <= 48) return 0.15;
  if (months <= 72) return -0.15;
  return -0.35;
}

export function formatPublicationDate(source: { publishedAt?: string; peerReviewStatus?: PeerReviewStatus }): string {
  if (!source.publishedAt) return 'undated';
  const status = source.peerReviewStatus === 'preprint'
    ? 'preprint'
    : source.peerReviewStatus === 'peer_reviewed'
      ? 'peer-reviewed'
      : 'review status unknown';
  return `${source.publishedAt.slice(0, 10)} (${status})`;
}
