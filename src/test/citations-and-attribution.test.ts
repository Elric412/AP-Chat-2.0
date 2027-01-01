import { describe, expect, it } from 'vitest';
import type { MessageNode } from '../types/messages';
import type { Skill } from '../types/skills';
import {
  classifySourceType,
  compactCitationLabel,
  extractMessageSources,
  formatSourceDate,
  isCitationStyleLink,
  safeSourceUrl,
} from '../lib/citations';
import { buildCapabilityAttribution } from '../lib/capability-attribution';

function baseMessage(overrides: Partial<MessageNode> = {}): MessageNode {
  return {
    id: 'm-1',
    conversationId: 'c-1',
    parentId: null,
    branchId: 'b-1',
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: [{ type: 'text', text: 'Answer' }],
    model: 'test-model',
    provider: 'google',
    parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 10, output: 20, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1_700_000_000_000,
    latency: 500,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: 1,
    _deleted: false,
    ...overrides,
  };
}

describe('citations helper', () => {
  it('classifies websites, papers, news, repositories, and documentation honestly', () => {
    expect(classifySourceType({ url: 'https://arxiv.org/abs/2409.17599v1', title: 'Info thermo' })).toBe('paper');
    expect(classifySourceType({ url: 'https://github.com/org/repo', title: 'Repo' })).toBe('repository');
    expect(classifySourceType({ url: 'https://news.google.com/articles/abc', title: 'News' })).toBe('news');
    expect(classifySourceType({ url: 'https://react.dev/reference/react', title: 'Hooks' })).toBe('documentation');
    expect(classifySourceType({ url: 'https://example.org/post', title: 'Post' })).toBe('website');
  });

  it('rejects unsafe URLs', () => {
    expect(safeSourceUrl('javascript:alert(1)')).toBeNull();
    expect(safeSourceUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeSourceUrl('https://arxiv.org/abs/2409.17599v1')).toBe('https://arxiv.org/abs/2409.17599v1');
  });

  it('formats compact citation labels for arXiv and long publisher titles', () => {
    expect(compactCitationLabel('arXiv 2409.17599v1', 'https://arxiv.org/abs/2409.17599v1')).toBe('arXiv 2409.17599v1');
    expect(compactCitationLabel('arXiv:\u00a02409.17599v1', 'https://arxiv.org/abs/2409.17599v1')).toBe('arXiv 2409.17599v1');
    expect(
      compactCitationLabel('News.google.com "Prior Scientific offers new platform"', 'https://news.google.com/a'),
    ).toBe('News.google.com');
    expect(
      compactCitationLabel('News.google.com — “Intracranial Electrophysiology”', 'https://news.google.com/b'),
    ).toBe('News.google.com');
    expect(compactCitationLabel('doi:10.1038/s41586-024-00001-1', 'https://doi.org/10.1038/s41586-024-00001-1')).toMatch(/^DOI 10\.1038\//);
    expect(isCitationStyleLink('News.google.com "Intracranial"', 'https://news.google.com/a')).toBe(true);
    expect(isCitationStyleLink('News.google.com\u00a0“Intracranial”', 'https://news.google.com/a')).toBe(true);
    expect(isCitationStyleLink('doi:10.1038/s41586-024-00001-1', 'https://doi.org/10.1038/s41586-024-00001-1')).toBe(true);
    expect(isCitationStyleLink('click here', 'https://example.com')).toBe(false);
  });

  it('extracts and deduplicates real sources without inventing missing metadata', () => {
    const msg = baseMessage({
      webSearchResults: [
        {
          title: 'Thermodynamics of Neural Coding',
          url: 'https://arxiv.org/abs/2409.17599v1',
          snippet: 'Neural energy trade-offs...',
          source: 'arXiv',
          fetchedAt: 1_700_000_000_000,
        },
        {
          title: 'Duplicate arXiv entry',
          url: 'https://arxiv.org/abs/2409.17599v1',
          snippet: '',
          source: 'arXiv',
          fetchedAt: 1_700_000_000_000,
        },
      ],
      toolResults: [
        {
          toolCallId: 'tc-1',
          output: 'ok',
          isError: false,
          research: {
            runId: 'run-1',
            projectId: 'p-1',
            profile: 'deep',
            stage: 'complete',
            sources: [
              {
                title: 'Electrophysiology Platform Release',
                url: 'https://news.google.com/articles/123',
                domain: 'news.google.com',
                category: 'news',
                publishedAt: '2024-03-15',
              },
            ],
            findings: [
              {
                claimId: 'cl-1',
                statement: 'Reduced noise in high-resolution recordings.',
                status: 'verified',
                sources: [
                  {
                    title: 'Electrophysiology Platform Release',
                    url: 'https://news.google.com/articles/123',
                    domain: 'news.google.com',
                  },
                ],
              },
            ],
          },
        },
      ],
    });

    const sources = extractMessageSources(msg);
    expect(sources).toHaveLength(2);
    expect(sources[0].sourceType).toBe('paper');
    expect(sources[0].publishedAt).toBeUndefined();
    expect(sources[0].excerpt).toBe('Neural energy trade-offs...');
    expect(sources[1].sourceType).toBe('news');
    expect(sources[1].publishedAt).toBe('2024-03-15');
    expect(sources[1].claimSupported).toBe('Reduced noise in high-resolution recordings.');
    expect(sources[1].claimStatus).toBe('verified');
    expect(formatSourceDate('2024-03-15')).toMatch(/2024/);
  });

  it('returns empty list for ordinary conversational replies without citations', () => {
    expect(extractMessageSources(baseMessage())).toEqual([]);
  });
});

describe('capability-attribution helper', () => {
  const kDensePluginSkill = (id: string, name: string): Skill => ({
    id,
    name,
    description: `${name} skill`,
    content: '# instructions',
    ownership: 'plugin',
    ownerPluginId: 'k-dense-scientific-skills',
    provenance: {
      kind: 'builtin-package',
      packageId: 'k-dense-scientific-skills',
      packageName: 'K-Dense Scientific Agent Skills',
    },
    isEnabled: true,
    isBuiltIn: true,
    tags: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Skill);

  it('never promotes selected or loaded skills to used or completed', () => {
    const selectedOnly = buildCapabilityAttribution({
      message: baseMessage(),
      selection: {
        mode: 'progressive',
        selected: [
          {
            id: 'skill-a',
            name: 'Multi-Source Research',
            phase: 'analysis',
            score: 10,
            confidence: 0.9,
            tokens: 400,
          },
        ],
        omitted: [],
        tokenEstimate: 400,
        tokenBudget: 8000,
        updatedAt: 0,
      },
    });
    expect(selectedOnly?.skillAggregateState).toBe('selected');

    const loadedViaTool = buildCapabilityAttribution({
      message: baseMessage({
        toolCalls: [
          {
            id: 'tc-load',
            toolName: 'skill_load',
            arguments: { skillId: 'skill-a' },
            status: 'completed',
          },
        ],
        toolResults: [{ toolCallId: 'tc-load', output: 'loaded instructions', isError: false }],
      }),
      selection: {
        mode: 'progressive',
        selected: [
          {
            id: 'skill-a',
            name: 'Multi-Source Research',
            phase: 'analysis',
            score: 10,
            confidence: 0.9,
            tokens: 400,
          },
        ],
        omitted: [],
        tokenEstimate: 400,
        tokenBudget: 8000,
        updatedAt: 0,
      },
    });
    expect(loadedViaTool?.skillAggregateState).toBe('loaded');
    expect(loadedViaTool?.skills[0].toolsInvoked).toEqual(['skill_load']);
  });

  it('marks skill completed when run_skill_script succeeds and failed on error', () => {
    const completed = buildCapabilityAttribution({
      message: baseMessage({
        toolCalls: [
          {
            id: 'tc-script',
            toolName: 'run_skill_script',
            arguments: { skillId: 'skill-alpha', resource: 'analyze.py' },
            status: 'completed',
          },
        ],
        toolResults: [{ toolCallId: 'tc-script', output: 'ok', isError: false }],
      }),
    });
    expect(completed?.skills[0].state).toBe('completed');
    expect(completed?.skills[0].resourcesAccessed).toEqual(['analyze.py']);

    const failed = buildCapabilityAttribution({
      message: baseMessage({
        toolCalls: [
          {
            id: 'tc-fail',
            toolName: 'run_skill_script',
            arguments: { skillId: 'skill-alpha' },
            status: 'failed',
          },
        ],
        toolResults: [{ toolCallId: 'tc-fail', output: 'boom', isError: true }],
      }),
    });
    expect(failed?.skills[0].state).toBe('failed');
  });

  it('groups plugin-owned skills under their parent plugin instead of flattening them', () => {
    const catalog = [
      kDensePluginSkill('k-dense:alphagenome', 'AlphaGenome Analysis'),
      kDensePluginSkill('k-dense:literature', 'Scientific Literature'),
    ];
    const summary = buildCapabilityAttribution({
      message: baseMessage({
        toolCalls: [
          {
            id: 'tc-1',
            toolName: 'skill_load',
            arguments: { skillId: 'k-dense:alphagenome' },
            status: 'completed',
          },
          {
            id: 'tc-2',
            toolName: 'run_skill_script',
            arguments: { skillId: 'k-dense:literature' },
            status: 'completed',
          },
        ],
        toolResults: [
          { toolCallId: 'tc-1', output: 'ok', isError: false },
          { toolCallId: 'tc-2', output: 'ok', isError: false },
        ],
      }),
      catalogSkills: catalog,
    });

    expect(summary?.standaloneSkills).toHaveLength(0);
    expect(summary?.pluginGroups).toHaveLength(1);
    expect(summary?.pluginGroups[0].pluginName).toBe('K-Dense Scientific Agent Skills');
    expect(summary?.pluginGroups[0].skills.map((s) => s.name)).toEqual([
      'AlphaGenome Analysis',
      'Scientific Literature',
    ]);
    expect(summary?.pluginGroups[0].skills[0].state).toBe('loaded');
    expect(summary?.pluginGroups[0].skills[1].state).toBe('completed');
    expect(summary?.pluginGroups[0].state).toBe('completed');
  });
});
