/**
 * AppErrorBoundary — drop-in typed error boundary for React.
 *
 * Wrap the app shell with this + a Suspense fallback. Add scoped boundaries
 * around independent islands (chart, comments, ads) so a leaf failure doesn't
 * blank the whole page.
 *
 * Logs to the structured logger if available; otherwise falls back to console.
 */

import * as React from 'react';

interface Logger {
  error: (msg: string, ctx?: Record<string, unknown>) => void;
}

interface AppErrorBoundaryProps {
  /**
   * Render-prop fallback. Receives the error and a `reset` function that clears
   * the boundary state so the children re-render.
   */
  fallback: (props: { error: Error; reset: () => void }) => React.ReactNode;
  /**
   * Optional logger. If omitted, falls back to `console.error`.
   */
  logger?: Logger;
  /**
   * Called once per error. Use for telemetry beyond logging.
   */
  onError?: (error: Error, info: React.ErrorInfo) => void;
  children: React.ReactNode;
}

interface AppErrorBoundaryState {
  error: Error | null;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const log: Logger = this.props.logger ?? {
      error: (msg, ctx) => console.error(msg, ctx),
    };
    log.error('UI crash', {
      err: { name: error.name, message: error.message, stack: error.stack },
      componentStack: info.componentStack,
    });
    this.props.onError?.(error, info);
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  render(): React.ReactNode {
    if (this.state.error) {
      return this.props.fallback({ error: this.state.error, reset: this.reset });
    }
    return this.props.children;
  }
}

/**
 * Convenience — a sensible default fallback. Use this for the app shell.
 * For independent islands, supply a more contextual fallback.
 */
export function DefaultAppErrorFallback({
  error,
  reset,
}: {
  error: Error;
  reset: () => void;
}): React.ReactElement {
  return (
    <div role="alert" className="rounded-lg border p-6">
      <h2 className="text-lg font-semibold">Something went wrong here.</h2>
      <p className="mt-2 text-sm opacity-70">{error.message}</p>
      <button
        type="button"
        onClick={reset}
        className="mt-4 rounded bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-700"
      >
        Try again
      </button>
    </div>
  );
}
