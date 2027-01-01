---
title: Avoid barrel imports in client and edge bundles
impact: CRITICAL
impactDescription: A single barrel import can pull thousands of unused modules into the bundle — 200–800ms of import cost on every cold start, and substantially slower builds.
domain: frontend
tags: performance, bundle, barrel, tree-shaking, edge
---

## Avoid barrel imports in client and edge bundles

A barrel file (`index.ts` re-exporting from many siblings) looks innocent. In practice, popular icon and component libraries can have **up to 10,000 re-exports** in their entry. Many bundlers can't tree-shake reliably across barrels — especially when modules have top-level side effects — so the entire island ships.

**Incorrect (the entire library along for the ride):**

```typescript
import { Check, X, Menu } from 'lucide-react';
// Loads 1,583 modules; ~2.8s extra dev-build time; 200–800ms cold start

import { Button, TextField } from '@mui/material';
// Loads 2,225 modules; ~4.2s extra
```

**Correct — Next.js 13.5+ (recommended):**

Use `optimizePackageImports` in `next.config.js`. The bundler rewrites your barrel imports to direct imports automatically — preserving TypeScript autocomplete:

```js
// next.config.mjs
export default {
  experimental: {
    optimizePackageImports: ['lucide-react', '@mui/material', 'date-fns', 'lodash'],
  },
};
```

Now `import { Check } from 'lucide-react'` loads only the Check icon at build time.

**Correct — non-Next projects (Vite, esbuild, etc.):**

Direct imports:

```typescript
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
```

Or Vite's equivalent in `vite.config.ts`:

```ts
import { defineConfig } from 'vite';
export default defineConfig({
  optimizeDeps: { include: ['lucide-react/dist/esm/icons/check'] },
});
```

**Libraries to watch:**

`lucide-react`, `@mui/material`, `@mui/icons-material`, `@tabler/icons-react`, `react-icons`, `@headlessui/react`, `@radix-ui/react-*`, `lodash`, `ramda`, `date-fns`, `rxjs`, `react-use`, `framer-motion`, `recharts`.

**Your own internal barrels:**

The same problem applies to `import { Button } from '@/ui'` (a barrel `src/ui/index.ts`). For client code, prefer:

```typescript
import { Button } from '@/ui/Button';   // direct
```

Or restructure: keep barrels at the *package* boundary in a monorepo (where `sideEffects: false` and the bundler's package-level optimization apply), never in the client graph.

**The "pull thousands to use one" smell — how to detect:**

```bash
npx @next/bundle-analyzer        # for Next.js
npx vite-bundle-visualizer       # for Vite
```

Look for any node in the bundle whose name doesn't match what the page actually uses. That's a barrel cost.

**Performance numbers from real projects (Vercel data):**

- `optimizePackageImports`: 15–70% faster dev boot, 28% faster builds, 40% faster cold starts.
- HMR latency on icon-heavy pages: drops from seconds to milliseconds.

**Where the rule does NOT apply:**

- Server-only bundles (Node.js, Lambda) — barrel cost matters less; the work is one-time at process start.
- Shared *type* barrels — `import type { ... } from '@app/contracts'` — types erase regardless.
- Very small libraries that ship `sideEffects: false` and have <50 exports — barrel is fine.

**Reinforcing tooling:**

- Bundle analyzer in CI with a budget — fail PR if bundle grows by more than X%.
- `@typescript-eslint/no-restricted-imports` with patterns banning specific barrels.

**Pair with `fe-no-barrel-in-client.md`** (the rule for your *own* internal barrels) and `fe-type-only-imports.md` (type-only imports erase entirely).
