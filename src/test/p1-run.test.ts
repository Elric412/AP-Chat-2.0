import { describe, expect, it } from 'vitest';
import { MODEL_REGISTRY } from '../constants/model-registry';
import { builtinProfile } from '../profiles/builtin';
import { prepareP1Run } from '../profiles/run-context';
import { profileAllowsTool, resolveProfile } from '../profiles/resolve';

const model = MODEL_REGISTRY.find((entry) => entry.id === 'gpt-6-astra');
if (!model) throw new Error('fixture model missing');

const session = {
  sessionId: 's1',
  branchId: 'b1',
  leafId: 'm3',
  epoch: 1,
  promptFingerprint: 'p',
  toolsetFingerprint: 't',
};

describe('P1 run context', () => {
  it('composes profile, manifest, negotiation and accounting into one snapshot', () => {
    const run = prepareP1Run({
      profile: builtinProfile('review')!,
      policy: { maxAuthority: 'read_only', allowedTools: ['read_file', 'write_file', 'web_search'] },
      session,
      model,
      requestedRoute: 'auto',
      requirements: {
        inputModalities: ['text'],
        requiresTools: true,
        requiresParallelTools: false,
        requiresStrictSchemas: false,
        requiresStructuredOutput: false,
        requiresToolSearch: false,
        requiresReasoning: false,
        requiresContinuation: false,
        requiresNativeCompaction: false,
        requiresStreaming: true,
        estimatedInputTokens: 2_000,
        outputReserveTokens: 2_000,
      },
      context: {
        limits: { inputTokens: 128_000, outputTokens: 16_000, contextTokens: 128_000 },
        reserveTokens: 8_000,
        sources: [
          { id: 'sys', kind: 'system', tokens: 1_000, method: 'estimated' },
          { id: 'tools', kind: 'tool-schemas', tokens: 3_000, method: 'estimated' },
          { id: 'hist', kind: 'history', tokens: 6_000, method: 'estimated' },
        ],
      },
      now: 1,
    });

    expect(run.effective.authority).toBe('read_only');
    expect(profileAllowsTool(run.effective, 'write_file')).toBe(false);
    expect(run.manifest.modelKey).toBe('openai/gpt-6-astra');
    expect(run.negotiation.ok).toBe(true);
    expect(run.accounting.totalTokens).toBe(10_000);
    expect(run.ready).toBe(true);
    expect(run.snapshot.route.requested).toBe('auto');
    expect(run.snapshot.route.physical).toBe('openai/gpt-6-astra');
    expect(run.snapshot.profileFingerprint).toHaveLength(16);
    expect(run.summary).toContain('Build'.length > 0 ? 'Review' : 'Review');
  });

  it('is not ready when a required feature is unverified', () => {
    const run = prepareP1Run({
      profile: builtinProfile('build')!,
      session,
      model,
      requirements: {
        inputModalities: ['text'],
        requiresTools: true,
        requiresParallelTools: true,
        requiresStrictSchemas: false,
        requiresStructuredOutput: false,
        requiresToolSearch: false,
        requiresReasoning: false,
        requiresContinuation: false,
        requiresNativeCompaction: false,
        requiresStreaming: true,
        estimatedInputTokens: 1_000,
        outputReserveTokens: 1_000,
      },
      context: {
        limits: { inputTokens: 100_000, outputTokens: 8_000, contextTokens: 100_000 },
        reserveTokens: 8_000,
        sources: [{ id: 'sys', kind: 'system', tokens: 1_000, method: 'exact' }],
      },
    });
    expect(run.negotiation.ok).toBe(false);
    expect(run.ready).toBe(false);
    expect(run.negotiation.blocking.join(' ')).toContain('parallelTools');
  });

  it('keeps a parent ceiling over a broader child in the composed run', () => {
    const parent = resolveProfile({ profile: builtinProfile('review')! });
    const run = prepareP1Run({
      profile: builtinProfile('build')!,
      parent,
      session,
      model,
      requirements: {
        inputModalities: ['text'], requiresTools: false, requiresParallelTools: false,
        requiresStrictSchemas: false, requiresStructuredOutput: false, requiresToolSearch: false,
        requiresReasoning: false, requiresContinuation: false, requiresNativeCompaction: false,
        requiresStreaming: true, estimatedInputTokens: 100, outputReserveTokens: 100,
      },
      context: {
        limits: { inputTokens: 64_000, outputTokens: 8_000, contextTokens: 64_000 },
        reserveTokens: 8_000,
        sources: [],
      },
    });
    expect(run.effective.authority).toBe('read_only');
  });
});
