import type { NextFunction, Request, Response } from 'express';

const FRAME_ANCESTORS =
  "frame-ancestors 'self' https://aistudio.google.com https://makersuite.google.com https://*.corp.google.com https://localhost.corp.google.com:26001";

// The Python sandbox worker is a Blob worker that loads Pyodide with
// importScripts() from jsDelivr; blob workers inherit this document policy, so
// without the CDN origin in script-src the Python runtime cannot boot.
export const DOCUMENT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https:",
  "font-src 'self' https://fonts.gstatic.com data:",
  "connect-src 'self' https:",
  "object-src 'none'",
  "base-uri 'self'",
  FRAME_ANCESTORS,
  "form-action 'self'",
].join('; ');

// Vite dev middleware injects an inline @react-refresh preamble and opens an HMR WebSocket.
export const DEV_DOCUMENT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https:",
  "font-src 'self' https://fonts.gstatic.com data:",
  "connect-src 'self' https: ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  FRAME_ANCESTORS,
  "form-action 'self'",
].join('; ');

export const WORKER_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-eval'",
  "worker-src 'none'",
  "connect-src 'none'",
  "style-src 'none'",
  "img-src 'none'",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export interface SecurityHeaderOptions {
  isDev?: boolean;
}

export function contentSecurityPolicyFor(
  req: Request,
  options: SecurityHeaderOptions = {},
): string {
  const pathName = req.path || req.url || '';
  if (
    pathName === '/ptc-worker.js'
    || pathName.endsWith('/ptc-worker.js')
    || pathName === '/js-sandbox-worker.js'
    || pathName.endsWith('/js-sandbox-worker.js')
  ) {
    return WORKER_CSP;
  }
  if (pathName.startsWith('/api')) {
    return API_CSP;
  }
  return options.isDev ? DEV_DOCUMENT_CSP : DOCUMENT_CSP;
}

function writeSecurityHeaders(
  req: Request,
  res: Response,
  options: SecurityHeaderOptions = {},
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const csp = contentSecurityPolicyFor(req, options);
  res.setHeader('Content-Security-Policy', csp);
  // API responses are never embeddable; documents keep relying on CSP
  // frame-ancestors so AI Studio framing still works.
  if (csp === API_CSP) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000');
  }
}

export function createSecurityHeadersMiddleware(options: SecurityHeaderOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    writeSecurityHeaders(req, res, options);
    next();
  };
}

export function applySecurityHeaders(req: Request, res: Response, next: NextFunction): void {
  writeSecurityHeaders(req, res);
  next();
}
