import { describe, expect, it } from 'vitest';
import { PreparedCompactionScheduler, type PreparedCompactionStore } from '../context/scheduler';
import { buildPreparedSummary } from '../context/prepare';
import { checkSummaryIntegrity, type CompactionCandidate } from '../context/compaction';
import { accountContext } from '../context/accounting';
import { buildInspectorViewFromEvents } from '../inspector/view';
import { captureOpaqueState, mayReplayOpaque } from '../models/capture';
import type { SessionEvent } from '../session/types';

function memoryStore(): PreparedCompactionStore & { records: Map<string, CompactionCandidate[]> } {
  const records = new Map<string, CompactionCandidate[]>();
  return {
    records,
    async save(candidate) {
      records.set(candidate.state.sessionId, [...(records.get(candidate.state.sessionId) ?? []), candidate]);
    },
    async load(sessionId) {
      return records.get(sessionId) ?? [];
    },
    async remove(candidateId) {
      for (const [key, list] of records) records.set(key, list.filter((entry) => entry.id !== candidateId));
    },
  };
}

const state = {
  sessionId: 's1',
  branchId: 'main',
  leafId: 'leaf-1',
  epoch: 0,
  promptFingerprint: 'prompt-a',
  toolsetFingerprint: 'tools-a',
  workspaceRevision: 'rev-1',
};

function accounting(pressureSources = 90_000) {
  return accountContext({
    ...state,
    modelKey: 'google/model-a',
    limits: { inputTokens: 100_000, outputTokens: 8_000, contextTokens: 100_000 },
    sources: [{ id: 'history', kind: 'history', tokens: pressureSources, method: 'estimated' }],
    reserveTokens: 4_000,
    promptFingerprint: state.promptFingerprint,
    toolsetFingerprint: state.toolsetFingerprint,
  });
}

describe('prepared compaction lifecycle', () => {
  it('prepares a candidate and applies it only to the bound state', async () => {
    const store = memoryStore();
    const scheduler = new PreparedCompactionScheduler({ store, minIntervalMs: 0 });
    const acct = accounting();
    const summary = buildPreparedSummary({
      objective: 'Ship the P1 wiring',
      assistantText: 'Wired the runner.',
      toolNames: ['read_file', 'read_file'],
      files: ['src/a.ts'],
      completed: true,
    });

    const candidate = await scheduler.prepare({
      sessionId: 's1',
      state,
      accounting: acct,
      candidateId: 'c1',
      modelKey: acct.modelKey,
      coveredThroughEntryId: state.leafId,
      summarize: async () => ({ summary, summaryTokens: 120 }),
    });
    expect(candidate?.id).toBe('c1');
    expect(store.records.get('s1')).toHaveLength(1);

    expect(await scheduler.takeValid('s1', state)).toMatchObject({ id: 'c1' });
    expect(await scheduler.takeValid('s1', { ...state, branchId: 'other' })).toBeNull();
    expect(await scheduler.takeValid('s1', { ...state, promptFingerprint: 'prompt-b' })).toBeNull();
  });

  it('throttles preparation until the pressure threshold is met', async () => {
    const scheduler = new PreparedCompactionScheduler({ store: memoryStore(), minIntervalMs: 60_000 });
    expect(scheduler.shouldPrepare(accounting(10_000))).toBe(false);
    expect(scheduler.shouldPrepare(accounting(90_000))).toBe(true);
  });

  it('produces a summary that passes the integrity check without new claims', () => {
    const summary = buildPreparedSummary({
      objective: 'Fix the bug',
      assistantText: 'Done.',
      toolNames: [],
      files: [],
      completed: true,
    });
    const report = checkSummaryIntegrity(summary, { pendingOperationIds: [], failedChecks: [] });
    expect(report).toEqual({ ok: true, issues: [] });
  });
});

describe('opaque state capture', () => {
  it('captures a thinking block and refuses a different model', () => {
    const envelopes = captureOpaqueState({
      providerId: 'google',
      modelFamily: 'gemini',
      api: 'gemini',
      toolSignatures: ['sig-1'],
    });
    expect(envelopes).toHaveLength(1);
    const target = {
      providerId: 'google' as const,
      modelId: 'gemini-x',
      family: 'gemini',
      api: 'gemini',
      inputModalities: ['text'] as const,
    };
    expect(mayReplayOpaque(envelopes[0], { ...target, inputModalities: [...target.inputModalities] }, 'gemini-x')).toBe(true);
    expect(mayReplayOpaque(envelopes[0], { ...target, modelId: 'gemini-y', inputModalities: [...target.inputModalities] }, 'gemini-x')).toBe(false);
    expect(mayReplayOpaque(envelopes[0], { ...target, providerId: 'openai', api: 'responses', inputModalities: ['text'] }, 'gemini-x')).toBe(false);
  });
});

describe('inspector from the session log', () => {
  it('folds profile, route, context and usage events into the view', () => {
    const base = { sessionId: 's1', seq: 1, at: 1_000 };
    const events: SessionEvent[] = [
      { ...base, id: 'e1', seq: 1, type: 'profile/selected', profileId: 'build', profileVersion: 1, fingerprint: 'abcdef0123456789', effective: 'Build · model=auto (router) · authority=workspace_write' },
      { ...base, id: 'e2', seq: 2, type: 'model/route', requested: 'auto', physical: 'google/gemini-x', providerId: 'google', modelId: 'gemini-x', reason: 'router selected this model' },
      { ...base, id: 'e3', seq: 3, type: 'context/snapshot', branchId: 'main', leafId: 'l1', epoch: 0, modelKey: 'google/gemini-x', usableWindow: 90_000, totalTokens: 45_000, method: 'estimated', pressure: 0.5, byKind: { history: 40_000, system: 5_000 }, warnings: [] },
      { ...base, id: 'e4', seq: 4, type: 'usage/request', requestId: 'r1', modelKey: 'google/gemini-x', inputTokens: 1_000, outputTokens: 200, durationMs: 900, retries: 0 },
      { ...base, id: 'e5', seq: 5, type: 'tool/call', callId: 'c1', toolName: 'read_file', args: {} },
      { ...base, id: 'e6', seq: 6, type: 'tool/result', callId: 'c1', toolName: 'read_file', output: 'ok', isError: false },
    ];
    const view = buildInspectorViewFromEvents(events);
    expect(view.compact.title).toBe('Build on google/gemini-x');
    expect(view.advanced.profile.authority).toBe('workspace_write');
    expect(view.advanced.context.totalTokens).toBe(45_000);
    expect(view.advanced.usage.inputTokens).toBe(1_000);
    expect(view.advanced.tools[0]).toMatchObject({ toolName: 'read_file', outcome: 'ok' });
    expect(view.timeline.map((entry) => entry.kind)).toContain('profile');
  });
});
