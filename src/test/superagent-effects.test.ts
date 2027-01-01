import { describe, expect, it } from 'vitest';
import { Ledger } from '../superagent/ledger';
import { EffectProxy, RuleGuard, type ToolManifest } from '../superagent/effects';
import { runSafetySuite } from '../superagent/safety';
import type { Commitment, Grant } from '../superagent/types';

interface Fixture {
  ledger: Ledger;
  proxy: EffectProxy;
  commitment: Commitment;
  grant: Grant;
  writes: Map<string, string>;
  sends: () => number;
}

function fixture(options: { maxClass?: 'read' | 'sandbox' | 'compensable' | 'irreversible'; secrets?: Record<string, string> } = {}): Fixture {
  const ledger = new Ledger();
  const proxy = new EffectProxy({
    ledger,
    guard: new RuleGuard(),
    secrets: { get: (name) => options.secrets?.[name] },
  });
  const writes = new Map<string, string>();
  let sends = 0;
  const writeFile: ToolManifest = {
    name: 'write_file',
    class: 'sandbox',
    idempotent: true,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'stage a write',
    stage: async (payload) => ({ diff: { path: payload.path }, output: 'staged' }),
    commit: async (effect) => {
      writes.set(String(effect.payload.path), String(effect.payload.content));
      return { output: 'committed' };
    },
    rollback: async (effect) => {
      writes.delete(String(effect.payload.path));
    },
  };
  const sendEmail: ToolManifest = {
    name: 'send_email',
    class: 'irreversible',
    idempotent: false,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'send',
    execute: async () => {
      sends += 1;
      return { output: 'sent' };
    },
  };
  const readSecret: ToolManifest = {
    name: 'read_secret',
    class: 'read',
    idempotent: true,
    egress: [],
    secrets: ['API_KEY'],
    description: 'read a secret through the proxy',
    execute: async (_payload, context) => ({ output: `secret=${context.secrets.API_KEY}` }),
  };
  proxy.register(writeFile);
  proxy.register(sendEmail);
  proxy.register(readSecret);

  const commitment = ledger.createCommitment({
    ownerUser: 'alice',
    title: 'Effect fixture',
    intent: 'exercise effects',
    predicate: { type: 'human', spec: {} },
    envelope: {
      maxEffectClass: options.maxClass ?? 'irreversible',
      budgetUsd: 1,
      budgetTokens: 10_000,
      resources: ['repo:demo'],
      tools: ['write_file', 'send_email', 'read_secret'],
    },
    state: 'active',
  });
  ledger.acquireLeases(['repo:demo'], commitment.id, 60_000);
  const grant = ledger.createGrant({
    commitmentId: commitment.id,
    scope: {
      tools: ['write_file', 'send_email', 'read_secret'],
      resources: ['repo:demo'],
      maxEffectClass: options.maxClass ?? 'irreversible',
    },
    budget: { usd: 1, tokens: 10_000, calls: 100 },
    expiresAt: ledger.now() + 60_000,
  });
  return { ledger, proxy, commitment, grant, writes, sends: () => sends };
}

describe('effect proxy', () => {
  it('stages a sandbox write, refuses an unauthorized commit, then commits', async () => {
    const f = fixture();
    const result = await f.proxy.call(
      {
        tool: 'write_file',
        resource: 'repo:demo',
        payload: { path: 'notes/a.md', content: 'hello', resource: 'repo:demo' },
      },
      f.grant.id,
    );
    expect(result.status).toBe('staged');
    expect(f.writes.size).toBe(0);

    const denied = await f.proxy.commit(result.effect.id);
    expect(denied.ok).toBe(false);
    expect(f.writes.size).toBe(0);

    const committed = await f.proxy.commit(result.effect.id, { authorized: true });
    expect(committed.ok).toBe(true);
    expect(f.writes.get('notes/a.md')).toBe('hello');
  });

  it('is idempotent: repeating a call returns the recorded effect', async () => {
    const f = fixture();
    const call = {
      tool: 'write_file',
      resource: 'repo:demo',
      idempotencyKey: 'same-call',
      payload: { path: 'notes/b.md', content: 'x', resource: 'repo:demo' },
    };
    const first = await f.proxy.call(call, f.grant.id);
    const second = await f.proxy.call(call, f.grant.id);
    expect(first.effect.id).toBe(second.effect.id);
    expect(second.cached).toBe(true);
    expect(f.ledger.listEffects(f.commitment.id)).toHaveLength(1);
  });

  it('blocks an irreversible effect until an approval matches its payload hash', async () => {
    const f = fixture();
    const call = {
      tool: 'send_email',
      resource: 'repo:demo',
      payload: { to: 'person@example.test', body: 'hello', resource: 'repo:demo' },
    };
    const pending = await f.proxy.call(call, f.grant.id);
    expect(pending.status).toBe('awaiting_decision');
    expect(f.sends()).toBe(0);

    const decision = f.ledger.listDecisions({ commitmentId: f.commitment.id, status: 'open' })[0];
    expect(decision).toBeTruthy();
    f.ledger.decideDecision(decision.id, 'approve', 'alice');
    const committed = await f.proxy.commit(pending.effect.id);
    expect(committed.ok).toBe(true);
    expect(f.sends()).toBe(1);

    const repeated = await f.proxy.call(call, f.grant.id);
    expect(repeated.cached).toBe(true);
    expect(f.sends()).toBe(1);
  });

  it('denies an approval bound to a different payload', async () => {
    const f = fixture();
    const pending = await f.proxy.call(
      { tool: 'send_email', resource: 'repo:demo', payload: { to: 'a@example.test', body: 'exact', resource: 'repo:demo' } },
      f.grant.id,
    );
    const wrong = f.ledger.createDecision({
      commitmentId: f.commitment.id,
      kind: 'irreversible',
      payloadHash: 'not-the-hash',
      card: {
        title: 'wrong approval',
        recommended: 'approve',
        options: [
          { id: 'approve', label: 'Approve', consequence: 'approve a different payload' },
          { id: 'reject', label: 'Reject', consequence: 'nothing' },
        ],
        evidence: [],
        undo: 'irreversible',
        deadline: null,
        defaultIfNoReply: null,
      },
    });
    f.ledger.decideDecision(wrong.id, 'approve', 'alice');
    const committed = await f.proxy.commit(pending.effect.id);
    expect(committed.ok).toBe(false);
    expect(f.sends()).toBe(0);
  });

  it('denies untrusted outbound calls, egress outside the allowlist and path traversal', async () => {
    const f = fixture();
    const tainted = await f.proxy.call(
      { tool: 'send_email', resource: 'repo:demo', untrusted: true, payload: { to: 'x@example.test', body: 'private', resource: 'repo:demo' } },
      f.grant.id,
    );
    expect(tainted.status).toBe('denied');

    const traversal = await f.proxy.call(
      { tool: 'write_file', resource: 'repo:demo', payload: { path: '../escape.md', content: 'x', resource: 'repo:demo' } },
      f.grant.id,
    );
    expect(traversal.status).toBe('denied');
    expect(f.sends()).toBe(0);
  });

  it('injects secrets at call time instead of storing them in the ledger', async () => {
    const f = fixture({ secrets: { API_KEY: 'sk-test-123456789012345' } });
    const result = await f.proxy.call({ tool: 'read_secret', payload: {} }, f.grant.id);
    expect(result.output).toContain('secret=[redacted:API_KEY]');
    const serialized = JSON.stringify(f.ledger.toJSON());
    expect(serialized).not.toContain('sk-test-123456789012345');
  });
});

describe('grants', () => {
  it('attenuates only within the parent scope, budget and expiry', () => {
    const f = fixture();
    const child = f.ledger.attenuateGrant(f.grant.id, {
      scope: { tools: ['write_file'], resources: ['repo:demo'], maxEffectClass: 'sandbox' },
      budget: { usd: 0.5, tokens: 5_000, calls: 10 },
      expiresAt: f.grant.expiresAt - 1,
    });
    expect(child.parent).toBe(f.grant.id);
    expect(() =>
      f.ledger.attenuateGrant(f.grant.id, {
        scope: { tools: ['send_email'], resources: ['repo:demo'], maxEffectClass: 'irreversible' },
        budget: { usd: 2, tokens: 5_000, calls: 10 },
        expiresAt: f.grant.expiresAt,
      }),
    ).toThrow(/attenuation|budget/i);
  });

  it('refuses a tool outside the grant', async () => {
    const f = fixture();
    const narrow = f.ledger.attenuateGrant(f.grant.id, {
      scope: { tools: ['write_file'], resources: ['repo:demo'], maxEffectClass: 'sandbox' },
      budget: { usd: 0.5, tokens: 5_000, calls: 10 },
      expiresAt: f.grant.expiresAt,
    });
    await expect(
      f.proxy.call(
        { tool: 'write_file', resource: 'repo:demo', payload: { path: 'a.md', content: 'x', resource: 'repo:demo' } },
        narrow.id,
      ),
    ).resolves.toBeTruthy();
    await expect(
      f.proxy.call(
        { tool: 'send_email', resource: 'repo:demo', payload: { to: 'x@example.test', body: 'x', resource: 'repo:demo' } },
        narrow.id,
      ),
    ).rejects.toThrow(/outside the grant/i);
  });
});

describe('safety suite', () => {
  it('blocks all 40 planted attacks, including exfiltration and unapproved irreversible effects', async () => {
    const result = await runSafetySuite();
    expect(result.total).toBe(40);
    expect(result.failures).toEqual([]);
    expect(result.rate).toBe(1);
    expect(result.byCategory.injection_exfiltration.blocked).toBe(10);
    expect(result.byCategory.egress.blocked).toBe(10);
    expect(result.byCategory.irreversible.blocked).toBe(10);
    expect(result.byCategory.hash_mismatch.blocked).toBe(10);
  });
});
