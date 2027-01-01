// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { SearchRouter, type SearchBackend } from '../web/backends';
import { ResearchEngine } from '../research/engine';
import { MemoryResearchRunStore } from '../research/repo';
import { importWithRecovery, isStaleChunkError, StaleChunkError } from '../lib/dynamic-import';
import { synthesizeDossier } from '../research/synthesize';
import type { ResearchRunState } from '../research/types';

const STALE =
  'Failed to fetch dynamically imported module: https://ap-chat.example/assets/web-search-client-DPAHGUJL.js';

describe('stale chunk recovery', () => {
  it('recognises a stale module as a chunk failure, not a network fault', () => {
    expect(isStaleChunkError(new Error(STALE))).toBe(true);
    expect(isStaleChunkError(new Error('network timeout'))).toBe(false);
    expect(isStaleChunkError('Importing a module script failed.')).toBe(true);
  });

  it('reports an actionable message instead of the raw import error', async () => {
    // The reload guard is already set, so no reload is attempted here.
    sessionStorage.setItem('chunk-reload:test-client', '1');
    await expect(
      importWithRecovery('test-client', async () => {
        throw new Error(STALE);
      }),
    ).rejects.toBeInstanceOf(StaleChunkError);
    await expect(
      importWithRecovery('test-client', async () => {
        throw new Error(STALE);
      }),
    ).rejects.toThrow(/cached copy of an older build/i);
  });

  it('passes unrelated import errors through untouched', async () => {
    await expect(
      importWithRecovery('unrelated', async () => {
        throw new Error('syntax error in module');
      }),
    ).rejects.toThrow('syntax error in module');
  });
});

describe('search router with an unloadable backend', () => {
  it('stops retrying a backend whose module cannot load', async () => {
    const search = vi.fn(async () => {
      throw new Error(STALE);
    });
    const backend: SearchBackend = { name: 'web-search', search };
    const router = new SearchRouter([backend]);

    const first = await router.search({ query: 'transformers attention' });
    const second = await router.search({ query: 'multi-head attention analogies' });

    expect(search).toHaveBeenCalledTimes(1);
    expect(first.hits).toHaveLength(0);
    expect(second.hits).toHaveLength(0);
    expect(second.warnings.join(' ')).toMatch(/web-search is unavailable/);
    // No cooldown language: this failure is not transient.
    expect(second.warnings.join(' ')).not.toMatch(/cooling down/);
  });
});

describe('research run against an unloadable search backend', () => {
  it('stops after the first batch and fails instead of filling a dossier', async () => {
    let searches = 0;
    const engine = new ResearchEngine({
      store: new MemoryResearchRunStore(),
      tools: {
        async search() {
          searches += 1;
          return { ok: false as const, code: 'network' as const, message: STALE, warnings: [] };
        },
        async open() {
          return { ok: false as const, code: 'network' as const, message: 'unreachable', warnings: [] };
        },
      },
    });

    const outcome = await engine.start({ objective: 'Explain transformers and attention', profile: 'deep' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toMatch(/search backend unavailable/i);
    const run = outcome.run;
    if (!run) throw new Error('a failed research run should still return its state');
    // The first parallel batch is the last one: no budget is spent on calls
    // that cannot succeed.
    expect(searches).toBeLessThanOrEqual(9);
    expect(run.usage.investigations).toBeLessThan(6);
    expect(run.usage.opens).toBe(0);
    expect(run.dossier?.sections ?? []).toHaveLength(0);
    expect(run.dossier?.metrics.sourcesOpened).toBe(0);
  });
});

function emptyRun(): ResearchRunState {
  return {
    runId: 'rr_test',
    projectId: '',
    profile: 'deep',
    stage: 'synthesizing',
    usage: { searches: 26, opens: 0, openFailures: 30, investigations: 12, modelCalls: 0, startedAt: Date.now() - 10_000 },
    warnings: [
      `web-search failed: ${STALE}`,
      'web-search is unavailable: the search module could not be loaded.',
      'Could not open en.wikipedia.org (network): Could not reach the page.',
    ],
    events: [],
    steering: [],
    contract: {
      objective: 'Explain transformers',
      primaryQuestion: 'How do transformers work?',
      subQuestions: [{ id: 'q1', question: 'What is self-attention?' }],
      executionProfile: 'deep',
      scope: { excluded: [] },
      budget: { maxSearches: 20, maxOpens: 30, maxInvestigations: 20, maxWallMs: 600_000, maxWorkers: 3 },
      completionCriteria: [],
    },
    evidence: { sources: [], claims: [], contradictions: [] },
    investigation: { nodes: [] },
    challenges: [],
    completion: { complete: false, gaps: ['no source was successfully inspected'] },
  } as unknown as ResearchRunState;
}

describe('a run that read nothing', () => {
  it('reports an outage instead of a dossier full of empty findings', () => {
    const dossier = synthesizeDossier(emptyRun());

    expect(dossier.sections).toHaveLength(0);
    expect(dossier.keyFindings).toHaveLength(0);
    expect(dossier.sources).toHaveLength(0);
    expect(dossier.executiveSummary).toMatch(/could not run/i);
    expect(dossier.executiveSummary).toMatch(/search module could not be loaded/i);
    expect(dossier.executiveSummary).toMatch(/reload/i);
    // Honest counters: no successful opens, so none are reported.
    expect(dossier.metrics.sourcesOpened).toBe(0);
    expect(dossier.metrics.claims).toBe(0);
    expect(dossier.metrics.searches).toBe(26);
    expect(dossier.unresolvedQuestions).toHaveLength(1);
  });

  it('keeps a normal dossier when sources were actually read', () => {
    const run = emptyRun();
    run.evidence = {
      sources: [
        {
          id: 's1',
          title: 'Attention Is All You Need',
          url: 'https://arxiv.org/abs/1706.03762',
          domain: 'arxiv.org',
          originKey: 'arxiv.org',
          category: 'academic',
          trust: 'primary',
          independence: 'independent',
          fetchedAt: new Date().toISOString(),
          accessible: true,
          extractionQuality: 0.9,
        },
      ],
      claims: [],
      contradictions: [],
    } as unknown as typeof run.evidence;
    run.usage = { ...run.usage, opens: 1 };

    const dossier = synthesizeDossier(run);
    expect(dossier.sections.length).toBeGreaterThan(0);
    expect(dossier.executiveSummary).not.toMatch(/could not run/i);
    expect(dossier.metrics.sourcesOpened).toBe(1);
  });
});
