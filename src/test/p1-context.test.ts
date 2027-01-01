import { describe, expect, it } from 'vitest';
import {
  accountContext,
  diagnosePressure,
  shouldPrepareCompaction,
  usableWindow,
  CONSERVATIVE_UNKNOWN_SOURCE_TOKENS,
  type ContextSource,
} from '../context/accounting';
import {
  checkSummaryIntegrity,
  isThrashing,
  overflowRecovery,
  parseCompactionSummary,
  renderCompactionNote,
  validateCandidate,
  type CompactionCandidate,
  type CompactionContextState,
  type CompactionSummary,
} from '../context/compaction';

const state: CompactionContextState = {
  sessionId: 's1',
  branchId: 'b1',
  leafId: 'm9',
  epoch: 3,
  promptFingerprint: 'p1',
  toolsetFingerprint: 't1',
  workspaceRevision: 'r1',
};

function summary(): CompactionSummary {
  return parseCompactionSummary({
    schemaVersion: 1,
    objective: 'Add a retry to the fetch helper',
    acceptanceCriteria: ['retries once on 5xx'],
    constraints: ['do not change the public signature'],
    decisions: [{ decision: 'reuse backoff util', rationale: 'already tested' }],
    verifiedFacts: [{ fact: 'the helper lives in fetch.ts', evidence: ['fetch.ts'] }],
    unverified: [{ claim: 'the flaky test is caused by timing', confidence: 'low' }],
    completedWork: ['read fetch.ts'],
    verification: [{ check: 'unit suite', status: 'unverified' }],
    activeWork: ['editing fetch.ts'],
    pendingOperations: [{ id: 'op-1', description: 'open PR', state: 'awaiting-approval' }],
    files: ['fetch.ts'],
    artifacts: [],
    failedApproaches: ['global retry wrapper'],
    nextActions: ['run the unit suite'],
  });
}

const sources: ContextSource[] = [
  { id: 'sys', kind: 'system', tokens: 2000, method: 'exact' },
  { id: 'tools', kind: 'tool-schemas', tokens: 8000, method: 'estimated' },
  { id: 'hist', kind: 'history', tokens: 20000, method: 'estimated' },
  { id: 'img', kind: 'multimodal', tokens: 0, method: 'unknown' },
];

describe('context accounting', () => {
  it('subtracts the reserve and safety margin from the tightest limit', () => {
    const window = usableWindow({ inputTokens: 100_000, outputTokens: 8_000, contextTokens: 90_000 }, 10_000, 0.05);
    expect(window).toBe(90_000 - 10_000 - 4_500);
  });

  it('reports unknown multimodal cost instead of treating it as zero', () => {
    const accounting = accountContext({
      sessionId: 's1', branchId: 'b1', leafId: 'm9', epoch: 3, modelKey: 'openai/gpt',
      limits: { inputTokens: 128_000, outputTokens: 8_000, contextTokens: 128_000 },
      sources, reserveTokens: 8_000, promptFingerprint: 'p1', toolsetFingerprint: 't1',
    });
    // The unknown modality is charged the conservative floor, never zero.
    expect(accounting.totalTokens).toBe(30_000 + CONSERVATIVE_UNKNOWN_SOURCE_TOKENS);
    expect(accounting.totalMethod).toBe('unknown');
    expect(accounting.warnings.join(' ')).toContain('conservative');
  });

  it('does not add cache-read tokens to billed input', () => {
    const accounting = accountContext({
      sessionId: 's1', branchId: 'b1', leafId: 'm9', epoch: 3, modelKey: 'openai/gpt',
      limits: { inputTokens: 128_000, outputTokens: 8_000, contextTokens: null },
      sources, reserveTokens: 8_000,
      reportedUsage: { inputTokens: 30_000, outputTokens: 500, cacheReadTokens: 20_000 },
      promptFingerprint: 'p1', toolsetFingerprint: 't1',
    });
    expect(accounting.reportedUsage?.inputTokens).toBe(30_000);
    expect(accounting.byKind.history).toBe(20_000);
  });

  it('diagnoses a fixed-prefix overflow as a disclosure problem', () => {
    const accounting = accountContext({
      sessionId: 's1', branchId: 'b1', leafId: 'm9', epoch: 3, modelKey: 'small',
      limits: { inputTokens: 10_000, outputTokens: 2_000, contextTokens: null },
      sources: [
        { id: 'sys', kind: 'system', tokens: 2_000, method: 'exact' },
        { id: 'tools', kind: 'tool-schemas', tokens: 4_000, method: 'exact' },
        { id: 'hist', kind: 'history', tokens: 3_000, method: 'estimated' },
      ],
      reserveTokens: 2_000, safetyFraction: 0,
      promptFingerprint: 'p1', toolsetFingerprint: 't1',
    });
    expect(diagnosePressure(accounting).kind).toBe('fixed-prefix');
    expect(shouldPrepareCompaction(accounting, 0.5)).toBe(true);
  });
});

describe('compaction candidates', () => {
  const candidate: CompactionCandidate = {
    id: 'c1', preparedAt: 10, state, modelKey: 'openai/gpt', summary: summary(),
    summaryTokens: 900, coveredThroughEntryId: 'm9',
  };

  it('accepts a matching candidate and rejects a moved branch or epoch', () => {
    expect(validateCandidate(candidate, state).valid).toBe(true);
    expect(validateCandidate(candidate, { ...state, branchId: 'b2' }).reasons).toContain('branch changed');
    expect(validateCandidate(candidate, { ...state, epoch: 4 }).reasons).toContain('context epoch changed');
    expect(validateCandidate(candidate, { ...state, toolsetFingerprint: 't2' }).reasons).toContain('toolset changed');
  });

  it('allows growth past the prepared leaf only when it is the same path', () => {
    const grown = { ...state, leafId: 'm12' };
    expect(validateCandidate(candidate, grown, () => true).valid).toBe(true);
    expect(validateCandidate(candidate, grown, () => false).reasons).toContain('a different branch is active');
  });

  it('rejects a summary that loses a pending operation or upgrades a failed check', () => {
    const lostPending = checkSummaryIntegrity(summary(), { pendingOperationIds: ['op-1', 'op-2'] });
    expect(lostPending.ok).toBe(false);
    expect(lostPending.issues.join(' ')).toContain('op-2');

    const upgraded = checkSummaryIntegrity(
      { ...summary(), verification: [{ check: 'unit suite', status: 'passed' }] },
      { failedChecks: ['unit suite'] },
    );
    expect(upgraded.issues.join(' ')).toContain('failed but the summary calls it passed');
  });

  it('keeps the unverified claim and the unknown outcome visible in the note', () => {
    const note = renderCompactionNote(summary());
    expect(note).toContain('confidence: low');
    expect(note).toContain('awaiting-approval');
    expect(note).toContain('generated summary');
  });

  it('retries an overflow once and then fails truthfully', () => {
    expect(overflowRecovery({ alreadyCompacted: false, headroomAfterCompaction: 500 }).kind).toBe('compact-and-retry');
    expect(overflowRecovery({ alreadyCompacted: true, headroomAfterCompaction: 500 }).kind).toBe('fail');
    expect(overflowRecovery({ alreadyCompacted: false, headroomAfterCompaction: 0 }).kind).toBe('fail');
  });

  it('detects thrashing when a re-summary barely shrinks', () => {
    expect(isThrashing([5_000], 4_800)).toBe(true);
    expect(isThrashing([5_000], 2_000)).toBe(false);
    expect(isThrashing([], 2_000)).toBe(false);
  });
});
