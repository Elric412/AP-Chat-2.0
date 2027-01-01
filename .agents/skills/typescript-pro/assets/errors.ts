/**
 * AppError — a typed error class hierarchy with a literal `code` discriminant.
 *
 * Throw `AppError` only from infrastructure-level failures or programmer-error paths.
 * Use Result<T, AppError> for service-layer outcomes you want callers to handle.
 *
 * The HTTP layer maps `error.code` to a status code via assertNever-checked exhaustive
 * switches, so adding a new code breaks compilation in the one place that needs updating.
 */

export type ErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'UNAUTHENTICATED'
  | 'VALIDATION_FAILED'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'PRECONDITION_FAILED'
  | 'UNPROCESSABLE_ENTITY'
  | 'INTERNAL'
  | 'BAD_GATEWAY'
  | 'SERVICE_UNAVAILABLE';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(opts: {
    code: ErrorCode;
    statusCode: number;
    message: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(opts.message, { cause: opts.cause });
    this.name = 'AppError';
    this.code = opts.code;
    this.statusCode = opts.statusCode;
    this.details = opts.details ? Object.freeze({ ...opts.details }) : undefined;
  }
}

// Convenience constructors — the canonical way to throw structured errors

export const NotFound = (msg = 'Not found', cause?: unknown): AppError =>
  new AppError({ code: 'NOT_FOUND', statusCode: 404, message: msg, cause });

export const Forbidden = (msg = 'Forbidden', cause?: unknown): AppError =>
  new AppError({ code: 'FORBIDDEN', statusCode: 403, message: msg, cause });

export const Unauthenticated = (msg = 'Unauthenticated', cause?: unknown): AppError =>
  new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, message: msg, cause });

export const ValidationFailed = (
  details: Record<string, unknown>,
  msg = 'Validation failed',
): AppError =>
  new AppError({ code: 'VALIDATION_FAILED', statusCode: 400, message: msg, details });

export const Conflict = (msg = 'Conflict', cause?: unknown): AppError =>
  new AppError({ code: 'CONFLICT', statusCode: 409, message: msg, cause });

export const RateLimited = (retryAfterMs: number): AppError =>
  new AppError({
    code: 'RATE_LIMITED',
    statusCode: 429,
    message: 'Too many requests',
    details: { retryAfterMs },
  });

export const PreconditionFailed = (msg = 'Precondition failed', cause?: unknown): AppError =>
  new AppError({ code: 'PRECONDITION_FAILED', statusCode: 412, message: msg, cause });

export const UnprocessableEntity = (
  details: Record<string, unknown>,
  msg = 'Unprocessable entity',
): AppError =>
  new AppError({ code: 'UNPROCESSABLE_ENTITY', statusCode: 422, message: msg, details });

export const Internal = (msg = 'Internal Server Error', cause?: unknown): AppError =>
  new AppError({ code: 'INTERNAL', statusCode: 500, message: msg, cause });

export const BadGateway = (msg = 'Upstream service failed', cause?: unknown): AppError =>
  new AppError({ code: 'BAD_GATEWAY', statusCode: 502, message: msg, cause });

export const ServiceUnavailable = (msg = 'Service unavailable', cause?: unknown): AppError =>
  new AppError({ code: 'SERVICE_UNAVAILABLE', statusCode: 503, message: msg, cause });

/**
 * Type guard for AppError. Use in catch blocks before falling through to generic handling.
 */
export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
