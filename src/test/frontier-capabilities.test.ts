// @vitest-environment node
/**
 * Proactive project intelligence and server-side multi-model review, tested
 * against real service and module code. The provider adapter is the only fake;
 * evidence, claims and findings are real data.
 */

import { describe, expect, it } from 'vitest';
import { ProactiveMonitor, scanProject, type ScanSource } from '../project-brain/proactive';
import { ProjectBrainService } from '../project-brain/service';
import { MemoryProjectStore } from '../project-brain/store';
import type { WorkspaceSource } from '../project-brain/sources';
import { PROVIDER_IDS } from '../types/models';
import {
  collectConsensus,
  ConsensusUnavailableError,
  parseEvidence,
  parseProposal,
  proposalPrompt,
  type ConsensusCandidate,
} from '../server/intelligence/consensus';

function source(files: Record<string, string>): ScanSource {
  return {
    readFile: (path) => files[path] ?? null,
    listFiles: () => Object.keys(files),
  };
}

describe('proactive project scan', () => {
  it('detects drift between the manifest and the lockfile', () => {
    const state = scanProject(
      source({
        'package.json': JSON.stringify({ dependencies: { alpha: '^2.0.0' } }),
        'package-lock.json': JSON.stringify({ packages: { '': { dependencies: { alpha: '1.0.0' } } } }),
      }),
      1,
    );
    const drift = state.findings.filter((item) => item.kind === 'dependency_drift');
    expect(drift.some((item) => item.detail.includes('alpha'))).toBe(true);
    expect(drift[0].severity).toBe('warning');
    expect(drift[0].proposedAction).toBe('read_only');
  });

  it('accepts a manifest and lockfile that agree on the version', () => {
    const state = scanProject(
      source({
        'package.json': JSON.stringify({ dependencies: { alpha: '^2.0.0' } }),
        'package-lock.json': JSON.stringify({ packages: { '': { dependencies: { alpha: '2.0.0' } } } }),
      }),
      1,
    );
    expect(state.findings.filter((item) => item.kind === 'dependency_drift')).toHaveLength(0);
  });

  it('finds a script that points at a missing file', () => {
    const state = scanProject(
      source({
        'package.json': JSON.stringify({ scripts: { build: 'tsx scripts/build.ts' } }),
        'src/index.ts': '',
      }),
      1,
    );
    const broken = state.findings.find((item) => item.kind === 'broken_script');
    expect(broken?.files).toContain('scripts/build.ts');
  });

  it('finds a broken documentation link and ignores external links', () => {
    const state = scanProject(
      source({
        'docs/a.md': '[ok](b.md) [bad](missing.md) [ext](https://example.test/x) [anchor](#top)',
        'docs/b.md': '# B',
      }),
      1,
    );
    const broken = state.findings.filter((item) => item.kind === 'broken_reference');
    expect(broken).toHaveLength(1);
    expect(broken[0].files).toContain('docs/missing.md');
  });

  it('notifies once, then withdraws a finding that disappears', () => {
    const monitor = new ProactiveMonitor({ enabled: true, maxNotifications: 5 });
    const first = monitor.evaluate(
      scanProject(source({ 'package.json': JSON.stringify({ scripts: { build: 'tsx scripts/missing.ts' } }) }), 1),
    );
    expect(first.notifications.length).toBeGreaterThan(0);
    expect(first.withdrawn).toHaveLength(0);

    const second = monitor.evaluate(scanProject(source({ 'package.json': '{}' }), 2));
    expect(second.notifications).toHaveLength(0);
    expect(second.withdrawn.length).toBe(first.notifications.length);
  });

  it('suppresses notifications when monitoring is paused, without losing state', () => {
    const monitor = new ProactiveMonitor({ enabled: false, maxNotifications: 5 });
    const result = monitor.evaluate(
      scanProject(source({ 'package.json': JSON.stringify({ scripts: { build: 'tsx scripts/missing.ts' } }) }), 1),
    );
    expect(result.notifications).toHaveLength(0);
    expect(result.suppressed).toBeGreaterThan(0);
    expect(monitor.snapshot().findings.length).toBeGreaterThan(0);
  });

  it('restores a snapshot so a restart does not re-alert', () => {
    const files = source({ 'package.json': JSON.stringify({ scripts: { build: 'tsx scripts/missing.ts' } }) });
    const first = new ProactiveMonitor();
    first.evaluate(scanProject(files, 1));
    const restored = new ProactiveMonitor();
    restored.restore(first.snapshot());
    expect(restored.evaluate(scanProject(files, 2)).notifications).toHaveLength(0);
  });
});

describe('proactive scan through Project Brain', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ dependencies: { alpha: '^2.0.0' }, scripts: { build: 'tsx scripts/gone.ts' } }),
    'package-lock.json': JSON.stringify({ packages: { '': { dependencies: { alpha: '1.0.0' } } } }),
    'docs/guide.md': '[x](missing.md)',
    'src/app.ts': 'export const app = 1;\n',
    'image.png': 'not read',
  };
  const workspace: WorkspaceSource = {
    ref: { kind: 'memory', id: 'ws_1', locator: 'memory://ws_1' },
    list: async () => Object.keys(files).map((path) => ({ path, bytes: files[path].length })),
    read: async (path) => files[path] ?? null,
    revision: async () => 'rev_1',
    available: async () => true,
  };
  const service = new ProjectBrainService(new MemoryProjectStore(), () => workspace, { now: () => 10 });
  const project = service.createProject({ name: 'demo', ownerId: 'u1', source: workspace.ref });

  it('runs the read-only scan over a real workspace source and reports what it read', async () => {
    const scan = await service.proactive(project.id, 'u1');
    expect(scan.findings.some((item) => item.kind === 'dependency_drift')).toBe(true);
    expect(scan.findings.some((item) => item.kind === 'broken_script')).toBe(true);
    expect(scan.findings.some((item) => item.kind === 'broken_reference')).toBe(true);
    expect(scan.scannedFiles).toBe(4);
    expect(scan.truncated).toBe(false);
  });

  it('refuses the scan for another user and reads no file', async () => {
    await expect(service.proactive(project.id, 'u2')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('bounds the number of files it reads and says so', async () => {
    const big = new ProjectBrainService(
      new MemoryProjectStore(),
      () => ({
        ...workspace,
        list: async () => Array.from({ length: 30 }, (_, index) => ({ path: `src/f${index}.ts`, bytes: 1 })),
        read: async () => '',
      }),
      { now: () => 10 },
    );
    const many = big.createProject({ name: 'big', ownerId: 'u1', source: workspace.ref });
    const bounded = await big.proactive(many.id, 'u1', { maxFiles: 10 });
    expect(bounded.scannedFiles).toBe(10);
    expect(bounded.truncated).toBe(true);
  });
});

const CANDIDATES: ConsensusCandidate[] = [
  { id: 'model-a', providerId: PROVIDER_IDS.openai, maxOutputTokens: 1_000 },
  { id: 'model-b', providerId: PROVIDER_IDS.anthropic, maxOutputTokens: 1_000 },
];

function claims(texts: string[]): string {
  return JSON.stringify({ claims: texts.map((text) => ({ text, kind: 'fact' })) });
}

describe('server multi-model review', () => {
  it('asks for checkable claims and nothing else', () => {
    const prompt = proposalPrompt('Is the build reproducible?');
    expect(prompt).toContain('Is the build reproducible?');
    expect(prompt).toContain('{"claims":[{"text":"one claim","kind":"fact"}]}');
    expect(prompt).toContain('Do not include reasoning');
  });

  it('accepts fenced JSON and drops claims that cannot be checked', () => {
    const text = [
      '```json',
      JSON.stringify({
        claims: [
          { text: 'the build passes on node 22', kind: 'fact' },
          { text: 'rerun the suite before release', kind: 'recommendation' },
          { text: 'ok' },
          { text: 'x'.repeat(401) },
          { note: 'no text' },
        ],
      }),
      '```',
    ].join('\n');
    const proposal = parseProposal(text, CANDIDATES[0]);
    expect(proposal?.modelId).toBe('model-a');
    expect(proposal?.claims.map((claim) => claim.kind)).toEqual(['fact', 'recommendation']);
    expect(proposal?.claims).toHaveLength(2);
  });

  it('rejects a proposal with no usable claim', () => {
    expect(parseProposal('not json', CANDIDATES[0])).toBeNull();
    expect(parseProposal('{"claims":[]}', CANDIDATES[0])).toBeNull();
  });

  it('supports a claim only from evidence and keeps dissent visible', async () => {
    const answers: Record<string, string> = {
      'model-a': claims(['the build passes', 'the bug is in auth']),
      'model-b': claims(['the build passes', 'the bug is in cache']),
    };
    const response = await collectConsensus(
      'u1',
      {
        question: 'Where is the bug?',
        evidence: [{ claim: 'the build passes', method: 'run build', result: 'supports', reference: 'ci:1' }],
      },
      {
        candidates: CANDIDATES,
        resolveApiKey: () => 'key',
        propose: async (candidate) => answers[candidate.id],
      },
    );
    expect(response.proposals).toHaveLength(2);
    expect(response.unavailable).toHaveLength(0);
    const build = response.result.claims.find((claim) => claim.claim === 'the build passes')!;
    expect(build.status).toBe('supported');
    const auth = response.result.claims.find((claim) => claim.claim === 'the bug is in auth')!;
    expect(auth.status).toBe('contested');
    expect(auth.dissenters).toEqual(['model-b']);
    expect(response.result.decision).toBe('gather_evidence');
  });

  it('keeps reviewing with the models that answered and names the ones that did not', async () => {
    const response = await collectConsensus(
      'u1',
      { question: 'Is the migration safe?', evidence: [] },
      {
        candidates: CANDIDATES,
        resolveApiKey: () => 'key',
        propose: async (candidate) => {
          if (candidate.id === 'model-b') throw new Error('upstream 503');
          return claims(['the migration is reversible']);
        },
      },
    );
    expect(response.unavailable).toEqual(['model-b']);
    expect(response.proposals.map((proposal) => proposal.modelId)).toEqual(['model-a']);
    expect(response.result.claims[0].status).toBe('unresolved');
  });

  it('refuses to call a model when no credential exists', async () => {
    let called = false;
    await expect(
      collectConsensus('u1', { question: 'q', evidence: [] }, {
        candidates: CANDIDATES,
        resolveApiKey: () => null,
        propose: async () => {
          called = true;
          return claims(['x is true']);
        },
      }),
    ).rejects.toBeInstanceOf(ConsensusUnavailableError);
    expect(called).toBe(false);
  });

  it('refuses to report a review when no model produced a usable proposal', async () => {
    await expect(
      collectConsensus('u1', { question: 'q', evidence: [] }, {
        candidates: CANDIDATES,
        resolveApiKey: () => 'key',
        propose: async () => 'not json',
      }),
    ).rejects.toBeInstanceOf(ConsensusUnavailableError);
  });

  it('validates the evidence list at the boundary', () => {
    expect(parseEvidence(undefined)).toEqual([]);
    expect(() => parseEvidence([{ claim: 'the build passes', method: 'm', result: 'maybe', reference: 'r' }])).toThrow(/result/);
    expect(() => parseEvidence([{ claim: 'the build passes', method: '', result: 'supports', reference: 'r' }])).toThrow(/method/);
    expect(() => parseEvidence(Array.from({ length: 21 }, () => ({ claim: 'claim', method: 'm', result: 'supports', reference: 'r' })))).toThrow(/20/);
    expect(parseEvidence([{ claim: 'the build passes', method: 'run build', result: 'refutes', reference: 'ci:2' }])).toEqual([
      { claim: 'the build passes', method: 'run build', reference: 'ci:2', result: 'refutes' },
    ]);
  });
});
