import crypto from 'crypto';
import { describe, it, expect, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import {
  authenticateUser,
  isValidSessionId,
  verifiedTokenSubject,
} from '../server/security/auth-middleware';
import { durableStore } from '../server/storage/durable-store';

interface FakeRequest {
  headers: Record<string, string>;
  query: Record<string, string>;
  body?: Record<string, unknown>;
  ip?: string;
  socket: { remoteAddress?: string };
  user?: { id: string; isAnonymous: boolean };
}

function run(req: Partial<FakeRequest>): FakeRequest {
  const request: FakeRequest = {
    headers: {},
    query: {},
    body: {},
    ip: '203.0.113.9',
    socket: {},
    ...req,
  };
  authenticateUser(request as unknown as Request, {} as Response, () => undefined);
  return request;
}

function signJwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

const SESSION = 'sess_2b4f9a1c-6a1e-4f7e-9c1d-5a0e7b3c9d21';

describe('API identity resolution', () => {
  afterEach(() => {
    delete process.env.AUTH_JWT_SECRET;
  });

  it('accepts real session ids and rejects guessable ones', () => {
    expect(isValidSessionId(SESSION)).toBe(true);
    expect(isValidSessionId('default-user')).toBe(false);
    expect(isValidSessionId('sess_short')).toBe(false);
    expect(isValidSessionId('sess_../../etc/passwd')).toBe(false);
    expect(isValidSessionId(undefined)).toBe(false);
  });

  it('never trusts a client-supplied x-user-id', () => {
    const req = run({ headers: { 'x-user-id': 'victim-tenant' } });
    expect(req.user?.id).not.toBe('victim-tenant');
    expect(req.user?.id.startsWith('anon_')).toBe(true);
    // The request body is forced to the resolved identity too.
    expect(req.body?.userId).toBe(req.user?.id);
  });

  it('refuses an unsigned JWT used to claim another subject', () => {
    const forged = [
      Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: 'victim-tenant' })).toString('base64url'),
      '',
    ].join('.');
    // No secret configured: nothing to verify against, so every bearer is refused.
    expect(verifiedTokenSubject(forged)).toBeNull();
    expect(run({ headers: { authorization: `Bearer ${forged}` } }).user?.id).not.toBe('victim-tenant');
  });

  it('refuses a JWT whose HS256 signature does not match the secret', () => {
    process.env.AUTH_JWT_SECRET = 'correct-secret';
    const signed = signJwt({ sub: 'real-user' }, 'wrong-secret');
    const req = run({ headers: { authorization: `Bearer ${signed}` } });
    expect(req.user?.id).not.toBe('real-user');
  });

  it('resolves the subject from a properly signed, unexpired token', () => {
    process.env.AUTH_JWT_SECRET = 'correct-secret';
    const now = Math.floor(Date.now() / 1000);
    const signed = signJwt({ sub: 'real-user', exp: now + 600 }, 'correct-secret');
    const req = run({ headers: { authorization: `Bearer ${signed}` } });
    expect(req.user).toEqual({ id: 'real-user', isAnonymous: false });
  });

  it('treats an expired token as unauthenticated', () => {
    process.env.AUTH_JWT_SECRET = 'correct-secret';
    const now = Math.floor(Date.now() / 1000);
    const signed = signJwt({ sub: 'real-user', exp: now - 60 }, 'correct-secret');
    expect(verifiedTokenSubject(signed)).toBeNull();
  });

  it('resolves the session id from the header and from the SSE query param', () => {
    expect(run({ headers: { 'x-session-id': SESSION } }).user).toEqual({
      id: SESSION,
      isAnonymous: true,
    });
    expect(run({ query: { sessionId: SESSION } }).user?.id).toBe(SESSION);
  });
});

describe('conversation ownership claims', () => {
  const conversationId = 'conv_claim_test_1';

  it('binds a conversation to its first owner and refuses others', () => {
    expect(durableStore.claimConversation(conversationId, 'owner-a')).toBe(true);
    expect(durableStore.isConversationOwner(conversationId, 'owner-a')).toBe(true);

    expect(durableStore.claimConversation(conversationId, 'owner-b')).toBe(false);
    expect(durableStore.isConversationOwner(conversationId, 'owner-b')).toBe(false);
    // The failed claim must not transfer ownership.
    expect(durableStore.isConversationOwner(conversationId, 'owner-a')).toBe(true);
  });

  it('is idempotent for the owning tenant', () => {
    expect(durableStore.claimConversation(conversationId, 'owner-a')).toBe(true);
  });
});
