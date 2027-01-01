---
title: Replace `any` with `unknown` and narrow
impact: CRITICAL
impactDescription: A single `any` propagates through call chains and silently disables type checking everywhere it touches.
domain: shared
tags: type-safety, boundaries, any, unknown
---

## Replace `any` with `unknown` and narrow

`any` tells the compiler "trust me, don't check this." `unknown` says "I don't know yet — narrow before use." The first hides bugs. The second forces you to handle them.

The bad pattern usually appears at boundaries — `JSON.parse`, `req.body`, `localStorage.getItem`, third-party libraries with weak types — and once it's in, every variable downstream becomes `any` too.

**Incorrect (the silent contagion):**

```typescript
function loadUser(raw: any) {
  return { id: raw.id, name: raw.name.trim() }; // crashes if name is missing
}
const user = loadUser(JSON.parse(localStorage.getItem('user')!));
// user.id is `any` — every property access on it is now unchecked
```

Why it bites: `raw.name` may be `undefined`; `.trim()` throws at runtime. The compiler never warned because `any` opted out.

**Correct (force narrowing):**

```typescript
import { z } from 'zod';

const UserSchema = z.object({ id: z.string().uuid(), name: z.string().min(1) });
type User = z.infer<typeof UserSchema>;

function loadUser(raw: unknown): User {
  return UserSchema.parse(raw); // throws a structured error on bad shape
}
```

Why it works: `unknown` blocks every operation until you've proven the shape. Zod proves it once and gives you a properly typed value.

**When the rule does NOT apply:**

- Truly opaque pass-through values you neither inspect nor return (e.g. an event-bus payload you only forward) — even then, prefer `unknown`.
- Inside a generic constraint where the parameter is later bound (`<T>(x: T)`) — that's not `any`.

If you find yourself reaching for `any` to "shut the compiler up", that's the smell of a missing schema at a boundary. Fix the boundary, not the symptom.
