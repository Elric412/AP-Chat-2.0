import { Router, type NextFunction, type Request, type Response as ExpressResponse } from 'express';
import { authenticateUser } from '../security/auth-middleware';
import { fetchWithConnectTimeout, readChunkWithIdleTimeout } from '../../adapters/stream-read';

const MAX_RATE_LIMIT_BUCKETS = 10_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;

function resolveTargetModel(model?: string): string {
  let modelName = model || 'gemini-3.1-flash-lite';
  if (modelName.startsWith('google/')) modelName = modelName.slice('google/'.length);
  if (modelName.startsWith('models/')) modelName = modelName.slice('models/'.length);

  switch (modelName.toLowerCase()) {
    case 'auto':
    case 'fast':
      return 'gemini-3.1-flash-lite';
    case 'heavy':
      return 'gemini-3.1-pro-preview';
    case 'max':
      return 'gemini-4-argon';
    case 'image':
      return 'gemini-nano-banana-2.1';
    default:
      return modelName;
  }
}

function normalizeGeminiPayload(targetModel: string, payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!payload) return {};
  const rawGenConfig = payload.generationConfig;
  if (!rawGenConfig || typeof rawGenConfig !== 'object') {
    return payload;
  }

  const isGemini4 =
    targetModel.includes('argon') ||
    targetModel.includes('hydrogen') ||
    targetModel.includes('neon') ||
    targetModel.includes('carbon') ||
    targetModel.startsWith('gemini-4');
  const supportsXHigh = targetModel.includes('hydrogen') || targetModel.includes('neon');

  const genConfig: Record<string, unknown> = { ...(rawGenConfig as Record<string, unknown>) };
  const targetPayload: Record<string, unknown> = { ...payload, generationConfig: genConfig };

  if (isGemini4) {
    // Gemini 4 rejects deprecated sampling overrides.
    delete genConfig.temperature;
    delete genConfig.topP;
    delete genConfig.topK;
    delete genConfig.presencePenalty;
    delete genConfig.candidateCount;
  }

  if (genConfig.thinkingConfig && typeof genConfig.thinkingConfig === 'object') {
    const tc: Record<string, unknown> = { ...(genConfig.thinkingConfig as Record<string, unknown>) };
    genConfig.thinkingConfig = tc;
    if (isGemini4) {
      if (tc.thinkingBudget !== undefined) {
        delete tc.thinkingBudget;
        if (!tc.thinkingLevel) tc.thinkingLevel = 'MEDIUM';
      }
      if (typeof tc.thinkingLevel === 'string') {
        let level = tc.thinkingLevel.trim().toUpperCase();
        if (level === 'X-HIGH') level = 'XHIGH';
        if (level === 'XHIGH' && !supportsXHigh) level = 'HIGH';
        if (level === 'MINIMAL') level = 'LOW';
        tc.thinkingLevel = level;
      }
    } else if (typeof tc.thinkingBudget === 'number') {
      tc.thinkingBudget = Math.min(65535, Math.max(-1, tc.thinkingBudget));
    }
  }

  return targetPayload;
}

export function getSharedGeminiApiKey(): string | undefined {
  if (process.env.ALLOW_SHARED_GEMINI_KEY === 'false') return undefined;
  return process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || undefined;
}

export function isSharedGeminiKeyEnabled(): boolean {
  return Boolean(getSharedGeminiApiKey());
}

/** Shared `/gemini/stream` router mounted on `/api` in both Express and Vercel deployments. */
export function createGeminiStreamRouter(): Router {
  const router = Router();
  const streamRequests = new Map<string, { count: number; resetAt: number }>();

  const sweepRateLimits = () => {
    const now = Date.now();
    for (const [key, bucket] of streamRequests) {
      if (bucket.resetAt <= now) streamRequests.delete(key);
    }
  };

  const rateLimitSweep = setInterval(sweepRateLimits, RATE_LIMIT_WINDOW_MS);
  rateLimitSweep.unref?.();

  const streamRateLimit = (req: Request, res: ExpressResponse, next: NextFunction) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let current = streamRequests.get(key);

    if (!current && streamRequests.size >= MAX_RATE_LIMIT_BUCKETS) {
      sweepRateLimits();
      if (streamRequests.size >= MAX_RATE_LIMIT_BUCKETS) {
        res.status(429).json({
          error: { message: 'Too many clients. Try again shortly.', code: 'RATE_LIMITED', retryAfterMs: RATE_LIMIT_WINDOW_MS },
        });
        return;
      }
    }

    if (!current || current.resetAt <= now) {
      current = { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS };
      streamRequests.set(key, current);
      next();
      return;
    }

    if (current.count >= RATE_LIMIT_MAX_REQUESTS) {
      res.status(429).json({
        error: {
          message: 'Too many generation requests. Try again shortly.',
          code: 'RATE_LIMITED',
          retryAfterMs: current.resetAt - now,
        },
      });
      return;
    }

    current.count += 1;
    next();
  };

  router.post('/gemini/stream', authenticateUser, streamRateLimit, async (req: Request, res: ExpressResponse) => {
    try {
      const clientKey = (req.headers['x-goog-api-key'] as string | undefined)?.trim();
      const sharedKey = getSharedGeminiApiKey();
      const apiKey = clientKey || sharedKey;

      if (!apiKey) {
        res.status(401).json({
          error: {
            message: 'No Google API key provided. Add your key in Settings → API Keys to use Gemini models.',
            code: 'AUTH_KEY_MISSING',
          },
        });
        return;
      }

      const { model, payload } = (req.body ?? {}) as {
        model?: string;
        payload?: Record<string, unknown>;
      };

      const targetModel = resolveTargetModel(model);
      const targetPayload = normalizeGeminiPayload(targetModel, payload);
      const googleUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:streamGenerateContent?alt=sse`;

      const abortController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) abortController.abort();
      });

      let response: Response;
      let cleanupConnect: (() => void) | null = null;
      try {
        const connected = await fetchWithConnectTimeout(
          googleUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
              'User-Agent': 'aistudio-build',
            },
            body: JSON.stringify(targetPayload),
            signal: abortController.signal,
          },
          { timeoutMs: 45_000 },
        );
        response = connected.response;
        cleanupConnect = connected.cleanup;
      } catch (err: unknown) {
        if (abortController.signal.aborted) return;
        res.status(502).json({
          error: { message: err instanceof Error ? err.message : 'Model request failed' },
        });
        return;
      }

      if (!response.ok || !response.body) {
        cleanupConnect?.();
        const errorText = await response.text();
        res
          .status(response.status)
          .type('application/json')
          .send(errorText || JSON.stringify({ error: { message: 'Failed to connect to Google Gemini stream' } }));
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await readChunkWithIdleTimeout(reader, undefined, abortController.signal);
          if (done) break;
          if (value && !res.writableEnded) {
            res.write(Buffer.from(value));
            (res as unknown as { flush?: () => void }).flush?.();
          }
        }
      } catch (streamErr: unknown) {
        if (!abortController.signal.aborted && !res.writableEnded) {
          const msg = streamErr instanceof Error ? streamErr.message : 'Upstream Gemini stream timed out';
          res.write(`data: ${JSON.stringify({ error: { message: msg, code: 504 } })}\n\n`);
        }
      } finally {
        cleanupConnect?.();
        reader.releaseLock();
      }
      if (!res.writableEnded) res.end();
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'AbortError') return;
      console.error('[server] Gemini stream error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          error: {
            message: err instanceof Error ? err.message : 'Internal streaming error',
          },
        });
      } else {
        res.end();
      }
    }
  });

  return router;
}
