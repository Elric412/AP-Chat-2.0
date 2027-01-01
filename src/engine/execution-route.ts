/**
 * Execution Surface Routing
 *
 * A run's tools can only execute on the surface that owns the run. The Code
 * Sandbox has two completely different implementations:
 *
 *  - browser: `src/sandbox/manager.ts` — Pyodide / Web Workers, per-conversation
 *    virtual filesystem, network stripped. This is the sandbox the Settings
 *    panel documents ("directly inside an in-browser WebWorker sandbox").
 *  - server:  `src/server/sandbox/server-sandbox-manager.ts` — a host `python3`
 *    subprocess and `node:vm`, used because a server-owned run cannot call into
 *    a browser worker.
 *
 * If a turn is handed to the server while the sandbox is on, the tools execute
 * through the *server* implementation: not the WebWorker sandbox the user
 * switched on, and a different (narrower) Python/shell surface. So the surface
 * is decided here, once, before the run is created:
 *
 *   sandbox ON  + the browser can authenticate the model  → browser
 *   sandbox OFF (nothing needs a worker)                  → server when available
 *   no browser key for the selected provider              → server when available
 *
 * The server route keeps everything it is good at — durable runs, the task
 * plan, resume, the shared-key fallback — and is used whenever the browser
 * cannot run the turn itself. Static hosting (no `/api`) always runs locally.
 */

export type ExecutionRoute = 'browser' | 'server';

export interface ExecutionRouteInput {
  /** The app's own `/api` run server answered its health probe. */
  serverAvailable: boolean;
  /** Whether the backend supports durable background runs (false on stateless Vercel). */
  durableRunsAvailable?: boolean;
  /** The user's Code Sandbox switch for this turn. */
  sandboxEnabled: boolean;
  /**
   * A key for the selected provider is available in the browser vault (or a server Gemini proxy).
   */
  browserKeyAvailable: boolean;
}

/**
 * Pick the surface for one turn. Exported (and tested) so the invariant above
 * cannot silently drift back to "server always wins" if the sandbox changes.
 */
export function chooseExecutionRoute(input: ExecutionRouteInput): ExecutionRoute {
  if (!input.serverAvailable) return 'browser';
  if (input.durableRunsAvailable === false) return 'browser';
  if (input.sandboxEnabled && input.browserKeyAvailable) return 'browser';
  return 'server';
}
