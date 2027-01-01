/**
 * Answer citation validation.
 *
 * A written answer may only point at URLs the run actually retrieved (tool
 * search results, opened pages, or links the user themselves supplied). The
 * model's memory of a URL is not evidence, and a plausible-looking link is the
 * most common fabricated citation. This check is deterministic: no model, no
 * guessing, no extra request.
 */
import { normalizeUrl } from './url-policy';

export interface AnswerCitationReport {
  /** The answer with every unretrieved link removed. */
  text: string;
  /** Retrieved URLs the answer actually cites, in canonical form. */
  cited: string[];
  /** URLs removed because the run never retrieved them. */
  removed: string[];
  ok: boolean;
}

/** Canonical form used for every comparison (lowercase host, no fragment). */
export function canonicalUrl(url: string): string {
  return normalizeUrl(url) ?? url.trim();
}

export function sourceUrlSet(urls: Iterable<string>): Set<string> {
  const allowed = new Set<string>();
  for (const url of urls) {
    if (typeof url !== 'string' || url.trim().length === 0) continue;
    allowed.add(canonicalUrl(url));
  }
  return allowed;
}

/** Image, markdown link, autolink, or bare URL — one pass, no double handling. */
const LINK_OR_URL = /(!?)\[([^\]]*)\]\(\s*<?(https?:\/\/[^\s)<>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|<(https?:\/\/[^\s>]+)>|(https?:\/\/[^\s<>()[\]{}"'`*_]+)/g;

const TRANSLATION = /[.,;:!?]+$/;

export function validateAnswerCitations(
  markdown: string,
  allowedUrls: Iterable<string>,
): AnswerCitationReport {
  if (typeof markdown !== 'string' || markdown.length === 0) {
    return { text: markdown ?? '', cited: [], removed: [], ok: true };
  }
  // Callers hand us raw URLs (search hits, citations, user links); every
  // comparison happens in canonical form so a trailing slash or tracking
  // parameter cannot make a real source look fabricated.
  const allowed = sourceUrlSet(allowedUrls);
  const cited = new Set<string>();
  const removed: string[] = [];

  const keep = (url: string): boolean => {
    const key = canonicalUrl(url);
    if (allowed.has(key)) {
      cited.add(key);
      return true;
    }
    if (!removed.includes(url)) removed.push(url);
    return false;
  };

  const text = markdown.replace(
    LINK_OR_URL,
    (match: string, bang: string, label: string, mdUrl: string, autoUrl: string, bareUrl: string) => {
      if (mdUrl) {
        if (keep(mdUrl)) return match;
        // An image with an unretrieved source has no honest rendering.
        if (bang) return '';
        const words = label.trim();
        return words.length > 0 && words !== mdUrl ? words : '';
      }
      const raw = autoUrl || bareUrl;
      if (!raw) return match;
      const url = bareUrl ? raw.replace(TRANSLATION, '') : raw;
      const trailing = raw.slice(url.length);
      // Synthetic URLs are never rewritten into a "close enough" source.
      return keep(url) ? match : trailing;
    },
  );

  const cleaned = text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text: cleaned, cited: [...cited], removed, ok: removed.length === 0 };
}
