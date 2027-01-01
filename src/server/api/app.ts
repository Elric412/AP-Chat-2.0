import express, { type NextFunction, type Request, type Response } from 'express';
import { apiRouter } from './routes';
import { createGeminiStreamRouter, isSharedGeminiKeyEnabled } from './gemini-stream';
import { serverCapabilities } from '../runtime/capabilities';
import { rejectCrossSiteMutation } from '../security/auth-middleware';
import { applySecurityHeaders } from '../security/security-headers';
import { setContextArchiveStore } from '../../context/archive';
import { serverContextArchiveStore } from '../storage/context-archive';
import { isPreparsedRequest } from './serverless-request';

// Re-exported so the pre-bundled serverless entry (`api/_app.mjs`) can
// normalize host request helpers without importing TypeScript sources.
export { normalizeServerlessRequest } from './serverless-request';

/**
 * The `/api` surface as a standalone Express app.
 *
 * Mounted by `api/[...path].js` on stateless serverless hosts. Owns `/api/*`
 * routes and `/api/gemini/stream`, while leaving `durableRuns: false` because
 * no background scheduler runs here.
 */
export function createApiApp(): express.Express {
  setContextArchiveStore(serverContextArchiveStore);
  const app = express();
  app.disable('x-powered-by');
  const proxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? '1', 10);
  app.set('trust proxy', Number.isFinite(proxyHops) ? proxyHops : 1);
  app.use(applySecurityHeaders);

  // On serverless hosts the body may already be parsed from a consumed stream.
  // Skip Express's body parsers for those requests so they never read a dead
  // stream or overwrite the parsed payload with an empty object.
  const jsonParser = express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      // Webhook signatures cover the exact raw bytes; keep them only for the
      // public webhook ingress path.
      if (req.url?.includes('/infrastructure/transports/webhooks/')) {
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    },
  });
  const urlencodedParser = express.urlencoded({ extended: true, limit: '10mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isPreparsedRequest(req)) {
      next();
      return;
    }
    jsonParser(req, res, next);
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isPreparsedRequest(req)) {
      next();
      return;
    }
    urlencodedParser(req, res, next);
  });

  app.use('/api', rejectCrossSiteMutation);
  app.use('/api', apiRouter);
  app.use('/api', createGeminiStreamRouter());
  app.use('/api/health', (_req, res) => {
    const capabilities = { ...serverCapabilities, geminiProxy: true };
    res.json({
      status: 'ok',
      geminiConfigured: isSharedGeminiKeyEnabled(),
      defaultFreeModel: 'gemini-3.1-flash-lite',
      geminiProxy: true,
      capabilities,
    });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found', status: 404 });
  });

  // Terminal error boundary: always answer with JSON and never let an error
  // escape to the platform runtime as an unhandled crash.
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    void next;
    const candidate = typeof error === 'object' && error !== null
      ? (error as { status?: unknown; statusCode?: unknown })
      : null;
    const rawStatus = typeof candidate?.status === 'number'
      ? candidate.status
      : typeof candidate?.statusCode === 'number'
        ? candidate.statusCode
        : 500;
    const status = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) {
      console.error('[api] request failed:', {
        method: req.method,
        path: req.path,
        status,
        message,
      });
    }
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(status).json({
      error: status >= 500
        ? { code: 'SERVER_ERROR', message: 'Internal server error.' }
        : { code: 'BAD_REQUEST', message: status === 400 ? message : 'The request is not valid.' },
    });
  });

  return app;
}
