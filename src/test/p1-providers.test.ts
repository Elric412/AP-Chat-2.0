import { describe, expect, it } from 'vitest';
import { MODEL_REGISTRY } from '../constants/model-registry';
import type { ModelEntry } from '../types/models';
import { manifestFor, negotiateRequest, type RequestRequirements } from '../models/capabilities';
import {
  checkToolPairing,
  projectTranscript,
  type CanonicalTranscript,
  type TargetModel,
} from '../models/portability';

function entry(id: string): ModelEntry {
  const found = MODEL_REGISTRY.find((model) => model.id === id);
  if (!found) throw new Error(`missing model ${id}`);
  return found;
}

function requirements(overrides: Partial<RequestRequirements> = {}): RequestRequirements {
  return {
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
    estimatedInputTokens: 1_000,
    outputReserveTokens: 1_000,
    ...overrides,
  };
}

describe('provider capability manifests', () => {
  it('keeps undeclared features unknown instead of assuming support', () => {
    const manifest = manifestFor(entry('gpt-6-astra'));
    expect(manifest.parallelTools.value).toBe('unknown');
    expect(manifest.toolSearch.value).toBe('unknown');
    expect(manifest.nativeCompaction.value).toBe('unknown');
    expect(manifest.tools.value).toBe('supported');
    expect(manifest.modalities.input.image.value).toBe('supported');
  });

  it('blocks an unverified required feature, then accepts an explicit degradation', () => {
    const manifest = manifestFor(entry('gpt-6-astra'));
    const blocked = negotiateRequest(manifest, requirements({ requiresToolSearch: true }));
    expect(blocked.ok).toBe(false);
    expect(blocked.blocking.join(' ')).toContain('toolSearch is unverified');

    const degraded = negotiateRequest(manifest, requirements({ requiresToolSearch: true }), {
      acceptDegradations: ['local-tool-discovery'],
    });
    expect(degraded.ok).toBe(true);
    expect(degraded.degradations).toEqual(['local-tool-discovery']);
  });

  it('rejects an unsupported modality before the request is sent', () => {
    const manifest = manifestFor(entry('gpt-6-astra'));
    const audio = negotiateRequest(manifest, requirements({ inputModalities: ['text', 'audio'] }));
    expect(audio.ok).toBe(false);
    expect(audio.blocking.join(' ')).toContain('audio');
  });

  it('checks the declared window against input plus reserve', () => {
    const base = manifestFor(entry('gpt-6-astra'));
    const small = {
      ...base,
      contextInputTokens: { value: 'supported' as const, source: 'advertised' as const, note: 'limit:5000' },
    };
    const result = negotiateRequest(small, requirements({ estimatedInputTokens: 4_500, outputReserveTokens: 1_000 }));
    expect(result.fitsWindow).toBe(false);
    expect(result.blocking.join(' ')).toContain('limit');
  });
});

describe('session portability', () => {
  const target: TargetModel = {
    providerId: 'anthropic',
    modelId: 'claude-opus-4.8',
    family: 'Claude',
    api: 'anthropic-messages',
    inputModalities: ['text', 'image'],
  };

  const transcript: CanonicalTranscript = {
    usage: { inputTokens: 100, outputTokens: 20 },
    messages: [
      {
        id: 'u1',
        role: 'user',
        blocks: [{ type: 'text', text: 'look at this' }, { type: 'image', ref: 'img1', mimeType: 'image/png' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        producedBy: { providerId: 'google', modelId: 'gemini-3-pro', api: 'gemini' },
        blocks: [
          { type: 'text', text: 'checking' },
          { type: 'tool-call', callId: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' },
        ],
        opaque: [{
          providerId: 'google',
          modelFamily: 'Gemini',
          api: 'gemini',
          kind: 'thought-signature',
          payload: 'opaque-signature',
          compatibility: 'same-model',
        }],
      },
      {
        id: 't1',
        role: 'tool',
        blocks: [{ type: 'tool-result', callId: 'c1', name: 'read_file', output: 'ok', isError: false }],
      },
    ],
  };

  it('excludes incompatible provider state and keeps visible content', () => {
    const projection = projectTranscript(transcript, target);
    expect(projection.retainedOpaque).toHaveLength(0);
    expect(projection.excludedOpaque).toHaveLength(1);
    expect(projection.messages[1].blocks.some((block) => block.type === 'tool-call')).toBe(true);
    expect(projection.notices.join(' ')).toContain('excluded');
    expect(checkToolPairing(projection.messages).ok).toBe(true);
  });

  it('keeps same-model opaque state for a valid continuation', () => {
    const sameProvider = { ...target, providerId: 'google' as const, modelId: 'gemini-3-pro', family: 'Gemini', api: 'gemini' };
    const projection = projectTranscript(transcript, sameProvider);
    expect(projection.retainedOpaque).toHaveLength(1);
  });

  it('reports a multimodal loss instead of silently dropping it', () => {
    const textOnly = { ...target, inputModalities: ['text'] as const };
    const projection = projectTranscript(transcript, textOnly);
    expect(projection.losses.join(' ')).toContain('image');
    expect(projection.messages[0].blocks).toHaveLength(1);
  });

  it('flags an unpaired tool result', () => {
    const broken = { ...transcript, messages: transcript.messages.filter((message) => message.role !== 'assistant') };
    expect(checkToolPairing(broken.messages).ok).toBe(false);
  });
});
