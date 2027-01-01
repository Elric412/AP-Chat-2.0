import { afterEach, describe, expect, it } from 'vitest';
import {
  createDiagnosticSink,
  recordToolReliability,
  resetToolReliabilityForTests,
  setToolReliabilitySink,
  toolReliabilitySnapshot,
} from '../diagnostics/tool-reliability';
import type { DiagnosticCollector } from '../diagnostics/collector';

afterEach(() => {
  setToolReliabilitySink(null);
  resetToolReliabilityForTests();
});

describe('tool reliability telemetry', () => {
  it('counts validation, repair and rejection separately from execution', () => {
    recordToolReliability({ stage: 'validation', status: 'valid', tool: 'read_file', provider: 'openai', model: 'gpt-5' });
    recordToolReliability({ stage: 'validation', status: 'repaired', tool: 'read_file', provider: 'openai', model: 'gpt-5', rules: ['wrap_bare_string'] });
    recordToolReliability({ stage: 'validation', status: 'rejected', tool: 'read_file', provider: 'openai', model: 'gpt-5', categories: ['invalid_type'], refused: true });
    recordToolReliability({ stage: 'execution', status: 'succeeded', tool: 'read_file', provider: 'openai', model: 'gpt-5' });

    const snapshot = toolReliabilitySnapshot();
    expect(snapshot.valid).toBe(1);
    expect(snapshot.repaired).toBe(1);
    expect(snapshot.rejected).toBe(1);
    expect(snapshot.executedOk).toBe(1);
    expect(snapshot.byTool.read_file).toMatchObject({ valid: 1, repaired: 1, rejected: 1, executedOk: 1 });
    expect(snapshot.byProviderModel['openai/gpt-5']).toMatchObject({ valid: 1, repaired: 1, rejected: 1 });
    expect(snapshot.byRule.wrap_bare_string).toBe(1);
    expect(snapshot.byCategory.invalid_type).toBe(1);
  });

  it('tracks integrity mismatches, dedup hits and shell wake-ups', () => {
    recordToolReliability({ stage: 'integrity', status: 'mismatch', tool: 'write_file', refused: true });
    recordToolReliability({ stage: 'read', status: 'deduplicated', tool: 'read_file' });
    recordToolReliability({ stage: 'shell', status: 'woken', tool: 'shell_status' });
    const snapshot = toolReliabilitySnapshot();
    expect(snapshot.integrityMismatch).toBe(1);
    expect(snapshot.dedupHits).toBe(1);
    expect(snapshot.shellWakeups).toBe(1);
  });

  it('forwards events to the installed sink and survives a throwing sink', () => {
    const seen: string[] = [];
    setToolReliabilitySink((event) => seen.push(`${event.stage}:${event.status}`));
    recordToolReliability({ stage: 'validation', status: 'valid', tool: 'read_file' });
    expect(seen).toEqual(['validation:valid']);

    setToolReliabilitySink(() => { throw new Error('sink down'); });
    expect(() => recordToolReliability({ stage: 'validation', status: 'valid', tool: 'read_file' })).not.toThrow();
    expect(toolReliabilitySnapshot().valid).toBe(2);
  });

  it('writes a diagnostic record with dimensions only, never argument values', () => {
    const records: Array<Record<string, unknown>> = [];
    const collector = { record: (input: Record<string, unknown>) => { records.push(input); return null; } } as unknown as DiagnosticCollector;
    const sink = createDiagnosticSink(collector, { source: 'server' });
    sink({
      stage: 'validation',
      status: 'repaired',
      tool: 'write_file',
      provider: 'openai',
      model: 'gpt-5',
      surface: 'server',
      rules: ['wrap_bare_string'],
      categories: ['invalid_type'],
    });
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.event).toBe('tool.validation.repaired');
    expect(record.toolName).toBe('write_file');
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain('secret');
    expect((record.metadata as Record<string, unknown>).rules).toEqual(['wrap_bare_string']);
  });
});
