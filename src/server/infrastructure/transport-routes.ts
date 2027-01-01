/**
 * Transport API and public webhook ingress.
 *
 * `transportWebhookRouter` is mounted before session authentication because
 * external senders do not carry a session; the HMAC signature over the raw body
 * is the authentication. Authenticated binding/outbox routes are mounted on
 * `transportRouter` after `authenticateUser` and never accept a tenant id from
 * the request.
 */

import { Router, type Request, type Response } from 'express';
import { ensureExecutionReady } from '../execution/runtime';
import { getInfrastructureRuntime } from './service';
import { TransportError } from '../../infrastructure/transport';

function body(req: Request): Record<string, unknown> {
  const raw = req.body;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

function transportStatus(error: TransportError): number {
  switch (error.code) {
    case 'not_found':
      return 404;
    case 'invalid_signature':
    case 'stale_signature':
      return 401;
    case 'replay':
    case 'replay_detected':
    case 'conflict':
      return 409;
    case 'forbidden':
      return 403;
    case 'secret_unavailable':
      return 503;
    default:
      return 400;
  }
}

function handleTransportError(res: Response, error: unknown): void {
  if (error instanceof TransportError) {
    fail(res, transportStatus(error), `TRANSPORT_${error.code.toUpperCase()}`, error.message);
    return;
  }
  fail(res, 500, 'TRANSPORT_ERROR', 'Internal transport error.');
}

export const transportWebhookRouter = Router();

transportWebhookRouter.post('/infrastructure/transports/webhooks/:bindingId', async (req, res) => {
  if (!ensureExecutionReady(res)) return;
  const raw = (req as Request & { rawBody?: Buffer | string }).rawBody;
  if (raw === undefined || (Buffer.isBuffer(raw) && raw.length === 0) || raw === '') {
    fail(res, 400, 'TRANSPORT_RAW_BODY_UNAVAILABLE', 'Raw request body is required for webhook signature verification.');
    return;
  }
  try {
    const result = await getInfrastructureRuntime().transport.receiveInbound({
      bindingId: String(req.params.bindingId),
      rawBody: raw,
      headers: req.headers,
    });
    res.status(202).json({
      accepted: true,
      conversationId: result.conversationId,
      turnId: result.turn.id,
      messageId: result.messageId,
      duplicate: result.duplicate,
    });
  } catch (error) {
    handleTransportError(res, error);
  }
});

export const transportRouter = Router();

function actor(req: Request): string {
  return req.user?.id ?? 'unauthenticated';
}

transportRouter.use('/infrastructure/transports', (req, res, next) => {
  // Public webhook ingress is owned by transportWebhookRouter.
  if (req.path.startsWith('/webhooks/')) return next();
  if (!ensureExecutionReady(res)) return;
  next();
});

transportRouter.post('/infrastructure/transports/bindings', (req, res) => {
  try {
    const binding = getInfrastructureRuntime().transport.createBinding(actor(req), body(req));
    res.status(201).json({ binding });
  } catch (error) {
    handleTransportError(res, error);
  }
});

transportRouter.get('/infrastructure/transports/bindings', (req, res) => {
  try {
    res.json({ bindings: getInfrastructureRuntime().transport.listBindings(actor(req)) });
  } catch (error) {
    handleTransportError(res, error);
  }
});

transportRouter.delete('/infrastructure/transports/bindings/:bindingId', (req, res) => {
  try {
    const binding = getInfrastructureRuntime().transport.deactivateBinding(actor(req), String(req.params.bindingId));
    res.json({ binding });
  } catch (error) {
    handleTransportError(res, error);
  }
});

transportRouter.post('/infrastructure/transports/outbound', (req, res) => {
  try {
    const input = body(req);
    const bindingId = typeof input.bindingId === 'string' && input.bindingId.trim() ? input.bindingId.trim() : '';
    const text = typeof input.text === 'string' ? input.text : '';
    if (!bindingId || !text) {
      fail(res, 400, 'TRANSPORT_INVALID', 'bindingId and text are required.');
      return;
    }
    const result = getInfrastructureRuntime().transport.enqueueOutbound(actor(req), {
      bindingId,
      text,
      ...(typeof input.transportId === 'string' ? { transportId: input.transportId } : {}),
      ...(typeof input.conversationId === 'string' ? { conversationId: input.conversationId } : {}),
      ...(typeof input.replyTo === 'string' ? { replyTo: input.replyTo } : {}),
      ...(typeof input.idempotencyKey === 'string' ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? { metadata: input.metadata as Record<string, unknown> }
        : {}),
    });
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    handleTransportError(res, error);
  }
});

transportRouter.get('/infrastructure/transports/outbound', (req, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    res.json({
      outbound: getInfrastructureRuntime().transport.listOutbound(actor(req), {
        ...(status ? { status } : {}),
        ...(typeof limitRaw === 'number' && Number.isFinite(limitRaw) ? { limit: limitRaw } : {}),
      }),
    });
  } catch (error) {
    handleTransportError(res, error);
  }
});

transportRouter.get('/infrastructure/transports/outbound/:outboundId', (req, res) => {
  const outbound = getInfrastructureRuntime().transport.getOutbound(actor(req), String(req.params.outboundId));
  if (!outbound) {
    fail(res, 404, 'TRANSPORT_NOT_FOUND', 'Outbound message not found.');
    return;
  }
  res.json({ outbound });
});

transportRouter.post('/infrastructure/transports/outbox/process', async (req, res) => {
  try {
    const input = body(req);
    const limitRaw = typeof input.limit === 'number' ? input.limit : undefined;
    const results = await getInfrastructureRuntime().transport.processOutbox({
      tenantId: actor(req),
      ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
    });
    res.json({ results });
  } catch (error) {
    handleTransportError(res, error);
  }
});
