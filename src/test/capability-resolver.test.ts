import { describe, expect, it } from 'vitest';
import {
  candidateTable,
  expandCandidates,
  renderToolCard,
  resolveCandidate,
  resolveCapabilities,
} from '../tools/capability-resolver';
import { getToolContract } from '../tools/tool-contract';

const BOTH_GATES = { webSearchEnabled: true, sandboxEnabled: true, memoryEnabled: true } as const;

describe('capability resolution', () => {
  it('filters by gate before ranking and reports the runtime reason', () => {
    const result = resolveCapabilities({
      intent: 'search the web for today’s news',
      eligibility: { webSearchEnabled: false, sandboxEnabled: true },
    });
    const names = result.candidates.map((candidate) => candidate.toolName);
    expect(names).not.toContain('web_search');
    const excluded = result.excluded.find((entry) => entry.name === 'web_search');
    expect(excluded?.available).toBe(false);
    expect(excluded?.reason).toBe('Web search is off for this run.');
  });

  it('ranks the tool the request actually describes first', () => {
    const result = resolveCapabilities({
      intent: 'search the web and read a page about rust async runtimes',
      eligibility: { ...BOTH_GATES },
    });
    expect(result.candidates[0]?.toolName).toBe('web_search');
  });

  it('keeps every candidate bound to an immutable contract hash', () => {
    const result = resolveCapabilities({ intent: 'write a file', eligibility: { ...BOTH_GATES } });
    expect(result.candidates.length).toBeGreaterThan(0);
    for (const candidate of result.candidates) {
      const contract = getToolContract(candidate.toolName);
      expect(contract?.contractHash).toBe(candidate.contractHash);
      expect(contract?.id).toBe(candidate.contractId);
    }
  });

  it('is deterministic: the same request yields the same table hash and ids', () => {
    const request = { intent: 'run some python', eligibility: { ...BOTH_GATES } };
    const first = resolveCapabilities(request);
    const second = resolveCapabilities(request);
    expect(first.tableHash).toBe(second.tableHash);
    expect(first.candidates.map((candidate) => candidate.candidateId))
      .toEqual(second.candidates.map((candidate) => candidate.candidateId));
  });

  it('respects the limit and exposes the remainder for discovery', () => {
    const result = resolveCapabilities({ intent: 'analyse a csv file', eligibility: { ...BOTH_GATES }, limit: 3 });
    expect(result.candidates).toHaveLength(3);
    expect(result.rankedOut.length).toBeGreaterThan(0);
    expect(result.outcome).toBe('candidates');

    const expanded = expandCandidates(result, 2);
    const offered = new Set(result.candidates.map((candidate) => candidate.toolName));
    const added = expanded.candidates.slice(result.candidates.length);
    expect(added.length).toBeGreaterThan(0);
    for (const candidate of added) expect(offered.has(candidate.toolName)).toBe(false);
  });

  it('honours an explicit allowlist as a hard constraint', () => {
    const result = resolveCapabilities({
      intent: 'search and run code',
      eligibility: { ...BOTH_GATES, allow: ['write_file'] },
    });
    expect(result.candidates.map((candidate) => candidate.toolName)).toEqual(['write_file']);
    expect(result.constraints).toContain('allowlist');
  });

  it('does not suppress a cold-start tool with no observations', () => {
    const cold = resolveCapabilities({
      intent: 'write a file to disk',
      eligibility: { ...BOTH_GATES },
      experience: [{ toolName: 'write_file', verifiedRuns: 0, failedRuns: 0 }],
    });
    const warm = resolveCapabilities({
      intent: 'write a file to disk',
      eligibility: { ...BOTH_GATES },
      experience: [{ toolName: 'write_file', verifiedRuns: 10, failedRuns: 0 }],
    });
    const coldScore = cold.candidates.find((candidate) => candidate.toolName === 'write_file')?.score ?? 0;
    const warmScore = warm.candidates.find((candidate) => candidate.toolName === 'write_file')?.score ?? 0;
    expect(coldScore).toBeGreaterThan(0);
    expect(warmScore).toBeGreaterThan(coldScore);
  });

  it('requires enough observations before reliability moves the ranking', () => {
    const thin = resolveCapabilities({
      intent: 'run code',
      eligibility: { ...BOTH_GATES },
      experience: [{ toolName: 'run_code', verifiedRuns: 1, failedRuns: 1 }],
    });
    const runCode = thin.candidates.find((candidate) => candidate.toolName === 'run_code');
    expect(runCode?.reasons.join(' ')).not.toContain('verified runs');
  });

  it('renders progressive disclosure levels from the same contract', () => {
    const contract = getToolContract('write_file');
    expect(contract).toBeTruthy();
    const l0 = renderToolCard(contract!, 'L0');
    const l1 = renderToolCard(contract!, 'L1');
    const l2 = renderToolCard(contract!, 'L2');
    expect(l0.split('\n')).toHaveLength(1);
    expect(l1).toContain('path: string (required)');
    expect(l1).not.toContain('input schema:');
    expect(l2).toContain('input schema:');
    expect(l2.length).toBeGreaterThan(l1.length);
  });

  it('resolves a candidate id only against the table the model saw', () => {
    const result = resolveCapabilities({ intent: 'search the web', eligibility: { ...BOTH_GATES } });
    const table = candidateTable(result);
    const first = table.candidates[0];
    expect(resolveCandidate(table, first.candidateId)?.toolName).toBe(first.toolName);
    expect(resolveCandidate(table, 'c99')).toBeNull();
    expect(resolveCandidate(table, first.candidateId, 'a-different-table-hash')).toBeNull();
  });

  it('offers only ungated tools when every gate is closed', () => {
    const result = resolveCapabilities({
      intent: 'run a script',
      eligibility: { webSearchEnabled: false, sandboxEnabled: false, memoryEnabled: false },
    });
    const names = result.candidates.map((candidate) => candidate.toolName);
    expect(names).not.toContain('run_code');
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('write_file');
    // A gated tool must never appear: an ungated tool may.
    for (const candidate of result.candidates) {
      expect(getToolContract(candidate.toolName)?.security.gate).toBe('none');
    }
  });

  it('reports no eligible capability when the run has no tools at all', () => {
    const result = resolveCapabilities({
      intent: 'run a script',
      eligibility: { webSearchEnabled: false, sandboxEnabled: false, allow: [] },
    });
    expect(result.outcome).toBe('no_eligible_capability');
    expect(result.candidates).toEqual([]);
  });
});
