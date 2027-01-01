import { beforeEach, describe, expect, it } from 'vitest';
import { ApniEngine } from '../apni/engine';
import { MemoryApniStore, emptyState, reviveState } from '../apni/store';
import { detectCorrection } from '../apni/preferences';
import {
  beginServerApniTurn,
  configureServerApniStore,
  finishServerApniTurn,
  noteServerCorrection,
  resetServerApni,
} from '../apni/chat-bridge';

const NOW = Date.UTC(2026, 11, 1, 10, 0, 0);

function setup() {
  const store = new MemoryApniStore();
  const engine = new ApniEngine({ store, now: () => NOW });
  return { store, engine };
}

function runTurn(engine: ApniEngine, store: MemoryApniStore) {
  const policyId = engine.beginTurn({
    userId: 'u1',
    tenantId: 'tenant',
    conversationId: 'c1',
    projectId: null,
    missionId: null,
    surface: 'chat',
    stage: 'direct',
    taskType: 'implement',
    complexity: 'medium',
    prompt: 'Change the parser.',
    modelId: 'model-a',
    providerId: 'provider-a',
    profileId: 'build',
    availableTools: ['write_file'],
    candidateModelIds: ['model-a'],
    baseMemoryBudgetChars: 2000,
    authorizationCeiling: 'workspace_write',
    memoryConsent: true,
  }).policy.id;
  engine.completeTurn({
    policyId,
    conversationId: 'c1',
    projectId: null,
    missionId: null,
    taskType: 'implement',
    complexity: 'medium',
    promptDigest: 'digest',
    components: { modelId: 'model-a', providerId: 'provider-a', profileId: 'build', skills: [], tools: ['write_file'], strategy: 'chat_loop', recipeId: null },
    outcome: { completed: true, verified: true, verificationMethod: 'tests', failureKinds: [], userCorrected: false, userAccepted: null, tokens: 100, latencyMs: 1000, costUsd: 0.01 },
    startedAt: NOW - 1000,
    evidenceIds: ['run:1'],
  });
  const relationships = store.list('relationships');
  expect(relationships.length).toBeGreaterThan(0);
  return { policyId, relationships };
}

describe('correction detection', () => {
  it('accepts explicit rejections only', () => {
    expect(detectCorrection('No, that is wrong. Use the other parser.')).toBe(true);
    expect(detectCorrection("that's incorrect, I asked for tests")).toBe(true);
    expect(detectCorrection('You are wrong about the ordering.')).toBe(true);
    expect(detectCorrection('not what I asked for')).toBe(true);
  });

  it('does not treat a follow-up question, a request or silence as a correction', () => {
    expect(detectCorrection('Now add a null check.')).toBe(false);
    expect(detectCorrection('Why does the parser fail here?')).toBe(false);
    expect(detectCorrection('No suggestions please.')).toBe(false);
    expect(detectCorrection('')).toBe(false);
  });
});

describe('correction learning', () => {
  it('marks the previous episode corrected, adds correction feedback and weakens its relations', () => {
    const { store, engine } = setup();
    const { policyId, relationships } = runTurn(engine, store);
    const correctionsBefore = store.list('feedback').filter((event) => event.kind === 'explicit_correction').length;

    const corrected = engine.noteCorrection('u1', 'c1', NOW + 60_000);

    expect(corrected).not.toBeNull();
    expect(corrected?.id).toBeDefined();
    expect(corrected?.outcome.userCorrected).toBe(true);
    expect(corrected?.policyId).toBe(policyId);
    const correctionsAfter = store.list('feedback').filter((event) => event.kind === 'explicit_correction');
    expect(correctionsAfter.length).toBe(correctionsBefore + 1);
    const weakened = store.list('relationships').filter((relationship) => relationship.failures > 0);
    expect(weakened.length).toBeGreaterThan(0);
    expect(weakened.length).toBeGreaterThanOrEqual(relationships.filter((relationship) => relationship.type === 'PREFERS_IN_CONTEXT').length);
  });

  it('learns at most one correction per episode', () => {
    const { store, engine } = setup();
    runTurn(engine, store);
    expect(engine.noteCorrection('u1', 'c1', NOW + 60_000)).not.toBeNull();
    expect(engine.noteCorrection('u1', 'c1', NOW + 120_000)).toBeNull();
  });

  it('does nothing when no episode exists for the conversation', () => {
    const { engine } = setup();
    expect(engine.noteCorrection('u1', 'other-conversation', NOW)).toBeNull();
  });

  it('is reachable through the server bridge only for a correction phrase', () => {
    resetServerApni();
    const store = new MemoryApniStore();
    configureServerApniStore(() => store);
    const turn = beginServerApniTurn({
      userId: 'u9',
      tenantId: 'tenant',
      conversationId: 'c9',
      projectId: null,
      missionId: null,
      agentMode: false,
      category: 'implement',
      complexity: 'low',
      stage: 'direct',
      prompt: 'Fix it.',
      modelId: 'model-a',
      providerId: 'provider-a',
      profileId: null,
      availableTools: [],
      candidateModelIds: ['model-a'],
      baseMemoryBudgetChars: 1000,
      authorizationCeiling: 'read_only',
      memoryConsent: true,
    });
    expect(turn.enabled).toBe(true);
    finishServerApniTurn({
      userId: 'u9',
      policyId: turn.policyId as string,
      conversationId: 'c9',
      projectId: null,
      missionId: null,
      category: 'implement',
      complexity: 'low',
      prompt: 'Fix it.',
      components: { modelId: 'model-a', providerId: 'provider-a', profileId: null, skills: [], tools: [], strategy: 'chat_loop' },
      outcome: { completed: true, verified: false, verificationMethod: 'none', userCorrected: false, userAccepted: null, tokens: 0, latencyMs: 5, costUsd: 0 },
      startedAt: NOW - 5,
      evidenceIds: [],
    });
    expect(noteServerCorrection('u9', 'c9', 'Now add tests.')).toBe(false);
    expect(noteServerCorrection('u9', 'c9', 'No, that is wrong.')).toBe(true);
    // The configured store received the writes, so the engine is not using the
    // process-default memory store.
    expect(store.list('policies', 'u9').length).toBe(1);
    resetServerApni();
  });
});

describe('durable snapshot revival', () => {
  it('round-trips a real snapshot', () => {
    const store = new MemoryApniStore();
    const engine = new ApniEngine({ store, now: () => NOW });
    runTurn(engine, store);
    const revived = reviveState(JSON.parse(JSON.stringify(store.snapshot())));
    expect(revived).not.toBeNull();
    expect(revived?.schemaVersion).toBe(emptyState().schemaVersion);
    expect(Object.keys(revived?.records.episodes ?? {}).length).toBe(1);
    expect(revived?.records.policies).toEqual(store.snapshot().records.policies);
  });

  it('refuses a snapshot from an unknown schema or a broken shape', () => {
    expect(reviveState(null)).toBeNull();
    expect(reviveState('text')).toBeNull();
    expect(reviveState({ schemaVersion: 99, records: {}, journal: [] })).toBeNull();
    expect(reviveState({ schemaVersion: 1, journal: [] })).toBeNull();
    expect(reviveState({ schemaVersion: 1, records: {} })).toBeNull();
  });

  it('drops non-object records instead of trusting them', () => {
    const revived = reviveState({
      schemaVersion: 1,
      records: { beliefs: { a: 'not-a-record', b: { ownerId: 'u1', dimension: 'tone' } } },
      journal: [{ id: 'j1' }, 'stray'],
      controls: {},
      learningPolicy: {},
    });
    expect(revived).not.toBeNull();
    expect(Object.keys(revived?.records.beliefs ?? {})).toEqual(['b']);
    expect(revived?.journal).toHaveLength(1);
  });
});
