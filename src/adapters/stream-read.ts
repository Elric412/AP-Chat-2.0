/**
 * Shared fetch connect-timeout and stream chunk idle-timeout guards.
 *
 * Ensures stalled HTTP handshakes, dropped sockets, and endless SSE keepalive
 * comments fail fast with a transient timeout error instead of hanging the run.
 */

/**
 * Idle budgets.
 *
 * Reasoning models can think for minutes before emitting their first token
 * while the connection stays healthy (SSE keepalives). A 90 s "no output"
 * ceiling killed exactly those long agent turns, so the ceiling is generous by
 * default and can be tuned per deployment.
 */
function positiveEnvMs(name: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = positiveEnvMs('STREAM_IDLE_TIMEOUT_MS', 120_000);
export const DEFAULT_KEEPALIVE_STALL_TIMEOUT_MS = positiveEnvMs('STREAM_STALL_TIMEOUT_MS', 300_000);

export interface FetchTimeoutResult {
  response: Response;
  cleanup: () => void;
}

/**
 * Perform `fetch` (or a custom fetcher like `providerFetch`) with a connection
 * timeout that covers waiting for response headers. Once headers arrive, the
 * timer is cleared so long-running SSE streams are not truncated prematurely,
 * while external `init.signal` cancellation continues to propagate to the body.
 */
export async function fetchWithConnectTimeout(
  url: string,
  init: RequestInit = {},
  options: {
    timeoutMs?: number;
    fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  } = {},
): Promise<FetchTimeoutResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const fetcher = options.fetcher ?? fetch;
  const controller = new AbortController();
  let timedOut = false;

  const externalSignal = init.signal;
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const cleanup = () => {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new Error(`Connection timed out after ${Math.round(timeoutMs / 1000)}s`),
    );
  }, timeoutMs);

  try {
    const response = await fetcher(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    return { response, cleanup };
  } catch (err) {
    clearTimeout(timer);
    cleanup();
    if (timedOut && !externalSignal?.aborted) {
      throw new Error(`Connection timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  }
}

/**
 * Read the next chunk from a stream reader with a bounded idle timeout.
 * If no bytes arrive within `idleMs`, the reader is cancelled and an error
 * matching watchdog failover rules is thrown.
 */
export async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Aborted', 'AbortError');
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel('Stream idle timeout').catch(() => {});
      reject(new Error(`Provider stream timed out after ${idleMs}ms with no data`));
    }, idleMs);

    if (signal) {
      onAbort = () => {
        if (timer) clearTimeout(timer);
        void reader.cancel('Aborted').catch(() => {});
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException('Aborted', 'AbortError'),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([reader.read(), guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Detects streams that keep sending SSE keepalive comments (`: ...`) or empty
 * frames indefinitely without producing any model output, tool call, or usage.
 */
export class KeepaliveStallGuard {
  private lastContentAt: number;
  private readonly stallMs: number;

  constructor(stallMs = DEFAULT_KEEPALIVE_STALL_TIMEOUT_MS) {
    this.stallMs = stallMs;
    this.lastContentAt = Date.now();
  }

  touch(): void {
    this.lastContentAt = Date.now();
  }

  check(): void {
    if (Date.now() - this.lastContentAt > this.stallMs) {
      throw new Error(`Provider stream timed out after ${this.stallMs}ms with no output`);
    }
  }
}
