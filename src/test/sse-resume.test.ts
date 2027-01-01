import { describe, expect, it } from 'vitest';
import { resolveResumeCursor, sseFrame } from '../server/api/sse-resume';
import type { RunEvent } from '../server/types';

describe('SSE resume cursor', () => {
  it('resumes after the sequence in ?since=', () => {
    expect(resolveResumeCursor('12')).toEqual({ since: 12, invalidQuery: false });
  });

  it('accepts sequence 0 as "replay everything"', () => {
    expect(resolveResumeCursor('0')).toEqual({ since: 0, invalidQuery: false });
  });

  it('falls back to Last-Event-ID when ?since= is absent', () => {
    expect(resolveResumeCursor(undefined, '7')).toEqual({ since: 7, invalidQuery: false });
  });

  it('rejects a malformed ?since= instead of streaming silence', () => {
    // NaN used to make every live `sequence > lastSeen` comparison false.
    for (const bad of ['abc', '', '-1', '1.5', 'Infinity', '1e999', '99999999999999999999']) {
      expect(resolveResumeCursor(bad)).toEqual({ since: 0, invalidQuery: true });
    }
  });

  it('ignores a malformed Last-Event-ID so the reconnect still succeeds', () => {
    expect(resolveResumeCursor(undefined, 'not-a-sequence')).toEqual({ since: 0, invalidQuery: false });
  });

  it('prefers an explicit ?since= over the header', () => {
    expect(resolveResumeCursor('4', '99')).toEqual({ since: 4, invalidQuery: false });
  });
});

describe('SSE frames', () => {
  it('carry the sequence as the event id', () => {
    const event: RunEvent = {
      schemaVersion: 1,
      id: 'evt-1',
      runId: 'run-1',
      sequence: 42,
      type: 'run_progress',
      payload: { runId: 'run-1', progress: 0.5 },
      createdAt: 1,
    };

    const frame = sseFrame(event);
    expect(frame.startsWith('id: 42\ndata: ')).toBe(true);
    expect(frame.endsWith('\n\n')).toBe(true);
    expect(JSON.parse(frame.split('\ndata: ')[1].trim())).toMatchObject({ sequence: 42, runId: 'run-1' });
  });
});
