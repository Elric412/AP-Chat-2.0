// @vitest-environment jsdom
/**
 * Deterministic reliability corpus.
 *
 * One table of adversarial calls, each mapped to the invariant it protects. It
 * is deliberately small and readable: the point is to make a regression in one
 * guarantee fail by name, not to re-test every rule in depth.
 */
import { describe, expect, it } from 'vitest';
import { normalizeAndValidateToolCall, type JsonSchema } from '../agent/validate';
import type { ToolDefinition } from '../types/tools';

function def(name: string, props: Record<string, JsonSchema>, required: string[], sideEffect: ToolDefinition['sideEffect'] = 'none'): ToolDefinition {
  return { name, description: `${name} corpus tool`, requiresApproval: false, sideEffect, parameters: { type: 'object', properties: props, required } };
}

const TOOLS: ToolDefinition[] = [
  def('read_file', { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' }, note: { type: 'string', nullable: true } }, ['path']),
  def('write_file', { path: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' }, expected_revision: { type: 'string' } }, ['path', 'content'], 'filesystem'),
  def('run_shell', { command: { type: 'string' } }, ['command'], 'process'),
  def('web_search', { query: { type: 'string' }, queries: { type: 'array', items: { type: 'string' } } }, []),
];

const validCalls: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
  { name: 'bash command with quotes and operators', tool: 'run_shell', args: { command: 'cat "a b.txt"' } },
  { name: 'code with trailing newline', tool: 'write_file', args: { path: 'a.py', content: 'x = 1\n' } },
  { name: 'json-shaped file content', tool: 'write_file', args: { path: 'p.json', content: '{"a":1}' } },
  { name: 'unicode path', tool: 'read_file', args: { path: 'données/naïve.md' } },
  { name: 'significantly spaced content', tool: 'write_file', args: { path: 's.txt', content: '  a\n\n b  ' } },
  { name: 'nullable field set to null', tool: 'read_file', args: { path: 'a', note: null } },
];

describe('reliability corpus — valid calls are sacred', () => {
  for (const entry of validCalls) {
    it(`executes unchanged: ${entry.name}`, () => {
      const result = normalizeAndValidateToolCall({ toolName: entry.tool, arguments: entry.args }, TOOLS);
      expect(result.ok).toBe(true);
      expect(result.status).toBe('valid');
      expect(result.repairsApplied).toEqual([]);
      expect(result.canonicalCall.arguments).toBe(entry.args);
    });
  }
});

describe('reliability corpus — repair never changes the operation', () => {
  it('does not turn a shell command into something else', () => {
    const result = normalizeAndValidateToolCall({ toolName: 'run_shell', arguments: { cmd: 'ls  -la  ' } }, TOOLS);
    expect(result.ok).toBe(true);
    expect(result.canonicalCall.arguments.command).toBe('ls  -la  ');
  });

  it('rejects rather than guesses when a name is close to a side-effecting tool', () => {
    const result = normalizeAndValidateToolCall({ toolName: 'writ_fil', arguments: { path: 'a', content: 'b' } }, TOOLS);
    expect(result.ok).toBe(false);
  });

  it('never invents a value for a missing required argument', () => {
    const result = normalizeAndValidateToolCall({ toolName: 'write_file', arguments: { path: 'a' } }, TOOLS);
    expect(result.ok).toBe(false);
    expect(result.canonicalCall.arguments.content).toBeUndefined();
  });

  it('is deterministic: the same input gives the same output twice', () => {
    const input = { toolName: 'read_file', arguments: { path: '[a.md](a.md)', offset: '2' } };
    const first = normalizeAndValidateToolCall(input, TOOLS);
    const second = normalizeAndValidateToolCall(input, TOOLS);
    expect(second.canonicalCall.arguments).toEqual(first.canonicalCall.arguments);
    expect(second.repairsApplied).toEqual(first.repairsApplied);
  });

  it('keeps an explicitly nullable value and omits a merely optional one', () => {
    const keep = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a', note: null } }, TOOLS);
    expect(keep.canonicalCall.arguments.note).toBeNull();
    const omit = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a', limit: null } }, TOOLS);
    expect('limit' in omit.canonicalCall.arguments).toBe(false);
  });

  it('refuses an inexact integer instead of rounding it', () => {
    const result = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a', offset: '3.5' } }, TOOLS);
    expect(result.ok).toBe(false);
  });

  it('reports an unknown tool with the available names, not a guess', () => {
    const result = normalizeAndValidateToolCall({ toolName: 'teleport_user', arguments: {} }, TOOLS);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('rejected_unknown_tool');
    expect(result.errors[0]).toContain('Available tools');
  });
});
