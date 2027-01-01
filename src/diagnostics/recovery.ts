import type { FailureClass } from '../agent/recovery';
import type { ErrorCategory } from './types';

export type RecoveryAction =
  | 'fix_contract'
  | 'configure_credentials'
  | 'respect_retry_after'
  | 'bounded_retry'
  | 'fallback_provider'
  | 'repair_plan'
  | 'preserve_and_recover'
  | 'resume_from_checkpoint'
  | 'stop';

export interface RecoveryDirective {
  action: RecoveryAction;
  retryable: boolean;
  reason: string;
  maxAttempts?: number;
  retryAfterMs?: number;
  requiresIdempotency?: boolean;
  safeToResume?: boolean;
}

export interface RecoveryContext {
  category?: ErrorCategory;
  failureClass?: FailureClass | string;
  httpStatus?: number;
  timedOut?: boolean;
  aborted?: boolean;
  retryAfterMs?: number;
  nonIdempotent?: boolean;
  attempts?: number;
  durableProgress?: boolean;
  plannerTimeout?: boolean;
  searchFallbackAvailable?: boolean;
  workerBranch?: boolean;
}

const IMMUTABLE_RE = /Cannot assign to read only property|Cannot add property|object is not extensible|not extensible|read[- ]?only property/i;
const RATE_LIMIT_RE = /rate limit|too many requests|\b429\b/i;
const AUTH_RE = /unauthori[sz]ed|forbidden|invalid api key|api key|credential|\b401\b|\b403\b/i;
const TIMEOUT_RE = /\btimed? ?out\b|\btimeout\b|\bstalled\b|\bdeadline exceeded\b/i;
const TRANSIENT_RE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|\b503\b|\b502\b|\b504\b/i;
const SEARCH_RE = /search|provider|backend/i;

/**
 * Decide the safest next action from observed evidence. This function never
 * performs I/O and never retries anything by itself: callers only execute a
 * retry/fallback when the directive explicitly allows it.
 */
const UPSTREAM_DEGRADED_RE = /degraded function|cannot be invoked|endpoint unavailable|model is currently unavailable/i;

export function classifyRecovery(error: unknown, context: RecoveryContext = {}): RecoveryDirective {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error ?? '');
  const status = context.httpStatus
    ?? (error && typeof error === 'object'
      ? numberField(error, ['httpStatus', 'status', 'statusCode'])
      : undefined);
  const category = context.category;
  const failureClass = context.failureClass;
  const after = context.retryAfterMs
    ?? (error && typeof error === 'object' ? numberField(error, ['retryAfterMs', 'retryAfter']) : undefined);
  const attempts = context.attempts ?? 0;

  if (context.aborted) {
    return { action: 'stop', retryable: false, reason: 'Cancellation stops work; it is not retried.' };
  }

  if (category === 'immutable_mutation' || IMMUTABLE_RE.test(message)) {
    return {
      action: 'fix_contract',
      retryable: false,
      reason: 'An immutable object crossed a boundary that mutates it. Fix the ownership/mutability contract; retrying the same input cannot succeed.',
    };
  }

  if (
    category === 'permission'
    || failureClass === 'AUTHENTICATION_ERROR'
    || failureClass === 'PERMISSION_DENIED'
    || status === 401
    || status === 403
    || AUTH_RE.test(message)
  ) {
    return {
      action: 'configure_credentials',
      retryable: false,
      reason: 'Authentication/permission failure will not change by retrying. Expose the missing or rejected configuration.',
    };
  }

  if (UPSTREAM_DEGRADED_RE.test(message)) {
    return {
      action: 'fallback_provider',
      retryable: false,
      reason: 'The upstream provider endpoint or model is degraded and cannot be invoked. Switch models or providers instead of retrying the same endpoint.',
    };
  }

  if (failureClass === 'PRECONDITION_MISSING') {
    return {
      action: 'repair_plan',
      retryable: false,
      reason: 'A required precondition was not met (for example, the file changed or was not read before writing). Satisfy the prerequisite and retry with current state.',
    };
  }

  if (
    category === 'validation'
    || category === 'protocol'
    || failureClass === 'SCHEMA_ERROR'
    || failureClass === 'MISSING_ARGUMENT'
    || failureClass === 'FORMAT_ERROR'
    || failureClass === 'PROTOCOL_ERROR'
    || status === 400
    || status === 422
  ) {
    return {
      action: 'repair_plan',
      retryable: false,
      reason: 'Invalid input or output shape is not transient. Expose the validation details and repair only when safe.',
    };
  }

  if (status === 429 || failureClass === 'RATE_LIMIT' || RATE_LIMIT_RE.test(message)) {
    if (context.nonIdempotent) {
      return {
        action: 'stop',
        retryable: false,
        reason: 'Provider rate-limited a non-idempotent operation. Do not retry without an idempotency guarantee.',
        ...(after !== undefined ? { retryAfterMs: Math.max(0, after) } : {}),
      };
    }
    if (category === 'search' && context.searchFallbackAvailable) {
      return {
        action: 'fallback_provider',
        retryable: true,
        maxAttempts: 1,
        requiresIdempotency: true,
        ...(after !== undefined ? { retryAfterMs: Math.max(0, after) } : {}),
        reason: 'Search provider rate-limited the request; use a configured eligible fallback before retrying.',
      };
    }
    return {
      action: after !== undefined ? 'respect_retry_after' : 'bounded_retry',
      retryable: attempts < 3,
      maxAttempts: 3,
      requiresIdempotency: true,
      ...(after !== undefined ? { retryAfterMs: Math.max(0, after) } : {}),
      reason: 'Provider rate limit is transient; retry with a bounded budget and respect Retry-After.',
    };
  }

  if (context.plannerTimeout || (category === 'planning' && (context.timedOut || TIMEOUT_RE.test(message)))) {
    return {
      action: 'repair_plan',
      retryable: false,
      reason: 'Planner timed out. Preserve any valid work and use only the existing bounded deterministic fallback strategy.',
    };
  }

  if (category === 'checkpoint' || category === 'persistence') {
    return {
      action: context.durableProgress ? 'resume_from_checkpoint' : 'preserve_and_recover',
      retryable: false,
      safeToResume: context.durableProgress === true,
      reason: context.durableProgress
        ? 'Checkpoint storage failed; completed work that is durable can still be resumed.'
        : 'Checkpoint storage failed; expose that durable recovery is not safe from this checkpoint.',
    };
  }

  if (category === 'search') {
    if (context.searchFallbackAvailable) {
      return {
        action: 'fallback_provider',
        retryable: true,
        maxAttempts: 1,
        requiresIdempotency: true,
        reason: 'Search provider failed; try another configured provider when eligible.',
      };
    }
    return {
      action: status === 429 ? 'respect_retry_after' : 'bounded_retry',
      retryable: !context.nonIdempotent && attempts < 2 && (status === undefined || status === 429 || status >= 500 || context.timedOut === true || TRANSIENT_RE.test(message)),
      maxAttempts: 2,
      requiresIdempotency: true,
      reason: 'Search provider failure; retry only bounded transient failures and never hide an empty-result success.',
    };
  }

  if (
    context.timedOut
    || failureClass === 'TIMEOUT'
    || failureClass === 'NETWORK_TRANSIENT'
    || status === 408
    || status === 502
    || status === 503
    || status === 504
    || TIMEOUT_RE.test(message)
    || TRANSIENT_RE.test(message)
  ) {
    const retryable = !context.nonIdempotent && attempts < 3;
    return {
      action: category === 'provider' || category === 'model' ? 'fallback_provider' : 'bounded_retry',
      retryable,
      maxAttempts: 3,
      requiresIdempotency: true,
      reason: context.nonIdempotent
        ? 'Transient failure on a non-idempotent operation; do not retry automatically.'
        : 'Transient provider/network failure; bounded retry or an eligible fallback is safe.',
    };
  }

  if (category === 'cancellation') {
    return { action: 'stop', retryable: false, reason: 'Cancellation stops work and is not reported as an unexpected failure.' };
  }

  if (context.workerBranch || category === 'worker_execution' || category === 'worker_initialization' || category === 'scheduler' || category === 'deadlock') {
    return {
      action: 'preserve_and_recover',
      retryable: false,
      reason: 'A worker/branch failed; preserve completed sibling results and recover only the affected branch.',
    };
  }

  if (category === 'verification' || category === 'synthesis') {
    return {
      action: 'preserve_and_recover',
      retryable: false,
      reason: 'Verification or synthesis failed; completed work stays durable and is reported honestly.',
    };
  }

  if (SEARCH_RE.test(message) && context.searchFallbackAvailable) {
    return {
      action: 'fallback_provider',
      retryable: true,
      maxAttempts: 1,
      requiresIdempotency: true,
      reason: 'Search-related failure with an eligible configured fallback.',
    };
  }

  return {
    action: 'stop',
    retryable: false,
    reason: 'No safe automatic recovery is known for this failure; surface it with its original context.',
  };
}

function numberField(value: object, keys: string[]): number | undefined {
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    if (typeof record[key] === 'number' && Number.isFinite(record[key] as number)) {
      return record[key] as number;
    }
  }
  return undefined;
}
