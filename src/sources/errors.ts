/**
 * Typed failures for the multi-source layer.
 *
 * Ported from `rsrc/http.py`: a caller decides what to do from `code`, never
 * from the message text. Messages never contain request headers, so a cookie or
 * bearer token cannot leak into a log or a model-visible observation.
 */

import type { SourceErrorCode } from './types';

export class SourceError extends Error {
  readonly code: SourceErrorCode;
  /** Whether an identical request may be retried (5xx and transport failures). */
  readonly retryable: boolean;

  constructor(code: SourceErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.retryable = retryable;
  }
}

export class SourceNetworkError extends SourceError {
  constructor(message: string) {
    super('network_error', message, true);
  }
}

export class SourceRateLimited extends SourceError {
  constructor(message: string) {
    super('rate_limited', message);
  }
}

export class SourceBlocked extends SourceError {
  constructor(message: string) {
    super('blocked', message);
  }
}

export class SourceNotFound extends SourceError {
  constructor(message: string) {
    super('not_found', message);
  }
}

export class SourceUsageError extends SourceError {
  constructor(message: string) {
    super('usage', message);
  }
}

/** True for codes that mean "stop this channel for the rest of the session". */
export function isChannelStop(code: SourceErrorCode): boolean {
  return code === 'rate_limited' || code === 'blocked' || code === 'auth_failed';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): SourceErrorCode {
  return error instanceof SourceError ? error.code : 'upstream_error';
}
