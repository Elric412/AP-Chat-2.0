/**
 * Test-only PTC runtime.
 *
 * The production browser runtime executes `PTC_WORKER_SOURCE` in a Web Worker.
 * Node has no `Worker`, so these tests execute the *same source* in a `vm`
 * context with a `self` shim and a host bridge. That keeps the contract under
 * test (message validation, `state`, `tools.batch`, output caps) the one that
 * actually ships, instead of a reimplementation that could drift from it.
 */

import vm from 'node:vm';
import { PTC_WORKER_SOURCE } from '../../intelligence/ptc/worker-source';
import type { PtcRuntime, PtcToolBridge } from '../../intelligence/ptc/types';

interface WorkerResult {
  value: string;
  stdout: string;
  stderr: string;
  toolCalls: number;
  error?: string;
}

export interface VmPtcRuntime extends PtcRuntime {
  /** Deliver an arbitrary payload, for message-validation tests. */
  sendRaw(data: unknown): void;
  /** Every `result` message the worker posted, in order. */
  results: Array<Record<string, unknown>>;
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createVmPtcRuntime(bridge: PtcToolBridge): VmPtcRuntime {
  const pending = new Map<string, { resolve: (value: WorkerResult) => void; reject: (error: Error) => void }>();
  const results: Array<Record<string, unknown>> = [];
  let sequence = 0;
  let disposed = false;

  const deliver = (data: Record<string, unknown>): void => {
    const handler = (self as { onmessage?: (event: { data: unknown }) => void }).onmessage;
    if (typeof handler === 'function') handler({ data });
  };

  const self = {
    postMessage(message: Record<string, unknown>): void {
      if (message?.type === 'tool_call' && typeof message.id === 'string') {
        const id = message.id;
        const name = message.name;
        const args = message.arguments ?? {};
        void Promise.resolve()
          .then(() => (typeof name === 'string' ? bridge(name, plain(args as Record<string, unknown>)) : Promise.reject(new Error('missing tool name'))))
          .then((result) => {
            if (disposed) return;
            deliver({
              type: 'tool_reply',
              id,
              ok: !result.isError,
              value: typeof result.output === 'string' ? result.output : JSON.stringify(result.output),
              ...(result.isError ? { error: String(result.output) } : {}),
            });
          })
          .catch((error: unknown) => {
            if (disposed) return;
            deliver({
              type: 'tool_reply',
              id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        return;
      }
      if (message?.type === 'result' && typeof message.id === 'string') {
        results.push(message);
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        entry.resolve({
          value: String(message.value ?? ''),
          stdout: String(message.stdout ?? ''),
          stderr: String(message.stderr ?? ''),
          toolCalls: Number(message.toolCalls ?? 0),
          ...(message.ok === false ? { error: String(message.error ?? 'program failed') } : {}),
        });
      }
    },
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
  };

  const context = vm.createContext({ self });
  new vm.Script(PTC_WORKER_SOURCE, { filename: 'ptc-worker.js' }).runInContext(context);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error('ptc kernel is disposed'));
    }
  };

  return {
    results,
    sendRaw(data: unknown) {
      deliver(data as Record<string, unknown>);
    },
    run(code: string, signal: AbortSignal): Promise<WorkerResult> {
      if (disposed) return Promise.reject(new Error('ptc kernel is disposed'));
      if (signal.aborted) return Promise.reject(new Error('cancelled'));
      const id = `vm-cell-${++sequence}`;
      return new Promise<WorkerResult>((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id);
          reject(new Error('cancelled'));
          dispose();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.set(id, {
          resolve: (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          reject: (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        });
        deliver({ type: 'run', id, code });
      });
    },
    dispose,
  };
}
