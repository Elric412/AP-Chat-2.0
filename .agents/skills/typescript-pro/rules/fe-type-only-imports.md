---
title: Use `import type` for types in client code
impact: MEDIUM-HIGH
impactDescription: A type-only import is fully erased at build; a value import drags the source file into the bundle.
domain: frontend
tags: imports, bundle, tree-shaking, type-only
---

## Use `import type` for types in client code

When a client file imports something only for its type, write `import type`. The compiler erases the import entirely; without `type`, bundlers may keep the source file alive "just in case" — pulling in unrelated runtime code, sometimes including server-only modules.

**Incorrect (a 200KB transitive bundle for a single type):**

```ts
// uses ServerlessFn only as a type, but the runtime side is bundled
import { ServerlessFn, db } from '@/lib/server-stuff'; // 💥 db ships to client
```

**Correct (type fully erased):**

```ts
import type { ServerlessFn } from '@/lib/server-stuff'; // erased, db not bundled
```

For mixed imports, separate them:

```ts
import { useUser } from './hooks';           // value
import type { User } from './schemas';       // type only
```

Or use the inline form (TypeScript 4.5+):

```ts
import { useUser, type UserMutation } from './hooks';
```

**Reinforcing settings in `tsconfig.json`:**

- `"verbatimModuleSyntax": true` — TypeScript leaves your import statements alone, so anything you didn't mark as `type` becomes a runtime import. Pair with the `consistent-type-imports` ESLint rule from `@typescript-eslint`.
- `"isolatedModules": true` — every file must be transpilable independently. This catches type-only imports that sneak into runtime contexts.

**Why this is a frontend rule, not a backend rule:**

Backend bundles don't ship to users; an extra import has minimal cost. On the client, every kilobyte is a small piece of someone's data plan, especially on mobile. Type-only imports are the highest-leverage no-effort bundle-size win available.

**Pair with `fe-no-barrel-in-client.md`:** even a type-only import through a barrel can pull *value* re-exports into the bundle if the bundler isn't perfect at sideEffects analysis. Import directly from the source file when you can.
