import { describe, expect, it } from 'vitest';
import { allToolDefinitions, providerToolSchemas } from '../tools/registry';
import type { ProviderId } from '../types/models';

const PROVIDERS: ProviderId[] = [
  'openai', 'anthropic', 'google', 'mistral', 'groq', 'cohere',
  'together', 'ollama', 'kimi', 'openrouter', 'opencode',
];

describe('provider conformance matrix — all eleven adapters', () => {
  const defs = allToolDefinitions();

  for (const provider of PROVIDERS) {
    it(`${provider} produces a non-empty tool schema array`, () => {
      const schemas = providerToolSchemas(provider, defs);
      expect(Array.isArray(schemas)).toBe(true);
      expect((schemas ?? []).length).toBeGreaterThan(0);
    });

    it(`${provider} schema contains no duplicate tool names`, () => {
      const schemas = (providerToolSchemas(provider, defs) ?? []) as Array<Record<string, unknown>>;
      const names: string[] = [];
      for (const s of schemas) {
        if (provider === 'google') {
          const decls = (s as { functionDeclarations?: Array<Record<string, unknown>> }).functionDeclarations ?? [];
          for (const d of decls) names.push(String(d.name ?? ''));
        } else if (provider === 'openai' || provider === 'groq' || provider === 'together' || provider === 'ollama' || provider === 'openrouter' || provider === 'opencode' || provider === 'mistral' || provider === 'kimi') {
          const fn = s.function as Record<string, unknown> | undefined;
          names.push(String(fn?.name ?? s.name ?? ''));
        } else {
          names.push(String(s.name ?? ''));
        }
      }
      const filtered = names.filter((n) => n.length > 0);
      expect(new Set(filtered).size).toBe(filtered.length);
    });
  }
});
