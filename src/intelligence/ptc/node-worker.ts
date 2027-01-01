/**
 * Server-side programmatic tool calling: deliberately unavailable.
 *
 * This module used to run model-written programs inside a `worker_threads`
 * worker. A Node worker is an isolation boundary for *crashes*, not for
 * *privileges*: the program it evaluates shares the process's environment,
 * filesystem and network, and `process` / dynamic `import()` are reachable from
 * an `AsyncFunction` no matter which globals the worker deletes. Deleting
 * `self.fetch` therefore removed nothing on Node, and a generated program could
 * have read `.env`, opened a socket to an internal service, or spawned a
 * process with the server's own credentials. The "no network, no storage" claim
 * in that file was true of the browser implementation and false of this one.
 *
 * A real boundary needs an operating-system or VM-enforced one: a separate
 * non-root process or container with no network namespace, a read-only or
 * absent filesystem view, a scrubbed environment, and hard CPU/memory/PID/time
 * limits. Node's permission model does not restrict network access, and this
 * deployment target cannot create network namespaces, so no such boundary can
 * be promised here. Rather than ship a fake sandbox, the server refuses.
 *
 * The browser implementation (`worker-source.ts` + `PtcKernel`) is unchanged
 * and still used: there, a Web Worker really does start without Node
 * capabilities, and the only host capability it is given is the tool bridge.
 * Its boundary is documented in `docs/intelligence.md`; it is a capability
 * boundary, not a general-purpose hostile-code sandbox.
 *
 * `createNodePtcRuntime` keeps its signature so a caller that has not been
 * migrated fails loudly and immediately instead of silently losing a tool.
 */

import type { PtcRuntime, PtcToolBridge } from './types';

export class PtcIsolationUnavailableError extends Error {
  readonly code = 'PTC_ISOLATION_UNAVAILABLE';

  constructor(detail = 'Server-side programmatic tool calling needs an OS-enforced sandbox that this deployment does not provide.') {
    super(detail);
    this.name = 'PtcIsolationUnavailableError';
  }
}

/**
 * Refuse to create a server PTC runtime.
 *
 * There is no `{ available: boolean }` escape hatch on purpose: a boolean is
 * how the previous implementation let an unsafe path look configurable. If a
 * deployment ever gains a real boundary, this module is replaced by one that
 * talks to that boundary, and the caller changes with it.
 */
export function createNodePtcRuntime(
  _bridge: PtcToolBridge,
  _options: { cellTimeoutMs?: number } = {},
): PtcRuntime {
  throw new PtcIsolationUnavailableError();
}
