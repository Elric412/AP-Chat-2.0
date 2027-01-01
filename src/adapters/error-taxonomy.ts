/**
 * One classifier for provider faults.
 *
 * Before this file, three classifiers disagreed: the Google adapter called
 * `RESOURCE_EXHAUSTED` retryable, the runner's regex called anything matching
 * "quota" a hard failure, and the circuit breaker counted 429s as provider
 * outages. A per-minute rate limit therefore failed the run *and* opened the
 * breaker for every other tenant. This module is the single answer to "what
 * happened, can we retry, and should it trip a breaker".
 */

export type FaultKind =
  | 'rate_limited'
  | 'quota_exhausted'
  | 'overloaded'
  | 'timeout'
  | 'network'
  | 'auth'
  | 'context_overflow'
  | 'safety_block'
  | 'bad_request'
  | 'unknown';

export interface ProviderFault {
  kind: FaultKind;
  retryable: boolean;
  retryAfterMs?: number;
  /** Only server-side faults may open a circuit breaker. */
  countsAgainstCircuit: boolean;
  message: string;
}

const RETRY_IN = /retry(?:ing)?\s+in\s+([\d.]+)\s*s/i;
const DAILY_QUOTA = /per\s*day|daily|billing|exceeded your current quota|credit balance/i;
const CONTEXT_OVERFLOW =
  /context (?:length|window)|maximum context|prompt is too long|too many tokens|exceeds the (?:model|context)/i;

export function classifyProviderFault(input: {
  status?: number;
  message: string;
  retryAfterHeader?: string | null;
}): ProviderFault {
  const message = input.message || '';
  const lower = message.toLowerCase();
  const status = input.status;

  const headerSeconds = input.retryAfterHeader ? Number(input.retryAfterHeader) : Number.NaN;
  const hintSeconds = RETRY_IN.exec(message)?.[1];
  const retryAfterMs = Number.isFinite(headerSeconds) && headerSeconds > 0
    ? Math.ceil(headerSeconds * 1000)
    : hintSeconds
      ? Math.ceil(Number(hintSeconds) * 1000)
      : undefined;

  if (CONTEXT_OVERFLOW.test(message)) {
    return { kind: 'context_overflow', retryable: false, countsAgainstCircuit: false, message };
  }
  if (status === 401 || status === 403 || /api key not valid|invalid api key|api_key_invalid/i.test(message)) {
    return { kind: 'auth', retryable: false, countsAgainstCircuit: false, message };
  }
  if (status === 402) {
    return { kind: 'quota_exhausted', retryable: false, countsAgainstCircuit: false, message };
  }
  if (status === 429 || /resource_exhausted|rate.?limit|too many requests/i.test(lower)) {
    // A daily/billing quota does not clear by waiting a few seconds.
    if (DAILY_QUOTA.test(message) && retryAfterMs === undefined) {
      return { kind: 'quota_exhausted', retryable: false, countsAgainstCircuit: false, message };
    }
    return {
      kind: 'rate_limited',
      retryable: true,
      retryAfterMs: retryAfterMs ?? 5_000,
      countsAgainstCircuit: false,
      message,
    };
  }
  if (/blocked the prompt|safety/i.test(lower)) {
    return { kind: 'safety_block', retryable: false, countsAgainstCircuit: false, message };
  }
  if (status === 400 || status === 404 || status === 422) {
    return { kind: 'bad_request', retryable: false, countsAgainstCircuit: false, message };
  }
  if (status === 408) {
    return { kind: 'timeout', retryable: true, ...(retryAfterMs ? { retryAfterMs } : {}), countsAgainstCircuit: true, message };
  }
  if ((status !== undefined && status >= 500) || /overloaded|unavailable|high demand/i.test(lower)) {
    return { kind: 'overloaded', retryable: true, ...(retryAfterMs ? { retryAfterMs } : {}), countsAgainstCircuit: true, message };
  }
  if (/timed out|timeout|etimedout/i.test(lower)) {
    return { kind: 'timeout', retryable: true, countsAgainstCircuit: true, message };
  }
  if (/econnreset|fetch failed|network|socket hang up|econnrefused|streaming connection failed|upstream.*stream(?:ing)?.*fail|connection (?:reset|closed|dropped)/i.test(lower)) {
    return { kind: 'network', retryable: true, countsAgainstCircuit: true, message };
  }
  return { kind: 'unknown', retryable: false, countsAgainstCircuit: false, message };
}

/** Exponential backoff with full jitter; honours Retry-After; capped per wait. */
export function backoffMs(attempt: number, fault: ProviderFault, rand: () => number = Math.random): number {
  const start = fault.kind === 'rate_limited' ? 5_000 : 1_000;
  const base = Math.min(30_000, start * 2 ** Math.max(0, attempt));
  const jittered = base * (0.5 + rand() * 0.5);
  return Math.max(fault.retryAfterMs ?? 0, Math.round(jittered));
}
