/**
 * Citation verification.
 *
 * A generated article is only trustworthy if every `[S#]` points at a source
 * the run actually retrieved, and every number carries one. This is the cheap,
 * deterministic half of a "citation agent": no model, no guessing.
 */

export interface CitationReport {
  /** Citations in the article that name no retrieved source. */
  orphanCitations: string[];
  /** Paragraphs carrying a number/date but no citation. */
  uncitedClaims: string[];
  /** Retrieved sources the article never cites. */
  unusedSources: string[];
  ok: boolean;
}

const CLAIM_SIGNAL = /\d{2,}|%|\b(19|20)\d{2}\b|\b\d+(?:\.\d+)?\s*(?:percent|million|billion|bn|m)\b/i;

export function verifyCitations(markdown: string, sourceIds: ReadonlySet<string>): CitationReport {
  const cited = new Set(
    [...markdown.matchAll(/\[S(\d+)\]/g)].map((match) => `S${Number(match[1])}`),
  );
  const orphanCitations = [...cited].filter((id) => !sourceIds.has(id));
  const uncitedClaims = markdown
    .split(/\n{2,}/)
    .filter((paragraph) => CLAIM_SIGNAL.test(paragraph) && !/\[S\d+\]/.test(paragraph))
    .map((paragraph) => paragraph.trim().slice(0, 200));
  const unusedSources = [...sourceIds].filter((id) => !cited.has(id));
  return {
    orphanCitations,
    uncitedClaims,
    unusedSources,
    ok: orphanCitations.length === 0,
  };
}

/** Drop citations that name no retrieved source, so a wrong number never renders. */
export function stripOrphanCitations(markdown: string, sourceIds: ReadonlySet<string>): string {
  return markdown.replace(/\[S(\d+)\]/g, (match, raw: string) =>
    sourceIds.has(`S${Number(raw)}`) ? match : '');
}
