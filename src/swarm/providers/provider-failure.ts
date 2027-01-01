/**
 * Classifies provider responses into actionable failure kinds.
 *
 * Two 429s are not the same failure: a per-minute account limit clears by
 * waiting, a free-tier upstream limit needs another model, and an exhausted
 * daily budget will not clear within this run. The classifier keeps those
 * apart so retry and fallback decisions act on the real cause.
 */
import type { ProviderId } from '../../types/models';
import type { ClassifiedError, ClassifiedErrorType } from '../../types/adapters';
import type { ProviderFailureKind } from '../../types/swarm/reliability';

export interface ProviderFailureInput {
  providerId: ProviderId;
  model?: string;
  status?: number;
  message: string;
  body?: string;
  headers?: Record<string, string | null | undefined>;
  raw?: unknown;
}

export interface ProviderFailureClassification extends ClassifiedError {
  failureKind: ProviderFailureKind;
  retryDomain: 'account' | 'free_tier' | 'upstream' | 'model' | 'request' | 'none';
  providerCode?: string;
  retryDeadline?: number;
}

const FREE_TIER_MODEL = /:free(?:$|\b)/i;
const FREE_TIER_TEXT = /free[- ]tier|free model|:free\b/i;
const ACCOUNT_LIMIT = /account[- ]level|key limit|organization limit|account.*(?:rate|quota)|rate limit.*account/i;
const DAILY_BUDGET = /per\s*day|daily|requests? per day|quota resets? (?:per|each) day|daily limit/i;
const CREDITS = /insufficient credits?|not enough credits?|credit balance|billing|payment required/i;
const MODEL_UNAVAILABLE = /model .*not found|no endpoints found|model is (?:currently )?unavailable|endpoint unavailable|degraded function cannot be invoked|model .*does not exist|model .*is not available/i;
const CONTEXT = /context (?:length|window)|maximum context|prompt is too long|too many tokens|exceeds the (?:model|context)/i;
const AUTH = /api key not valid|invalid api key|api_key_invalid|unauthorized|invalid credentials|authentication/i;
const SAFETY = /blocked the prompt|content policy|safety/i;
const UPSTREAM = /upstream|provider returned error|no available (?:providers|endpoints)|capacity|overloaded/i;

function headerNumber(headers: Record<string, string | null | undefined> | undefined, names: string[]): number | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (!names.includes(key.toLowerCase()) || value == null) continue;
    const num = Number.parseFloat(String(value));
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return undefined;
}

export function parseRetryAfterMs(
  headers: Record<string, string | null | undefined> | undefined,
  message: string,
  body?: string,
): number | undefined {
  const retryAfterMsHeader = headerNumber(headers, ['retry-after-ms']);
  if (retryAfterMsHeader !== undefined && retryAfterMsHeader > 0) return Math.ceil(retryAfterMsHeader);

  const retryAfter = headerNumber(headers, ['retry-after']);
  if (retryAfter !== undefined && retryAfter > 0) return Math.ceil(retryAfter * 1000);

  const resetDelta = headerNumber(headers, [
    'x-ratelimit-reset',
    'x-ratelimit-reset-requests',
    'x-ratelimit-reset-tokens',
    'ratelimit-reset',
  ]);
  if (resetDelta !== undefined && resetDelta > 0) return Math.ceil(resetDelta * 1000);

  const combined = `${message}\n${body ?? ''}`;
  const inMatch = /retry(?:ing)?\s+in\s+([\d.]+)\s*s/i.exec(combined);
  if (inMatch) return Math.ceil(Number(inMatch[1]) * 1000);
  const secondsMatch = /"retry_after"\s*:\s*([\d.]+)/i.exec(combined);
  if (secondsMatch) return Math.ceil(Number(secondsMatch[1]) * 1000);
  const resetAtMatch = /"reset"\s*:\s*(\d{10,})/.exec(combined);
  if (resetAtMatch) {
    const delta = Number(resetAtMatch[1]) * 1000 - Date.now();
    if (delta > 0) return delta;
  }
  return undefined;
}

function extractProviderCode(body?: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; type?: unknown; metadata?: { provider_name?: unknown } }; code?: unknown };
    const code = parsed.error?.code ?? parsed.code;
    if (typeof code === 'string' || typeof code === 'number') return String(code).slice(0, 80);
    if (typeof parsed.error?.type === 'string') return parsed.error.type.slice(0, 80);
  } catch {
    // Non-JSON bodies can still carry a code in text; keep it bounded.
  }
  const m = /"code"\s*:\s*"?([A-Za-z0-9_.-]{2,60})"?/.exec(body);
  return m?.[1];
}

function typeFor(kind: ProviderFailureKind): ClassifiedErrorType {
  switch (kind) {
    case 'auth': return 'auth';
    case 'account_rate_limit':
    case 'free_tier_rate_limit':
    case 'upstream_capacity':
      return 'rate_limit';
    case 'model_unavailable': return 'server';
    case 'request_budget':
    case 'insufficient_credits': return 'quota';
    case 'context_length': return 'context_overflow';
    case 'transient_server': return 'server';
    case 'bad_request': return 'malformed_request';
    case 'safety': return 'content_policy';
    case 'aborted': return 'network';
    default: return 'unknown';
  }
}

export function classifyProviderFailure(input: ProviderFailureInput): ProviderFailureClassification {
  const message = input.message || input.body || 'Unknown provider failure';
  const combined = `${message}\n${input.body ?? ''}`;
  const status = input.status;
  const retryAfterMs = parseRetryAfterMs(input.headers, message, input.body);
  const providerCode = extractProviderCode(input.body);
  const isFreeModel = Boolean(input.model && FREE_TIER_MODEL.test(input.model));
  const isFreeText = FREE_TIER_TEXT.test(combined);
  const now = Date.now();

  const build = (
    kind: ProviderFailureKind,
    retryable: boolean,
    retryDomain: ProviderFailureClassification['retryDomain'],
    extra: Partial<ProviderFailureClassification> = {},
  ): ProviderFailureClassification => {
    const type = typeFor(kind);
    return {
      type,
      message,
      retryable,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(status !== undefined ? { httpStatus: status } : {}),
      providerId: input.providerId,
      ...(input.raw !== undefined ? { raw: input.raw } : input.body ? { raw: input.body.slice(0, 2000) } : {}),
      failureKind: kind,
      retryDomain,
      ...(providerCode ? { providerCode } : {}),
      ...(retryAfterMs !== undefined ? { retryDeadline: now + retryAfterMs } : {}),
      ...extra,
    };
  };

  if (status === 401 || status === 403 || AUTH.test(combined)) {
    return build('auth', false, 'none');
  }
  if (status === 402 || CREDITS.test(combined)) {
    return build('insufficient_credits', false, 'account');
  }
  if (CONTEXT.test(combined)) {
    return build('context_length', false, 'request');
  }
  if (MODEL_UNAVAILABLE.test(combined)) {
    // OpenRouter reports upstream degraded functions as HTTP 400 with a raw
    // detail; it is not a caller bug, but it does not clear in this run either.
    return build('model_unavailable', false, 'model');
  }
  if (DAILY_BUDGET.test(combined) && retryAfterMs === undefined) {
    return build('request_budget', false, isFreeModel ? 'free_tier' : 'account');
  }
  if (status === 429 || /resource_exhausted|rate.?limit|too many requests/i.test(combined)) {
    if (ACCOUNT_LIMIT.test(combined)) {
      return build('account_rate_limit', true, 'account', { retryAfterMs: retryAfterMs ?? 5_000, retryDeadline: now + (retryAfterMs ?? 5_000) });
    }
    if (isFreeModel || isFreeText) {
      const delay = retryAfterMs ?? 5_000;
      return build('free_tier_rate_limit', true, 'free_tier', { retryAfterMs: delay, retryDeadline: now + delay });
    }
    if (UPSTREAM.test(combined) && !ACCOUNT_LIMIT.test(combined)) {
      const delay = retryAfterMs ?? 5_000;
      return build('upstream_capacity', true, 'upstream', { retryAfterMs: delay, retryDeadline: now + delay });
    }
    const delay = retryAfterMs ?? 5_000;
    return build('account_rate_limit', true, 'account', { retryAfterMs: delay, retryDeadline: now + delay });
  }
  if (SAFETY.test(combined)) {
    return build('safety', false, 'request');
  }
  if (/degraded function|cannot be invoked|endpoint unavailable/i.test(combined)) {
    return build('model_unavailable', false, 'model');
  }
  if (status === 400 || status === 404 || status === 422) {
    return build('bad_request', false, 'request');
  }
  if (status === 408) {
    return build('transient_server', true, 'upstream', {
      ...(retryAfterMs !== undefined ? { retryAfterMs, retryDeadline: now + retryAfterMs } : {}),
    });
  }
  if ((status !== undefined && status >= 500) || /overloaded|unavailable|high demand/i.test(combined)) {
    const delay = retryAfterMs ?? 2_000;
    return build('transient_server', true, 'upstream', {
      retryAfterMs: delay,
      retryDeadline: now + delay,
    });
  }
  if (/timed out|timeout|etimedout/i.test(combined)) {
    return build('transient_server', true, 'upstream');
  }
  if (/econnreset|fetch failed|network|socket hang up|econnrefused/i.test(combined)) {
    return build('transient_server', true, 'upstream');
  }
  return build('unknown', false, 'none');
}

export function isFallbackEligibleFailure(failure: { failureKind?: ProviderFailureKind; type?: string; retryable?: boolean; httpStatus?: number }): boolean {
  if (failure.failureKind) {
    return [
      'free_tier_rate_limit',
      'account_rate_limit',
      'upstream_capacity',
      'model_unavailable',
      'transient_server',
      'request_budget',
      'insufficient_credits',
    ].includes(failure.failureKind);
  }
  return failure.type === 'rate_limit'
    || failure.type === 'quota'
    || failure.type === 'server'
    || failure.type === 'provider_outage'
    || (failure.type === 'unknown' && failure.retryable === true);
}
