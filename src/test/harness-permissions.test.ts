import { describe, expect, it } from 'vitest';
import { PermissionEngine, prepareSandboxLaunch, probeSandbox, scrubEnvironment } from '../harness/permissions';
import type { ApprovalRecord } from '../execution/types';

const request = {
  principal: 'user-1', tenantId: 't1', workspaceId: 'w1', sessionId: 's1', agentId: 'a1',
  action: 'file.write', resource: 'src/a.ts', surface: 'server',
};

describe('PermissionEngine', () => {
  it('defaults to ask and honours last matching rule', () => {
    const engine = new PermissionEngine([
      { id: 'r1', action: '*', resourceGlob: '**', decision: 'deny' },
      { id: 'r2', action: 'file.write', resourceGlob: 'src/**', decision: 'allow' },
    ]);
    expect(engine.decide(request).decision).toBe('allow');
    expect(engine.decide({ ...request, resource: 'docs/a.md' }).decision).toBe('deny');
    expect(new PermissionEngine([]).decide(request).decision).toBe('ask');
  });

  it('denies protected paths and traversal immutably', () => {
    const engine = new PermissionEngine([{ id: 'r', action: '*', resourceGlob: '**', decision: 'allow' }]);
    expect(engine.decide({ ...request, resource: '.env' }).matchedRule).toBe('immutable:protected-path');
    expect(engine.decide({ ...request, resource: 'a/id_rsa' }).decision).toBe('deny');
    expect(engine.decide({ ...request, resource: '../x' }).decision).toBe('deny');
  });

  it('binds approvals to the exact operation', () => {
    const engine = new PermissionEngine([]);
    const record: ApprovalRecord = {
      id: 'ap1', runId: 'r1', nodeId: 'n1', attemptId: 'at1', principal: 'user-1', toolId: 'file.write',
      operation: 'change-1', target: 'src/a.ts', paramsHash: 'h1', scope: 't1:w1:s1:a1:server',
      policyVersion: 'execution-policy/1', expiresAt: 9999, consumedAt: null, decision: 'approved', decidedBy: 'user-1', createdAt: 1,
    };
    expect(() => engine.checkApproval(record, request, 'h1', 'change-1', 100)).not.toThrow();
    expect(() => engine.checkApproval(record, request, 'h2', 'change-1', 100)).toThrow(/different action/);
  });
});

describe('sandbox', () => {
  it('reports truthful capabilities', () => {
    const cap = probeSandbox();
    expect(cap.platform).toBe(process.platform);
    if (cap.adapter === 'none') expect(cap.enforced).toBe(false);
  });

  it('scrubs secrets from the child environment', () => {
    process.env.SECRET_TOKEN = 'nope';
    const env = scrubEnvironment({});
    expect(env.SECRET_TOKEN).toBeUndefined();
    delete process.env.SECRET_TOKEN;
  });

  it('refuses cwd outside the workspace and elevated without enforcement', () => {
    expect(() => prepareSandboxLaunch({ profile: 'workspace-write', command: 'ls', args: [], cwd: '/etc', workspaceRoot: '/work/app' })).toThrow(/outside/);
    const cap = probeSandbox();
    if (!cap.enforced && cap.adapter !== 'job-objects') {
      expect(() => prepareSandboxLaunch({ profile: 'elevated', command: 'ls', args: [], cwd: '/work/app', workspaceRoot: '/work/app' })).toThrow(/sandbox/);
    }
  });
});
