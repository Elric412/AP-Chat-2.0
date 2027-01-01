import { describe, expect, it } from 'vitest';
import { allToolDefinitions, providerToolSchemas } from '../tools/registry';

/**
 * Provider conformance: the wire shapes a bad schema breaks.
 *
 * These are the invariants that have regressed before — duplicate tool names,
 * and a zero-argument schema serialized as an empty OBJECT that Gemini rejects.
 * They live in one suite so every adapter is held to the same contract.
 */
const definitions = allToolDefinitions();

function googleDeclarations(): Array<Record<string, unknown>> {
  const schemas = providerToolSchemas('google', definitions) ?? [];
  const wrapper = schemas[0] as { functionDeclarations?: Array<Record<string, unknown>> } | undefined;
  return wrapper?.functionDeclarations ?? [];
}

function namesOf(items: Array<Record<string, unknown>>, read: (item: Record<string, unknown>) => unknown): string[] {
  return items.map((item) => String(read(item) ?? ''));
}

describe('provider tool conformance', () => {
  it('offers no duplicate tool names to any provider', () => {
    const googleNames = namesOf(googleDeclarations(), (item) => item.name);
    const anthropicNames = namesOf(providerToolSchemas('anthropic', definitions) ?? [], (item) => item.name);
    const openaiNames = namesOf(
      providerToolSchemas('openai', definitions) ?? [],
      (item) => (item.function as Record<string, unknown> | undefined)?.name,
    );

    for (const names of [googleNames, anthropicNames, openaiNames]) {
      expect(names.length).toBeGreaterThan(0);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('never declares an empty OBJECT schema to Gemini', () => {
    for (const declaration of googleDeclarations()) {
      const parameters = declaration.parameters as Record<string, unknown> | undefined;
      if (!parameters) continue;
      const properties = parameters.properties as Record<string, unknown> | undefined;
      expect(properties, `tool ${String(declaration.name)} has parameters without properties`).toBeDefined();
      expect(Object.keys(properties ?? {}).length).toBeGreaterThan(0);
    }
  });

  it('omits the schema entirely for the zero-argument tools', () => {
    const byName = new Map(googleDeclarations().map((item) => [String(item.name), item]));
    for (const name of ['list_files', 'reset_sandbox']) {
      const declaration = byName.get(name);
      expect(declaration, `${name} must still be offered`).toBeDefined();
      expect(declaration).not.toHaveProperty('parameters');
    }
  });

  it('sends Gemini no JSON-Schema keywords it rejects', () => {
    const serialized = JSON.stringify(googleDeclarations());
    for (const keyword of ['$schema', '$id', 'additionalProperties', 'oneOf', 'anyOf', 'allOf', 'patternProperties']) {
      expect(serialized).not.toContain(`"${keyword}"`);
    }
  });

  it('gives Anthropic and OpenAI a concrete input schema for every tool', () => {
    for (const item of providerToolSchemas('anthropic', definitions) ?? []) {
      expect(typeof item.name).toBe('string');
      expect(typeof item.description).toBe('string');
      expect(typeof item.input_schema).toBe('object');
    }
    for (const item of providerToolSchemas('openai', definitions) ?? []) {
      const fn = item.function as Record<string, unknown>;
      expect(typeof fn.name).toBe('string');
      expect(typeof fn.parameters).toBe('object');
    }
  });
});
