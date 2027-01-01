import { describe, expect, it } from 'vitest';
import { ensureExecutionReady, getExecutionRuntime } from '../server/execution/runtime';

interface MockRes { statusCode: number; body: Record<string, string> | undefined; status: (code: number) => { json: (b: Record<string, string>) => void } }
function mockRes(): MockRes {
  const res: MockRes = {
    statusCode: 0,
    body: undefined,
    status: (code: number) => { res.statusCode = code; return { json: (b: Record<string, string>) => { res.body = b; } }; },
  };
  return res;
}

describe('execution readiness gate', () => {
  it('returns false and sends 503 while recovery is pending', () => {
    const runtime = getExecutionRuntime();
    const original = runtime.recoveryState;
    runtime.recoveryState = 'pending';
    const res = mockRes();
    const ready = ensureExecutionReady(res as never);
    expect(ready).toBe(false);
    expect(res.statusCode).toBe(503);
    expect(res.body?.code).toBe('EXECUTION_NOT_READY');
    runtime.recoveryState = original;
  });

  it('returns true and writes nothing when recovery is ready', () => {
    const runtime = getExecutionRuntime();
    const original = runtime.recoveryState;
    runtime.recoveryState = 'ready';
    const res = mockRes();
    expect(ensureExecutionReady(res as never)).toBe(true);
    expect(res.statusCode).toBe(0);
    runtime.recoveryState = original;
  });
});
