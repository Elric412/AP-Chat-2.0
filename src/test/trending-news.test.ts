import { describe, it, expect, beforeEach } from 'vitest';
import { fetchTrendingNews } from '../server/news/trending-news-service';

describe('TrendingNewsService', () => {
  beforeEach(() => {
    // Clear in-memory cache if needed by calling forceRefresh
  });

  it('fetches between 3 and 5 trending AI/tech headlines', async () => {
    const result = await fetchTrendingNews({ forceRefresh: true });

    expect(result).toBeDefined();
    expect(result.headlines).toBeInstanceOf(Array);
    expect(result.headlines.length).toBeGreaterThanOrEqual(3);
    expect(result.headlines.length).toBeLessThanOrEqual(5);

    for (const item of result.headlines) {
      expect(item.id).toBeTruthy();
      expect(item.title).toBeTruthy();
      expect(item.summary).toBeTruthy();
      expect(item.source).toBeTruthy();
      expect(item.category).toBeTruthy();
      expect(item.timeAgo).toBeTruthy();
    }
  });

  it('provides cached results on subsequent non-forced calls', async () => {
    const first = await fetchTrendingNews({ forceRefresh: true });
    const second = await fetchTrendingNews({ forceRefresh: false });

    expect(second.headlines.length).toEqual(first.headlines.length);
    expect(second.fetchedAt).toEqual(first.fetchedAt);
    expect(second.source).toBe('cache');
  });

  it('supports forceRefresh to refresh headlines cache', async () => {
    await fetchTrendingNews({ forceRefresh: true });
    const refreshed = await fetchTrendingNews({ forceRefresh: true });

    expect(refreshed.headlines.length).toBeGreaterThanOrEqual(3);
  });

  it('handles 429 quota exhaustion gracefully with fallback and caching', async () => {
    // Calling with an invalid or exhausted key should not crash and should return valid fallback headlines
    const result = await fetchTrendingNews({
      forceRefresh: true,
      clientApiKey: 'exhausted-test-key',
    });

    expect(result).toBeDefined();
    expect(result.headlines.length).toBeGreaterThanOrEqual(3);
    expect(result.source).toBe('curated-fallback');
    expect(result.grounded).toBe(false);
  });

  it('accepts multi-provider options such as openai and groq without crashing', async () => {
    const openaiResult = await fetchTrendingNews({
      forceRefresh: true,
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
    expect(openaiResult.headlines.length).toBeGreaterThanOrEqual(3);
    expect(['live-feed', 'ai-synthesized', 'curated-fallback']).toContain(openaiResult.source);

    const groqResult = await fetchTrendingNews({
      forceRefresh: true,
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
    });
    expect(groqResult.headlines.length).toBeGreaterThanOrEqual(3);
  });
});
