import { describe, expect, it } from 'vitest';
import { mergeHookConfigs, parseHookConfig, registerHookConfigs } from '../harness/hook-config';
import { HookEngine } from '../harness/hooks';
import { httpHookHandler } from '../harness/wiring';
import { base64Url, isTokenUsable, parseTokenGrant, pkceChallenge } from '../mcp/oauth';

describe('hook config scopes', () => {
  it('merges by id with narrower scope winning, disabled excluded at registration', () => {
    const org = parseHookConfig({
      schemaVersion: 1, scope: 'org',
      hooks: [{ id: 'a', version: '1', events: ['tool.after_execute'], trust: 'core', priority: 0, timeoutMs: 100, failurePolicy: 'fail_open', handlerKind: 'internal' }],
    });
    const local = parseHookConfig({
      schemaVersion: 1, scope: 'local',
      hooks: [
        { id: 'a', version: '2', events: ['tool.after_execute'], trust: 'core', priority: 5, timeoutMs: 100, failurePolicy: 'fail_open', handlerKind: 'internal', enabled: false },
        { id: 'b', version: '1', events: ['session.start'], trust: 'core', priority: 0, timeoutMs: 100, failurePolicy: 'fail_open', handlerKind: 'internal' },
      ],
    });
    const merged = mergeHookConfigs([org, local]);
    expect(merged.hooks).toHaveLength(2);
    expect(merged.hooks.find((h) => h.id === 'a')?.version).toBe('2');
    const engine = new HookEngine();
    const result = registerHookConfigs(engine, [org, local], {
      internal: () => async () => ({ decision: 'observe' }),
      http: () => async () => ({ decision: 'observe' }),
      command: () => async () => ({ decision: 'observe' }),
      mcp: () => async () => ({ decision: 'observe' }),
    }, { workspaceTrusted: true });
    expect(result.registered).toEqual(['b']);
    expect(result.rejected).toContainEqual({ id: 'a', reason: 'disabled' });
  });

  it('refuses command hooks in an untrusted workspace', () => {
    const doc = parseHookConfig({
      schemaVersion: 1, scope: 'project',
      hooks: [{ id: 'c', version: '1', events: ['tool.after_execute'], trust: 'external_command', priority: 0, timeoutMs: 100, failurePolicy: 'fail_open', handlerKind: 'command', handlerConfig: { command: 'cat' } }],
    });
    const engine = new HookEngine();
    const result = registerHookConfigs(engine, [doc], {
      internal: () => async () => ({ decision: 'observe' }),
      http: () => async () => ({ decision: 'observe' }),
      command: () => async () => ({ decision: 'observe' }),
      mcp: () => async () => ({ decision: 'observe' }),
    }, { workspaceTrusted: false });
    expect(result.registered).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/trusted/);
  });

  it('rejects private http hook URLs by default policy', () => {
    expect(() => httpHookHandler('http://169.254.169.254/hook')).toThrow(/refused/);
    expect(() => httpHookHandler('https://hooks.example.com/x')).not.toThrow();
  });
});

describe('oauth helpers', () => {
  it('builds a PKCE S256 challenge', async () => {
    const challenge = await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('parses token grants and judges usability with skew', () => {
    const grant = parseTokenGrant({ access_token: 'tok', expires_in: 3600, refresh_token: 'r' });
    expect(grant?.accessToken).toBe('tok');
    expect(isTokenUsable(grant, Date.now())).toBe(true);
    expect(isTokenUsable(grant, grant!.expiresAt)).toBe(false);
    expect(parseTokenGrant({})).toBeNull();
    expect(base64Url(new Uint8Array([251, 255]))).toBe('-_8');
  });
});
