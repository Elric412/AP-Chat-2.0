// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  coerceScalar,
  normalizeAndValidateToolCall,
  normalizeArgumentKeys,
  parseStrictNumber,
  validateToolArguments,
  REPAIR_CATALOGUE_VERSION,
  type JsonSchema,
} from '../agent/validate';
import type { ToolDefinition } from '../types/tools';

function def(
  name: string,
  props: Record<string, JsonSchema>,
  required: string[],
  extra: Partial<ToolDefinition> = {},
): ToolDefinition {
  return { name, description: `${name} test tool`, requiresApproval: false, parameters: { type: 'object', properties: props, required }, ...extra } as ToolDefinition;
}

const readDef = def('read_file', { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, ['path'], { sideEffect: 'none' });
const writeDef = def('write_file', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content'], { sideEffect: 'filesystem' });
const helperDef = def('read_dir', { path: { type: 'string' }, note: { type: 'string', nullable: true } }, ['path']);
const TOOLS = [readDef, writeDef, helperDef];

describe('repair catalogue v2 — narrow, evidence-driven coercions', () => {
  it('is versioned', () => {
    expect(REPAIR_CATALOGUE_VERSION).toBe('tool-repair/2');
  });

  it('accepts only strict numeric literals (no hex, no Infinity, no trailing text)', () => {
    expect(parseStrictNumber('42', true)).toBe(42);
    expect(parseStrictNumber(' -7 ', true)).toBe(-7);
    expect(parseStrictNumber('0x10', true)).toBeNull();
    expect(parseStrictNumber('2abc', true)).toBeNull();
    expect(parseStrictNumber('Infinity', false)).toBeNull();
    expect(parseStrictNumber('', false)).toBeNull();
    expect(parseStrictNumber('1.5', true)).toBeNull();
  });

  it('never truncates a fractional number into an integer field', () => {
    expect(coerceScalar(1.5, { type: 'integer' }).value).toBe(1.5);
    expect(coerceScalar('42.7', { type: 'integer' }).value).toBe('42.7');
    const integerDef = def('read_range', { path: { type: 'string' }, offset: { type: 'integer' } }, ['path']);
    const rejected = normalizeAndValidateToolCall({ toolName: 'read_range', arguments: { path: 'a.ts', offset: 1.5 } }, [integerDef]);
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.join(' ')).toContain('offset');
  });

  it('does not coerce booleans or one-element arrays into numbers', () => {
    expect(coerceScalar(true, { type: 'integer' }).value).toBe(true);
    expect(coerceScalar([5], { type: 'number' }).value).toEqual([5]);
    const r = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a.ts', offset: [5] } }, TOOLS);
    expect(r.ok).toBe(false);
  });

  it('never serializes an object into a content-bearing field', () => {
    for (const field of ['content', 'code', 'command', 'path', 'url']) {
      const result = coerceScalar({ a: 1 }, { type: 'string' }, field);
      expect(result.value, field).toEqual({ a: 1 });
      expect(result.repairs, field).toEqual([]);
    }
    // A non-operational field may still be rendered as text.
    expect(coerceScalar({ a: 1 }, { type: 'string' }, 'note').value).toBe('{\n  "a": 1\n}');
  });

  it('keeps valid arguments by reference, including JSON-looking file content', () => {
    const args = { path: 'p.json', content: '{"a": 1}' };
    const r = normalizeAndValidateToolCall({ toolName: 'write_file', arguments: args }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments).toBe(args);
    expect(r.repairsApplied).toEqual([]);
  });

  it('honours nullable: null is kept where declared, omitted where only optional', () => {
    const keep = normalizeAndValidateToolCall({ toolName: 'read_dir', arguments: { path: 'src', note: null } }, TOOLS);
    expect(keep.ok).toBe(true);
    expect(keep.canonicalCall.arguments.note).toBeNull();
    const omit = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a.ts', offset: null } }, TOOLS);
    expect(omit.ok).toBe(true);
    expect('offset' in omit.canonicalCall.arguments).toBe(false);
    expect(omit.repairsApplied.some((rule) => rule.startsWith('omit_optional_null'))).toBe(true);
  });

  it('rejects two different values for one slot instead of choosing silently', () => {
    const { conflicts } = normalizeArgumentKeys({ query: 'kept', q: 'different' }, {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    });
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]).toContain('Conflicting values for "query"');

    const example = def('web_search', { query: { type: 'string' } }, ['query']);
    const outcome = normalizeAndValidateToolCall({ toolName: 'web_search', arguments: { query: 'a', q: 'b' } }, [example]);
    expect(outcome.ok).toBe(false);
    expect(outcome.errorCategory).toBe('semantic');

    // Same value twice is one argument, dropped with a recorded note.
    const duplicate = normalizeAndValidateToolCall({ toolName: 'web_search', arguments: { query: 'a', q: 'a' } }, [example]);
    expect(duplicate.ok).toBe(true);
    expect(duplicate.canonicalCall.arguments).toEqual({ query: 'a' });
  });

  it('refuses a fuzzy tool name for a tool that changes state', () => {
    const fuzzyWrite = normalizeAndValidateToolCall({ toolName: 'writ_file', arguments: { path: 'a', content: 'b' } }, TOOLS);
    expect(fuzzyWrite.ok).toBe(false);
    expect(fuzzyWrite.errors.join(' ')).toMatch(/exact name/i);

    const fuzzyRead = normalizeAndValidateToolCall({ toolName: 'read_fil', arguments: { path: 'a' } }, TOOLS);
    expect(fuzzyRead.ok).toBe(true);
    expect(fuzzyRead.canonicalCall.toolName).toBe('read_file');
  });

  it('enforces declared length, range and item limits', () => {
    const limited = def('check_limits', {
      name: { type: 'string', minLength: 3, maxLength: 5 },
      count: { type: 'number', minimum: 1, maximum: 10 },
      items: { type: 'array', items: { type: 'string' }, minItems: 2 },
    }, ['name', 'count', 'items']);
    expect(validateToolArguments(limited, { name: 'ab', count: 1, items: ['a', 'b'] }).ok).toBe(false);
    expect(validateToolArguments(limited, { name: 'abc', count: 0, items: ['a', 'b'] }).ok).toBe(false);
    expect(validateToolArguments(limited, { name: 'abc', count: 1, items: ['a'] }).ok).toBe(false);
    expect(validateToolArguments(limited, { name: 'abc', count: 1, items: ['a', 'b'] }).ok).toBe(true);
  });

  it('repair order is idempotent: a repaired call validates unchanged the second time', () => {
    const once = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: '[a.md](a.md)', offset: '3' } }, TOOLS);
    expect(once.ok).toBe(true);
    const twice = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: once.canonicalCall.arguments }, TOOLS);
    expect(twice.ok).toBe(true);
    expect(twice.repairsApplied).toEqual([]);
    expect(twice.canonicalCall.arguments).toEqual(once.canonicalCall.arguments);
  });
});
