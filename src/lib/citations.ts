/**
 * Structured citation & research-source extraction.
 *
 * Strictly extracts real provenance from message.webSearchResults,
 * message.content citation parts, message.toolResults[].searchResults, and
 * message.toolResults[].research.{sources,findings}.
 * Never invents titles, dates, excerpts, or claims.
 */

import type { MessageNode } from '../types/messages';

export type SourceType =
  | 'website'
  | 'paper'
  | 'news'
  | 'repository'
  | 'documentation'
  | 'document';

export interface StructuredSource {
  id: string;
  index: number;
  title: string;
  url: string | null;
  domain: string | null;
  publisher: string;
  sourceType: SourceType;
  publishedAt?: string;
  fetchedAt?: number;
  excerpt?: string;
  claimSupported?: string;
  claimStatus?: string;
}

const SOURCE_TYPE_LABELS: Record<SourceType, string> = {
  website: 'Web',
  paper: 'Paper',
  news: 'News',
  repository: 'Repository',
  documentation: 'Docs',
  document: 'Document',
};

export function sourceTypeLabel(type: SourceType): string {
  return SOURCE_TYPE_LABELS[type];
}

export function safeSourceUrl(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function extractDomain(raw: string | undefined | null): string | null {
  const safe = safeSourceUrl(raw);
  if (!safe) return null;
  try {
    return new URL(safe).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return null;
  }
}

function publisherFromDomain(domain: string | null): string {
  if (!domain) return 'Source';
  if (domain === 'arxiv.org' || domain.endsWith('.arxiv.org')) return 'arXiv';
  if (domain === 'github.com') return 'GitHub';
  if (domain === 'pubmed.ncbi.nlm.nih.gov' || domain === 'pmc.ncbi.nlm.nih.gov') return 'PubMed';
  if (domain === 'nature.com') return 'Nature';
  if (domain === 'science.org') return 'Science';
  if (domain === 'biorxiv.org') return 'bioRxiv';
  if (domain === 'medrxiv.org') return 'medRxiv';
  if (domain === 'wikipedia.org' || domain.endsWith('.wikipedia.org')) return 'Wikipedia';
  if (domain === 'developer.mozilla.org') return 'MDN';
  if (domain === 'react.dev') return 'React Docs';
  return domain;
}

export function classifySourceType(input: {
  url?: string | null;
  domain?: string | null;
  category?: string | null;
  title?: string | null;
}): SourceType {
  const category = (input.category ?? '').toLowerCase();
  if (category.includes('paper') || category.includes('academic') || category.includes('preprint') || category.includes('journal')) {
    return 'paper';
  }
  if (category.includes('news') || category.includes('press')) return 'news';
  if (category.includes('repo') || category.includes('code') || category.includes('github')) return 'repository';
  if (category.includes('doc')) return 'documentation';
  if (category.includes('upload') || category.includes('pdf') || category.includes('file')) return 'document';

  const domain = (input.domain ?? extractDomain(input.url) ?? '').toLowerCase();
  const url = (input.url ?? '').toLowerCase();
  const title = (input.title ?? '').toLowerCase();

  if (!url && (title.endsWith('.pdf') || title.endsWith('.md') || title.endsWith('.txt') || title.endsWith('.docx'))) {
    return 'document';
  }
  if (
    domain.includes('arxiv.org') ||
    domain.includes('biorxiv.org') ||
    domain.includes('medrxiv.org') ||
    domain.includes('pubmed.ncbi.nlm.nih.gov') ||
    domain.includes('pmc.ncbi.nlm.nih.gov') ||
    domain.includes('nature.com') ||
    domain.includes('science.org') ||
    domain.includes('cell.com') ||
    domain.includes('semanticscholar.org') ||
    domain.includes('scholar.google.') ||
    domain.includes('doi.org') ||
    domain.includes('openreview.net') ||
    domain.includes('ieee.org') ||
    domain.includes('acm.org')
  ) {
    return 'paper';
  }
  if (domain === 'github.com' || domain === 'gitlab.com' || domain === 'bitbucket.org' || domain === 'codeberg.org') {
    return 'repository';
  }
  if (
    domain.startsWith('docs.') ||
    domain.includes('developer.mozilla.org') ||
    domain.endsWith('.dev') ||
    url.includes('/docs/') ||
    url.includes('/documentation/') ||
    url.includes('/reference/')
  ) {
    return 'documentation';
  }
  if (
    domain.includes('news.') ||
    domain.includes('reuters.com') ||
    domain.includes('apnews.com') ||
    domain.includes('bbc.') ||
    domain.includes('nytimes.com') ||
    domain.includes('theguardian.com') ||
    domain.includes('bloomberg.com') ||
    domain.includes('techcrunch.com') ||
    domain.includes('theverge.com') ||
    domain.includes('arstechnica.com') ||
    domain.includes('wired.com') ||
    url.includes('/news/')
  ) {
    return 'news';
  }
  if (url.endsWith('.pdf')) return 'document';
  return 'website';
}

/**
 * Produce an unobtrusive chip label for inline citation links (e.g.
 * "arXiv 2409.17599v1", "news.google.com", "Nature").
 */
export function compactCitationLabel(text: string, url: string | null): string {
  const normalized = text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const arxivMatch = normalized.match(/arxiv\s*[:#]?\s*(\d{4}\.\d{4,5}(?:v\d+)?)/i)
    ?? (url ? url.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}(?:v\d+)?)/i) : null);
  if (arxivMatch) {
    return `arXiv ${arxivMatch[1]}`;
  }
  const doiMatch = normalized.match(/^doi\s*[:#]?\s*(10\.\d{4,9}\/[^\s]+)/i);
  if (doiMatch) {
    return `DOI ${doiMatch[1].length > 18 ? `${doiMatch[1].slice(0, 17)}…` : doiMatch[1]}`;
  }
  // Handle publisher + quoted article title like: News.google.com "Prior Scientific..."
  const quotedLead = normalized.match(/^([A-Za-z0-9.-]+(?:\.[A-Za-z]{2,})?)(?:\s*[:—–-]\s*|\s+)[“"‘'].+/);
  if (quotedLead && quotedLead[1]) {
    return quotedLead[1];
  }
  if (normalized.length > 28) {
    const domain = extractDomain(url);
    if (domain) return publisherFromDomain(domain);
    return `${normalized.slice(0, 25).trimEnd()}…`;
  }
  return normalized || publisherFromDomain(extractDomain(url));
}

/** Decide whether a markdown link reads like a source citation rather than ordinary prose anchor text. */
export function isCitationStyleLink(text: string, url: string | null): boolean {
  if (!url) return false;
  const normalized = text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^\[\d+\]$/.test(normalized) || /^\d+$/.test(normalized)) return true;
  if (/^arxiv\b/i.test(normalized)) return true;
  if (/^doi\s*[:#]?\s*10\./i.test(normalized)) return true;
  if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\s*[:—–-]\s*|\s+)[“"‘']/.test(normalized)) return true;
  if (/^[a-z0-9-]+(?:\.[a-z]{2,})(?:\/.*)?$/i.test(normalized)) return true;
  return false;
}

export function formatSourceDate(publishedAt?: string, fetchedAt?: number): string | null {
  if (publishedAt) {
    const dt = new Date(publishedAt);
    if (!Number.isNaN(dt.getTime())) {
      return dt.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    }
    return publishedAt;
  }
  if (fetchedAt && Number.isFinite(fetchedAt) && fetchedAt > 0) {
    return `Accessed ${new Date(fetchedAt).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })}`;
  }
  return null;
}

function normalizeUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

export function extractMessageSources(message: MessageNode): StructuredSource[] {
  const byKey = new Map<string, StructuredSource>();

  const upsert = (entry: {
    title?: string;
    url?: string | null;
    domain?: string | null;
    publisher?: string;
    category?: string;
    publishedAt?: string;
    fetchedAt?: number;
    excerpt?: string;
    claimSupported?: string;
    claimStatus?: string;
  }) => {
    const safeUrl = safeSourceUrl(entry.url);
    const domain = entry.domain?.trim().toLowerCase() || extractDomain(safeUrl);
    const cleanTitle = (entry.title ?? '').trim() || domain || safeUrl || '';
    if (!cleanTitle && !safeUrl) return;
    const key = safeUrl ? `u:${normalizeUrlKey(safeUrl)}` : `t:${cleanTitle.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.excerpt && entry.excerpt?.trim()) existing.excerpt = entry.excerpt.trim();
      if (!existing.publishedAt && entry.publishedAt?.trim()) existing.publishedAt = entry.publishedAt.trim();
      if (!existing.fetchedAt && entry.fetchedAt) existing.fetchedAt = entry.fetchedAt;
      if (!existing.claimSupported && entry.claimSupported?.trim()) existing.claimSupported = entry.claimSupported.trim();
      if (!existing.claimStatus && entry.claimStatus?.trim()) existing.claimStatus = entry.claimStatus.trim();
      if (existing.sourceType === 'website' && entry.category) {
        existing.sourceType = classifySourceType({ url: safeUrl, domain, category: entry.category, title: cleanTitle });
      }
      return;
    }

    const index = byKey.size + 1;
    const sourceType = classifySourceType({
      url: safeUrl,
      domain,
      category: entry.category,
      title: cleanTitle,
    });
    const publisher = (entry.publisher ?? '').trim() || publisherFromDomain(domain);
    const item: StructuredSource = {
      id: `src-${index}`,
      index,
      title: cleanTitle,
      url: safeUrl,
      domain,
      publisher,
      sourceType,
      ...(entry.publishedAt?.trim() ? { publishedAt: entry.publishedAt.trim() } : {}),
      ...(entry.fetchedAt ? { fetchedAt: entry.fetchedAt } : {}),
      ...(entry.excerpt?.trim() ? { excerpt: entry.excerpt.trim() } : {}),
      ...(entry.claimSupported?.trim() ? { claimSupported: entry.claimSupported.trim() } : {}),
      ...(entry.claimStatus?.trim() ? { claimStatus: entry.claimStatus.trim() } : {}),
    };
    byKey.set(key, item);
  };

  // 1. Message-level webSearchResults
  for (const res of message.webSearchResults ?? []) {
    const excerpt = res.selectedPassages?.[0] || res.snippet || '';
    upsert({
      title: res.title,
      url: res.url,
      publisher: res.source || undefined,
      fetchedAt: res.fetchedAt,
      excerpt,
    });
  }

  // 2. Inline citation content parts
  for (const part of message.content ?? []) {
    if (part && part.type === 'citation') {
      upsert({
        title: part.title,
        url: part.url,
        excerpt: part.snippet,
      });
    }
  }

  // 3. Tool results (web_search + research dossiers)
  for (const toolResult of message.toolResults ?? []) {
    for (const res of toolResult.searchResults ?? []) {
      const excerpt = res.selectedPassages?.[0] || res.snippet || '';
      upsert({
        title: res.title,
        url: res.url,
        publisher: res.source || undefined,
        fetchedAt: res.fetchedAt,
        excerpt,
      });
    }

    const research = toolResult.research;
    if (research) {
      for (const src of research.sources ?? []) {
        upsert({
          title: src.title,
          url: src.url,
          domain: src.domain,
          category: src.category,
          publishedAt: src.publishedAt,
        });
      }
      for (const finding of research.findings ?? []) {
        for (const src of finding.sources ?? []) {
          upsert({
            title: src.title,
            url: src.url,
            domain: src.domain,
            claimSupported: finding.statement,
            claimStatus: finding.status,
          });
        }
      }
    }
  }

  return Array.from(byKey.values());
}

export function matchSourceByUrl(
  sources: readonly StructuredSource[] | undefined,
  url: string | null,
): StructuredSource | undefined {
  if (!sources || sources.length === 0 || !url) return undefined;
  const target = normalizeUrlKey(url);
  return sources.find((s) => s.url && normalizeUrlKey(s.url) === target);
}

export function sourceFromInlineLink(text: string, url: string): StructuredSource {
  const safeUrl = safeSourceUrl(url);
  const domain = extractDomain(safeUrl);
  return {
    id: `inline-${safeUrl ?? text}`,
    index: 0,
    title: text.trim() || domain || url,
    url: safeUrl,
    domain,
    publisher: publisherFromDomain(domain),
    sourceType: classifySourceType({ url: safeUrl, domain, title: text }),
  };
}
