import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutionStore } from '../execution/store';
import { ContentObjectStore } from '../server/execution/object-store';
import { ConversationEventStore } from '../server/infrastructure/event-store';
import { ArtifactRevisionStore } from '../server/infrastructure/artifact-revisions';
import { CheckpointError, CheckpointStore, type CheckpointWorkspacePort } from '../server/infrastructure/checkpoints';
import {
  AgentPortabilityError,
  bundleDigest,
  exportAgentBundle,
  importAgentBundle,
  verifyAgentBundle,
} from '../server/infrastructure/agent-portability';
import { streamIdForIdentity } from '../infrastructure/identity';

const tempDirs: string[] = [];
const stores: ExecutionStore[] = [];

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-checkpoint-'));
  tempDirs.push(dir);
  const store = new ExecutionStore(path.join(dir, 'state.sqlite'));
  stores.push(store);
  const { db, tx } = store.durableHandle();
  const events = new ConversationEventStore({ db, tx });
  const blobs = new ContentObjectStore(path.join(dir, 'blobs'));
  const artifacts = new ArtifactRevisionStore({ db, tx, blobs, onEvent: (input) => { events.append(input); } });
  return { dir, store, db, tx, events, artifacts };
}

afterEach(() => {
  while (stores.length > 0) {
    try {
      stores.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('checkpoints', () => {
  it('records validated manifests, verifies artifact references and emits events', () => {
    const { db, tx, events, artifacts } = setup();
    const createdEvent: unknown[] = [];
    const checkpoints = new CheckpointStore({
      db,
      tx,
      artifacts,
      onEvent: (input) => {
        const result = events.append(input);
        createdEvent.push(result);
      },
    });
    const { artifact, revision } = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'document',
      logicalName: 'plan.md',
      content: '# Plan',
      author: { kind: 'user', id: 'tenant-a' },
    });

    const manifest = checkpoints.createCheckpoint({
      version: 1,
      tenantId: 'tenant-a',
      workspace: { workspaceId: 'ws-1', snapshotId: 'snap-1' },
      conversationId: 'conv-1',
      turnId: 'turn-1',
      runId: 'run-1',
      eventCursor: 12,
      artifactRevisions: [{ artifactId: artifact.id, revisionId: revision.id, sha256: revision.sha256 }],
      resources: [{ id: 'app', mountPath: 'project', resolvedCommit: 'a'.repeat(40), access: 'read-only' }],
      environmentFingerprint: 'b'.repeat(64),
      executionPolicyFingerprint: 'policy-v1',
      agentProfileVersion: '3',
      harnessVersion: 'native-1',
      skillVersions: [{ name: 'review', version: '1.0.0' }],
      pluginVersions: [],
    });
    expect(manifest.id).toBeTruthy();
    expect(checkpoints.get('tenant-a', manifest.id)?.eventCursor).toBe(12);
    expect(checkpoints.get('tenant-b', manifest.id)).toBeNull();
    expect(checkpoints.list('tenant-a', { workspaceId: 'ws-1' })).toHaveLength(1);
    expect(checkpoints.list('tenant-b')).toHaveLength(0);
    expect(createdEvent.length).toBe(1);

    const baseManifest = {
      version: 1 as const,
      tenantId: 'tenant-a',
      workspace: { workspaceId: 'ws-1', snapshotId: 'snap-1' },
      eventCursor: 12,
      artifactRevisions: [],
      resources: [],
      environmentFingerprint: null,
      executionPolicyFingerprint: null,
      agentProfileVersion: null,
      harnessVersion: null,
      skillVersions: [],
      pluginVersions: [],
    };
    expect(() =>
      checkpoints.createCheckpoint({
        ...baseManifest,
        artifactRevisions: [{ artifactId: artifact.id, revisionId: revision.id, sha256: 'c'.repeat(64) }],
      }),
    ).toThrow(CheckpointError);

    expect(() =>
      checkpoints.createCheckpoint({
        ...baseManifest,
        artifactRevisions: [{ artifactId: artifact.id, revisionId: 'missing', sha256: 'c'.repeat(64) }],
      }),
    ).toThrow(/does not exist/);

    expect(() => checkpoints.createCheckpoint({ version: 1, tenantId: 'tenant-a' })).toThrow(CheckpointError);

    // Persistence across a fresh store instance on the same database.
    const reread = new CheckpointStore({ db, tx, artifacts });
    expect(reread.get('tenant-a', manifest.id)?.label).toBeUndefined();
  });

  it('restores and forks through the workspace provider and refuses checkpoints without snapshots', async () => {
    const { db, tx, events } = setup();
    const calls: string[] = [];
    const workspace: CheckpointWorkspacePort = {
      async restoreWorkspace(actor, workspaceId, snapshotId) {
        calls.push(`restore:${actor}:${workspaceId}:${snapshotId}`);
      },
      async forkWorkspace(actor, workspaceId, name) {
        calls.push(`fork:${actor}:${workspaceId}:${name ?? ''}`);
        return { workspaceId: 'ws-fork' };
      },
    };
    const checkpoints = new CheckpointStore({
      db,
      tx,
      workspace,
      onEvent: (input) => {
        events.append(input);
      },
    });
    const withSnapshot = checkpoints.createCheckpoint({
      version: 1,
      tenantId: 'tenant-a',
      workspace: { workspaceId: 'ws-1', snapshotId: 'snap-1' },
      eventCursor: 3,
      artifactRevisions: [],
      resources: [],
      environmentFingerprint: null,
      executionPolicyFingerprint: null,
      agentProfileVersion: null,
      harnessVersion: null,
      skillVersions: [],
      pluginVersions: [],
    });
    const withoutSnapshot = checkpoints.createCheckpoint({
      version: 1,
      tenantId: 'tenant-a',
      workspace: { workspaceId: 'ws-1', snapshotId: null },
      eventCursor: null,
      artifactRevisions: [],
      resources: [],
      environmentFingerprint: null,
      executionPolicyFingerprint: null,
      agentProfileVersion: null,
      harnessVersion: null,
      skillVersions: [],
      pluginVersions: [],
    });

    await checkpoints.restore('tenant-a', withSnapshot.id, 'tenant-a');
    expect(calls).toEqual(['restore:tenant-a:ws-1:snap-1']);
    await expect(checkpoints.restore('tenant-a', withoutSnapshot.id, 'tenant-a')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(checkpoints.restore('tenant-b', withSnapshot.id, 'tenant-b')).rejects.toMatchObject({ code: 'not_found' });

    const forked = await checkpoints.fork('tenant-a', withSnapshot.id, 'tenant-a', 'Experiment');
    expect(forked.workspaceId).toBe('ws-fork');
    expect(calls).toContain('fork:tenant-a:ws-1:Experiment');
    expect(calls).toContain('restore:tenant-a:ws-fork:snap-1');

    const listed = events.list({ tenantId: 'tenant-a', limit: 50 }).events.map((row) => row.event.type);
    expect(listed).toContain('checkpoint.created');
    expect(listed).toContain('checkpoint.restored');
    expect(listed).toContain('workspace.forked');

    // Without a configured provider restore fails closed.
    const noProvider = new CheckpointStore({ db, tx });
    await expect(noProvider.restore('tenant-a', withSnapshot.id, 'tenant-a')).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('portable agent export/import', () => {
  function seedBundle() {
    const env = setup();
    const { events, artifacts } = env;
    const conversationId = 'conv-export';
    const streamId = streamIdForIdentity({ tenantId: 'tenant-a', conversationId });
    const firstEvent = events.append({
      type: 'conversation.created',
      scope: { tenantId: 'tenant-a', conversationId },
      source: { kind: 'server', id: 'tenant-a' },
      payload: { title: 'Export test' },
      idempotencyKey: 'create-1',
    });
    const secondEvent = events.append({
      type: 'turn.submitted',
      scope: { tenantId: 'tenant-a', conversationId, turnId: 'turn-1' },
      source: { kind: 'server', id: 'tenant-a' },
      payload: { text: 'Hello there' },
      idempotencyKey: 'msg-1',
    });
    expect(firstEvent.ok).toBe(true);
    expect(secondEvent.ok).toBe(true);
    const { artifact, revision } = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'document',
      logicalName: 'notes.md',
      content: 'Portable content',
      author: { kind: 'user', id: 'tenant-a' },
      provenance: { conversationId },
    });
    const bundle = exportAgentBundle({
      tenantId: 'tenant-a',
      agent: {
        id: 'agent-1',
        name: 'Research agent',
        version: '2',
        configuration: { model: 'default', temperature: 0.2 },
        prompts: [{ name: 'system', content: 'You are a careful research agent.', version: '1' }],
        profile: { mode: 'controlled_adaptive' },
        skills: [{ name: 'summarize', version: '1.0.0' }],
        plugins: [{ name: 'web', version: '1.2.0' }],
      },
      credentialReferences: [{ reference: 'openai-api-key', purpose: 'model provider' }],
      resources: {
        version: 1,
        resources: [
          {
            id: 'repo',
            type: 'git',
            url: 'https://github.com/example/repo',
            revision: 'a'.repeat(40),
            mountPath: 'project',
            access: 'read-only',
            credentialRef: 'github-token',
          },
        ],
      },
      environment: {
        version: 1,
        runtimes: { node: '22.13.0' },
        lockfiles: ['package-lock.json'],
        packages: ['zod@3.25.0'],
        env: { API_TOKEN: { credentialRef: 'api-token' } },
      },
      workspace: { workspaceId: 'ws-1', snapshotId: 'snap-1', portable: false },
      stream: { streamId, conversationId },
      artifactSelections: [{ artifactId: artifact.id, revisionId: revision.id, includeContent: true }],
      lineage: { origin: 'imported', parentAgentId: null, note: 'first export' },
      events,
      artifacts,
      now: () => 1_700_000_000_000,
    });
    return { ...env, bundle, conversationId, streamId };
  }

  it('exports verifiable bundles with credential references and no raw secret values', () => {
    const { bundle } = seedBundle();
    const verified = verifyAgentBundle(bundle);
    expect(verified.integrity.digest).toBe(bundleDigest(bundle));
    expect(bundle.requiredCredentials.map((entry) => entry.reference).sort()).toEqual([
      'api-token',
      'github-token',
      'openai-api-key',
    ]);
    for (const entry of bundle.requiredCredentials) {
      expect(entry.rebindRequired).toBe(true);
      expect(Object.keys(entry).sort()).toEqual(['purpose', 'rebindRequired', 'reference']);
    }
    expect(bundle.artifacts[0]!.artifactType).toBe('document');
    expect(bundle.artifacts[0]!.logicalName).toBe('notes.md');
    expect(Buffer.from(bundle.artifacts[0]!.contentBase64!, 'base64').toString('utf8')).toBe('Portable content');
    expect(bundle.events?.events).toHaveLength(3);
    expect(JSON.stringify(bundle)).not.toContain('"value"');
    expect(bundle.workspace?.portable).toBe(false);

    const tampered = JSON.parse(JSON.stringify(bundle)) as Record<string, unknown>;
    (tampered.agent as Record<string, unknown>).name = 'Tampered';
    expect(() => verifyAgentBundle(tampered)).toThrow(AgentPortabilityError);
    expect(() => verifyAgentBundle({ ...bundle, version: 2 })).toThrow(AgentPortabilityError);
  });

  it('imports idempotently with dry run, partial replay, credential reporting and tamper detection', () => {
    const { bundle, events, artifacts } = seedBundle();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-import-'));
    tempDirs.push(dir);
    const target = new ExecutionStore(path.join(dir, 'target.sqlite'));
    stores.push(target);
    const db = target.durableHandle().db;
    const tx = target.durableHandle().tx;
    const targetEvents = new ConversationEventStore({ db, tx });
    const targetArtifacts = new ArtifactRevisionStore({
      db,
      tx,
      blobs: new ContentObjectStore(path.join(dir, 'blobs')),
    });

    const dry = importAgentBundle({ tenantId: 'tenant-b', bundle, dryRun: true, events: targetEvents, artifacts: targetArtifacts });
    expect(dry.importedEvents).toBe(3);
    expect(dry.importedArtifacts).toBe(1);
    expect([...dry.pendingCredentialReferences].sort()).toEqual(['api-token', 'github-token', 'openai-api-key']);
    expect(targetEvents.list({ tenantId: 'tenant-b', limit: 10 }).events).toHaveLength(0);
    expect(targetArtifacts.listArtifacts('tenant-b')).toHaveLength(0);

    const result = importAgentBundle({
      tenantId: 'tenant-b',
      bundle,
      events: targetEvents,
      artifacts: targetArtifacts,
      provisionedCredentialReferences: ['openai-api-key'],
    });
    expect(result.importedEvents).toBe(3);
    expect(result.failedEvents).toEqual([]);
    expect(result.importedArtifacts).toBe(1);
    expect([...result.pendingCredentialReferences].sort()).toEqual(['api-token', 'github-token']);
    const imported = targetEvents.list({ tenantId: 'tenant-b', conversationId: 'conv-export', limit: 10 }).events;
    expect(imported).toHaveLength(3);
    expect(imported[1]!.event.payload).toMatchObject({ text: 'Hello there' });
    const importedArtifact = targetArtifacts.findByName('tenant-b', 'user', 'tenant-b', 'document', 'notes.md');
    expect(importedArtifact).not.toBeNull();
    expect(targetArtifacts.readRevision('tenant-b', importedArtifact!.currentRevisionId).data.toString('utf8')).toBe(
      'Portable content',
    );

    // Re-running is a no-op for events and artifacts.
    const rerun = importAgentBundle({ tenantId: 'tenant-b', bundle, events: targetEvents, artifacts: targetArtifacts });
    expect(rerun.importedEvents).toBe(0);
    expect(rerun.duplicateEvents).toBe(3);
    expect(rerun.importedArtifacts).toBe(0);
    expect(rerun.reusedArtifacts).toBe(1);
    expect(targetEvents.list({ tenantId: 'tenant-b', limit: 10 }).events).toHaveLength(3);

    // Partial replay: one event pre-exists in the target with the same key.
    const partialDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-import-partial-'));
    tempDirs.push(partialDir);
    const partialStore = new ExecutionStore(path.join(partialDir, 'partial.sqlite'));
    stores.push(partialStore);
    const pdb = partialStore.durableHandle().db;
    const ptx = partialStore.durableHandle().tx;
    const partialEvents = new ConversationEventStore({ db: pdb, tx: ptx });
    const partialArtifacts = new ArtifactRevisionStore({
      db: pdb,
      tx: ptx,
      blobs: new ContentObjectStore(path.join(partialDir, 'blobs')),
    });
    partialEvents.append({
      type: 'conversation.created',
      ts: bundle.events!.events[0]!.ts as number,
      scope: { tenantId: 'tenant-b', conversationId: 'conv-export' },
      source: { kind: 'server', id: 'tenant-a' },
      payload: { title: 'Export test' },
      idempotencyKey: 'create-1',
    });
    const partial = importAgentBundle({ tenantId: 'tenant-b', bundle, events: partialEvents, artifacts: partialArtifacts });
    expect(partial.duplicateEvents).toBe(1);
    expect(partial.importedEvents).toBe(2);
    expect(partialEvents.list({ tenantId: 'tenant-b', limit: 10 }).events).toHaveLength(3);

    // Tampered event payload is caught by the bundle digest before any write.
    const tampered = JSON.parse(JSON.stringify(bundle)) as {
      events: { events: Array<{ payload: unknown }> };
    };
    tampered.events.events[0]!.payload = { title: 'Tampered' };
    expect(() =>
      importAgentBundle({ tenantId: 'tenant-b', bundle: tampered, events: targetEvents, artifacts: targetArtifacts }),
    ).toThrow(AgentPortabilityError);

    // Tampered artifact content with a recomputed digest still fails the artifact digest check.
    const badArtifactBundle = JSON.parse(JSON.stringify(bundle)) as {
      artifacts: Array<{ contentBase64?: string }>;
      integrity: { digest: string };
    };
    badArtifactBundle.artifacts[0]!.contentBase64 = Buffer.from('Malicious').toString('base64');
    const { integrity: _old, ...body } = badArtifactBundle;
    void _old;
    badArtifactBundle.integrity.digest = bundleDigest(body as never);
    const badResult = importAgentBundle({
      tenantId: 'tenant-c',
      bundle: badArtifactBundle,
      events: targetEvents,
      artifacts: targetArtifacts,
    });
    expect(badResult.artifactIssues.join(' ')).toContain('digest');
    expect(badResult.importedArtifacts).toBe(0);
    void events;
    void artifacts;
  });

  it('rejects non-embedded artifact selection at import and missing artifact references at export', () => {
    const { events, artifacts } = seedBundle();
    const { artifact, revision } = artifacts.createArtifact({
      tenantId: 'tenant-a',
      artifactType: 'document',
      logicalName: 'ref-only.md',
      content: 'Reference only',
      author: { kind: 'user', id: 'tenant-a' },
    });
    const bundle = exportAgentBundle({
      tenantId: 'tenant-a',
      agent: {
        id: 'agent-1',
        name: 'Agent',
        configuration: {},
        prompts: [],
        profile: {},
        skills: [],
        plugins: [],
      },
      credentialReferences: [],
      artifactSelections: [{ artifactId: artifact.id, revisionId: revision.id, includeContent: false }],
      events,
      artifacts,
      now: () => 1,
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-import-ref-'));
    tempDirs.push(dir);
    const store = new ExecutionStore(path.join(dir, 'state.sqlite'));
    stores.push(store);
    const db = store.durableHandle().db;
    const tx = store.durableHandle().tx;
    const targetEvents = new ConversationEventStore({ db, tx });
    const targetArtifacts = new ArtifactRevisionStore({
      db,
      tx,
      blobs: new ContentObjectStore(path.join(dir, 'blobs')),
    });
    const result = importAgentBundle({ tenantId: 'tenant-b', bundle, events: targetEvents, artifacts: targetArtifacts });
    expect(result.artifactIssues.join(' ')).toContain('no embedded content');

    expect(() =>
      exportAgentBundle({
        tenantId: 'tenant-a',
        agent: {
          id: 'agent-1',
          name: 'Agent',
          configuration: {},
          prompts: [],
          profile: {},
          skills: [],
          plugins: [],
        },
        credentialReferences: [],
        artifactSelections: [{ artifactId: artifact.id, revisionId: 'missing', includeContent: true }],
        events,
        artifacts,
      }),
    ).toThrow(AgentPortabilityError);
  });
});
