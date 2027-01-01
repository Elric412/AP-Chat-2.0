/**
 * Research tool port over the existing web engine.
 *
 * This is the only bridge between the research engine and the network. It
 * reuses the app's safe fetcher, provenance registry, extractor, PDF support,
 * search router and budget ledger instead of introducing a second web stack.
 */

import type { WebEngine } from './engine';
import type { SearchContext, SearchSourceType } from './types';
import type { ResearchSearchContext, ResearchSearchFailureContext } from '../research/types';

const SEARCH_SOURCE_TYPES: readonly SearchSourceType[] = ['any', 'official', 'academic', 'technical', 'news', 'reference', 'primary', 'community'];

function toSearchContext(context: ResearchSearchContext | undefined): SearchContext | undefined {
  if (!context) return undefined;
  const sourceTypes = (context.sourceTypes ?? []).filter(
    (kind): kind is SearchSourceType => (SEARCH_SOURCE_TYPES as readonly string[]).includes(kind),
  );
  return {
    objective: context.objective,
    ...(context.subQuestion ? { subQuestion: context.subQuestion } : {}),
    ...(context.researchIntent ? { researchIntent: context.researchIntent } : {}),
    ...(context.domain ? { domain: context.domain } : {}),
    ...(context.academic !== undefined ? { academic: context.academic } : {}),
    ...(sourceTypes.length > 0 ? { sourceTypes } : {}),
    ...(context.freshness ? { freshness: context.freshness } : {}),
    ...(context.exclusions && context.exclusions.length > 0 ? { exclusions: context.exclusions } : {}),
    ...(context.depth ? { depth: context.depth } : {}),
  };
}

/** Derive safe provider failure facts from the runtime error evidence. */
export function searchFailureContext(
  code: string,
  message: string,
  warnings: string[],
  operation: 'search' | 'open' | 'extract',
): ResearchSearchFailureContext {
  const joined = `${message} ${warnings.join(' ')}`;
  const statusMatch = joined.match(/(?:HTTP|status|code)\s*[:=]?\s*(4\d\d|5\d\d)\b/i)
    ?? joined.match(/\b(429|500|502|503|504)\b/);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : undefined;
  const retryAfterMatch = joined.match(/retry[- ]?after[:=\s]+(\d+(?:\.\d+)?)\s*(s|sec|seconds|ms)?/i);
  const retryAfterMs = retryAfterMatch
    ? Math.round(Number(retryAfterMatch[1]) * (retryAfterMatch[2] === 'ms' ? 1 : 1000))
    : undefined;
  const providerMatch = joined.match(/\b([A-Za-z][A-Za-z0-9._-]{1,32})\s+failed:/);
  const retryable =
    code === 'rate_limited' || code === 'timeout' || code === 'network' || code === 'transport_unavailable'
    || httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500);
  return {
    operation,
    ...(providerMatch ? { provider: providerMatch[1] } : {}),
    providerCode: code,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    retryable,
    fallbackAttempted: /fallback|wikipedia/i.test(joined),
  };
}
import type {
  ResearchDocument,
  ResearchPortResult,
  ResearchToolPort,
} from '../research/types';

export function createWebResearchPort(engine: WebEngine): ResearchToolPort {
  return {
    async search(input, signal): Promise<ResearchPortResult<{ query: string; hits: Array<{
      title: string; url: string; snippet: string; published?: string; trust: 'official' | 'primary' | 'reputable' | 'unknown' | 'low'; source: string; handle?: string; provider?: string; doi?: string; pmid?: string; pmcid?: string; journal?: string; authors?: string[]; publicationTypes?: string[]; fullTextUrl?: string; accessType?: 'metadata' | 'abstract' | 'full_text';
    }>; warnings: string[] }>> {
      const context = toSearchContext(input.context);
      const outcome = await engine.search({
        queries: input.queries,
        ...(input.freshness ? { freshness: input.freshness } : {}),
        ...(input.domains ? { domains: input.domains } : {}),
        ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
        ...(context ? { context } : {}),
      }, signal);
      if (!outcome.ok) {
        return {
          ok: false,
          code: outcome.error.code,
          message: outcome.error.message,
          warnings: outcome.warnings,
          failure: searchFailureContext(outcome.error.code, outcome.error.message, outcome.warnings, 'search'),
        };
      }
      return {
        ok: true,
        value: {
          query: outcome.value.query,
          hits: outcome.value.hits.map((hit) => ({
            title: hit.title,
            url: hit.url,
            snippet: hit.snippet,
            ...(hit.published ? { published: hit.published } : {}),
            trust: hit.trust,
            source: hit.source,
            handle: hit.handle,
            provider: hit.provider,
            ...(hit.doi ? { doi: hit.doi } : {}),
            ...(hit.pmid ? { pmid: hit.pmid } : {}),
            ...(hit.pmcid ? { pmcid: hit.pmcid } : {}),
            ...(hit.journal ? { journal: hit.journal } : {}),
            ...(hit.authors ? { authors: hit.authors } : {}),
            ...(hit.publicationTypes ? { publicationTypes: hit.publicationTypes } : {}),
            ...(hit.fullTextUrl ? { fullTextUrl: hit.fullTextUrl } : {}),
            ...(hit.accessType ? { accessType: hit.accessType } : {}),
          })),
          warnings: outcome.value.warnings,
        },
        warnings: outcome.value.warnings,
      };
    },

    async open(input, signal): Promise<ResearchPortResult<ResearchDocument>> {
      const outcome = await engine.open({
        ...(input.handle ? { handle: input.handle } : {}),
        ...(input.url ? { url: input.url } : {}),
      }, signal);
      if (!outcome.ok) {
        return {
          ok: false,
          code: outcome.error.code,
          message: outcome.error.message,
          warnings: outcome.warnings,
          failure: searchFailureContext(outcome.error.code, outcome.error.message, outcome.warnings, 'open'),
        };
      }
      const doc = outcome.value.doc;
      return {
        ok: true,
        value: {
          url: doc.url,
          finalUrl: doc.finalUrl,
          title: doc.title,
          domain: doc.domain,
          ...(doc.publishedAt ? { publishedAt: doc.publishedAt } : {}),
          fetchedAt: doc.fetchedAt,
          trust: doc.trust,
          text: doc.markdown,
          passages: doc.chunks.map((chunk) => ({
            chunkId: chunk.id,
            text: chunk.text,
            charRange: chunk.charRange,
          })),
          accessible: true,
          handle: engine.store.handleForDoc(doc),
        },
        warnings: outcome.warnings,
      };
    },
  };
}
