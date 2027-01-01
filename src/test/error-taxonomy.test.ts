import { describe, expect, it } from 'vitest';
import { backoffMs, classifyProviderFault } from '../adapters/error-taxonomy';

describe('provider fault taxonomy', () => {
  it('treats a per-minute Gemini rate limit as retryable, with its hint', () => {
    const fault = classifyProviderFault({
      status: 429,
      message: '429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric. Please retry in 23.4s.',
    });
    expect(fault.kind).toBe('rate_limited');
    expect(fault.retryable).toBe(true);
    expect(fault.retryAfterMs).toBe(23_400);
    expect(fault.countsAgainstCircuit).toBe(false);
  });

  it('treats a daily quota as terminal rather than a wait-and-retry', () => {
    const fault = classifyProviderFault({
      status: 429,
      message: 'You exceeded your current quota. Quota resets per day.',
    });
    expect(fault.kind).toBe('quota_exhausted');
    expect(fault.retryable).toBe(false);
  });

  it('classifies an overflowing prompt without tripping the breaker', () => {
    const fault = classifyProviderFault({ status: 400, message: 'prompt is too long: 214535 tokens > 200000 maximum' });
    expect(fault.kind).toBe('context_overflow');
    expect(fault.retryable).toBe(false);
    expect(fault.countsAgainstCircuit).toBe(false);
  });

  it('never counts auth or bad requests against a circuit', () => {
    expect(classifyProviderFault({ status: 401, message: 'API key not valid' }).countsAgainstCircuit).toBe(false);
    expect(classifyProviderFault({ status: 400, message: 'bad request' }).kind).toBe('bad_request');
  });

  it('counts real provider outages against the circuit', () => {
    expect(classifyProviderFault({ status: 503, message: 'The model is overloaded' }).countsAgainstCircuit).toBe(true);
    expect(classifyProviderFault({ message: 'fetch failed: ECONNRESET' }).kind).toBe('network');
  });

  it('honours Retry-After over its own backoff', () => {
    const fault = classifyProviderFault({ status: 429, message: 'rate limit', retryAfterHeader: '12' });
    expect(fault.retryAfterMs).toBe(12_000);
    expect(backoffMs(0, fault, () => 0)).toBe(12_000);
  });

  it('backs off exponentially with bounded jitter', () => {
    const fault = classifyProviderFault({ status: 503, message: 'unavailable' });
    expect(backoffMs(0, fault, () => 0.5)).toBe(750);
    expect(backoffMs(1, fault, () => 0.5)).toBe(1_500);
    expect(backoffMs(2, fault, () => 0.5)).toBe(3_000);
    expect(backoffMs(20, fault, () => 1)).toBe(30_000);
  });

  it('treats 500/502/504 gateway errors and 408 timeouts as retryable circuit faults, and 402/400/404/422 as non-circuit faults', () => {
    for (const status of [500, 502, 504]) {
      const fault = classifyProviderFault({ status, message: 'Provider returned error' });
      expect(fault.kind).toBe('overloaded');
      expect(fault.retryable).toBe(true);
      expect(fault.countsAgainstCircuit).toBe(true);
    }
    const timeout408 = classifyProviderFault({ status: 408, message: 'Request timeout' });
    expect(timeout408.kind).toBe('timeout');
    expect(timeout408.retryable).toBe(true);
    expect(timeout408.countsAgainstCircuit).toBe(true);

    const billing402 = classifyProviderFault({ status: 402, message: 'Insufficient credits' });
    expect(billing402.kind).toBe('quota_exhausted');
    expect(billing402.retryable).toBe(false);
    expect(billing402.countsAgainstCircuit).toBe(false);

    const bad400WithTimeoutWord = classifyProviderFault({ status: 400, message: 'Invalid network timeout parameter' });
    expect(bad400WithTimeoutWord.kind).toBe('bad_request');
    expect(bad400WithTimeoutWord.retryable).toBe(false);
    expect(bad400WithTimeoutWord.countsAgainstCircuit).toBe(false);
  });

  it('escalates backoff exponentially on repeated rate limits without an explicit Retry-After', () => {
    const fault = classifyProviderFault({ status: 429, message: 'temporarily rate-limited upstream' });
    expect(backoffMs(0, fault, () => 1)).toBe(5_000);
    expect(backoffMs(1, fault, () => 1)).toBe(10_000);
    expect(backoffMs(2, fault, () => 1)).toBe(20_000);
    expect(backoffMs(3, fault, () => 1)).toBe(30_000);
  });
});
