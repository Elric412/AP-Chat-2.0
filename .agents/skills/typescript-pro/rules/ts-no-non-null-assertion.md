---
title: Avoid the `!` non-null assertion
impact: HIGH
impactDescription: `!` lies to the compiler; the runtime still crashes, only with a worse stack trace.
domain: shared
tags: type-safety, null, undefined, safety
---

## Avoid the `!` non-null assertion

The `!` operator silences `strictNullChecks` for a single expression — without doing anything at runtime. It's the same family of footgun as `as`: pure compile-time wishful thinking.

**Incorrect (the lie):**

```typescript
const userId = req.session.user!.id; // crashes when session is anonymous
const el = document.getElementById('root')!; // crashes if markup changed
const env = process.env.DATABASE_URL!; // crashes silently in prod
```

**Correct (handle absence explicitly):**

```typescript
// Option A — guard early
const sessionUser = req.session.user;
if (!sessionUser) return res.status(401).end();
const userId = sessionUser.id;

// Option B — optional chaining + fallback
const userId = req.session.user?.id ?? null;

// Option C — for env, validate centrally and import the typed result
import { env } from './env'; // env.DATABASE_URL is guaranteed by Zod at startup
```

**When the rule does NOT apply:**

- Inside a unit test where you've just constructed the value yourself and care about a focused assertion.
- Immediately after a runtime check the compiler doesn't see (and even then, prefer to refactor so the compiler can see).
- Cases the type system genuinely can't model (e.g. closures over generics where TS narrowing erases). Add a comment explaining *why* the assertion is safe.

If you reach for `!` because "it's obviously not null", that's the moment to ask: if it's truly impossible, prove it with a guard. If it's "almost always" not null, your type is wrong and absence belongs in the type.
