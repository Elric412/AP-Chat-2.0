---
title: Ship typed error boundaries and Suspense at the app shell
impact: MEDIUM
impactDescription: Without an error boundary, a single failing component blanks the page; with one, users see a graceful fallback.
domain: frontend
tags: react, error-boundary, suspense, resilience
---

## Ship typed error boundaries and Suspense at the app shell

Every React app needs at least:
- one **error boundary** at the app shell (so a crash in any subtree is contained),
- one **Suspense boundary** at the app shell (so async work has a fallback),
- and ideally smaller, scoped boundaries around independent islands (the navbar shouldn't blank when the chart fails).

Treat these as **defaults you scaffold by default** — the user almost never asks for them, and they're exactly the missing ingredient that separates "it works on my machine" from "production is fine."

**Typed error boundary (using `react-error-boundary`, the modern de-facto):**

```tsx
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';

function AppErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  return (
    <div role="alert" className="p-6">
      <h2>Something went wrong here.</h2>
      <p className="text-sm opacity-70">{(error as Error).message}</p>
      <button onClick={resetErrorBoundary}>Try again</button>
    </div>
  );
}

<ErrorBoundary
  FallbackComponent={AppErrorFallback}
  onError={(err, info) => log.error('UI crash', { err, componentStack: info.componentStack })}
  onReset={() => queryClient.resetQueries()}
>
  <Suspense fallback={<AppShellSkeleton />}>
    <App />
  </Suspense>
</ErrorBoundary>
```

If you'd rather hand-roll it, the type signature is:

```tsx
type State = { error: Error } | { error: null };
class TypedErrorBoundary extends React.Component<
  React.PropsWithChildren<{ fallback: (e: Error) => React.ReactNode }>,
  State
> {
  state: State = { error: null };
  static getDerivedStateFromError(error: Error): State { return { error }; }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    log.error('UI crash', { err: error, componentStack: info.componentStack });
  }
  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}
```

**Where to nest boundaries:**

- **App shell** — last-line fallback covering the whole route.
- **Per-route** — so a route-specific failure doesn't take down the navigation chrome.
- **Around independent islands** — chart, comments, ads, anything that can fail without ruining the page.
- **Around lazy-loaded chunks** — pair with `Suspense` so the chunk-load error has a clean recovery.

**Server-side discipline:**

- Next.js: `error.tsx` in each route segment + `loading.tsx` for Suspense fallback. Log to your observability stack via `error.digest`.
- TanStack Query: set `useErrorBoundary` on queries to opt them into the boundary; otherwise errors return as `data.error` and have to be rendered manually.

**The wow:** users see "We hit a snag — try again" instead of a blank page. You see a structured log entry instead of a console error. The cost: ~30 lines of boilerplate that you scaffold once.
