// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  normalizeAndValidateToolCall,
  repairStatsSnapshot,
  resetRepairStatsForTests,
  type JsonSchema,
} from '../agent/validate';
import type { ToolDefinition } from '../types/tools';

function def(name: string, props: Record<string, JsonSchema>, required: string[]): ToolDefinition {
  return { name, description: `${name} test tool`, requiresApproval: false, parameters: { type: 'object', properties: props, required } } as ToolDefinition;
}
const readDef = def('read_file', { path: { type: 'string', description: 'File path' }, offset: { type: 'number' }, limit: { type: 'number' } }, ['path']);
const writeDef = def('write_file', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']);
const pkgsDef = def('install_package', { packages: { type: 'array', items: { type: 'string' } } }, ['packages']);
const codeDef = def('run_code', { language: { type: 'string', enum: ['python', 'javascript', 'typescript'] }, code: { type: 'string' } }, ['language', 'code']);
const editsDef = def('edit_file', { path: { type: 'string' }, edits: { type: 'array', items: { type: 'object', properties: { target: { type: 'string' }, replacement: { type: 'string' } }, required: ['target', 'replacement'] } } }, ['path', 'edits']);
const TOOLS = [readDef, writeDef, pkgsDef, codeDef, editsDef];

describe('validate-first repair engine', () => {
  it('returns valid input by reference, untouched', () => {
    resetRepairStatsForTests();
    const args = { path: 'a.ts', offset: 1 };
    const r = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: args }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.status).toBe('valid');
    expect(r.repairsApplied).toEqual([]);
    expect(r.canonicalCall.arguments).toBe(args);
    expect(repairStatsSnapshot().validUnchanged).toBeGreaterThan(0);
  });

  it('never rewrites valid JSON-shaped string content', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'write_file', arguments: { path: 'p.json', content: '{"a":1}' } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments.content).toBe('{"a":1}');
    expect(r.repairsApplied).toEqual([]);
  });

  it('A: omits optional null only, never required nullable omission', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a.ts', offset: null } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments).toEqual({ path: 'a.ts' });
    expect(r.repairsApplied.some((x) => x.includes('omit_optional_null'))).toBe(true);
    const bad = normalizeAndValidateToolCall({ toolName: 'write_file', arguments: { path: 'p.json', content: null } }, TOOLS);
    expect(bad.ok).toBe(false);
  });

  it('B: parses stringified array only for failing array field, before bare wrap', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: '["numpy"]' } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments.packages).toEqual(['numpy']);
    expect(r.canonicalCall.arguments.packages).not.toEqual(['["numpy"]']);
  });

  it('C: wraps single object only when item schema accepts it', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'edit_file', arguments: { path: 'a.ts', edits: { target: 'x', replacement: 'y' } } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments.edits).toEqual([{ target: 'x', replacement: 'y' }]);
    const bad = normalizeAndValidateToolCall({ toolName: 'edit_file', arguments: { path: 'a.ts', edits: { nope: 1 } } }, TOOLS);
    expect(bad.ok).toBe(false);
  });

  it('D: wraps bare string for string-array fields, rejects numbers', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: 'numpy' } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments.packages).toEqual(['numpy']);
    const bad = normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: 42 } }, TOOLS);
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toContain('packages');
  });

  it('E: repairs only degenerate markdown link on path-like fields', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: '[notes.md](notes.md)' } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments.path).toBe('notes.md');
    const spaced = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: '[notes.md]( notes . md)' } }, TOOLS);
    expect(spaced.canonicalCall.arguments.path ?? spaced.errors[0]).toBeDefined();
    const legitOnContent = normalizeAndValidateToolCall({ toolName: 'write_file', arguments: { path: 'x.md', content: '[notes.md](notes.md)' } }, TOOLS);
    expect(legitOnContent.ok).toBe(true);
    expect(legitOnContent.canonicalCall.arguments.content).toBe('[notes.md](notes.md)');
    expect(legitOnContent.repairsApplied).toEqual([]);
  });

  it('does not comma-split strings (spec forbids)', () => {
    const r = normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: 'a, b' } }, TOOLS);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments.packages).toEqual(['a, b']);
  });

  it('F: tool names — alias/casing ok, ambiguous refuses', () => {
    expect(normalizeAndValidateToolCall({ toolName: 'runCode', arguments: { language: 'python', code: '1' } }, TOOLS).ok).toBe(true);
    const ambTools = [def('read_file', { path: { type: 'string' } }, []), def('reed_file', { path: { type: 'string' } }, [])];
    const amb = normalizeAndValidateToolCall({ toolName: 'red_file', arguments: { path: 'x' } }, ambTools);
    // distance to both =1 -> ambiguous
    expect(amb.ok).toBe(false);
    expect(amb.errors.join(' ')).toMatch(/ambiguous/i);
  });

  it('keeps legacy safe coercions only after strict failure (enum alias, string->number)', () => {
    const e = normalizeAndValidateToolCall({ toolName: 'run_code', arguments: { language: 'py', code: 'print(1)' } }, TOOLS);
    expect(e.ok).toBe(true);
    expect(e.canonicalCall.arguments.language).toBe('python');
    const n = normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a.ts', offset: '5' } }, TOOLS);
    expect(n.ok).toBe(true);
    expect(n.canonicalCall.arguments.offset).toBe(5);
  });

  it('structured model-readable errors, no raw dump', () => {
    const bad = normalizeAndValidateToolCall({ toolName: 'write_file', arguments: { path: { dir: 'x' }, content: 'ok' } }, TOOLS);
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).not.toMatch(/ZodError/);
    expect(bad.errors.join(' ')).toContain('path');
    expect(bad.issues?.[0]?.category).toBe('invalid_path');
  });

  it('watchdog: idempotent — validating twice same result, no double wrap', () => {
    const once = normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: 'numpy' } }, TOOLS);
    const twice = normalizeAndValidateToolCall({ toolName: 'install_package', arguments: once.canonicalCall.arguments }, TOOLS);
    expect(twice.repairsApplied).toEqual([]);
    expect(twice.canonicalCall.arguments.packages).toEqual(['numpy']);
  });
});
