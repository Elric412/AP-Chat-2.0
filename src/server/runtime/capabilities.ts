/**
 * What this deployment can actually do.
 *
 * The Vercel entry (`api/[...path].js`) never starts the task scheduler, so a
 * run created there was queued and never executed: the UI waited forever on a
 * run no process would ever pick up. The server now advertises its capabilities
 * and refuses work it cannot finish, instead of enqueueing it.
 */
export interface ServerCapabilities {
  /** True only when a long-lived scheduler owns the queue in this process. */
  durableRuns: boolean;
  /** True only for the long-lived server, which proxies Gemini streaming. */
  geminiProxy: boolean;
  sandbox: 'none' | 'driver';
}

export const serverCapabilities: ServerCapabilities = {
  durableRuns: false,
  geminiProxy: false,
  sandbox: 'none',
};

export function setServerCapabilities(patch: Partial<ServerCapabilities>): void {
  Object.assign(serverCapabilities, patch);
}
