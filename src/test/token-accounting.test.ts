// @vitest-environment jsdom
/**
 * Token accounting.
 *
 * These are invariants, not a comparison against a real tokenizer: ASCII prose
 * keeps the historical 4:1 ratio, CJK and JSON stop being under-counted, and a
 * budget decision charges the answer before it decides what fits.
 */
import { describe, expect, it } from 'vitest';
import {
  accountContext,
  estimateJsonTokens,
  estimateTokens,
  MESSAGE_OVERHEAD_TOKENS,
  outputReserveFor,
} from '../lib/token-accounting';

describe('estimateTokens', () => {
  it('keeps the historical ratio for ASCII prose', () => {
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });

  it('charges JSON and code tighter than prose', () => {
    const schema = JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } });
    expect(estimateTokens(schema, 'json')).toBeGreaterThan(estimateTokens(schema));
    expect(estimateTokens('const x = fn(a, b);', 'code')).toBeGreaterThanOrEqual(estimateTokens('const x = fn(a, b);'));
  });

  it('does not under-count CJK the way chars/4 does', () => {
    const chinese = '研究证据的可信度';
    expect(estimateTokens(chinese)).toBe(chinese.length);
    expect(estimateTokens(chinese)).toBeGreaterThan(Math.ceil(chinese.length / 4));
  });

  it('charges emoji and accented text between ASCII and CJK', () => {
    const mixed = 'café 🚀';
    expect(estimateTokens(mixed)).toBeGreaterThan(0);
    expect(estimateTokens(mixed)).toBeLessThanOrEqual(mixed.length);
  });

  it('is free for empty text and never zero for real content', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens(' ')).toBe(1);
  });

  it('estimates a serialized value without throwing on cycles', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(estimateJsonTokens(cyclic)).toBeGreaterThan(0);
    expect(estimateJsonTokens(undefined)).toBe(0);
  });
});

describe('outputReserveFor', () => {
  it('reserves the requested ceiling', () => {
    expect(outputReserveFor(4096, 128_000)).toBe(4096);
  });

  it('never lets the reserve take more than half the window', () => {
    expect(outputReserveFor(100_000, 32_000)).toBe(16_000);
  });
});

describe('accountContext', () => {
  const base = {
    contextWindow: 10_000,
    maxOutputTokens: 1_000,
    system: 's'.repeat(400),
    pendingUser: 'u'.repeat(80),
  };

  it('charges system, tools, history and the pending turn', () => {
    const account = accountContext({ ...base, tools: [{ name: 'x' }], historyTokens: 500 });

    expect(account.systemTokens).toBe(100);
    expect(account.toolTokens).toBeGreaterThan(0);
    expect(account.pendingTokens).toBe(20 + MESSAGE_OVERHEAD_TOKENS);
    expect(account.inputTokens).toBe(
      account.systemTokens + account.toolTokens + account.historyTokens + account.attachmentTokens + account.pendingTokens,
    );
    expect(account.fits).toBe(true);
    expect(account.overflowTokens).toBe(0);
  });

  it('reports overflow instead of silently exceeding the window', () => {
    const account = accountContext({ ...base, contextWindow: 2_000, historyTokens: 5_000 });

    expect(account.fits).toBe(false);
    expect(account.overflowTokens).toBe(account.inputTokens + account.outputReserve - 2_000);
  });

  it('reports the space actually left for history', () => {
    const account = accountContext({ contextWindow: 10_000, maxOutputTokens: 2_000, system: 's'.repeat(400) });

    expect(account.availableForHistory).toBe(10_000 - 2_000 - account.systemTokens);
  });
});
