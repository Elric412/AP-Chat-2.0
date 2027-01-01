import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutionStore } from '../execution/store';
import { ContentObjectStore } from '../server/execution/object-store';
import { ConversationEventStore } from '../server/infrastructure/event-store';
import { ArtifactError, ArtifactRevisionStore } from '../server/infrastructure/artifact-revisions';
import { UsageLedger } from '../server/infrastructure/usage-ledger';
import { streamIdForIdentity } from '../infrastructure/identity';
import type { EventEnvelopeInput } from '../infrastructure/events';

const tempDirs: string[] = [];
const stores: ExecutionStore[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function memoryExecution(): ExecutionStore {
  const store = ExecutionStore.openMemory();
  stores.push(store);
  return store;
}

function fileExecution(dir: string): ExecutionStore {
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length > 0) {
    try {
      stores.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function turnQueued(
  tenantId: string,
  conversationId: string,
  turnId: string,
  idempotencyKey: string,
): EventEnvelopeInput {
  return {
    type: 'turn.queued',
    scope: { tenantId, conversationId, turnId },
    source: { kind: 'server', id: 'test' },
    payload: {},
    idempotencyKey,
  };
}

describe('canonical conversation event store', () => {
  it('appends once per idempotency key and refuses reuse with a different payload', () => {
    const execution = memoryExecution();
    const events = new ConversationEventStore(execution.durableHandle());
    const input = turnQueued('tenant-a', 'conv-1', 'turn-1', 'key-1');

    const first = events.append(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.created).toBe(true);
    expect(first.sequence).toBe(1);

    const duplicate = events.append(input);
    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.created).toBe(false);
    expect(duplicate.event.id).toBe(first.event.id);
    expect(duplicate.sequence).toBe(1);

    const conflict = events.append({ ...input, payload: { text: 'different' } });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.issues.join(' ')).toContain('already used');
    expect(events.countByType('tenant-a')['turn.queued']).toBe(1);
  });

  it('keeps per-stream ordering, cursor pagination and tenant isolation', () => {
    const execution = memoryExecution();
    const events = new ConversationEventStore(execution.durableHandle());
    for (let index = 1; index <= 5; index += 1) {
      const result = events.append(turnQueued('tenant-a', 'conv-1', `turn-${index}`, `key-${index}`));
      expect(result.ok).toBe(true);
    }
    const otherStream = events.append(turnQueued('tenant-a', 'conv-2', 'turn-x', 'key-x'));
    expect(otherStream.ok).toBe(true);
    if (otherStream.ok) expect(otherStream.sequence).toBe(1);

    const page1 = events.list({ tenantId: 'tenant-a', conversationId: 'conv-1', limit: 2 });
    expect(page1.events.map((row) => row.sequence)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(2);

    const page2 = events.list({ tenantId: 'tenant-a', conversationId: 'conv-1', sinceSequence: 2, limit: 2 });
    expect(page2.events.map((row) => row.sequence)).toEqual([3, 4]);
    const page3 = events.list({ tenantId: 'tenant-a', conversationId: 'conv-1', sinceSequence: 4, limit: 2 });
    expect(page3.events.map((row) => row.sequence)).toEqual([5]);
    expect(page3.hasMore).toBe(false);

    const descending = events.list({ tenantId: 'tenant-a', conversationId: 'conv-1', direction: 'desc', limit: 2 });
    expect(descending.events.map((row) => row.sequence)).toEqual([5, 4]);

    const foreign = events.list({ tenantId: 'tenant-b', conversationId: 'conv-1' });
    expect(foreign.events).toHaveLength(0);
    expect(events.get('tenant-b', page1.events[0]!.event.id)).toBeNull();

    const streamId = streamIdForIdentity({ tenantId: 'tenant-a', conversationId: 'conv-1' });
    expect(events.exportStream('tenant-a', streamId).map((row) => row.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it('rejects secret-bearing payloads, oversized payloads and missing scope ids', () => {
    const execution = memoryExecution();
    const events = new ConversationEventStore(execution.durableHandle());

    const secret = events.append({
      type: 'model.error',
      scope: { tenantId: 'tenant-a' },
      source: { kind: 'server' },
      payload: { apiKey: 'not-allowed-here' },
    });
    expect(secret.ok).toBe(false);
    if (secret.ok) return;
    expect(secret.issues.join(' ')).toContain('secret-bearing');

    const bearer = events.append({
      type: 'model.error',
      scope: { tenantId: 'tenant-a' },
      source: { kind: 'server' },
      payload: { note: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' },
    });
    expect(bearer.ok).toBe(false);

    const oversized = events.append({
      type: 'model.error',
      scope: { tenantId: 'tenant-a' },
      source: { kind: 'server' },
      payload: { note: 'x'.repeat(70_000) },
    });
    expect(oversized.ok).toBe(false);
    if (oversized.ok) return;
    expect(oversized.issues.join(' ')).toContain('over the');

    const missingScope = events.append({
      type: 'turn.queued',
      scope: { tenantId: 'tenant-a', conversationId: 'conv-1' },
      source: { kind: 'server' },
      payload: {},
    });
    expect(missingScope.ok).toBe(false);
    if (missingScope.ok) return;
    expect(missingScope.issues.join(' ')).toContain('scope.turnId');
  });

  it('notifies live subscribers after commit and replays identically after a restart', async () => {
    const dir = tempDir('ap-infra-events-');
    const first = fileExecution(dir);
    const firstEvents = new ConversationEventStore(first.durableHandle());
    const streamId = streamIdForIdentity({ tenantId: 'tenant-a', conversationId: 'conv-1' });
    const received: number[] = [];
    const unsubscribe = firstEvents.subscribe('tenant-a', streamId, (_event, sequence) => received.push(sequence));

    const input = turnQueued('tenant-a', 'conv-1', 'turn-1', 'key-1');
    expect(firstEvents.append(input).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([1]);
    unsubscribe();

    first.close();
    const second = fileExecution(dir);
    const secondEvents = new ConversationEventStore(second.durableHandle());
    const replay = secondEvents.append(input);
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.created).toBe(false);
      expect(replay.sequence).toBe(1);
    }
    const reopened = secondEvents.list({ tenantId: 'tenant-a', conversationId: 'conv-1' });
    expect(reopened.events).toHaveLength(1);
    expect(reopened.events[0]!.event.payload).toEqual({});
  });
});

function artifactHarness(execution: ExecutionStore, dir: string, maxTenantBytes?: number) {
  const handle = execution.durableHandle();
  const blobs = new ContentObjectStore(dir);
  const events = new ConversationEventStore({ db: handle.db, tx: handle.tx });
  const artifacts = new ArtifactRevisionStore({
    db: handle.db,
    tx: handle.tx,
    blobs,
    onEvent: (input) => {
      events.append(input);
    },
    ...(maxTenantBytes ? { maxTenantBytes } : {}),
  });
  return { blobs, events, artifacts };
}

describe('artifact revisions', () => {
  it('keeps old revisions immutable and refuses stale compare-and-swap writes', () => {
    const dir = tempDir('ap-infra-artifacts-');
    const execution = memoryExecution();
    const { artifacts } = artifactHarness(execution, dir);

    const created = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'markdown',
      logicalName: 'reports/dossier.md',
      content: 'version one',
      author: { kind: 'agent', id: 'agent-1' },
    });
    const rev1 = created.revision;
    expect(rev1.revisionNumber).toBe(1);

    const second = artifacts.addRevision({
      tenantId: 'tenant-a',
      artifactId: created.artifact.id,
      expectedRevisionId: rev1.id,
      content: 'version two',
      author: { kind: 'agent', id: 'agent-1' },
    });
    expect(second.revision.revisionNumber).toBe(2);
    expect(second.revision.parentRevisionId).toBe(rev1.id);

    expect(() =>
      artifacts.addRevision({
        tenantId: 'tenant-a',
        artifactId: created.artifact.id,
        expectedRevisionId: rev1.id,
        content: 'stale concurrent write',
        author: { kind: 'agent', id: 'agent-2' },
      }),
    ).toThrow(ArtifactError);

    // Old revision bytes remain readable and unchanged.
    expect(artifacts.readRevision('tenant-a', rev1.id).data.toString('utf8')).toBe('version one');
    expect(artifacts.readRevision('tenant-a', second.revision.id).data.toString('utf8')).toBe('version two');

    expect(() =>
      artifacts.promoteRevision({
        tenantId: 'tenant-a',
        artifactId: created.artifact.id,
        revisionId: rev1.id,
        expectedCurrentRevisionId: rev1.id,
      }),
    ).toThrow(ArtifactError);

    const promoted = artifacts.promoteRevision({
      tenantId: 'tenant-a',
      artifactId: created.artifact.id,
      revisionId: rev1.id,
      expectedCurrentRevisionId: second.revision.id,
    });
    expect(promoted.currentRevisionId).toBe(rev1.id);
    expect(artifacts.listRevisions('tenant-a', created.artifact.id)).toHaveLength(2);
  });

  it('verifies content digests on read and reports tampering', () => {
    const dir = tempDir('ap-infra-integrity-');
    const execution = memoryExecution();
    const { artifacts, blobs } = artifactHarness(execution, dir);
    const created = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'source',
      logicalName: 'src/example.ts',
      content: 'export const value = 1;',
      author: { kind: 'user', id: 'tenant-a' },
    });
    expect(artifacts.readRevision('tenant-a', created.revision.id).data.toString('utf8')).toBe('export const value = 1;');

    const sha = created.revision.sha256;
    fs.writeFileSync(path.join(blobs.objectRoot, sha.slice(0, 2), sha), 'tampered bytes');
    let error: unknown = null;
    try {
      artifacts.readRevision('tenant-a', created.revision.id);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ArtifactError);
    expect((error as ArtifactError).code).toBe('integrity');

    const verified = artifacts.verifyRevision('tenant-a', created.revision.id, 'tenant-a');
    expect(verified.verificationState).toBe('failed');
  });

  it('enforces tenant quotas, tenant ownership and reports blob references for GC', () => {
    const dir = tempDir('ap-infra-quota-');
    const execution = memoryExecution();
    const { artifacts } = artifactHarness(execution, dir, 40);
    const content = 'a'.repeat(30);
    const created = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'text',
      logicalName: 'notes/a.txt',
      content,
      author: { kind: 'user', id: 'tenant-a' },
    });

    let error: unknown = null;
    try {
      artifacts.addRevision({
        tenantId: 'tenant-a',
        artifactId: created.artifact.id,
        expectedRevisionId: created.revision.id,
        content: 'b'.repeat(20),
        author: { kind: 'user', id: 'tenant-a' },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ArtifactError);
    expect((error as ArtifactError).code).toBe('quota');

    expect(artifacts.getArtifact('tenant-b', created.artifact.id)).toBeNull();
    expect(artifacts.readRevision.bind(artifacts, 'tenant-b', created.revision.id)).toThrow(ArtifactError);
    expect(artifacts.referencedShas().has(created.revision.sha256)).toBe(true);
    expect(artifacts.isBlobReferenced(created.revision.sha256)).toBe(true);
    expect(artifacts.isBlobReferenced('0'.repeat(64))).toBe(false);
  });

  it('emits canonical artifact events into the conversation event store', () => {
    const dir = tempDir('ap-infra-artifact-events-');
    const execution = memoryExecution();
    const { artifacts, events } = artifactHarness(execution, dir);
    const created = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'json',
      logicalName: 'plans/plan.json',
      content: '{"steps":[]}',
      author: { kind: 'agent', id: 'agent-1' },
      provenance: { runId: 'run-1', turnId: 'turn-1', conversationId: 'conv-1' },
    });
    events.append(turnQueued('tenant-a', 'conv-1', 'turn-1', 'unused'));
    const artifactEvents = events.list({ tenantId: 'tenant-a', types: ['artifact.created'] });
    expect(artifactEvents.events).toHaveLength(1);
    expect(artifactEvents.events[0]!.event.scope.runId).toBe('run-1');
    expect(artifactEvents.events[0]!.event.payload.sha256).toBe(created.revision.sha256);
  });
});

describe('usage and cost attribution', () => {
  it('keeps missing usage unknown and separates reported from estimated cost', () => {
    const execution = memoryExecution();
    const usage = new UsageLedger(execution.durableHandle());

    const unknown = usage.recordUsage({ tenantId: 'tenant-a', provider: 'openai', model: 'gpt-test' });
    expect(unknown.usageKnown).toBe(false);
    expect(unknown.costSource).toBe('unknown');
    expect(unknown.costUsd).toBeNull();

    const inconsistent = usage.recordUsage({
      tenantId: 'tenant-a',
      provider: 'openai',
      model: 'gpt-test',
      costUsd: 0.5,
      costSource: 'provider_reported',
    });
    expect(inconsistent.costSource).toBe('unknown');
    expect(inconsistent.costUsd).toBeNull();

    const reported = usage.recordUsage({
      tenantId: 'tenant-a',
      provider: 'anthropic',
      model: 'claude-test',
      inputTokens: 100,
      outputTokens: 40,
      cachedTokens: 10,
      costUsd: 0.012,
      costSource: 'provider_reported',
      latencyMs: 800,
    });
    expect(reported.usageKnown).toBe(true);
    expect(reported.costSource).toBe('provider_reported');

    const estimated = usage.recordUsage({
      tenantId: 'tenant-a',
      provider: 'anthropic',
      model: 'claude-test',
      inputTokens: 50,
      costUsd: 0.02,
    });
    expect(estimated.costSource).toBe('estimated');

    const summary = usage.summarize({ tenantId: 'tenant-a', groupBy: 'model' });
    expect(summary).toHaveLength(2);
    const anthropic = summary.find((row) => row.key === 'claude-test')!;
    expect(anthropic.calls).toBe(2);
    expect(anthropic.knownUsageCalls).toBe(2);
    expect(anthropic.inputTokens).toBe(150);
    expect(anthropic.outputTokens).toBe(40);
    expect(anthropic.providerReportedCostUsd).toBeCloseTo(0.012);
    expect(anthropic.estimatedCostUsd).toBeCloseTo(0.02);
    expect(usage.summarize({ tenantId: 'tenant-b' })).toHaveLength(0);
  });

  it('rolls descendants into a parent run without double counting', () => {
    const execution = memoryExecution();
    const usage = new UsageLedger(execution.durableHandle());
    usage.recordUsage({
      tenantId: 'tenant-a',
      provider: 'openai',
      model: 'gpt-test',
      runId: 'run-root',
      agentProfileId: 'agent-main',
      inputTokens: 100,
      costUsd: 1,
      costSource: 'provider_reported',
    });
    usage.recordUsage({
      tenantId: 'tenant-a',
      provider: 'openai',
      model: 'gpt-mini',
      runId: 'run-sub',
      parentExecutionId: 'run-root',
      agentProfileId: 'agent-sub',
      inputTokens: 60,
      costUsd: 0.5,
      costSource: 'provider_reported',
    });
    usage.recordUsage({
      tenantId: 'tenant-a',
      provider: 'openai',
      model: 'gpt-mini',
      runId: 'run-rlm',
      parentExecutionId: 'run-sub',
      agentProfileId: 'agent-rlm',
      inputTokens: 20,
      costUsd: 0.25,
      costSource: 'provider_reported',
    });
    usage.recordUsage({
      tenantId: 'tenant-b',
      provider: 'openai',
      model: 'gpt-test',
      runId: 'run-root',
      inputTokens: 999,
      costUsd: 99,
      costSource: 'provider_reported',
    });

    const own = usage.ownRunUsage('tenant-a', 'run-root');
    expect(own.calls).toBe(1);
    expect(own.providerReportedCostUsd).toBeCloseTo(1);

    const inclusive = usage.rollupRun('tenant-a', 'run-root');
    expect(inclusive.calls).toBe(3);
    expect(inclusive.inputTokens).toBe(180);
    expect(inclusive.providerReportedCostUsd).toBeCloseTo(1.75);

    const missing = usage.rollupRun('tenant-a', 'run-absent');
    expect(missing.calls).toBe(0);
    expect(missing.unknownUsageCalls).toBe(0);

    const byAgent = usage.summarize({ tenantId: 'tenant-a', groupBy: 'agent' });
    expect(byAgent.map((row) => row.key).sort()).toEqual(['agent-main', 'agent-rlm', 'agent-sub']);
  });
});
