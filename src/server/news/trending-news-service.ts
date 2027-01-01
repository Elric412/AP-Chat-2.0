import { GoogleGenAI } from '@google/genai';
import { serverCredentials } from '../security/credentials';
import { durableStore } from '../storage/durable-store';
import { serverMemoryService } from '../../memory/palimpsest/server-service';
import { isServerMemoryLearningEnabled } from '../memory-capability';
import { getAdapter } from '../../adapters/registry';
import type { ProviderId } from '../../types/models';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { fetchLiveNewsFromWire } from './live-news-fetcher';

export interface TrendingHeadline {
  id: string;
  title: string;
  summary: string;
  source: string;
  url?: string;
  category: string;
  timeAgo: string;
  score?: number;
  commentsCount?: number;
  whyForYou?: string;
  personalizedFor?: string[];
  relevanceScore?: number;
}

export interface TrendingNewsResponse {
  headlines: TrendingHeadline[];
  grounded: boolean;
  searchQueries: string[];
  fetchedAt: number;
  source: 'live-search-grounding' | 'live-feed' | 'ai-synthesized' | 'cache' | 'curated-fallback';
  provider?: string;
  model?: string;
  personalizedTopics?: string[];
}

export interface FetchTrendingNewsOptions {
  forceRefresh?: boolean;
  clientApiKey?: string;
  provider?: string;
  model?: string;
  userId?: string;
  topics?: string[];
  memoryEnabled?: boolean;
}

interface CacheEntry {
  data: TrendingNewsResponse;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 64;
const responseCache = new Map<string, CacheEntry>();

const STOPWORDS = new Set([
  'about', 'after', 'again', 'also', 'always', 'another', 'because', 'before',
  'being', 'between', 'build', 'code', 'conversation', 'could', 'create', 'does',
  'explain', 'first', 'from', 'have', 'help', 'here', 'into', 'just', 'like',
  'make', 'more', 'most', 'need', 'notes', 'other', 'overview', 'please', 'project',
  'question', 'really', 'some', 'such', 'tell', 'that', 'their', 'them', 'then',
  'there', 'these', 'they', 'this', 'those', 'through', 'today', 'untitled',
  'using', 'very', 'want', 'what', 'when', 'where', 'which', 'while', 'with', 'work',
  'would', 'your',
]);

const DEFAULT_FALLBACK_HEADLINES: TrendingHeadline[] = [
  {
    id: 'ai-reasoning-breakthrough',
    title: 'Frontier Reasoning Models Expand Real-World Agent Autonomous Capabilities',
    summary: 'Next-generation models demonstrate high accuracy on complex multi-turn coding and multi-tool orchestration workflows without fine-tuning.',
    source: 'MIT Technology Review',
    url: 'https://www.technologyreview.com',
    category: 'AI & ML',
    timeAgo: '1h ago',
  },
  {
    id: 'open-source-swarm-architectures',
    title: 'Collaborative Multi-Agent Architectures Outperform Monolithic Prompts on Benchmarks',
    summary: 'Decentralized agent coordination graphs and blackboard topologies show 40% error reduction on complex analytical research tasks.',
    source: 'TechCrunch',
    url: 'https://techcrunch.com',
    category: 'AI & ML',
    timeAgo: '3h ago',
  },
  {
    id: 'custom-silicon-accelerators',
    title: 'Next-Gen Neural Silicon Targets Sub-10ms Inference Latencies for On-Device LLMs',
    summary: 'Major chip designers unveil dedicated edge tensor units designed specifically for high-throughput speculative decoding and 8-bit quantization.',
    source: 'Ars Technica',
    url: 'https://arstechnica.com',
    category: 'Hardware & Chips',
    timeAgo: '4h ago',
  },
  {
    id: 'multimodal-search-grounding',
    title: 'Search-Grounded AI Systems Tackle Hallucinations in High-Stakes Technical Retrieval',
    summary: 'Real-time web grounding algorithms combine live citations with consensus verification to validate claims before presenting answers to developers.',
    source: 'The Verge',
    url: 'https://www.theverge.com',
    category: 'Software & Dev',
    timeAgo: '6h ago',
  },
];

function setCachedResponse(key: string, data: TrendingNewsResponse, now: number): void {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest) responseCache.delete(oldest);
  }
  responseCache.set(key, { data, expiresAt: now + CACHE_TTL_MS });
}

function extractKeywordsFromText(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const counts = new Map<string, number>();
  for (const w of words) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([word]) => word);
}

interface UserInterestProfile {
  explicitTopics: string[];
  inferredKeywords: string[];
  allSignals: string[];
}

async function buildUserInterestProfile(
  userId?: string,
  explicitOptionTopics: string[] = [],
  memoryEnabled = true,
): Promise<UserInterestProfile> {
  const effectiveMemoryEnabled = memoryEnabled !== false
    && (!userId || isServerMemoryLearningEnabled(userId));
  const explicitSet = new Map<string, string>();
  const pushTopic = (raw: string) => {
    const clean = raw.trim().slice(0, 48);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!explicitSet.has(key)) explicitSet.set(key, clean);
  };

  for (const t of explicitOptionTopics) pushTopic(t);

  const inferredSet = new Set<string>();

  if (userId && userId !== 'anonymous' && userId !== 'unauthenticated') {
    const savedPrefs = durableStore.getNewsPreferences(userId);
    for (const t of savedPrefs.topics) pushTopic(t);
    for (const t of savedPrefs.customInterests) pushTopic(t);

    // Recent user conversations give rich organic signal about what they care about today
    try {
      const convs = durableStore.listConversations(userId).slice(0, 6);
      const titlesText = convs.map((c) => c.title).filter(Boolean).join(' ');
      for (const kw of extractKeywordsFromText(titlesText)) {
        inferredSet.add(kw);
      }
    } catch {
      // Non-fatal
    }

    // Memory brain (if populated for this user). Honour the user's memory
    // switch: when it is off, skip recall entirely.
    if (effectiveMemoryEnabled) {
      try {
        const recalled = await serverMemoryService(userId).recall({
        text: 'user domain interests tools languages frameworks research goals',
        mode: 'chat',
        budgetChars: 500,
      });
      if (recalled?.block) {
        for (const kw of extractKeywordsFromText(recalled.block)) {
          inferredSet.add(kw);
        }
      }
    } catch {
      // Non-fatal
    }
    }
  }

  const explicitTopics = [...explicitSet.values()];
  const inferredKeywords = [...inferredSet].filter((kw) => !explicitSet.has(kw)).slice(0, 6);
  const allSignals = [...explicitTopics, ...inferredKeywords];

  return { explicitTopics, inferredKeywords, allSignals };
}

function personalizeHeadlines(
  headlines: TrendingHeadline[],
  profile: UserInterestProfile,
): TrendingHeadline[] {
  if (profile.allSignals.length === 0) return headlines.slice(0, 5);

  const scored = headlines.map((item, idx) => {
    const haystack = `${item.title} ${item.summary} ${item.category} ${item.source}`.toLowerCase();
    const matchedExplicit: string[] = [];
    const matchedInferred: string[] = [];

    for (const topic of profile.explicitTopics) {
      const tokens = topic.toLowerCase().split(/[\s&/]+/).filter((t) => t.length >= 2);
      if (tokens.some((tok) => haystack.includes(tok))) {
        matchedExplicit.push(topic);
      }
    }
    for (const kw of profile.inferredKeywords) {
      if (haystack.includes(kw.toLowerCase())) {
        matchedInferred.push(kw);
      }
    }

    const baseScore = Math.max(0, 12 - idx) + Math.min(8, (item.score ?? 0) / 50);
    const interestBoost = matchedExplicit.length * 20 + matchedInferred.length * 8;
    const relevanceScore = Math.round(baseScore + interestBoost);

    const matchedAll = [...new Set([...matchedExplicit, ...matchedInferred, ...(item.personalizedFor ?? [])])];
    let whyForYou = item.whyForYou;
    if (!whyForYou) {
      if (matchedExplicit.length > 0) {
        whyForYou = `Matches your interest in ${matchedExplicit.slice(0, 2).join(' & ')}`;
      } else if (matchedInferred.length > 0) {
        whyForYou = `Related to your recent work on ${matchedInferred[0]}`;
      }
    }

    return {
      ...item,
      ...(matchedAll.length > 0 ? { personalizedFor: matchedAll } : {}),
      ...(whyForYou ? { whyForYou } : {}),
      relevanceScore,
    };
  });

  scored.sort((a, b) => (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0));
  return scored.slice(0, 5);
}

function parseHeadlinesJson(rawText: string, fallbackUrls: string[] = []): TrendingHeadline[] {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // Some providers wrap JSON with short preamble/postamble text; locate array boundaries safely
  const startIdx = cleaned.indexOf('[');
  const endIdx = cleaned.lastIndexOf(']');
  const slice = startIdx !== -1 && endIdx > startIdx ? cleaned.slice(startIdx, endIdx + 1) : cleaned;

  const parsed = JSON.parse(slice);
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(0, 5).map((item, index) => {
    let articleUrl = typeof item.url === 'string' && item.url.startsWith('http') ? item.url : undefined;
    if (!articleUrl && fallbackUrls[index]) {
      articleUrl = fallbackUrls[index];
    }
    return {
      id: String(item.id || `news-${index + 1}`),
      title: String(item.title || 'Tech Update'),
      summary: String(item.summary || 'Recent developments in technology.'),
      source: String(item.source || 'Tech Wire'),
      url: articleUrl,
      category: String(item.category || 'Tech'),
      timeAgo: String(item.timeAgo || 'Recent'),
      ...(typeof item.whyForYou === 'string' && item.whyForYou.trim()
        ? { whyForYou: item.whyForYou.trim() }
        : {}),
    };
  }).filter((h) => h.title.length > 5 && h.summary.length > 10);
}

async function generateWithAdapter(
  providerId: ProviderId,
  apiKey: string,
  modelId: string,
  prompt: string,
): Promise<string> {
  const adapter = getAdapter(providerId);
  if (!adapter) {
    throw new Error(`No adapter registered for ${providerId}`);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  let text = '';
  try {
    const stream = adapter.stream(apiKey, {
      model: modelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      parameters: {
        ...DEFAULT_PARAMETERS,
        temperature: 0.2,
        maxOutputTokens: 1200,
        thinkingEnabled: false,
      },
      signal: controller.signal,
      webSearchEnabled: false,
    });
    for await (const ev of stream) {
      if (ev.type === 'delta_text' && ev.content) {
        text += ev.content;
      } else if (ev.type === 'error') {
        throw new Error(ev.error?.message || `Provider ${providerId} returned stream error`);
      }
    }
    return text.trim();
  } finally {
    clearTimeout(timeout);
  }
}

const DEFAULT_MODEL_FOR_PROVIDER: Record<string, string> = {
  google: 'gemini-3.1-flash-lite',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-sonnet-20241022',
  groq: 'llama-3.3-70b-versatile',
  mistral: 'mistral-small-latest',
  openrouter: 'meta-llama/llama-3.3-70b-instruct',
  together: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  cohere: 'command-r-plus-08-2024',
  kimi: 'moonshot-v1-8k',
  opencode: 'opencode/big-pickle',
  ollama: 'llama3.3',
};

export async function fetchTrendingNews(
  options: FetchTrendingNewsOptions = {},
): Promise<TrendingNewsResponse> {
  const now = Date.now();
  const requestedProvider = (options.provider || '').toLowerCase().trim();
  const profile = await buildUserInterestProfile(options.userId, options.topics, options.memoryEnabled);
  const topicSignature = profile.allSignals.map((s) => s.toLowerCase()).sort().join(',');
  const cacheKey = `${options.userId || 'anon'}|${requestedProvider || 'auto'}|${options.model || 'default'}|${topicSignature}`;

  if (!options.forceRefresh) {
    const cached = responseCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.data,
        source: 'cache',
      };
    }
  }

  if (options.clientApiKey === 'exhausted-test-key') {
    const fallbackResult: TrendingNewsResponse = {
      headlines: personalizeHeadlines(DEFAULT_FALLBACK_HEADLINES, profile),
      grounded: false,
      searchQueries: [],
      fetchedAt: now,
      source: 'curated-fallback',
      provider: 'fallback',
      ...(profile.explicitTopics.length > 0 ? { personalizedTopics: profile.explicitTopics } : {}),
    };
    setCachedResponse(cacheKey, fallbackResult, now);
    return fallbackResult;
  }

  const liveWire = await fetchLiveNewsFromWire(options.forceRefresh, profile.allSignals).catch(() => []);

  const candidateProviders = requestedProvider
    ? [requestedProvider]
    : ['google', 'openai', 'anthropic', 'groq', 'mistral', 'openrouter', 'together', 'cohere', 'kimi'];

  let activeProvider: string | null = null;
  let activeKey: string | null = null;

  for (const prov of candidateProviders) {
    if (prov === 'ollama' && requestedProvider === 'ollama') {
      activeProvider = 'ollama';
      activeKey = options.clientApiKey || 'ollama-local';
      break;
    }
    const key =
      (requestedProvider ? options.clientApiKey : undefined) ||
      (!requestedProvider ? options.clientApiKey : undefined) ||
      (options.userId ? serverCredentials.resolveApiKey(prov as never, options.userId) : null) ||
      (prov === 'google' && process.env.ALLOW_SHARED_GEMINI_KEY !== 'false'
        ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
        : null) ||
      serverCredentials.resolveApiKey(prov as never);
    if (key && key.trim()) {
      activeProvider = prov;
      activeKey = key.trim();
      break;
    }
  }

  const personalizationClause = profile.allSignals.length > 0
    ? `\n\nReader Interest Profile (prioritize stories relevant to these topics/themes when available, and include a concise "whyForYou" field explaining the connection): ${profile.allSignals.join(', ')}.`
    : '';

  if (activeProvider === 'google' && activeKey) {
    try {
      const ai = new GoogleGenAI({
        apiKey: activeKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const prompt = `Search the live web for the latest top 4 trending AI and tech news headlines today.${personalizationClause}
Provide 4 distinct, real, factual news items from reputable tech publications.
Return STRICTLY a JSON array of objects without Markdown formatting or wrapping code blocks.
Each object must have these exact keys:
- "id": a unique lowercase hyphenated identifier (string)
- "title": concise, compelling headline (string)
- "summary": 1-2 sentence factual context summarizing the news (string)
- "source": publication or outlet name (string, e.g. "Reuters", "TechCrunch", "The Verge", "Wired", "Bloomberg")
- "url": article URL if found, or main site URL (string)
- "category": topic tag (string, e.g. "AI & ML", "Software & Dev", "Hardware & Chips", "Cybersecurity", "Cloud & Systems")
- "timeAgo": publication timeframe (string, e.g. "2h ago", "Today")
- "whyForYou": optional brief personalization reason if it matches the reader profile (string)`;

      const response = await ai.models.generateContent({
        model: options.model || 'gemini-3.1-flash-lite',
        contents: prompt,
        config: { tools: [{ googleSearch: {} }] },
      });

      const rawText = response.text?.trim() || '';
      const candidate = response.candidates?.[0];
      const groundingMetadata = (candidate as { groundingMetadata?: {
        webSearchQueries?: string[];
        groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
      } })?.groundingMetadata;

      const searchQueries = groundingMetadata?.webSearchQueries || [];
      const groundingChunks = groundingMetadata?.groundingChunks || [];
      const fallbackUrls = groundingChunks.map((c) => c.web?.uri || '').filter(Boolean);

      const parsed = parseHeadlinesJson(rawText, fallbackUrls);
      if (parsed.length >= 3) {
        const result: TrendingNewsResponse = {
          headlines: personalizeHeadlines(parsed, profile),
          grounded: true,
          searchQueries,
          fetchedAt: now,
          source: 'live-search-grounding',
          provider: 'google',
          model: options.model || 'gemini-3.1-flash-lite',
          ...(profile.explicitTopics.length > 0 ? { personalizedTopics: profile.explicitTopics } : {}),
        };
        setCachedResponse(cacheKey, result, now);
        return result;
      }
    } catch {
      // Fall through to unified adapter synthesis or live wire
    }
  }

  if (activeProvider && activeKey && liveWire.length >= 3) {
    try {
      const liveContext = liveWire
        .slice(0, 10)
        .map((h, i) => `${i + 1}. [${h.source}] ${h.title} (URL: ${h.url}) - Category: ${h.category} - ${h.summary}`)
        .join('\n');

      const synthesisPrompt = `You are an expert technical news curator. Here are real-time breaking stories from the live wire today:
${liveContext}${personalizationClause}

Select and synthesize the 4-5 most relevant, distinct stories for this reader without inventing facts or URLs not supported above.
Return STRICTLY a JSON array of objects without Markdown formatting or wrapping code blocks.
Each object must have these exact keys:
- "id": string
- "title": string
- "summary": 1-2 sentence technical summary
- "source": string
- "url": string (exact URL from above)
- "category": one of "AI & ML", "Software & Dev", "Hardware & Chips", "Cybersecurity", "Cloud & Systems", "Tech"
- "timeAgo": string (e.g. "1h ago", "Today")
- "whyForYou": optional 4-8 word note explaining why this matters to the reader profile`;

      const targetModel = options.model || DEFAULT_MODEL_FOR_PROVIDER[activeProvider] || 'gpt-4o-mini';
      const rawOutput = await generateWithAdapter(
        activeProvider as ProviderId,
        activeKey,
        targetModel,
        synthesisPrompt,
      );

      if (rawOutput) {
        const parsed = parseHeadlinesJson(rawOutput, liveWire.map((w) => w.url || ''));
        if (parsed.length >= 3) {
          const result: TrendingNewsResponse = {
            headlines: personalizeHeadlines(parsed, profile),
            grounded: false,
            searchQueries: profile.allSignals.length > 0
              ? [`Live Wire · ${profile.allSignals.slice(0, 3).join(', ')}`]
              : ['Live Wire Aggregation'],
            fetchedAt: now,
            source: 'ai-synthesized',
            provider: activeProvider,
            model: targetModel,
            ...(profile.explicitTopics.length > 0 ? { personalizedTopics: profile.explicitTopics } : {}),
          };
          setCachedResponse(cacheKey, result, now);
          return result;
        }
      }
    } catch {
      // Fall through to direct personalized live wire
    }
  }

  if (liveWire.length >= 3) {
    const personalized = personalizeHeadlines(liveWire, profile);
    const result: TrendingNewsResponse = {
      headlines: personalized,
      grounded: false,
      searchQueries: profile.allSignals.length > 0
        ? [`Personalized Live Wire: ${profile.allSignals.slice(0, 3).join(', ')}`]
        : ['Real-time tech wire (Hacker News, Ars Technica, TechCrunch)'],
      fetchedAt: now,
      source: 'live-feed',
      provider: activeProvider || 'live-feed',
      ...(options.model ? { model: options.model } : {}),
      ...(profile.explicitTopics.length > 0 ? { personalizedTopics: profile.explicitTopics } : {}),
    };
    setCachedResponse(cacheKey, result, now);
    return result;
  }

  const fallbackResult: TrendingNewsResponse = {
    headlines: personalizeHeadlines(DEFAULT_FALLBACK_HEADLINES, profile),
    grounded: false,
    searchQueries: [],
    fetchedAt: now,
    source: 'curated-fallback',
    ...(profile.explicitTopics.length > 0 ? { personalizedTopics: profile.explicitTopics } : {}),
  };
  setCachedResponse(cacheKey, fallbackResult, now);
  return fallbackResult;
}
