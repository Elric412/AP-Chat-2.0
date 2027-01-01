import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeAllSearchEngines, WorkspaceIntelligenceEngine } from '../search/engine';
import {
  citationsFromContextPackage,
  createSwarmSearchSession,
  findExistingToolImplementations,
  retrieveResearchEvidence,
  retrieveRlmRegions,
  summarizeSearchTracesForLearning,
} from '../search/integrations';

const roots: string[] = [];

function makeRepo(): { base: string; root: string; storeDir: string; engine: WorkspaceIntelligenceEngine } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-search-modes-'));
  roots.push(base);
  const root = path.join(base, 'workspace');
  const storeDir = path.join(base, 'index');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'consolidation.ts'), [
    'export function consolidateMemory(records: string[]): string[] {',
    '  return records.filter(Boolean);',
    '}',
    '',
    'export function normalizeRecords(records: string[]): string[] {',
    '  return records.slice().sort();',
    '}',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'tests', 'consolidation.test.ts'), 'import { consolidateMemory } from "../src/consolidation";\nconsolidateMemory([]);\n');
  const engine = new WorkspaceIntelligenceEngine({ workspaceId: 'ws-modes', root, allowedRoots: [root], storeDir });
  return { base, root, storeDir, engine };
}

afterEach(() => {
  closeAllSearchEngines();
  for (const base of roots.splice(0)) fs.rmSync(base, { recursive: true, force: true });
});

describe('mode integrations', () => {
  it('returns verified, cited research evidence', async () => {
    const { engine } = makeRepo();
    await engine.refreshIndex();
    const result = await retrieveResearchEvidence(engine, 'where is memory consolidated', { freshness: 'wait' });
    expect(result.evidence.length).toBeGreaterThan(0);
    expect(result.evidence[0]?.path).toBe('src/consolidation.ts');
    expect(result.evidence[0]?.verified).toBe(true);
    expect(result.coverage).toBe('ranked');
    const response = await engine.search({ query: 'memory consolidated', freshness: 'wait' });
    expect(citationsFromContextPackage(response.context!)[0]?.path).toBe('src/consolidation.ts');
  });

  it('shares one engine across swarm subagents with separate traces', async () => {
    const { engine } = makeRepo();
    await engine.refreshIndex();
    const session = createSwarmSearchSession(engine);
    const [alpha, beta] = await Promise.all([
      session.search('alpha', { query: 'consolidateMemory', freshness: 'wait' }),
      session.search('beta', { query: 'normalizeRecords', freshness: 'wait' }),
    ]);
    expect(alpha.searchIds[0]).toBeTruthy();
    expect(beta.searchIds[0]).toBeTruthy();
    expect(alpha.searchIds[0]).not.toBe(beta.searchIds[0]);
    expect(session.trace(alpha.searchIds[0]!)).not.toBeNull();
    expect(session.workspaceId).toBe('ws-modes');
  });

  it('returns bounded RLM source regions', async () => {
    const { engine } = makeRepo();
    await engine.refreshIndex();
    const result = await retrieveRlmRegions(engine, 'memory consolidation regions', { maxRegions: 2, maxChars: 1_500 });
    expect(result.regions.length).toBeGreaterThan(0);
    expect(result.regions.length).toBeLessThanOrEqual(2);
    expect(result.regions.some((region) => region.path === 'src/consolidation.ts')).toBe(true);
    expect(result.regions.every((region) => region.excerpt === null || region.verified === true || region.excerpt.length <= 1_500)).toBe(true);
    expect(result.regions.some((region) => region.verified)).toBe(true);
  });

  it('finds existing implementations and related tests for Toolsmith', async () => {
    const { engine } = makeRepo();
    await engine.refreshIndex();
    const found = await findExistingToolImplementations(engine, 'consolidateMemory memory records');
    expect(found.unresolved).toBe(false);
    expect(found.implementations.some((item) => item.path === 'src/consolidation.ts')).toBe(true);
    expect(found.relatedTests).toContain('tests/consolidation.test.ts');
  });

  it('summarizes traces as APNI-X learning evidence without treating ranks as truth', async () => {
    const { engine } = makeRepo();
    await engine.refreshIndex();
    const one = await engine.search({ query: 'consolidateMemory', freshness: 'wait' });
    const two = await engine.search({ query: 'kubernetes admission webhook pod autoscaler', freshness: 'wait', assembleContext: false });
    const traces = [engine.trace(one.searchId), engine.trace(two.searchId)].filter((trace): trace is NonNullable<typeof trace> => trace !== null);
    const summary = summarizeSearchTracesForLearning(traces);
    expect(summary.searches).toBe(2);
    expect(summary.byQueryClass).toHaveProperty('identifier_lookup');
    expect(summary.zeroResultCount).toBe(1);
    expect(summary.routeUse).toHaveProperty('lexical');
  });

  it('detects .gitignore-only changes as stale', async () => {
    const { engine, root } = makeRepo();
    await engine.refreshIndex();
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored-generated/\n');
    const response = await engine.search({ query: 'consolidateMemory', freshness: 'wait', assembleContext: false });
    expect(response.indexGeneration).toBeGreaterThanOrEqual(2);
    expect(response.freshness).toBe('fresh');
  });
});
