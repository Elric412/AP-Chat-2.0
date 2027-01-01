---
title: Place Suspense at the boundary that needs to stream — not the whole page
impact: HIGH
impactDescription: One Suspense at the page root blocks the entire layout; nested Suspense lets fast parts render while slow parts stream in.
domain: frontend
tags: react, nextjs, suspense, streaming, perceived-perf
---

## Place Suspense at the boundary that needs to stream — not the whole page

A `<Suspense>` boundary defines the unit that can render independently. Wrapping the entire page in one boundary means the whole page waits for the slowest fetch. Wrapping each independent island lets the chrome appear instantly and the slow content stream in afterward.

**Incorrect (entire page blocked on the slowest call):**

```tsx
export default async function Page() {
  const data = await fetchSlowData(); // blocks everything
  return (
    <div>
      <Sidebar />
      <Header />
      <Content data={data} />
      <Footer />
    </div>
  );
}
```

The user stares at a blank page until `fetchSlowData()` resolves — even though Sidebar, Header, and Footer don't need it.

**Correct (chrome renders immediately, data streams):**

```tsx
export default function Page() {
  return (
    <div>
      <Sidebar />
      <Header />
      <Suspense fallback={<ContentSkeleton />}>
        <SlowContent />
      </Suspense>
      <Footer />
    </div>
  );
}

async function SlowContent() {
  const data = await fetchSlowData();
  return <Content data={data} />;
}
```

**Where to place Suspense boundaries:**

| Location | Reason |
|----------|--------|
| **App shell** (around `<App />`) | Last-line fallback covering the whole route |
| **Per route segment** (Next.js `loading.tsx`) | Route-specific failure doesn't take down nav chrome |
| **Around independent islands** (chart, comments feed, ads) | One slow island doesn't blank the page |
| **Around lazy-loaded chunks** | Chunk-load delay has a clean fallback |

**Where NOT to place Suspense:**

- **Around critical above-the-fold content** that affects layout decisions — better to await it in the parent so the layout is stable from the first paint.
- **Around very small/fast queries** — the Suspense overhead and skeleton flash cost more than the wait.
- **Around components that should fail-fast** to an error boundary (use `useErrorBoundary: true` on TanStack Query queries instead of letting them resolve to an error state).

**The skeleton design rule:**

Skeletons should match the *shape* of the loaded content, not be a generic spinner. A skeleton that says "this is going to be a 3-column card grid" is worth ten times as much as a centered spinner.

**Pair Suspense with an Error Boundary** at the same level:

```tsx
<ErrorBoundary fallback={<ErrorPanel />}>
  <Suspense fallback={<Skeleton />}>
    <SlowContent />
  </Suspense>
</ErrorBoundary>
```

That way, the slow load has a fallback for both the "still loading" and "failed to load" cases, and neither blanks the rest of the page.

**Next.js App Router specifics:**

- `loading.tsx` in a segment is automatically wrapped in Suspense.
- `error.tsx` in a segment is automatically wrapped in an error boundary.
- Place these at the deepest segment that makes sense — at the app root for global, at a route group for a section, etc.

**Wow factor:** when reviewing greenfield Next.js code, scaffold a `loading.tsx` and `error.tsx` at the app shell automatically. Most teams forget; the user sees the difference instantly.

**Pair with `fe-promise-all-data-loading.md`** for parallel fetching, and `fe-error-boundary-typing.md` for typed error boundaries.
