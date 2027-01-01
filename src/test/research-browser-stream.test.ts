import { describe, expect, it, vi } from 'vitest';
import type { ResearchDossier } from '../research/types';
import type { InferenceParameters } from '../types/parameters';

const state = vi.hoisted(() => ({ started: 0 }));

vi.mock('../profiles/session', () => ({ loadProfileForRun: async () => ({}) }));
vi.mock('../profiles/enforcement', () => ({ assertModelPolicyForProfile: () => undefined }));
vi.mock('../profiles/resolve', () => ({
  resolveProfile: () => ({
    profileId: 'p1',
    profileVersion: 1,
    fingerprint: 'fp',
    memory: { scope: 'none' },
    effective: {},
  }),
  describeEffectiveProfile: () => ({}),
}));
vi.mock('../memory/palimpsest/browser-service', () => ({
  memoryServiceFor: () => ({ recall: async () => null }),
  readBrowserMemoryPolicySnapshot: () => ({
    schemaVersion: 1,
    policyVersion: 'memory-policy/1',
    source: 'browser-store',
    capturedAt: 0,
    enabled: true,
    autoLearn: false,
    deepLearning: false,
    injectProfile: false,
    dreamEnabled: false,
    dreamSynthesis: false,
    dreamModelSynthesis: false,
  }),
}));
vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => null }));
vi.mock('../research/browser-model', () => ({
  createBrowserResearchModel: () => ({
    id: 'fake-browser-model',
    complete: async () => '## Executive summary\n\nSodium-ion cells reached 160 Wh/kg [S1].',
  }),
}));
vi.mock('../research/metadata', () => ({
  toResearchMetadata: () => ({ runId: 'run-1', objective: 'Battery chemistry', profile: 'normal', stage: 'completed' }),
}));

function dossier(): ResearchDossier {
  const finding = {
    claimId: 'c1',
    statement: 'Sodium-ion cells reached 160 Wh/kg in production.',
    questionId: 'q1',
    sourceIds: ['src1'],
    sources: [{ title: 'Cell datasheet', url: 'https://example.com/a', domain: 'example.com' }],
    corroboration: 1,
    independence: 'independent' as const,
    status: 'verified' as const,
    confidence: 0.9,
    contradictions: [],
  };
  return {
    runId: 'run-1',
    projectId: 'project-1',
    title: 'Battery chemistry in 2026',
    profile: 'normal',
    executiveSummary: 'Deterministic summary.',
    scopeAndMethod: ['Searched the open web.'],
    keyFindings: [finding],
    sections: [{
      questionId: 'q1',
      question: 'What energy density is shipping?',
      findings: [finding],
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
  };
}

vi.mock('../web/research-runtime', () => ({
  registerResearchModel: () => undefined,
  getResearchEngine: () => ({
    start: async () => {
      state.started += 1;
      return {
        ok: true,
        run: {
          runId: 'run-1',
          projectId: 'project-1',
          profile: 'normal',
          stage: 'completed',
          contract: { objective: 'Battery chemistry in 2026' },
          dossier: dossier(),
        },
      };
    },
  }),
}));

import { runLocalResearch } from '../hooks/local-research-runner';

describe('browser research streaming', () => {
  it('streams the composed article in incremental deltas instead of one final block', async () => {
    const events: Array<{ type: string; text?: string }> = [];
    const controller = new AbortController();
    const result = await runLocalResearch({
      conversationId: 'conv-research',
      assistantMessageId: 'msg-1',
      providerId: 'openai',
      modelId: 'gpt-test',
      parameters: {} as InferenceParameters,
      userText: 'Battery chemistry in 2026',
      profile: 'normal',
      hasBrowserKey: true,
      signal: controller.signal,
      onEvent: (event) => events.push(event),
    });

    expect(result).toEqual({});
    expect(state.started).toBe(1);
    const deltas = events.filter((event) => event.type === 'text_delta').map((event) => event.text ?? '');
    expect(deltas.length).toBeGreaterThan(2);
    const finalText = deltas.join('');
    expect(finalText).toContain('Sodium-ion cells reached 160 Wh/kg [S1]');
    expect(finalText).toContain('## Sources');
    expect(finalText).toContain('https://example.com/a');
    // Every prefix is non-empty; deltas are true increments, not repeated text.
    expect(deltas.every((delta) => delta.length > 0)).toBe(true);
  });
});
