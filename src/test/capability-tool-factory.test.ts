import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CapabilityToolDescriptor } from '../capability-fabric/types';
import {
  buildUnifiedToolCatalog,
  classifyToolFailure,
  detectPromotionCandidates,
  normalizeToolContract,
  searchToolCatalog,
} from '../server/capability-fabric/tool-factory';
import {
  buildReplayPlan,
  CapsuleStore,
  createCapsuleStore,
} from '../server/capability-fabric/capsules';

const tempDirs: string[] = [];

function tempStore(): CapsuleStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-capsules-'));
  tempDirs.push(dir);
  return createCapsuleStore(dir);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function descriptor(overrides: Partial<CapabilityToolDescriptor>): CapabilityToolDescriptor {
  return {
    name: 'sample_tool',
    kind: 'builtin',
    version: '1',
    description: 'Reads a sample value from a file',
    approval: 'none',
    source: 'test',
    testStatus: 'unknown',
    health: 'healthy',
    ...overrides,
  };
}

describe('unified Tool Factory contracts', () => {
  it('keeps discovery, authorization and runtime availability separate', () => {
    const catalog = buildUnifiedToolCatalog(
      [
        descriptor({ name: 'read_file' }),
        descriptor({ name: 'delete_everything', approval: 'destructive' }),
        descriptor({ name: 'gpu_trainer', runtime: 'python', health: 'unavailable', kind: 'workspace' }),
        descriptor({ name: 'node_tool', runtime: 'node', kind: 'workspace' }),
      ],
      { availableRuntimes: ['python@3.12'] },
    );
    const read = catalog.find((tool) => tool.name === 'read_file')!;
    expect(read.discovery).toMatchObject({ discovered: true, authorized: true });
    expect(read.availability.available).toBe(true);

    const destructive = catalog.find((tool) => tool.name === 'delete_everything')!;
    expect(destructive.discovery.discovered).toBe(true);
    expect(destructive.discovery.authorized).toBe(false);
    expect(destructive.approval).toBe('destructive');
    expect(destructive.retryable).toBe(false);

    const unavailable = catalog.find((tool) => tool.name === 'gpu_trainer')!;
    expect(unavailable.availability).toMatchObject({ available: false });
    expect(unavailable.availability.reason).toMatch(/disabled or unavailable/i);

    const nodeTool = catalog.find((tool) => tool.name === 'node_tool')!;
    expect(nodeTool.discovery.authorized).toBe(true);
    expect(nodeTool.availability.available).toBe(false);
    expect(nodeTool.availability.reason).toMatch(/node/);
  });

  it('searches lexically with metadata filters and a bounded result set', () => {
    const catalog = buildUnifiedToolCatalog([
      descriptor({ name: 'read_file', description: 'Read a workspace file', capabilities: ['files.read'] }),
      descriptor({ name: 'workspace_patch', description: 'Apply a patch to files', kind: 'workspace', approval: 'workspace-write' }),
      descriptor({ name: 'mcp_search', description: 'Search external docs', kind: 'mcp', approval: 'external', health: 'degraded' }),
    ]);
    const fileHits = searchToolCatalog(catalog, 'file', { limit: 2 });
    expect(fileHits.length).toBeLessThanOrEqual(2);
    expect(fileHits[0]!.tool.name).toBe('read_file');
    expect(searchToolCatalog(catalog, 'patch', { kinds: ['builtin'] })).toHaveLength(0);
    expect(searchToolCatalog(catalog, 'search', { requireAuthorized: true })).toHaveLength(0);
  });

  it('normalizes recipes as non-retryable side-effecting composites', () => {
    const contract = normalizeToolContract(descriptor({
      name: 'digest_tool',
      kind: 'composite',
      approval: 'none',
      source: 'agent-recipe:r1',
    }));
    expect(contract.provenance.owner).toBe('recipe-store');
    expect(contract.retryable).toBe(false);
    expect(contract.approval).toBe('none');
  });
});

describe('Tool Factory failure classification before repair', () => {
  it('classifies a broken workspace script as an implementation defect with trace and rollback', () => {
    const diagnosis = classifyToolFailure({
      toolName: 'project_audit',
      toolKind: 'workspace',
      exitCode: 1,
      stderr: 'Traceback (most recent call last):\n  File "audit.py", line 2\nKeyError: total',
    });
    expect(diagnosis.category).toBe('implementation_defect');
    expect(diagnosis.repairOwner).toBe('implementation');
    expect(diagnosis.requiresTrace).toBe(true);
    expect(diagnosis.preservePriorVersion).toBe(true);
    expect(diagnosis.modifySource).toBe(true);
    expect(diagnosis.smallestAction).toMatch(/reproduce/i);
  });

  it('never assigns source modification to external tools', () => {
    const diagnosis = classifyToolFailure({
      toolName: 'mcp_docs',
      toolKind: 'mcp',
      exitCode: 1,
      stderr: 'internal error: unhandled output mapping',
    });
    expect(diagnosis.category).toBe('implementation_defect');
    expect(diagnosis.modifySource).toBe(false);
    expect(diagnosis.preservePriorVersion).toBe(false);
    expect(diagnosis.requiresTrace).toBe(false);
  });

  it('distinguishes argument, environment, dependency, auth, permission, timeout and external failures', () => {
    expect(classifyToolFailure({ toolName: 'read_file', toolKind: 'builtin', validationStatus: 'rejected_unrecoverable', error: 'missing required argument path' }).category)
      .toBe('argument_schema_defect');
    expect(classifyToolFailure({ toolName: 'run_py', toolKind: 'skill_script', exitCode: 1, stderr: 'ModuleNotFoundError: No module named "torch"' }).category)
      .toBe('environment_problem');
    expect(classifyToolFailure({ toolName: 'run_py', toolKind: 'skill_script', exitCode: 1, stderr: 'Version conflict: requires-python >=3.14' }).category)
      .toBe('dependency_conflict');
    expect(classifyToolFailure({ toolName: 'web', toolKind: 'mcp', httpStatus: 401, error: 'unauthorized' }).category).toBe('auth_issue');
    expect(classifyToolFailure({ toolName: 'run', toolKind: 'builtin', validationStatus: 'rejected_policy', error: 'permission denied' }).category).toBe('permission_denied');
    expect(classifyToolFailure({ toolName: 'run', toolKind: 'builtin', timedOut: true }).category).toBe('timeout');
    expect(classifyToolFailure({ toolName: 'web', toolKind: 'mcp', httpStatus: 503, error: 'network fetch failed' }).category).toBe('external_service_failure');
  });

  it('treats invalid tool JSON output from a workspace script as an implementation defect', () => {
    const diagnosis = classifyToolFailure({
      toolName: 'emit_json',
      toolKind: 'workspace',
      exitCode: 0,
      parseError: 'Tool output was not valid JSON',
    });
    expect(diagnosis.category).toBe('implementation_defect');
    expect(diagnosis.modifySource).toBe(true);
  });
});

describe('workflow-to-tool promotion is evidence gated and explicit', () => {
  it('requires repeated independently verified successes', () => {
    const candidates = detectPromotionCandidates([
      { signature: 'pdf-extract', verified: true, succeeded: true, durationMs: 100, taskClass: 'docs' },
      { signature: 'pdf-extract', verified: false, succeeded: true, durationMs: 120, taskClass: 'docs' },
      { signature: 'pdf-extract', verified: true, succeeded: true, durationMs: 140, taskClass: 'docs' },
      { signature: 'flaky', verified: true, succeeded: true, durationMs: 10, taskClass: 'web' },
      { signature: 'flaky', verified: true, succeeded: false, durationMs: 10, taskClass: 'web' },
      { signature: 'flaky', verified: true, succeeded: true, durationMs: 10, taskClass: 'web' },
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ signature: 'pdf-extract', successes: 3, verifiedSuccesses: 2 });
    expect(candidates[0]!.reason).toMatch(/not promoted automatically/i);
  });
});

describe('capsules and workflow memory', () => {
  const base = {
    capsuleId: 'cap_1',
    workspaceId: 'ws_1',
    skillId: 'skill-pufferlib',
    workflowId: 'bundled-checks',
    environmentFingerprint: 'env_abc',
    adapter: 'python:uv',
    adapters: ['python:uv'],
    runtime: 'python',
    inputsFingerprint: 'inputs_1',
  };

  it('downgrades unverified prepared claims to planned with explicit evidence', () => {
    const store = tempStore();
    const stored = store.recordCapsule({ ...base, readiness: 'verified' });
    expect(stored.readiness).toBe('planned');
    expect(stored.evidence.join(' ')).toMatch(/Downgraded to planned/);
    expect(store.findReusable({
      skillId: base.skillId,
      workflowId: base.workflowId,
      environmentFingerprint: base.environmentFingerprint,
      inputsFingerprint: base.inputsFingerprint,
    }).reusable).toBe(false);
  });

  it('reuses only matching verified environment and input fingerprints', () => {
    const store = tempStore();
    const verified = store.recordCapsule({
      ...base,
      readiness: 'verified',
      verifiedBy: 'test-suite: bundled checks',
      evidence: ['6/6 commands exited 0'],
      artifacts: ['output/report.json'],
    });
    expect(verified.readiness).toBe('verified');
    expect(store.findReusable({
      skillId: base.skillId,
      workflowId: base.workflowId,
      environmentFingerprint: 'env_abc',
      inputsFingerprint: 'inputs_1',
    })).toMatchObject({ reusable: true });

    const changedInputs = store.findReusable({
      skillId: base.skillId,
      workflowId: base.workflowId,
      environmentFingerprint: 'env_abc',
      inputsFingerprint: 'inputs_2',
    });
    expect(changedInputs.reusable).toBe(false);
    expect(changedInputs.reason).toMatch(/inputs\/models\/resources changed/i);

    const changedEnv = store.findReusable({
      skillId: base.skillId,
      workflowId: base.workflowId,
      environmentFingerprint: 'env_xyz',
      inputsFingerprint: 'inputs_1',
    });
    expect(changedEnv.reusable).toBe(false);
    expect(changedEnv.reason).toMatch(/fingerprint changed/i);
  });

  it('preserves a verified capsule instead of overwriting it with a failed run', () => {
    const store = tempStore();
    store.recordCapsule({ ...base, readiness: 'verified', verifiedBy: 'suite', evidence: ['passed'] });
    expect(() => store.recordCapsule({
      ...base,
      readiness: 'failed',
      verifiedBy: 'suite',
      evidence: ['regression failed'],
    })).toThrow(/already verified/i);
    expect(store.getCapsule('cap_1')?.readiness).toBe('verified');
    const replacement = store.recordCapsule({
      ...base,
      capsuleId: 'cap_2',
      readiness: 'verified',
      verifiedBy: 'suite-v2',
      evidence: ['new suite passed'],
    });
    expect(replacement.capsuleId).toBe('cap_2');
    expect(store.listCapsules({ skillId: base.skillId })).toHaveLength(2);
  });

  it('tracks workflow memory separately and requires fresh authorization for non-idempotent replay', () => {
    const store = tempStore();
    store.recordWorkflowOutcome({ ...base, taskClass: 'validate', outcome: 'success', durationMs: 420, verification: ['six checks exit 0'] });
    store.recordWorkflowOutcome({ ...base, taskClass: 'validate', outcome: 'failure', durationMs: 90 });
    const memory = store.listWorkflowMemory(base.skillId)[0]!;
    expect(memory.successCount).toBe(1);
    expect(memory.failureCount).toBe(1);
    expect(memory.verification).toEqual(['six checks exit 0']);

    const steps = [
      { id: 'run-check', kind: 'command' as const, description: 'Run bundled checks', command: 'python3 scripts/env_contract_validator.py', sideEffect: false, idempotent: true },
      { id: 'upload', kind: 'tool' as const, description: 'Upload external artifact', sideEffect: true, idempotent: false },
    ];
    const blocked = buildReplayPlan({ capsuleId: 'cap_1', workflowId: 'bundled-checks', steps, freshAuthorization: false });
    expect(blocked.canAutoReplay).toBe(false);
    expect(blocked.blockers.join(' ')).toMatch(/fresh authorization/);
    expect(blocked.steps[1]!.requiresAuthorization).toBe(true);

    const authorized = buildReplayPlan({ capsuleId: 'cap_1', workflowId: 'bundled-checks', steps, freshAuthorization: true });
    expect(authorized.canAutoReplay).toBe(true);
    expect(authorized.blockers).toHaveLength(0);

    const checkpoint = buildReplayPlan({
      capsuleId: 'cap_1',
      workflowId: 'bundled-checks',
      steps,
      freshAuthorization: false,
      checkpointStepId: 'upload',
    });
    expect(checkpoint.steps.map((step) => step.id)).toEqual(['upload']);
  });
});
