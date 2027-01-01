import { describe, expect, it } from 'vitest';
import {
  BrowserWorkingSetStore,
  MemoryCompressionArchive,
  MemoryWorkingSetStore,
  collectContext,
  compressRunCandidates,
  compressToolHistory,
  compressToolText,
  designRetrievalSource,
  missionContractCandidate,
  palimpsestRetrievalSource,
  projectBrainRetrievalSource,
  projectChildContext,
  skillRetrievalSource,
  workingSetAfterTool,
  workingSetCandidate,
  workingSetForRun,
  stableHash,
} from '../context-intelligence';
import type { MessageNode } from '../types/messages';

describe('retrieval adapters', () => {
  it('turns a recalled memory block into one bounded item', async () => {
    const source = palimpsestRetrievalSource({
      recall: async () => ({ block: 'The user prefers tabs.', tokens: 6 }),
    });
    const items = await source.search({ text: 'formatting preference' });
    expect(items).toHaveLength(1);
    expect(items[0].sourceType).toBe('memory');
    expect(items[0].content).toBe('The user prefers tabs.');
    expect(items[0].tokens).toBe(6);
    expect(items[0].trust).toBe('retrieved-source');
  });

  it('returns nothing when memory is empty or the port fails', async () => {
    const empty = palimpsestRetrievalSource({ recall: async () => ({ block: '  ', tokens: 0 }) });
    expect(await empty.search({ text: 'x' })).toEqual([]);
    const failing = palimpsestRetrievalSource({ recall: async () => { throw new Error('offline'); } });
    expect(await failing.search({ text: 'x' })).toEqual([]);
  });

  it('maps Project Brain hits to path and line references', async () => {
    const source = projectBrainRetrievalSource({
      search: async () => [
        { path: 'src/a.ts', line: 12, name: 'runAgent', score: 10, reason: 'exact symbol name', symbolId: 'sym-1' },
      ],
    }, { projectId: 'p1', revision: 'rev-9' });
    const items = await source.search({ text: 'runAgent' });
    expect(items).toHaveLength(1);
    expect(items[0].content).toContain('src/a.ts:12');
    expect(items[0].content).toContain('exact symbol name');
    expect(items[0].provenance).toBe('project-brain:p1');
    expect(items[0].revision).toBe('rev-9');
    expect(items[0].dependencies).toContain('file:src/a.ts');
  });

  it('loads skill metadata without a body when instructions are withheld', async () => {
    const source = skillRetrievalSource([
      { id: 'forge', name: 'Forge', description: 'Engineering procedure', instructions: '' },
      { id: 'j-space', name: 'J-Space', description: 'Inner workspace', instructions: '' },
    ]);
    const items = await source.search({ text: 'engineering procedure' });
    expect(items[0].id).toBe('skill:forge');
    expect(items[0].content).toContain('load_skill');
    expect(items[0].content).not.toContain('## Procedure');
  });

  it('selects an explicitly requested skill even without a lexical match', async () => {
    const source = skillRetrievalSource([
      { id: 'quiet', name: 'Quiet', description: 'unrelated words', instructions: 'body' },
    ], { explicitIds: ['quiet'] });
    const items = await source.search({ text: 'zzz' });
    expect(items.map((item) => item.id)).toEqual(['skill:quiet']);
  });

  it('keeps design guidance as one typed item', async () => {
    const source = designRetrievalSource([{
      id: 'linear', name: 'Linear', intent: 'product', block: 'Use 8px spacing.', contentHash: 'h1', tokenEstimate: 5,
    }]);
    const items = await source.search({ text: 'build a dashboard' });
    expect(items[0].sourceType).toBe('design-system');
    expect(items[0].revision).toBe('h1');
  });
});

describe('progressive collection', () => {
  it('skips a deep source when cheap evidence is already sufficient', async () => {
    let deepCalls = 0;
    const result = await collectContext({
      sources: [
        {
          id: 'cheap', strategy: 'exact', depth: 1,
          search: async () => [1, 2, 3, 4].map((n) => ({
            id: `cheap:${n}`, sourceType: 'file' as const, content: `file ${n}`,
            provenance: 'cheap', trust: 'verified-evidence' as const, revision: '1', tokens: 2,
            relevance: 0.9, evidenceQuality: 0.9, freshness: 1, strategy: 'exact' as const, query: 'q',
          })),
        },
        {
          id: 'deep', strategy: 'vector', depth: 3,
          search: async () => { deepCalls += 1; return []; },
        },
      ],
      need: { text: 'q' },
      limit: 4,
    });
    expect(result.candidates).toHaveLength(4);
    expect(deepCalls).toBe(0);
    expect(result.strategiesSkipped.map((entry) => entry.id)).toContain('deep');
  });

  it('converts evidence into optional candidates with provenance', async () => {
    const result = await collectContext({
      sources: [{
        id: 'one', strategy: 'keyword', depth: 1,
        search: async () => [{
          id: 'one:1', sourceType: 'research-evidence', content: 'A source says X.',
          provenance: 'https://example.test', trust: 'untrusted-external', revision: 'r1', tokens: 5,
          relevance: 0.7, evidenceQuality: 0.6, freshness: 0.8, strategy: 'keyword', query: 'q',
        }],
      }],
      need: { text: 'q' },
    });
    expect(result.candidates[0].mandatory).toBe(false);
    expect(result.candidates[0].trust).toBe('untrusted-external');
    expect(result.provenance[0].candidateId).toBe('one:1');
  });
});

describe('working set integration', () => {
  it('is idempotent for the same run facts', () => {
    const input = {
      objective: 'Fix the parser',
      stage: 'build' as const,
      filesModified: ['src/parser.ts'],
      revisions: { 'src/parser.ts': 'abc' },
      verifiedFacts: [{ fact: 'tests pass', evidence: ['cmd:vitest'] }],
      nextAction: 'run the focused test',
    };
    const first = workingSetForRun(input);
    const second = workingSetForRun({ ...input, existing: first });
    expect(second.revision).toBe(first.revision);
    expect(second.execution.filesModified).toEqual(['src/parser.ts']);
    expect(second.knowledge.verifiedFacts[0].fact).toBe('tests pass');
    expect(second.next.action).toBe('run the focused test');
  });

  it('projects the stage and renders the objective', () => {
    const state = workingSetForRun({ objective: 'Ship the adapter', stage: 'plan', nextAction: 'write the test' });
    const candidate = workingSetCandidate(state, { stage: 'plan' });
    expect(candidate.sourceType).toBe('working-set');
    expect(candidate.content).toContain('Ship the adapter');
    expect(candidate.content).toContain('write the test');
    expect(candidate.mandatory).toBe(false);
  });

  it('records a successful write as a modified file', () => {
    const state = workingSetForRun({ objective: 'x' });
    const next = workingSetAfterTool(state, {
      callId: 'c1', toolName: 'write_file', status: 'succeeded', path: 'src/a.ts', revision: 'r2',
    });
    expect(next.execution.filesModified).toContain('src/a.ts');
    expect(next.execution.revisions['src/a.ts']).toBe('r2');
  });

  it('keeps a mission contract as high-risk optional state', () => {
    const candidate = missionContractCandidate({
      id: 'm1', objective: 'Ship it', acceptanceCriteria: ['tests pass'], constraints: ['no new deps'],
    });
    expect(candidate.sourceType).toBe('mission-state');
    expect(candidate.content).toContain('tests pass');
    expect(candidate.omissionRisk).toBeGreaterThan(0.9);
  });

  it('bounds a child projection and drops unrelated history', () => {
    const state = workingSetForRun({
      objective: 'Refactor the runner',
      constraints: ['no new dependencies'],
      filesModified: ['src/runner.ts'],
      nextAction: 'run tests',
    });
    const child = projectChildContext(state, { objective: 'write the test', maxTokens: 40 });
    expect(child.text).toContain('Refactor the runner');
    expect(child.text).toContain('write the test');
    expect(child.tokens).toBeLessThanOrEqual(41);
  });
});

describe('typed compression in the run path', () => {
  it('compresses a large candidate and keeps the original in the archive', () => {
    const archive = new MemoryCompressionArchive();
    const body = Array.from({ length: 400 }, (_, i) => `line ${i}: detail about the parser`).join('\n');
    const state = workingSetForRun({ objective: 'x' });
    const candidate = {
      ...workingSetCandidate(state),
      id: 'doc',
      sourceType: 'research-evidence' as const,
      content: body,
      revision: 'detail',
      tokens: Math.ceil(body.length / 4),
      compression: 'history-summary' as const,
    };
    const prepared = compressRunCandidates([candidate], { archive, maxCandidateTokens: 200 });
    expect(prepared.records).toHaveLength(1);
    expect(prepared.candidates[0].tokens).toBeLessThan(candidate.tokens);
    expect(archive.get(`archive:${stableHash(body)}`)).toBe(body);
  });

  it('leaves small tool output untouched and compresses large output', () => {
    const archive = new MemoryCompressionArchive();
    expect(compressToolText('short', { id: 'a', archive })).toBe('short');
    const large = Array.from({ length: 600 }, (_, i) => `row ${i} ${'x'.repeat(40)}`).join('\n');
    const compressed = compressToolText(large, { id: 'b', archive });
    expect(compressed.length).toBeLessThan(large.length);
    expect(compressed).toContain('archived');
    expect(archive.get(`archive:${stableHash(large)}`)).toBe(large);
  });

  it('compresses only oversized tool messages in history', () => {
    const archive = new MemoryCompressionArchive();
    const small: MessageNode = { id: 's', role: 'tool', content: [{ type: 'text', text: 'ok' }] } as MessageNode;
    const largeText = Array.from({ length: 600 }, (_, i) => `row ${i} ${'y'.repeat(40)}`).join('\n');
    const large: MessageNode = { id: 'l', role: 'tool', content: [{ type: 'text', text: largeText }] } as MessageNode;
    const out = compressToolHistory([small, large], { archive });
    expect(out[0]).toBe(small);
    expect(out[1]).not.toBe(large);
    expect(archive.get(`archive:${stableHash(largeText)}`)).toBe(largeText);
  });
});

describe('working set stores', () => {
  it('round-trips through the memory store', async () => {
    const store = new MemoryWorkingSetStore();
    const state = workingSetForRun({ objective: 'persist me', stage: 'build' });
    await store.save('c1', state);
    const loaded = await store.load('c1');
    expect(loaded?.goal.objective).toBe('persist me');
    expect(loaded?.plan.activeStage).toBe('build');
  });

  it('discards a malformed stored value', async () => {
    const data = new Map<string, string>([['ap-context-working-set:c1', '{"bad":true}']]);
    const store = new BrowserWorkingSetStore({
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => { data.set(key, value); },
      removeItem: (key) => { data.delete(key); },
    });
    expect(await store.load('c1')).toBeNull();
    expect(data.has('ap-context-working-set:c1')).toBe(false);
  });

  it('round-trips through the browser store', async () => {
    const data = new Map<string, string>();
    const store = new BrowserWorkingSetStore({
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => { data.set(key, value); },
      removeItem: (key) => { data.delete(key); },
    });
    const state = workingSetForRun({ objective: 'browser state' });
    await store.save('conv', state);
    expect((await store.load('conv'))?.goal.objective).toBe('browser state');
    await store.remove('conv');
    expect(await store.load('conv')).toBeNull();
  });
});
