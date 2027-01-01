/**
 * A blob worker that never starts (blocked by the content-security policy, out
 * of memory, or a parse error in its own source) never posts a message. The
 * manager used to wait for the whole execution timeout and then report a
 * timeout, blaming the model's code for a worker that had already died.
 *
 * This drives the real manager with a worker that dispatches `error` on its
 * first message, the way the browser does for a blob it cannot run.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sandboxManager } from '../sandbox/manager';

class WorkerCrashEvent extends Event {
  readonly message: string;

  constructor(message: string) {
    super('error');
    this.message = message;
  }
}

class CrashingWorker extends EventTarget {
  terminated = false;

  constructor(_url: string) {
    super();
  }

  postMessage(_message: unknown): void {
    setTimeout(() => {
      this.dispatchEvent(new WorkerCrashEvent('Uncaught SyntaxError: Invalid or unexpected token'));
    }, 0);
  }

  terminate(): void {
    this.terminated = true;
  }
}

const previousWorker = (globalThis as { Worker?: unknown }).Worker;

beforeEach(() => {
  (globalThis as { Worker?: unknown }).Worker = CrashingWorker;
});

afterEach(() => {
  (globalThis as { Worker?: unknown }).Worker = previousWorker;
  sandboxManager.reset('conv-worker-crash');
});

describe('sandbox worker failures', () => {
  it('reports a crashed worker instead of waiting for the execution timeout', async () => {
    const startedAt = Date.now();
    const result = await sandboxManager.execute({
      sessionId: 'conv-worker-crash',
      language: 'python',
      code: 'print(1)',
    });

    expect(result.status).toBe('error');
    expect(result.error).toMatch(/sandbox worker failed to run/i);
    expect(result.error).toMatch(/Uncaught SyntaxError/);
    // The Python boot timeout is 180s; without the error listener this test
    // would only finish when that timeout fired.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});
