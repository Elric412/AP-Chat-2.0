/**
 * Normalize Vercel's Node.js request/response helpers before Express sees them.
 *
 * Vercel's runtime attaches own `query`, `cookies` and `body` accessors to the
 * request, consumes the request stream up front, and adds own `json`, `send`,
 * `status` and `redirect` methods to the response. Express 5 keeps its own
 * implementations on the response prototype and parses bodies from the live
 * stream. Leaving both layers active makes POST/PUT/PATCH handling depend on
 * Vercel's stream replay shim and caused `FUNCTION_INVOCATION_FAILED` on
 * workspace creation.
 *
 * This module materializes the helper values once, marks the body as already
 * parsed so body parsers skip the dead stream, and removes the response
 * overrides so Express's tested response methods run. Outside Vercel (or when
 * `NODEJS_HELPERS=0`) it is a no-op.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

/** Present on requests whose body was already parsed by the host runtime. */
export const PREPARSED_BODY = Symbol.for('apchat.preparsedRequestBody');

type HelperRequest = IncomingMessage & {
  body?: unknown;
  query?: unknown;
  cookies?: unknown;
};

type HelperResponse = ServerResponse & {
  json?: unknown;
  send?: unknown;
  status?: unknown;
  redirect?: unknown;
};

export interface ServerlessRequestProblem {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
}

const RESPONSE_HELPERS = ['json', 'send', 'status', 'redirect'] as const;

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Run a lazy helper getter once and replace it with a plain writable value.
 * A body getter throws when the host runtime rejects the payload (for example
 * malformed JSON); the caller turns that into a controlled 400 response.
 */
function materialize(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor && typeof descriptor.get === 'function') {
    const value = descriptor.get.call(target) as unknown;
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    });
    return value;
  }
  return (target as Record<string, unknown>)[key];
}

export function isPreparsedRequest(req: IncomingMessage): boolean {
  return (req as unknown as Record<symbol, unknown>)[PREPARSED_BODY] === true;
}

/**
 * Remove host helper overrides and return a problem when the host rejected the
 * request body. Returns null when the request is ready for Express.
 */
export function normalizeServerlessRequest(
  req: IncomingMessage,
  res: ServerResponse,
): ServerlessRequestProblem | null {
  const request = req as HelperRequest;
  const response = res as HelperResponse;
  const hasRequestHelpers = Object.getOwnPropertyDescriptor(request, 'body')?.get !== undefined
    || Object.getOwnPropertyDescriptor(request, 'query')?.get !== undefined;
  const hasResponseHelpers = RESPONSE_HELPERS.some((key) => hasOwn(response, key));
  if (!hasRequestHelpers && !hasResponseHelpers) return null;

  const method = (request.method ?? 'GET').toUpperCase();
  const carriesBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

  try {
    materialize(request, 'query');
    materialize(request, 'cookies');
    const body = materialize(request, 'body');
    if (carriesBody) {
      request.body = body;
      (request as unknown as Record<symbol, unknown>)[PREPARSED_BODY] = true;
    }
  } catch (error) {
    const statusCode = isObject(error) && error.statusCode === 400 ? 400 : 400;
    return {
      statusCode,
      code: 'INVALID_REQUEST_BODY',
      message: error instanceof Error && error.message ? error.message : 'Request body is not valid.',
    };
  }

  // Drop the host overrides so Express's own response helpers handle the reply.
  for (const key of RESPONSE_HELPERS) {
    const descriptor = Object.getOwnPropertyDescriptor(response, key);
    if (descriptor?.configurable) {
      delete (response as unknown as Record<string, unknown>)[key];
    }
  }

  return null;
}
