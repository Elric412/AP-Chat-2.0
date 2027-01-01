---
title: Keep the module graph acyclic
impact: HIGH
impactDescription: Cycles cause initialization-order bugs that look like "undefined is not a function" and bisect into days of debugging.
domain: shared
tags: architecture, modules, circular-dependencies, layering
---

## Keep the module graph acyclic

Two modules that import each other will eventually load in an order that surprises someone — `undefined` exports, half-initialized classes, "this works locally but not in tests." The fix is structural: enforce a one-way dependency graph and break cycles by extracting shared types or shared interfaces.

**Incorrect (the silent cycle):**

```ts
// user.ts
import { Order } from './order';
export class User { orders: Order[] = []; }

// order.ts
import { User } from './user';      // 💥 cycle
export class Order { user!: User; }
```

Behavior depends on which file is loaded first. In bundlers, sometimes one of `User` or `Order` is `undefined` at the moment the other tries to use it.

**Correct (extract the shared types, depend in one direction):**

```ts
// domain/types.ts
export interface UserRef  { id: UserId;  email: Email; }
export interface OrderRef { id: OrderId; userId: UserId; total: Cents; }

// user.ts
import type { OrderRef } from './domain/types';
export class User { orders: OrderRef[] = []; }

// order.ts
import type { UserRef } from './domain/types';
export class Order { user!: UserRef; }
```

Or, even better, depend on **interfaces** the consumer defines for itself, with concrete classes wired at the composition root.

**Tooling to keep the graph honest:**

- **`madge --circular src/`** — surfaces cycles in CI. Fail the build on any cycle.
- **`eslint-plugin-import` + `import/no-cycle`** — same idea, in the linter.
- **`@typescript-eslint/no-restricted-imports`** with directional patterns (e.g. `domain` cannot import from `infrastructure`).

**Layered enforcement** — see `arch-domain-boundaries.md` for the canonical layering. The short version: **domain → application → infrastructure**, never the reverse. ESLint pinning the direction means the wrong import never compiles.

**A trick:** `import type` *cannot* cause a runtime cycle (types are erased). When a cycle is unavoidable for typing reasons, make at least one side type-only. Two type-only sides is fine. One value side is the rule.

A clean module graph is the single biggest contributor to "this codebase is pleasant to work in" — and the single most under-rated rule on a five-person team.
