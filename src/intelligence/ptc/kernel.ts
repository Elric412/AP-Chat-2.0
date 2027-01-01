/**
 * PTC kernel: budgets, allowlist and one persistent worker per run.
 *
 * The kernel is deliberately conservative. A cell that would exceed a budget is
 * refused before it runs, and a tool call that is not on the run's allowlist is
 * refused before it reaches the tool layer. Termination is real: a timed-out or
 * cancelled cell kills the worker instead of abandoning a running promise.
 */

import {
  DEFAULT_PTC_LIMITS,
  type PtcCellOutcome,
  type PtcLimits,
  type PtcRuntime,
  type PtcStatus,
  type PtcToolBridge,
} from './types';
import { PTC_WORKER_SOURCE } from './worker-source';

interface WorkerMessage {
  type?: string;
  id?: string;
  ok?: boolean;
  value?: string;
  stdout?: string;
  stderr?: string;
  toolCalls?: number;
  error?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

/** Create the isolated worker. Returns null when the host has no Worker. */
export function createPtcWorker(): Worker | null {
  const WorkerCtor = (globalThis as unknown as { Worker?: typeof Worker }).Worker;
  if (!WorkerCtor) return null;
  // Prefer a separately served worker so it can carry its own CSP. Falling back
  // to a Blob keeps development and tests working when the asset is absent.
  try {
    return new WorkerCtor('/ptc-worker.js');
  } catch {
    // Fall through to the Blob implementation below.
  }
  const blobCtor = (globalThis as unknown as { Blob?: typeof Blob }).Blob;
  const urlApi = (globalThis as unknown as { URL?: typeof URL }).URL;
  if (!blobCtor || !urlApi?.createObjectURL) return null;
  try {
    const blob = new blobCtor([PTC_WORKER_SOURCE], { type: 'text/javascript' });
    const url = urlApi.createObjectURL(blob);
    const worker = new WorkerCtor(url);
    setTimeout(() => {
      try {
        urlApi.revokeObjectURL(url);
      } catch {
        // Already revoked or unsupported.
      }
    }, 30_000);
    return worker;
  } catch {
    return null;
  }
}

export class PtcUnavailableError extends Error {
  constructor() {
    super('Programmatic tool calling needs a Web Worker, which this host does not provide.');
    this.name = 'PtcUnavailableError';
  }
}

/**
 * Worker-backed runtime. One worker, one persistent `state` object, one cell at
 * a time. Tool calls are relayed to the host bridge; results are parsed by the
 * worker and returned as bounded text.
 */
export class WorkerPtcRuntime implements PtcRuntime {
  private worker: Worker | null = null;
  private ready: Promise<Worker> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private sequence = 0;
  private disposed = false;

  constructor(
    private readonly bridge: PtcToolBridge,
    private readonly options: { toolTimeoutMs?: number } = {},
  ) {}

  private async ensureWorker(): Promise<Worker> {
    if (this.worker) return this.worker;
    if (this.disposed) throw new PtcUnavailableError();
    const worker = createPtcWorker();
    if (!worker) throw new PtcUnavailableError();
    this.worker = worker;
    this.ready = new Promise<Worker>((resolve) => resolve(worker));
    return worker;
  }

  run(
    code: string,
    signal: AbortSignal,
  ): Promise<{ value: string; stdout: string; stderr: string; toolCalls: number; error?: string }> {
    // Cells run strictly in order: the namespace is shared, so overlapping
    // cells would race on `state`.
    const next = this.queue.then(() => this.execute(code, signal));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async execute(
    code: string,
    signal: AbortSignal,
  ): Promise<{ value: string; stdout: string; stderr: string; toolCalls: number; error?: string }> {
    if (signal.aborted) throw new Error('cancelled');
    const worker = await this.ensureWorker();
    const id = `cell-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        // A cancelled cell must not keep running in the background.
        this.dispose();
        finish(() => reject(new Error('cancelled')));
      };
      const handler = (event: MessageEvent) => {
        const message = (event.data ?? {}) as WorkerMessage;
        if (message.type === 'tool_call' && message.id && message.name) {
          const callId = message.id;
          const toolName = message.name;
          const args = message.arguments ?? {};
          void this.runTool(callId, toolName, args).then((result) => {
            if (this.disposed) return;
            this.worker?.postMessage({
              type: 'tool_reply',
              id: callId,
              ok: result.ok,
              value: result.value,
              error: result.error,
            });
          });
          return;
        }
        if (message.type !== 'result' || message.id !== id) return;
        finish(() => resolve({
          value: message.value ?? '',
          stdout: message.stdout ?? '',
          stderr: message.stderr ?? '',
          toolCalls: Number(message.toolCalls ?? 0),
          ...(message.ok === false ? { error: message.error ?? 'program failed' } : {}),
        }));
      };
      const onError = (event: Event) => {
        const message = (event as { message?: string }).message || 'ptc worker crashed';
        this.dispose();
        finish(() => reject(new Error(message)));
      };
      const onMessageError = () => {
        this.dispose();
        finish(() => reject(new Error('ptc worker message serialization failed')));
      };
      const timeout = setTimeout(() => {
        this.dispose();
        finish(() => reject(new Error('ptc cell timed out')));
      }, Math.max(1_000, this.options.toolTimeoutMs ?? DEFAULT_PTC_LIMITS.cellTimeoutMs));
      const cleanup = () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        worker.removeEventListener('message', handler);
        worker.removeEventListener('error', onError);
        worker.removeEventListener('messageerror', onMessageError);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      worker.addEventListener('message', handler);
      worker.addEventListener('error', onError);
      worker.addEventListener('messageerror', onMessageError);
      try {
        worker.postMessage({ type: 'run', id, code });
      } catch (error) {
        this.dispose();
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }

  private async runTool(
    _callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; value: unknown; error?: string }> {
    try {
      const result = await this.bridge(name, args);
      if (result.isError) {
        return { ok: false, value: null, error: textOf(result.output) };
      }
      return { ok: true, value: result.output };
    } catch (error) {
      return { ok: false, value: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  dispose(): void {
    this.disposed = true;
    try {
      this.worker?.terminate();
    } catch {
      // Already gone.
    }
    this.worker = null;
  }
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export interface PtcKernelConfig {
  /** Injected in tests; production builds a worker runtime. */
  createRuntime?: (bridge: PtcToolBridge) => PtcRuntime;
  allowlist: readonly string[];
  limits?: Partial<PtcLimits>;
  now?: () => number;
}

export class PtcKernel {
  private readonly limits: PtcLimits;
  private readonly now: () => number;
  private readonly startedAt: number;
  private runtime: PtcRuntime | null = null;
  private cells = 0;
  private toolCalls = 0;
  private disposed = false;

  constructor(private readonly config: PtcKernelConfig) {
    this.limits = { ...DEFAULT_PTC_LIMITS, ...config.limits };
    this.now = config.now ?? (() => Date.now());
    this.startedAt = this.now();
  }

  private bridge: PtcToolBridge = async (name, args) => {
    if (this.disposed) throw new Error('ptc kernel is disposed');
    if (!this.config.allowlist.includes(name)) {
      throw new Error(
        `tool "${name}" is not available to this program. Available: ${this.config.allowlist.join(', ') || '(none)'}`,
      );
    }
    if (this.toolCalls >= this.limits.maxToolCalls) {
      throw new Error(`tool-call budget exhausted (${this.limits.maxToolCalls} per run)`);
    }
    this.toolCalls += 1;
    const tool = this.dispatch;
    if (!tool) throw new Error('no tool dispatcher is configured');
    return tool(name, args);
  };

  /**
   * Set by the tool factory. Kept separate from the allowlist so the kernel can
   * be tested without a tool layer.
   */
  dispatch: PtcToolBridge | null = null;

  async run(code: string, signal: AbortSignal): Promise<PtcCellOutcome> {
    const empty: PtcCellOutcome = { ok: false, value: '', stdout: '', stderr: '', toolCalls: 0 };
    if (this.disposed) return { ...empty, error: 'ptc kernel is disposed' };
    if (this.cells >= this.limits.maxCells) {
      return { ...empty, refused: 'cells', error: `cell budget exhausted (${this.limits.maxCells})` };
    }
    if (this.now() - this.startedAt >= this.limits.totalTimeMs) {
      return { ...empty, refused: 'time', error: `time budget exhausted (${this.limits.totalTimeMs} ms)` };
    }
    if (this.toolCalls >= this.limits.maxToolCalls) {
      return { ...empty, refused: 'tool-calls', error: `tool-call budget exhausted (${this.limits.maxToolCalls})` };
    }
    this.cells += 1;
    try {
      const runtime = this.runtime ??= this.createRuntime();
      const result = await runtime.run(code, signal);
      if (result.error) {
        return {
          ok: false,
          value: '',
          stdout: result.stdout.slice(0, this.limits.maxOutputChars),
          stderr: result.stderr.slice(0, Math.min(4_000, this.limits.maxOutputChars)),
          toolCalls: result.toolCalls,
          error: result.error.slice(0, 4_000),
        };
      }
      return {
        ok: true,
        value: result.value.slice(0, this.limits.maxOutputChars),
        stdout: result.stdout.slice(0, this.limits.maxOutputChars),
        stderr: result.stderr.slice(0, Math.min(4_000, this.limits.maxOutputChars)),
        toolCalls: result.toolCalls,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A failed cell kills the worker: later cells start from a clean kernel
      // rather than a namespace that may be half-mutated.
      this.runtime?.dispose();
      this.runtime = null;
      return { ...empty, error: message.slice(0, 2_000) };
    }
  }

  status(): PtcStatus {
    return {
      cells: this.cells,
      maxCells: this.limits.maxCells,
      toolCalls: this.toolCalls,
      maxToolCalls: this.limits.maxToolCalls,
      elapsedMs: this.now() - this.startedAt,
      remainingToolCalls: Math.max(0, this.limits.maxToolCalls - this.toolCalls),
      allowlist: [...this.config.allowlist],
    };
  }

  dispose(): void {
    this.disposed = true;
    this.runtime?.dispose();
    this.runtime = null;
  }

  private createRuntime(): PtcRuntime {
    if (this.config.createRuntime) return this.config.createRuntime(this.bridge);
    return new WorkerPtcRuntime(this.bridge, {
      toolTimeoutMs: this.limits.cellTimeoutMs,
    });
  }
}
