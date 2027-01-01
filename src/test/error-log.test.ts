// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ERROR_LOG_STORAGE_KEY,
  MAX_ERROR_LOG_ENTRIES,
  clearErrorLog,
  describeError,
  dismissErrorEntry,
  exportErrorLog,
  getErrorLogSnapshot,
  recordError,
  redactSecrets,
  resetErrorLogForTests,
  subscribeErrorLog,
} from '../lib/error-log';

describe('error log', () => {
  beforeEach(() => {
    localStorage.clear();
    resetErrorLogForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    resetErrorLogForTests();
  });

  it('redacts provider keys, bearer headers and query credentials', () => {
    const redacted = redactSecrets(
      'failed sk-live-abcdefghijk and Bearer eyJhbGciOi.payload.sig at /v1?api_key=secret123&x=1 password=hunter22',
    );
    expect(redacted).not.toContain('abcdefghijk');
    expect(redacted).not.toContain('eyJhbGciOi');
    expect(redacted).not.toContain('secret123');
    expect(redacted).not.toContain('hunter22');
    expect(redacted).toContain('x=1');
  });

  it('collapses identical failures into one counted entry', () => {
    const first = recordError({ source: 'window', error: new Error('boom') });
    const second = recordError({ source: 'window', error: new Error('boom') });

    const snapshot = getErrorLogSnapshot();
    expect(snapshot.unique).toBe(1);
    expect(snapshot.total).toBe(2);
    expect(snapshot.entries[0].count).toBe(2);
    expect(second?.id).toBe(first?.id);
    expect(second?.firstSeenAt).toBe(first?.firstSeenAt);
    expect(second?.lastSeenAt).toBeGreaterThanOrEqual(first!.lastSeenAt);
  });

  it('keeps different failures separate and newest first', () => {
    recordError({ source: 'api', error: new Error('first') });
    recordError({ source: 'api', error: new Error('second') });

    const messages = getErrorLogSnapshot().entries.map((entry) => entry.message);
    expect(messages).toEqual(['second', 'first']);
    expect(getErrorLogSnapshot().unique).toBe(2);
  });

  it('normalizes non-Error throws instead of dropping them', () => {
    expect(describeError('plain string').message).toBe('plain string');
    expect(describeError({ message: 'object message' }).message).toBe('object message');
    expect(describeError({ code: 42 }).message).toBe('{"code":42}');
    expect(describeError(undefined).message).toBe('undefined');

    recordError({ source: 'promise', error: { message: 'rejected' }, severity: 'warning' });
    expect(getErrorLogSnapshot().entries[0].severity).toBe('warning');
    expect(getErrorLogSnapshot().entries[0].message).toBe('rejected');
  });

  it('bounds the log so a failure loop cannot grow it forever', () => {
    for (let index = 0; index < MAX_ERROR_LOG_ENTRIES + 25; index += 1) {
      recordError({ source: 'manual', error: new Error(`failure ${index}`) });
    }
    expect(getErrorLogSnapshot().entries).toHaveLength(MAX_ERROR_LOG_ENTRIES);
    expect(getErrorLogSnapshot().entries[0].message).toBe(
      `failure ${MAX_ERROR_LOG_ENTRIES + 24}`,
    );
  });

  it('never throws when storage rejects the write', () => {
    vi.useFakeTimers();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    expect(() => recordError({ source: 'storage', error: new Error('disk full') })).not.toThrow();
    expect(() => vi.runAllTimers()).not.toThrow();
    expect(getErrorLogSnapshot().unique).toBe(1);
  });

  it('persists entries and reloads them after a restart', () => {
    vi.useFakeTimers();
    recordError({ source: 'api', error: new Error('survives reload') });
    vi.runAllTimers();

    expect(localStorage.getItem(ERROR_LOG_STORAGE_KEY)).toContain('survives reload');

    vi.useRealTimers();
    resetErrorLogForTests();

    const reloaded = getErrorLogSnapshot();
    expect(reloaded.unique).toBe(1);
    expect(reloaded.entries[0].message).toBe('survives reload');
  });

  it('clears, dismisses and notifies subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeErrorLog(listener);
    const first = recordError({ source: 'manual', error: new Error('one') });
    recordError({ source: 'manual', error: new Error('two') });
    expect(listener).toHaveBeenCalled();

    dismissErrorEntry(first!.id);
    expect(getErrorLogSnapshot().unique).toBe(1);

    clearErrorLog();
    expect(getErrorLogSnapshot().unique).toBe(0);
    expect(getErrorLogSnapshot().total).toBe(0);
    expect(getErrorLogSnapshot().latest).toBeNull();

    unsubscribe();
    const callsAfterUnsubscribe = listener.mock.calls.length;
    recordError({ source: 'manual', error: new Error('three') });
    expect(listener).toHaveBeenCalledTimes(callsAfterUnsubscribe);
  });

  it('exports a report with the secret already stripped', () => {
    recordError({ source: 'api', error: new Error('key sk-live-abcdefghijk rejected') });
    const report = exportErrorLog();
    expect(report).toContain('entries');
    expect(report).not.toContain('abcdefghijk');
    expect(() => JSON.parse(report)).not.toThrow();
  });
});
