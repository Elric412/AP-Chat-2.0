import type { TrendingHeadline } from './trending-news-service';
import { arxivBackend, hnAlgoliaBackend, duckduckgoInstantBackend } from '../../web/free-backends';

export interface LiveFeedItem {
  id: string;
  title: string;
  summary: string;
  source: string;
  url: string;
  category: string;
  timeAgo: string;
  score?: number;
  commentsCount?: number;
}

interface LiveFeedCache {
  items: TrendingHeadline[];
  fetchedAt: number;
  expiresAt: number;
}

const LIVE_CACHE_TTL_MS = 3 * 60 * 1000;
const liveCaches = new Map<string, LiveFeedCache>();
const MAX_WIRE_CACHES = 32;

function formatTimeAgo(timestampMs: number): string {
  const diffSec = Math.max(1, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function classifyCategory(title: string, url: string): string {
  const text = `${title} ${url}`.toLowerCase();
  if (/\b(ai|llm|agent|agents|reasoning|model|models|neural|gpt|gemini|claude|deepseek|transformer|weights?|inference|openai|anthropic)\b/.test(text)) {
    return 'AI & ML';
  }
  if (/\b(chip|chips|silicon|gpu|cpus?|hardware|semiconductor|nvidia|tsmc|arm|intel|accelerator)\b/.test(text)) {
    return 'Hardware & Chips';
  }
  if (/\b(security|vulnerabilit|cve|exploit|hack|breach|malware|cipher|auth|ddos|ransomware)\b/.test(text)) {
    return 'Cybersecurity';
  }
  if (/\b(cloud|datacenter|database|postgres|kubernetes|docker|linux|kernel|cluster|server|networking)\b/.test(text)) {
    return 'Cloud & Systems';
  }
  if (/\b(rust|typescript|python|react|compiler|wasm|webgl|graphics|git|framework|algorithm|math)\b/.test(text)) {
    return 'Software & Dev';
  }
  return 'Tech';
}

function cleanDomain(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '');
    if (host.includes('github.com')) return 'GitHub';
    if (host.includes('arxiv.org')) return 'arXiv';
    if (host.includes('techcrunch.com')) return 'TechCrunch';
    if (host.includes('arstechnica.com')) return 'Ars Technica';
    if (host.includes('theverge.com')) return 'The Verge';
    if (host.includes('reuters.com')) return 'Reuters';
    if (host.includes('bloomberg.com')) return 'Bloomberg';
    if (host.includes('nature.com')) return 'Nature';
    return host;
  } catch {
    return 'Tech Wire';
  }
}

async function fetchHnTopStories(): Promise<TrendingHeadline[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3800);

  try {
    const topRes = await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', {
      signal: controller.signal,
      headers: { 'User-Agent': 'Freebuff-LiveNews/1.0' },
    });
    if (!topRes.ok) return [];

    const ids = ((await topRes.json()) as number[]).slice(0, 14);
    const storyPromises = ids.map(async (id) => {
      try {
        const itemRes = await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Freebuff-LiveNews/1.0' },
        });
        if (!itemRes.ok) return null;
        return (await itemRes.json()) as {
          id: number;
          title?: string;
          url?: string;
          score?: number;
          descendants?: number;
          time?: number;
          type?: string;
        };
      } catch {
        return null;
      }
    });

    const settled = await Promise.allSettled(storyPromises);
    const items: TrendingHeadline[] = [];

    for (const r of settled) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const story = r.value;
      if (!story.title || story.type !== 'story') continue;

      const articleUrl = story.url || `https://news.ycombinator.com/item?id=${story.id}`;
      const timeAgo = story.time ? formatTimeAgo(story.time * 1000) : 'Recent';
      const category = classifyCategory(story.title, articleUrl);
      const source = cleanDomain(articleUrl);
      const score = story.score || 0;
      const comments = story.descendants || 0;

      const summary = `Trending with ${score} points and ${comments} discussion comments on Hacker News (${source}).`;

      items.push({
        id: `hn-${story.id}`,
        title: story.title,
        summary,
        source,
        url: articleUrl,
        category,
        timeAgo,
        score,
        commentsCount: comments,
      });

      if (items.length >= 8) break;
    }

    return items;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRssFeed(url: string, defaultSource: string): Promise<TrendingHeadline[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Freebuff-NewsReader/1.0)',
        Accept: 'application/rss+xml, application/xml, text/xml',
      },
    });
    if (!res.ok) return [];

    const xml = await res.text();
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    const items: TrendingHeadline[] = [];
    let match: RegExpExecArray | null;
    let count = 0;

    while ((match = itemRegex.exec(xml)) !== null && count < 6) {
      const block = match[1];
      const titleMatch = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(block);
      const linkMatch = /<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i.exec(block);
      const descMatch = /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i.exec(block);
      const dateMatch = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block);

      if (!titleMatch || !linkMatch) continue;

      const title = titleMatch[1]
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim();
      const articleUrl = linkMatch[1].trim();
      let summary = descMatch
        ? descMatch[1]
            .replace(/<[^>]*>/g, '')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .trim()
        : 'Latest technical reporting.';
      if (summary.length > 200) {
        summary = `${summary.slice(0, 197)}…`;
      }

      let timeAgo = 'Today';
      if (dateMatch) {
        const parsedDate = Date.parse(dateMatch[1]);
        if (!Number.isNaN(parsedDate)) {
          timeAgo = formatTimeAgo(parsedDate);
        }
      }

      items.push({
        id: `rss-${defaultSource.toLowerCase().replace(/\s+/g, '-')}-${count + 1}`,
        title,
        summary: summary || 'Breaking technical reporting.',
        source: defaultSource,
        url: articleUrl,
        category: classifyCategory(title, articleUrl),
        timeAgo,
      });
      count++;
    }

    return items;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTopicSearchItems(topics: string[]): Promise<TrendingHeadline[]> {
  if (topics.length === 0) return [];
  const joinedTopics = topics.slice(0, 3).join(' OR ');
  const primaryTopic = topics[0];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3800);

  try {
    const [hnRes, ddgRes, arxivRes] = await Promise.allSettled([
      // These are factories: calling `.search` on the factory itself threw and
      // the catch below reported "no topic stories" for every reader.
      hnAlgoliaBackend().search({ query: primaryTopic, freshness: 'week', limit: 4 }, controller.signal),
      // Instant Answer is the documented API; the HTML result page is not
      // scraped, so this stays terms-compliant when the layout changes.
      duckduckgoInstantBackend().search({ query: primaryTopic, limit: 4 }, controller.signal),
      /ai|ml|research|llm|paper|model|neural|reasoning|science|quantum/i.test(joinedTopics)
        ? arxivBackend().search({ query: primaryTopic, limit: 3 }, controller.signal)
        : Promise.resolve([]),
    ]);

    const hits = [
      ...(hnRes.status === 'fulfilled' ? hnRes.value : []),
      ...(ddgRes.status === 'fulfilled' ? ddgRes.value : []),
      ...(arxivRes.status === 'fulfilled' ? arxivRes.value : []),
    ];

    return hits.slice(0, 8).map((hit, idx) => ({
      id: `topic-${idx + 1}-${hit.source.replace(/[^a-z0-9]/gi, '').slice(0, 10) || 'web'}`,
      title: hit.title,
      summary: hit.snippet || `Latest coverage on ${primaryTopic} from ${hit.source}.`,
      source: cleanDomain(hit.url) || hit.source,
      url: hit.url,
      category: classifyCategory(hit.title, hit.url),
      timeAgo: hit.published ? formatTimeAgo(Date.parse(hit.published) || Date.now()) : 'Recent',
      personalizedFor: [primaryTopic],
    }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** General front-page wire; independent of the reader's topics. */
const GENERAL_WIRE_KEY = '__general__';
const TOPIC_WIRE_PREFIX = '__topics__:';

function readWireCache(key: string, now: number, forceRefresh: boolean): TrendingHeadline[] | null {
  if (forceRefresh) return null;
  const entry = liveCaches.get(key);
  return entry && entry.expiresAt > now ? entry.items : null;
}

function writeWireCache(key: string, items: TrendingHeadline[], now: number): void {
  if (liveCaches.size >= MAX_WIRE_CACHES) {
    const oldestKey = liveCaches.keys().next().value;
    if (oldestKey) liveCaches.delete(oldestKey);
  }
  liveCaches.set(key, { items, fetchedAt: now, expiresAt: now + LIVE_CACHE_TTL_MS });
}

function dedupeWire(groups: TrendingHeadline[][], limit = 16): TrendingHeadline[] {
  const combined: TrendingHeadline[] = [];
  const seenTitles = new Set<string>();
  const seenUrls = new Set<string>();
  for (const item of groups.flat()) {
    const titleKey = item.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 36);
    const urlKey = item.url?.toLowerCase().replace(/\/$/, '') || '';
    if (!titleKey || seenTitles.has(titleKey) || (urlKey && seenUrls.has(urlKey))) continue;
    seenTitles.add(titleKey);
    if (urlKey) seenUrls.add(urlKey);
    combined.push(item);
    if (combined.length >= limit) break;
  }
  return combined;
}

export async function fetchLiveNewsFromWire(
  forceRefresh = false,
  topics: string[] = [],
): Promise<TrendingHeadline[]> {
  const now = Date.now();
  const normalizedTopics = topics
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);
  const topicKey = normalizedTopics.length > 0
    ? `${TOPIC_WIRE_PREFIX}${normalizedTopics.map((t) => t.toLowerCase()).sort().join('|')}`
    : null;

  // The general front page is shared by every reader. Keying the whole wire by
  // topic signature re-fetched Hacker News once per distinct topic set, so the
  // expensive feeds are cached on their own and only topic probes are keyed.
  let generalItems = readWireCache(GENERAL_WIRE_KEY, now, forceRefresh);
  let topicItems = topicKey ? readWireCache(topicKey, now, forceRefresh) : [];

  const needGeneral = generalItems === null;
  const needTopic = topicKey !== null && topicItems === null;

  if (needGeneral || needTopic) {
    const [hnResults, arsResults, tcResults, topicResults] = await Promise.allSettled([
      needGeneral ? fetchHnTopStories() : Promise.resolve([]),
      needGeneral
        ? fetchRssFeed('https://feeds.arstechnica.com/arstechnica/technology-lab', 'Ars Technica')
        : Promise.resolve([]),
      needGeneral ? fetchRssFeed('https://techcrunch.com/feed/', 'TechCrunch') : Promise.resolve([]),
      needTopic && normalizedTopics.length > 0
        ? fetchTopicSearchItems(normalizedTopics)
        : Promise.resolve([]),
    ]);

    if (needGeneral) {
      generalItems = dedupeWire([
        hnResults.status === 'fulfilled' ? hnResults.value : [],
        arsResults.status === 'fulfilled' ? arsResults.value : [],
        tcResults.status === 'fulfilled' ? tcResults.value : [],
      ]);
      // Cache only a wire that actually produced items, so an outage is retried
      // on the next request instead of being cached as "no news".
      if (generalItems.length > 0) writeWireCache(GENERAL_WIRE_KEY, generalItems, now);
      else generalItems = [];
    }

    if (needTopic) {
      topicItems = topicResults.status === 'fulfilled' ? topicResults.value : [];
      if (topicKey && topicItems.length > 0) writeWireCache(topicKey, topicItems, now);
    }
  }

  const combined = dedupeWire([topicItems ?? [], generalItems ?? []]);
  return combined.length >= 3 ? combined : [];
}
