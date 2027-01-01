import { describe, expect, it } from 'vitest';
import { captureIntent, digestValue, isContentBearingField, verifyIntent } from '../agent/intent-integrity';

describe('intent-to-execution correspondence', () => {
  it('accepts a payload that is byte-identical to the canonical call', () => {
    const args = { command: 'python3 -c "print(1)"', timezone: 'UTC' };
    const check = verifyIntent(captureIntent('run_shell', args), { toolName: 'run_shell', arguments: { ...args } });
    expect(check.ok).toBe(true);
    expect(check.mismatches).toEqual([]);
  });

  it('detects a changed content-bearing value', () => {
    const check = verifyIntent(
      captureIntent('write_file', { path: 'a.txt', content: 'line one\nline two' }),
      { toolName: 'write_file', arguments: { path: 'a.txt', content: 'line one' } },
    );
    expect(check.ok).toBe(false);
    expect(check.mismatches).toEqual([{ field: 'content', kind: 'field_mutated' }]);
    expect(check.message).toContain('intent_execution_mismatch');
  });

  it('detects whitespace-only drift, which a trim would hide', () => {
    const check = verifyIntent(
      captureIntent('run_code', { code: 'value = 1\n' }),
      { toolName: 'run_code', arguments: { code: 'value = 1' } },
    );
    expect(check.ok).toBe(false);
  });

  it('reports a swapped tool and added or removed fields', () => {
    const envelope = captureIntent('read_file', { path: 'a.ts' });
    const swapped = verifyIntent(envelope, { toolName: 'write_file', arguments: { path: 'a.ts' } });
    expect(swapped.mismatches.map((m) => m.kind)).toContain('tool_changed');

    const missing = verifyIntent(envelope, { toolName: 'read_file', arguments: {} });
    expect(missing.mismatches).toEqual([{ field: 'path', kind: 'field_removed' }]);

    const added = verifyIntent(envelope, { toolName: 'read_file', arguments: { path: 'a.ts', via: 'symlink' } });
    expect(added.mismatches).toEqual([{ field: 'via', kind: 'field_added' }]);
  });

  it('allows only declared transformations, and still requires the field', () => {
    const envelope = captureIntent('read_file', { path: '/sandbox/a.ts' });
    const declared = verifyIntent(
      envelope,
      { toolName: 'read_file', arguments: { path: 'a.ts' } },
      { declaredTransformations: ['path'] },
    );
    expect(declared.ok).toBe(true);

    const dropped = verifyIntent(
      envelope,
      { toolName: 'read_file', arguments: {} },
      { declaredTransformations: ['path'] },
    );
    expect(dropped.ok).toBe(false);
    expect(dropped.mismatches).toEqual([{ field: 'path', kind: 'field_removed' }]);
  });

  it('keeps content-bearing field identification stable', () => {
    expect(isContentBearingField('content')).toBe(true);
    expect(isContentBearingField('COMMAND')).toBe(true);
    expect(isContentBearingField('urgency')).toBe(false);
    expect(digestValue('abc')).toEqual(digestValue('abc'));
    expect(digestValue('abc').digest).not.toBe(digestValue('abd').digest);
    expect(digestValue('é').length).toBe(1);
  });
});
