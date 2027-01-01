import { describe, expect, it, vi } from 'vitest';
import type { ResearchDossier, ResearchModel } from '../research/types';
import { composeArticleFromDossier } from '../research/article';
import { stripOrphanCitations, verifyCitations } from '../research/citations';
import { mustStartWriting, phaseDeadline } from '../research/llm/phase-clock';

function dossier(overrides: Partial<ResearchDossier> = {}): ResearchDossier {
  return {
    runId: 'run-1',
    projectId: 'project-1',
    title: 'Battery chemistry in 2026',
    profile: 'normal',
    executiveSummary: 'Deterministic summary.',
    scopeAndMethod: ['Searched the open web.'],
    keyFindings: [{
      claimId: 'c1',
      statement: 'Sodium-ion cells reached 160 Wh/kg in production.',
      questionId: 'q1',
      sourceIds: ['src1'],
      sources: [{ title: 'Cell datasheet', url: 'https://example.com/a', domain: 'example.com' }],
      corroboration: 1,
      independence: 'independent',
      status: 'verified',
      confidence: 0.9,
      contradictions: [],
    }],
    sections: [{
      questionId: 'q1',
      question: 'What energy density is shipping?',
      findings: [{
        claimId: 'c1',
        statement: 'Sodium-ion cells reached 160 Wh/kg in production.',
        questionId: 'q1',
        sourceIds: ['src1'],
        sources: [{ title: 'Cell datasheet', url: 'https://example.com/a', domain: 'example.com' }],
        corroboration: 1,
        independence: 'independent',
        status: 'verified',
        confidence: 0.9,
        contradictions: [],
      }],
      unresolved: null,
    }],
    contradictions: [],
    alternativeExplanations: [],
    unresolvedQuestions: [{ question: 'Cycle life at scale?', reason: 'No long-run data.' }],
    limitations: ['Only public datasheets were available.'],
    sources: [{
      id: 'src1',
      title: 'Cell datasheet',
      url: 'https://example.com/a',
      domain: 'example.com',
      category: 'primary',
      trust: 'primary',
      independence: 'independent',
    }],
    activity: [],
    metrics: {
      searches: 1,
      sourcesOpened: 1,
      investigations: 1,
      claims: 1,
      verifiedClaims: 1,
      independentOrigins: 1,
      contradictions: 0,
      seconds: 1,
      modelCalls: 1,
    },
    generatedAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    ...overrides,
  };
}

function model(answer: string): ResearchModel {
  return { id: 'fake', complete: vi.fn(async () => answer) };
}

describe('research article writer', () => {
  it('writes prose with the model and keeps valid citations', async () => {
    const fake = model('## Executive summary\n\nSodium-ion shipping cells reached 160 Wh/kg [S1].');
    const result = await composeArticleFromDossier(dossier(), { model: fake });
    expect(result.usedModel).toBe(true);
    expect(result.markdown).toContain('reached 160 Wh/kg [S1]');
    expect(result.markdown).toContain('## Sources');
    expect(result.markdown).toContain('https://example.com/a');
    expect(result.citations.orphanCitations).toEqual([]);
  });

  it('removes a citation that names no retrieved source', async () => {
    const fake = model('## Executive summary\n\nA claim [S99] and a real one [S1].');
    const result = await composeArticleFromDossier(dossier(), { model: fake });
    expect(result.markdown).not.toContain('[S99]');
    expect(result.markdown).toContain('[S1]');
    expect(result.warnings.join(' ')).toMatch(/do not exist|named no retrieved source/i);
  });

  it('falls back to the dossier when no model is available', async () => {
    const result = await composeArticleFromDossier(dossier(), { model: null });
    expect(result.usedModel).toBe(false);
    expect(result.markdown).toContain('Sodium-ion cells reached 160 Wh/kg');
    expect(result.markdown).toContain('## Limitations and open questions');
    expect(result.markdown).toContain('Cycle life at scale?');
  });

  it('streams cumulative markdown as sections complete', async () => {
    const seen: string[] = [];
    await composeArticleFromDossier(dossier(), {
      model: model('## Section\n\nText [S1].'),
      onSection: (markdown) => seen.push(markdown),
    });
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.at(-1)!.length).toBeGreaterThan(seen[0].length);
    expect(seen.at(-1)).toContain('## Sources');
  });
});

describe('citation verification', () => {
  it('reports orphans, uncited numeric claims and unused sources', () => {
    const report = verifyCitations(
      'Revenue grew 42 percent with no citation.\n\nGrowth was 42 percent [S1].\n\nA claim [S9].',
      new Set(['S1', 'S2']),
    );
    expect(report.orphanCitations).toEqual(['S9']);
    expect(report.uncitedClaims).toHaveLength(1);
    expect(report.unusedSources).toEqual(['S2']);
    expect(report.ok).toBe(false);
  });

  it('strips only orphan citations', () => {
    expect(stripOrphanCitations('ok [S1] bad [S7]', new Set(['S1']))).toBe('ok [S1] bad ');
  });
});

describe('phase clock', () => {
  it('reserves the writing and verification share of the budget', () => {
    const soft = 60 * 60_000;
    expect(phaseDeadline(0, soft, 'reflect')).toBeCloseTo(soft * 0.65);
    expect(mustStartWriting(soft * 0.6, 0, soft)).toBe(false);
    expect(mustStartWriting(soft * 0.7, 0, soft)).toBe(true);
  });
});
