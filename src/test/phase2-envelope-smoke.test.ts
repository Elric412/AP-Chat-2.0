import { describe, expect, it } from 'vitest';
import type { HarnessContext } from '../harness/types';
import {
  resolveExecutionEnvelope,
  serializeEnvelope,
  deserializeEnvelope,
  validateExecutionEnvelope,
  envelopeFingerprint,
  attenuateEnvelope,
} from '../execution/envelope';
import { createEvidence, validateEvidence, serializeEvidence, deserializeEvidence, isTrustedEvidence } from '../execution/evidence';
import { createLearningEvent, validateLearningEvent, serializeLearningEvent, deserializeLearningEvent, resetLearningEventDedupe } from '../execution/learning-events';
import { contextCandidatesForMode, chatContextCandidates, agentContextCandidates } from '../context-intelligence/mode-adapters';

const identity: HarnessContext = {
  tenantId: 't1', userId: 'u1', workspaceId: 'w1', conversationId: 'c1', sessionId: 's1',
  runId: 'r1', agentId: 'a1', surface: 'browser', mode: 'agent', policyVersion: 'execution-policy/1',
  workspaceRevision: 'rev1', correlationId: 'corr1',
};

describe('execution envelope', () => {
  it('resolves frozen with stable fingerprint', () => {
    const e = resolveExecutionEnvelope({ identity, mode: 'agent', target: 'browser', memoryEnabled: true });
    expect(Object.isFrozen(e)).toBe(true);
    expect(envelopeFingerprint(e)).toBe(e.fingerprint);
  });
  it('serializes/deserializes', () => {
    const e = resolveExecutionEnvelope({ identity, mode: 'chat', target: 'server', memoryEnabled: false });
    const s = serializeEnvelope(e);
    const r = deserializeEnvelope(s);
    expect(r.fingerprint).toBe(e.fingerprint);
  });
  it('child attenuation narrows', () => {
    const offered = [{ name: 'web_search' }];
    const parent = resolveExecutionEnvelope({ identity, mode: 'agent', target: 'browser', memoryEnabled: true, offeredTools: offered, maxParallelism: 4, maxChildAgents: 3 });
    const childId = { ...identity, runId: 'r2', agentId: 'a2' };
    const child = attenuateEnvelope(parent, { identity: childId, mode: 'agent', target: 'browser', memoryEnabled: true, offeredTools: offered, maxParallelism: 2, maxChildAgents: 1 });
    expect(child.identity.parentRunId).toBe(parent.identity.runId);
    expect(child.relationships.parentRunId).toBe(parent.identity.runId);
  });
  it('validate throws on tampered', () => {
    const e = resolveExecutionEnvelope({ identity, mode: 'agent', target: 'browser', memoryEnabled: true });
    const bad = { ...e, fingerprint: 'deadbeef' };
    expect(() => validateExecutionEnvelope(bad as unknown as Parameters<typeof validateExecutionEnvelope>[0])).toThrow();
  });
});

describe('evidence', () => {
  it('creates and validates', () => {
    const ev = createEvidence({ logicalRunId: 'lr1', runId: 'r1', sourceType: 'repository-file', sourceReference: 'file.ts', verificationStatus: 'unverified' });
    expect(Object.isFrozen(ev)).toBe(true);
    validateEvidence(ev);
    expect(isTrustedEvidence(ev)).toBe(true);
  });
  it('model assertion cannot be verified', () => {
    expect(() => createEvidence({ logicalRunId: 'lr1', runId: 'r1', sourceType: 'model-assertion', sourceReference: 'x', verificationStatus: 'verified', verificationMethod: 'm', verifierId: 'v' })).toThrow();
  });
  it('round trips', () => {
    const ev = createEvidence({ logicalRunId: 'lr1', runId: 'r1', sourceType: 'tool-result', sourceReference: 'tool', confidence: 0.5 });
    const r = deserializeEvidence(serializeEvidence(ev));
    expect(r.id).toBe(ev.id);
  });
});

describe('learning events', () => {
  it('creates and dedupes', () => {
    resetLearningEventDedupe();
    const e = createLearningEvent({ runId: 'r1', logicalRunId: 'lr1', executionMode: 'agent', contractFingerprint: 'fp', outcome: 'success', eligibility: { observe: true, retrieve: true, recordExperience: true, extractLessons: true, personalizedRsi: false } });
    expect(Object.isFrozen(e)).toBe(true);
    validateLearningEvent(e);
    expect(() => createLearningEvent({ runId: 'r1', logicalRunId: 'lr1', executionMode: 'agent', contractFingerprint: 'fp', outcome: 'success', eligibility: { observe: true, retrieve: true, recordExperience: true, extractLessons: true, personalizedRsi: false } })).toThrow();
  });
  it('round trips', () => {
    resetLearningEventDedupe();
    const e = createLearningEvent({ runId: 'r2', logicalRunId: 'lr2', executionMode: 'chat', contractFingerprint: 'fp2', outcome: 'verified', eligibility: { observe: true, retrieve: false, recordExperience: false, extractLessons: false, personalizedRsi: false } });
    const r = deserializeLearningEvent(serializeLearningEvent(e));
    expect(r.idempotencyKey).toBe(e.idempotencyKey);
  });
});

describe('mode adapters', () => {
  it('produces candidates per mode', () => {
    const chat = chatContextCandidates({ systemInstructions: 'sys', userInstructions: 'usr' });
    expect(chat.length).toBe(2);
    const agent = agentContextCandidates({ taskObjective: 'do x', acceptanceCriteria: ['a'] });
    expect(agent.length).toBeGreaterThan(0);
    const all = contextCandidatesForMode('research', { researchObjective: 'q' });
    expect(all.length).toBe(1);
  });
});
