import type { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

export interface AuthenticatedUser {
  id: string;
  isAnonymous: boolean;
}

/* eslint-disable @typescript-eslint/no-namespace */
declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}
/* eslint-enable @typescript-eslint/no-namespace */

/** Validate that an identifier is safe for use as a tenant/user ID */
export function validateSafeUserId(id: string): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  return /^[a-zA-Z0-9_\-:.]{1,128}$/.test(trimmed) && !trimmed.includes('..');
}

/**
 * Session ids are the client's anonymous tenant credential.
 *
 * They are generated client-side as `sess_<uuid>` and are the *only* client
 * string that may select a tenant. The pattern is strict so a caller cannot
 * type a shared, guessable identifier such as `default-user` and inherit
 * whatever lives under it.
 */
const SESSION_ID_PATTERN = /^sess_[A-Za-z0-9-]{16,122}$/;

export function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID_PATTERN.test(id.trim());
}

/**
 * Verify an HS256 bearer token and return its subject.
 *
 * Absent `AUTH_JWT_SECRET` there is no key to verify against, so every bearer
 * token is refused. Decoding a JWT without checking its signature (the previous
 * behaviour) let anyone mint an identity by base64-encoding a payload.
 */
export function verifiedTokenSubject(token: string): string | null {
  const secret = process.env.AUTH_JWT_SECRET?.trim();
  if (!secret) return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;

  let header: { alg?: unknown };
  let payload: { sub?: unknown; user_id?: unknown; exp?: unknown; nbf?: unknown };
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || typeof header !== 'object' || header.alg !== 'HS256') return null; // no "none", no algorithm confusion
  if (!payload || typeof payload !== 'object') return null;

  const expected = crypto.createHmac('sha256', secret).update(`${headerPart}.${payloadPart}`).digest();
  const provided = Buffer.from(signaturePart, 'base64url');
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }

  const nowSeconds = Date.now() / 1000;
  if (typeof payload.exp === 'number' && payload.exp <= nowSeconds) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds + 60) return null;

  const sub = payload.sub ?? payload.user_id;
  return sub && validateSafeUserId(String(sub)) ? String(sub) : null;
}

/** Methods that never change server state, so they need no origin check. */
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Describe the bearer credential on a refused request without recording it.
 *
 * A 403 here is often a client that never attached its `Authorization` header,
 * but the response body cannot tell that apart from one whose token was present
 * and rejected. Only presence, scheme and validity are logged: the token itself
 * is a credential and never goes to the log.
 */
function describeBearerCredential(req: Request): Record<string, unknown> {
  const rawHeader = req.headers.authorization;
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const bearerMatch = typeof header === 'string' ? /^Bearer\s+(.*)$/.exec(header.trim()) : null;
  const token = bearerMatch ? bearerMatch[1].trim() : '';

  return {
    authorizationHeaderPresent: typeof header === 'string' && header.length > 0,
    scheme: typeof header === 'string' ? (header.trim().split(/\s+/)[0]?.toLowerCase() ?? null) : null,
    bearerTokenPresent: token.length > 0,
    bearerTokenValid: token.length > 0 && verifiedTokenSubject(token) !== null,
    jwtSecretConfigured: Boolean(process.env.AUTH_JWT_SECRET?.trim()),
  };
}

function rejectCrossSite(req: Request, res: Response): void {
  console.warn('[auth] Refused state-changing request with 403:', {
    method: req.method,
    path: req.path,
    ...describeBearerCredential(req),
  });
  res.status(403).json({
    error: {
      code: 'CROSS_SITE_REQUEST',
      message: 'This request came from another site. Send it from the app origin.',
    },
  });
}

/**
 * Refuse a state-changing request that a browser sent from another site.
 *
 * These routes authenticate with a bearer token or an `x-session-id` header, so
 * a plain cross-site form post cannot carry the victim's identity today. The
 * check exists so that stays true: `Sec-Fetch-Site` and `Origin` are set by the
 * browser and cannot be forged from page script, so any credential the server
 * gains later (a cookie, a proxy-added header) is not reachable from a hostile
 * page without this middleware already refusing the request.
 *
 * Non-browser clients (CLI, server-to-server, mobile webviews) send neither
 * header and are allowed: they never carry ambient credentials.
 */
export function rejectCrossSiteMutation(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_HTTP_METHODS.has(req.method)) {
    next();
    return;
  }

  const fetchSiteHeader = req.headers['sec-fetch-site'];
  const fetchSite = Array.isArray(fetchSiteHeader) ? fetchSiteHeader[0] : fetchSiteHeader;
  if (fetchSite === 'cross-site') {
    rejectCrossSite(req, res);
    return;
  }

  const originHeader = req.headers.origin;
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (origin === undefined) {
    next();
    return;
  }

  // `Origin: null` (sandboxed frame, file:// document) names no host, so it can
  // never match this one. Compare the host, not the scheme: TLS is terminated
  // at the proxy, so the app sees http while the browser sees https.
  let originHost: string | null = null;
  try {
    originHost = origin === 'null' ? null : new URL(origin).host;
  } catch {
    originHost = null;
  }
  const host = req.headers.host;
  const forwardedHostHeader = req.headers['x-forwarded-host'];
  const rawForwarded = Array.isArray(forwardedHostHeader) ? forwardedHostHeader[0] : forwardedHostHeader;
  const forwardedHost = rawForwarded ? rawForwarded.split(',')[0].trim() : '';
  if (!originHost || (!host && !forwardedHost) || (originHost !== host && originHost !== forwardedHost)) {
    rejectCrossSite(req, res);
    return;
  }

  next();
}

/**
 * Authentication and Tenant Scoping Middleware
 *
 * Derives a trusted server-side identity for every request. Resolution order:
 *
 * 1. `Authorization: Bearer <JWT>` — only when `AUTH_JWT_SECRET` is configured
 *    and the HS256 signature, `exp` and `nbf` all verify.
 * 2. `x-session-id` header, or `?sessionId=` for EventSource SSE, which cannot
 *    set headers. The value must match the session-id pattern.
 * 3. Per-client anonymous tenant derived from network context.
 *
 * Client-supplied `x-user-id` is deliberately NOT an identity source: it is a
 * plain string anyone can set, so trusting it let any caller read and write
 * another tenant's runs, conversations, files and credentials.
 *
 * `req.body.userId` is always overwritten with the resolved identity.
 */
export function authenticateUser(req: Request, res: Response, next: NextFunction): void {
  let resolvedUserId: string | null = null;
  let isAnonymous = false;

  // 1. Authorization header — signature verified, never merely decoded.
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      const subject = verifiedTokenSubject(token);
      if (subject) {
        resolvedUserId = subject;
        isAnonymous = false;
      }
    }
  }

  // 2. Session id (header, or query parameter for SSE).
  if (!resolvedUserId) {
    const rawSessionId = req.headers['x-session-id'] ?? req.query.sessionId;
    if (isValidSessionId(rawSessionId)) {
      resolvedUserId = rawSessionId.trim();
      isAnonymous = true;
    }
  }

  // 3. Fallback: a fresh random anonymous tenant per request without a
  // session id. Deriving it from IP+User-Agent made every user behind one
  // NAT with one browser collide into a single tenant, so the fallback must
  // never be shared. The browser client always sends a persistent
  // `sess_<uuid>`; this path only isolates header-less callers.
  if (!resolvedUserId) {
    resolvedUserId = `anon_${crypto.randomBytes(12).toString('hex')}`;
    isAnonymous = true;
  }

  req.user = {
    id: resolvedUserId,
    isAnonymous,
  };

  // Prevent request body spoofing: a caller-supplied userId never wins.
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    (req.body as Record<string, unknown>).userId = resolvedUserId;
  }

  next();
}
