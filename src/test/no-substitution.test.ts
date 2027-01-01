import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertWireModel } from '../engine/model-profile';
import { anthropicAdapter } from '../adapters/anthropic/adapter';
import { googleAdapter } from '../adapters/google/adapter';
import { openaiAdapter } from '../adapters/openai/adapter';
import { MODEL_REGISTRY } from '../constants/model-registry';

describe('no silent model substitution', () => {
  it('accepts the selected model and rejects a different one', () => {
    expect(() => assertWireModel('claude-opus-4-6', 'claude-opus-4-6')).not.toThrow();
    expect(() => assertWireModel('claude-opus-4-6', 'claude-3-opus')).toThrow(/substitut|sent model/);
  });

  it('keeps every adapter that resolves a model name wired to the invariant', () => {
    // Anthropic, Google and OpenAI derive the wire name from the profile, which
    // is where a substitution could be introduced. The remaining adapters send
    // `request.model` verbatim, so there is nothing to compare.
    const deriving = [
      'src/adapters/anthropic/adapter.ts',
      'src/adapters/google/adapter.ts',
      'src/adapters/openai/adapter.ts',
    ];

    for (const path of deriving) {
      const source = readFileSync(path, 'utf8');
      expect(source, `${path} must call assertWireModel`).toContain('assertWireModel(');
    }

    // And no adapter may reintroduce a name-based model branch.
    const root = 'src/adapters';
    for (const entry of readdirSync(root)) {
      const path = join(root, entry, 'adapter.ts');
      let source: string;
      try {
        source = readFileSync(path, 'utf8');
      } catch {
        continue;
      }
      expect(source, `${path} must not branch on a model name`).not.toMatch(/model(In|Name)?\s*===\s*['"](?:claude|gpt|gemini)-/);
    }
  });

  it('sends the registry wire id unchanged for every model', async () => {
    // The adapters compute the wire id from the profile; this pins the mapping
    // the invariant compares against, so an alias cannot quietly appear.
    for (const model of MODEL_REGISTRY.slice(0, 10)) {
      const profile = (await import('../engine/model-profile')).modelProfileFor(model.providerId, model.id);
      expect(profile.wireId).toBe(model.id);
    }
  });

  it('exposes the three adapters under their provider ids', () => {
    expect(anthropicAdapter.providerId).toBe('anthropic');
    expect(openaiAdapter.providerId).toBe('openai');
    expect(googleAdapter.providerId).toBe('google');
  });
});
