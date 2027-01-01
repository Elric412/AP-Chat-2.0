/**
 * Apple App Store — the public iTunes search/lookup API and the customer-review
 * RSS feed. No key, no account, one storefront at a time.
 *
 * Ported from `rsrc/channels/appstore.py`: a listing is only accepted when its
 * id and storefront match the request, and reviews keep their star rating and
 * helpful-vote counts as engagement rather than being treated as consensus.
 */

import { SourceHttpClient } from '../http';
import { errorCode, errorMessage } from '../errors';
import { attempt, cleanLine, cleanText, envelope } from '../normalize';
import { parseAppStoreId } from '../checks';
import type { SourceChannel, SourceEnvelope, SourceItem, SourceReadOptions, SourceSearchOptions } from '../types';

const ROOT = 'https://itunes.apple.com';
const MAX_REVIEWS = 50;

interface ItunesApp {
  trackId?: number;
  trackName?: string;
  artistName?: string;
  trackViewUrl?: string;
  description?: string;
  version?: string;
  currentVersionReleaseDate?: string;
  averageUserRating?: number;
  userRatingCount?: number;
  formattedPrice?: string;
  primaryGenreName?: string;
  kind?: string;
}

interface ReviewEntry {
  id?: { label?: string };
  author?: { name?: { label?: string } };
  'im:rating'?: { label?: string };
  title?: { label?: string };
  content?: { label?: string };
  updated?: { label?: string };
  'im:voteCount'?: { label?: string };
  'im:version'?: { label?: string };
}

function listingItem(app: ItunesApp, country: string, retrievedAt: string): SourceItem | null {
  const id = typeof app.trackId === 'number' ? String(app.trackId) : '';
  if (!id || !app.trackViewUrl) return null;
  const facts = [app.formattedPrice, app.primaryGenreName, app.version ? `Version ${app.version}` : ''].filter(Boolean).join(' · ');
  const text = [facts, cleanText(app.description)].filter(Boolean).join('\n\n');
  const engagement: Record<string, number> = {};
  if (typeof app.averageUserRating === 'number') engagement.rating = app.averageUserRating;
  if (typeof app.userRatingCount === 'number') engagement.ratings = app.userRatingCount;
  return {
    id,
    platform: 'appstore',
    kind: 'listing',
    url: app.trackViewUrl,
    ...(cleanLine(app.trackName) ? { title: cleanLine(app.trackName)! } : {}),
    ...(cleanLine(app.artistName) ? { author: cleanLine(app.artistName)! } : {}),
    ...(app.currentVersionReleaseDate ? { publishedAt: app.currentVersionReleaseDate } : {}),
    retrievedAt,
    text: text || '(no description)',
    ...(Object.keys(engagement).length > 0 ? { engagement } : {}),
    metadata: { storefront: country, ...(app.version ? { version: app.version } : {}) },
  };
}

function reviewItem(entry: ReviewEntry, appId: string, country: string, retrievedAt: string): SourceItem | null {
  const id = cleanLine(entry.id?.label);
  const body = cleanText(entry.content?.label);
  const rating = Number(entry['im:rating']?.label);
  if (!id || !body) return null;
  const votes = Number(entry['im:voteCount']?.label);
  return {
    id,
    platform: 'appstore',
    kind: 'review',
    url: `https://apps.apple.com/${country}/app/id${appId}?see-all=reviews`,
    ...(cleanLine(entry.title?.label) ? { title: cleanLine(entry.title?.label)! } : {}),
    ...(cleanLine(entry.author?.name?.label) ? { author: cleanLine(entry.author?.name?.label)! } : {}),
    ...(entry.updated?.label ? { publishedAt: entry.updated.label } : {}),
    retrievedAt,
    text: body,
    threadId: `app:${appId}`,
    depth: 0,
    engagement: {
      ...(Number.isFinite(rating) && rating >= 1 && rating <= 5 ? { rating } : {}),
      ...(Number.isFinite(votes) ? { helpful: votes } : {}),
    },
    metadata: { storefront: country, ...(cleanLine(entry['im:version']?.label) ? { version: cleanLine(entry['im:version']?.label) } : {}) },
  };
}

function countryOf(value: unknown): string {
  return typeof value === 'string' && /^[a-z]{2}$/i.test(value) ? value.toLowerCase() : 'us';
}

export const appStoreChannel: SourceChannel = {
  platform: 'appstore',
  label: 'App Store',
  backend: 'itunes',
  searchable: true,

  async search(options: SourceSearchOptions): Promise<SourceEnvelope> {
    const query = options.query.trim();
    if (!query) return envelope('appstore', 'search', {}, 'itunes', [], { error: { code: 'usage', message: 'query must not be empty' } });
    const limit = Math.min(25, Math.max(1, options.limit ?? 10));
    const country = countryOf(options.country);
    const client = new SourceHttpClient({ minIntervalMs: 300, maxRequests: 2, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const retrievedAt = new Date().toISOString();
    const started = Date.now();
    const params = new URLSearchParams({ term: query, entity: 'software', country, limit: String(limit) });
    try {
      const data = await client.json<{ results?: ItunesApp[] }>(`${ROOT}/search?${params.toString()}`);
      const rows = Array.isArray(data.results) ? data.results : [];
      const items = rows
        .filter((row) => row.kind === undefined || row.kind === 'software' || row.kind === 'mac-software')
        .map((row) => listingItem(row, country, retrievedAt))
        .filter((item): item is SourceItem => item !== null)
        .slice(0, limit);
      return envelope('appstore', 'search', { query, limit, country }, 'itunes', items, {
        meta: {
          attempts: [attempt('itunes', items.length > 0 ? 'ok' : 'no_results', client.requestsMade, Date.now() - started)],
          notes: items.length === 0 ? ['The App Store returned no apps for this term in this storefront.'] : [],
        },
      });
    } catch (error) {
      return envelope('appstore', 'search', { query, limit, country }, 'itunes', [], {
        meta: { attempts: [attempt('itunes', errorCode(error), client.requestsMade, Date.now() - started)] },
        error: { code: errorCode(error), message: errorMessage(error) },
      });
    }
  },

  async read(uris: string[], options: SourceReadOptions = {}): Promise<SourceEnvelope> {
    const limit = Math.min(MAX_REVIEWS, Math.max(1, options.comments ?? 20));
    const country = countryOf(options.country);
    const client = new SourceHttpClient({ minIntervalMs: 300, maxRequests: 6, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const retrievedAt = new Date().toISOString();
    const items: SourceItem[] = [];
    const failed: SourceEnvelope['meta']['failed'] = [];
    const notes: string[] = [];
    const attempts: SourceEnvelope['meta']['attempts'] = [];

    for (const uri of uris.slice(0, 3)) {
      const appId = parseAppStoreId(uri);
      if (!appId) {
        failed.push({ input: uri, platform: 'appstore', code: 'usage', message: 'not an App Store app URL or numeric app id' });
        continue;
      }
      const started = Date.now();
      try {
        const lookup = await client.json<{ results?: ItunesApp[] }>(`${ROOT}/lookup?id=${appId}&country=${country}`);
        const app = (lookup.results ?? []).find((row) => String(row.trackId) === appId);
        if (!app) {
          failed.push({ input: uri, platform: 'appstore', code: 'not_found', message: `the App Store has no app ${appId} in storefront ${country}` });
          continue;
        }
        const listing = listingItem(app, country, retrievedAt);
        if (listing) items.push(listing);

        const reviews = await client.json<{ feed?: { entry?: ReviewEntry | ReviewEntry[] } }>(
          `${ROOT}/${country}/rss/customerreviews/page=1/id=${appId}/sortby=mosthelpful/json`,
        );
        const rawEntries = reviews.feed?.entry;
        const entries = Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : [];
        let returned = 0;
        for (const entry of entries) {
          const item = reviewItem(entry, appId, country, retrievedAt);
          if (!item) continue;
          items.push(item);
          returned += 1;
          if (returned >= limit) break;
        }
        notes.push(`${appId}: ${returned} review${returned === 1 ? '' : 's'} from the ${country} storefront's most-helpful feed.`);
        attempts.push(attempt('itunes', 'ok', client.requestsMade, Date.now() - started));
      } catch (error) {
        failed.push({ input: uri, platform: 'appstore', code: errorCode(error), message: errorMessage(error) });
        attempts.push(attempt('itunes', errorCode(error), client.requestsMade, Date.now() - started));
      }
    }

    return envelope('appstore', 'read', { items: uris, comments: limit, country }, 'itunes', items, {
      meta: { failed, notes, attempts },
      ...(items.length === 0 && failed.length > 0 ? { error: { code: failed[0].code, message: failed[0].message } } : {}),
    });
  },
};
