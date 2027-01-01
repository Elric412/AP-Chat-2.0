import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  classifySearchIntent,
  fuseAndRankHits,
  SearchCache,
} from '../web/query-intelligence';
import { googleAdapter } from '../adapters/google/adapter';
import { cohereAdapter } from '../adapters/cohere/adapter';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { providerToolSchemas, selectTools } from '../tools/registry';
import { shouldExposeTools, textWantsTools } from '../lib/tool-router';
import { durableStore } from '../server/storage/durable-store';
import { fetchTrendingNews } from '../server/news/trending-news-service';
import type { SearchHit } from '../web/types';

function makeStreamResponse(chunks: string[]): Response {
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    text: async () => chunks.join(''),
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Next-Gen Query Intelligence & RRF Fusion', () => {
  it('strips conversational filler, classifies intents, and suggests temporal freshness', () => {
    const academic = classifySearchIntent('Please look up the latest arXiv paper on sparse attention benchmarks');
    expect(academic.intent).toBe('academic');
    expect(academic.cleanedQuery.toLowerCase()).not.toContain('please look up');
    expect(academic.suggestedFreshness).toBe('month');

    const code = classifySearchIntent('TypeScript React 19 error boundary documentation');
    expect(code.intent).toBe('code');

    const cmp = classifySearchIntent('compare PostgreSQL vs DuckDB performance tradeoffs');
    expect(cmp.intent).toBe('comparison');
    expect(cmp.expansions.length).toBeGreaterThan(0);

    const ref = classifySearchIntent('who is the CEO of Anthropic?');
    expect(ref.intent).toBe('reference');
    expect(ref.cleanedQuery).toBe('who is the CEO of Anthropic');
  });

  it('fuses multiple backends with Reciprocal Rank Fusion and rewards consensus', () => {
    const hitA1: SearchHit = {
      url: 'https://arxiv.org/abs/2501.00001?utm_source=x',
      title: 'Attention Benchmarks 2026',
      snippet: 'Empirical evaluation of attention kernels',
      source: 'arxiv.org',
      provider: 'arxiv',
      trust: 'primary',
      score: 0.9,
    };
    const hitB1: SearchHit = {
      url: 'https://arxiv.org/abs/2501.00001',
      title: 'Attention Benchmarks 2026',
      snippet: 'Empirical evaluation of attention kernels across GPUs',
      source: 'arxiv.org',
      provider: 'duckduckgo',
      trust: 'primary',
      score: 0.85,
    };
    const hitSolo: SearchHit = {
      url: 'https://random-blog.example/post',
      title: 'Attention note',
      snippet: 'Short blog post about kernels',
      source: 'random-blog.example',
      provider: 'duckduckgo',
      trust: 'unknown',
      score: 0.95,
    };

    const fused = fuseAndRankHits(
      [
        { backend: 'arxiv', hits: [hitA1] },
        { backend: 'duckduckgo', hits: [hitSolo, hitB1] },
      ],
      'attention benchmarks paper',
      { intent: 'academic', maxResults: 5 },
    );

    expect(fused).toHaveLength(2);
    // Consensus + primary academic trust should push arxiv.org above solo unknown blog
    expect(fused[0].url).toBe('https://arxiv.org/abs/2501.00001');
  });

  it('coalesces identical concurrent searches and respects TTL cache', async () => {
    const cache = new SearchCache<string>(10, 5_000);
    let calls = 0;
    const loader = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return 'result-value';
    };

    const [a, b] = await Promise.all([
      cache.getOrRun('q1', loader),
      cache.getOrRun('q1', loader),
    ]);
    expect(a).toBe('result-value');
    expect(b).toBe('result-value');
    expect(calls).toBe(1);

    const c = await cache.getOrRun('q1', loader);
    expect(c).toBe('result-value');
    expect(calls).toBe(1);
  });
});

describe('Unified Adapter Search Contracts', () => {
  it('avoids mixing googleSearch with unified functionDeclarations on Google Gemini', async () => {
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) sentBody = JSON.parse(init.body);
      return makeStreamResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n']);
    }));

    const webTools = providerToolSchemas(
      'google',
      selectTools({ webSearchEnabled: true, sandboxEnabled: false, memoryEnabled: false }).definitions,
    );

    const events = [];
    for await (const ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'latest ai news' }] }],
      parameters: { ...DEFAULT_PARAMETERS },
      webSearchEnabled: true,
      tools: webTools,
    })) {
      events.push(ev);
    }

    const tools = sentBody.tools as Array<Record<string, unknown>>;
    expect(tools.some((t) => Array.isArray(t.functionDeclarations))).toBe(true);
    expect(tools.some((t) => 'googleSearch' in t)).toBe(false);
  });

  it('keeps googleSearch grounding on Google when no functionDeclarations are supplied', async () => {
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) sentBody = JSON.parse(init.body);
      return makeStreamResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n']);
    }));

    for await (const _ev of googleAdapter.stream('test-key', {
      model: 'gemini-3.8-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'weather' }] }],
      parameters: { ...DEFAULT_PARAMETERS },
      webSearchEnabled: true,
    })) {
      // consume stream
    }

    const tools = sentBody.tools as Array<Record<string, unknown>>;
    expect(tools).toEqual([{ googleSearch: {} }]);
  });

  it('does not inject invalid v1 connectors onto Cohere v2 /chat requests', async () => {
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      if (init?.body) sentBody = JSON.parse(init.body);
      return makeStreamResponse([
        'event: content-delta\ndata: {"type":"content-delta","delta":{"message":{"content":{"text":"Hello"}}}}\n\n',
        'event: message-end\ndata: {"type":"message-end","delta":{"finish_reason":"COMPLETE"}}\n\n',
      ]);
    }));

    for await (const _ev of cohereAdapter.stream('test-cohere-key', {
      model: 'command-r-plus-08-2024',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'search web' }] }],
      parameters: { ...DEFAULT_PARAMETERS },
      webSearchEnabled: true,
    })) {
      // consume stream
    }

    expect('connectors' in sentBody).toBe(false);
  });
});

describe('Tool Router & Personalized Multi-Model News', () => {
  it('exposes web tools for factual/temporal lookups without regressing latency gates', () => {
    expect(textWantsTools('who is the ceo of openai')).toBe(true);
    expect(textWantsTools('compare rust vs go in 2026')).toBe(true);
    expect(textWantsTools('latest nvidia earnings')).toBe(true);
    expect(textWantsTools('Explain lexical scope.')).toBe(false);
    expect(textWantsTools('write me a poem about rain')).toBe(false);
    expect(
      shouldExposeTools({
        userText: 'latest rust release notes',
        sandboxEnabled: false,
        webSearchEnabled: true,
        agentMode: false,
      }),
    ).toBe(true);
  });

  it('persists per-user news preferences cleanly in DurableStore', () => {
    const uid = `user_news_test_${Date.now()}`;
    const saved = durableStore.putNewsPreferences(uid, {
      topics: ['Systems & Rust', 'AI Agents', 'AI Agents'],
      customInterests: ['WebGPU', 'Zig'],
    });
    expect(saved.topics).toEqual(['Systems & Rust', 'AI Agents']);
    expect(saved.customInterests).toEqual(['WebGPU', 'Zig']);
    const loaded = durableStore.getNewsPreferences(uid);
    expect(loaded.topics).toEqual(['Systems & Rust', 'AI Agents']);
    expect(loaded.customInterests).toEqual(['WebGPU', 'Zig']);
  });

  it('isolates news cache per model/user and supports additional providers cleanly', async () => {
    const res1 = await fetchTrendingNews({
      forceRefresh: true,
      userId: 'user-a',
      provider: 'together',
      model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      topics: ['Rust', 'WebGPU'],
    });
    expect(res1.headlines.length).toBeGreaterThanOrEqual(3);
    expect(res1.personalizedTopics).toEqual(['Rust', 'WebGPU']);

    const res2 = await fetchTrendingNews({
      forceRefresh: false,
      userId: 'user-b',
      provider: 'cohere',
      model: 'command-r-plus-08-2024',
      topics: ['Kubernetes'],
    });
    // Different user + provider + topic must NOT collide on cached res1
    expect(res2.source).not.toBe('cache');
    expect(res2.personalizedTopics).toEqual(['Kubernetes']);
  });
});
