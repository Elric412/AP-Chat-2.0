/**
 * Keyless client-side trending wire.
 *
 * Used only when `/api/news/trending` is not reachable (a static deployment or
 * a server outage). Hacker News' Firebase API is CORS-enabled, so the panel can
 * still show real, timestamped headlines instead of an error string.
 */

export interface ClientHeadline {
  id: string;
  title: string;
  summary: string;
  source: string;
  url?: string;
  category: string;
  timeAgo: string;
  score?: number;
  commentsCount?: number;
}

export interface ClientTrendingNews {
  headlines: ClientHeadline[];
  grounded: boolean;
  searchQueries: string[];
  fetchedAt: number;
  source: 'live-feed';
}

interface HnItem {
  id: number;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  time?: number;
  type?: string;
}

const HN_TOP = 'https://hacker-news.firebaseio.com/v0/topstories.json';
const ITEM = (id: number) => `https://hacker-news.firebaseio.com/v0/item/${id}.json`;

function timeAgo(timestampMs: number): string {
  const diffMin = Math.max(1, Math.floor((Date.now() - timestampMs) / 60_000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const hours = Math.floor(diffMin / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function categoryOf(title: string, url: string): string {
  const text = `${title} ${url}`.toLowerCase();
  if (/\b(ai|llm|agent|model|neural|gpt|gemini|claude|transformer|inference|openai|anthropic)\b/.test(text)) return 'AI & ML';
  if (/\b(chip|gpu|cpu|silicon|hardware|semiconductor|nvidia|tsmc|intel)\b/.test(text)) return 'Hardware & Chips';
  if (/\b(security|vulnerab|cve|exploit|hack|breach|malware|auth|ransomware)\b/.test(text)) return 'Cybersecurity';
  if (/\b(cloud|database|postgres|kubernetes|docker|linux|kernel|server|network)\b/.test(text)) return 'Cloud & Systems';
  if (/\b(rust|typescript|python|react|compiler|wasm|git|framework|algorithm|math)\b/.test(text)) return 'Software & Dev';
  return 'Tech';
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'Hacker News';
  }
}

async function getJson<T>(url: string, signal: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Real front-page stories, newest first. Returns `null` when nothing loaded. */
export async function fetchClientTrendingNews(budgetMs = 6_000): Promise<ClientTrendingNews | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    const ids = await getJson<number[]>(HN_TOP, controller.signal);
    if (!Array.isArray(ids) || ids.length === 0) return null;

    const stories = await Promise.all(
      ids.slice(0, 14).map((id) => getJson<HnItem>(ITEM(id), controller.signal)),
    );
    const headlines: ClientHeadline[] = [];
    const seen = new Set<string>();

    for (const story of stories) {
      if (!story || story.type !== 'story' || !story.title) continue;
      const url = story.url || `https://news.ycombinator.com/item?id=${story.id}`;
      const key = story.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
      if (seen.has(key)) continue;
      seen.add(key);

      const source = domainOf(url);
      headlines.push({
        id: `hn-${story.id}`,
        title: story.title,
        summary: `Trending with ${story.score ?? 0} points and ${story.descendants ?? 0} comments on Hacker News (${source}).`,
        source,
        url,
        category: categoryOf(story.title, url),
        timeAgo: story.time ? timeAgo(story.time * 1000) : 'Recent',
        score: story.score ?? 0,
        commentsCount: story.descendants ?? 0,
      });
      if (headlines.length >= 8) break;
    }

    if (headlines.length === 0) return null;
    return {
      headlines,
      grounded: false,
      searchQueries: ['Hacker News front page (fallback wire)'],
      fetchedAt: Date.now(),
      source: 'live-feed',
    };
  } finally {
    clearTimeout(timer);
  }
}
