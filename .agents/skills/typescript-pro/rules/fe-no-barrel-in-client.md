---
title: Avoid barrel files inside the client graph
impact: MEDIUM-HIGH
impactDescription: Barrels (`index.ts` re-exports) defeat tree-shaking on most real-world bundlers and import the whole island for one symbol.
domain: frontend
tags: bundle, imports, barrels, tree-shaking
---

## Avoid barrel files inside the client graph

A barrel file (`index.ts` that re-exports from many siblings) is convenient for human authors and treacherous for client bundles. In theory, tree-shaking removes the unused re-exports. In practice, side-effect detection often fails — especially around modules with top-level effects, polyfills, framework imports — and the bundler keeps the whole island alive.

**Incorrect (one symbol pulls fifty):**

```ts
// ui/index.ts
export * from './Button';
export * from './Modal';
export * from './ChartHeavy';
export * from './AnalyticsTracker'; // has a top-level side effect

// page.tsx — wants only Button, but ships ChartHeavy and the tracker
import { Button } from '@/ui';
```

**Correct (import directly):**

```ts
import { Button } from '@/ui/Button';
```

Or, when you do want a public API for an internal package boundary, keep the barrel **but** use it only at the *package* boundary, not within the client graph:

```
packages/
  ui/
    src/
      Button.tsx
      Modal.tsx
      index.ts        ← package public API barrel; ok
  web/
    app/
      page.tsx        ← imports from '@app/ui/Button', not '@app/ui'
```

**Tooling that helps:**

- **`@typescript-eslint/no-restricted-imports`** with patterns like `"@/**/index"` to flag barrel-routed imports inside the client.
- **Next.js `optimizePackageImports`** (in `next.config.js`) — automates direct imports for listed packages.
- **Vite's `optimizeDeps`** — similar mechanism for Vite-based frontends.
- **Bundle analyzer** (`@next/bundle-analyzer`, `vite-bundle-visualizer`) — measure the actual bundle, not your hopes about it.

**Where barrels are still fine:**

- Server-only files (Node bundles, lambdas) — the cost is invisible.
- Shared *type* barrels — `import type { User, Order } from '@app/types'` — types erase regardless.
- Very small packages with proven `sideEffects: false` and pure re-exports.

The wow factor: a senior-engineer scaffold avoids barrels for client code from day one. Users only notice when the page loads in 600ms instead of 1800ms — they don't know why, but they feel it.
