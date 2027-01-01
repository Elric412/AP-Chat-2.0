// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { providerToolSchemas } from '../tools/registry';
import { sanitizeGeminiSchema } from '../agent/native';
import type { ToolDefinition } from '../types/tools';

const definition: ToolDefinition = {
  name: 'write_file',
  description: 'Write a file',
  requiresApproval: false,
  sideEffect: 'filesystem',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path' },
      content: { type: 'string' },
      mode: { type: 'string', enum: ['text', 'binary'], default: 'text' },
    },
    required: ['path', 'content'],
  },
};

describe('provider schema projection — one canonical source', () => {
  it('gives each provider its own wire shape from the same definition', () => {
    const openai = providerToolSchemas('openai', [definition])!;
    expect(openai[0]).toMatchObject({ type: 'function', function: { name: 'write_file' } });

    const anthropic = providerToolSchemas('anthropic', [definition])!;
    expect(anthropic[0]).toMatchObject({ name: 'write_file' });
    expect(anthropic[0]).toHaveProperty('input_schema');

    const google = providerToolSchemas('google', [definition])!;
    const declarations = (google[0] as { functionDeclarations: Array<Record<string, unknown>> }).functionDeclarations;
    expect(declarations[0]?.name).toBe('write_file');
  });

  it('never rewrites the canonical definition it projects from', () => {
    const before = JSON.stringify(definition.parameters);
    providerToolSchemas('openai', [definition]);
    providerToolSchemas('anthropic', [definition]);
    providerToolSchemas('google', [definition]);
    expect(JSON.stringify(definition.parameters)).toBe(before);
  });

  it('strips keywords Gemini rejects instead of sending them', () => {
    const sanitized = sanitizeGeminiSchema(definition.parameters, 0) as Record<string, unknown>;
    const properties = sanitized.properties as Record<string, Record<string, unknown>>;
    expect(properties.mode && 'default' in properties.mode).toBe(false);
    expect('additionalProperties' in sanitized).toBe(false);
  });

  it('expresses a nullable type union for Gemini without dropping optionality', () => {
    const sanitized = sanitizeGeminiSchema({ type: 'object', properties: { note: { type: ['string', 'null'] } } }, 0) as Record<string, unknown>;
    const note = (sanitized.properties as Record<string, Record<string, unknown>>).note!;
    expect(note.type).toBe('string');
    expect(note.nullable).toBe(true);
  });

  it('deduplicates colliding tool names at the provider boundary', () => {
    const duplicate: ToolDefinition = { ...definition, description: 'second copy' };
    const openai = providerToolSchemas('openai', [definition, duplicate])!;
    expect(openai).toHaveLength(1);
    expect((openai[0] as { function: { description: string } }).function.description).toBe('Write a file');
  });
});
