---
title: Never use `as` on external data
impact: CRITICAL
impactDescription: `as` is a compile-time directive with zero runtime effect; on external data it just hides crashes.
domain: shared
tags: type-safety, validation, as, casting, boundaries
---

## Never use `as` on external data

`as` does not convert, validate, or coerce. It only tells the compiler to *pretend* a value is of a certain type. On data from `fetch`, `req.body`, the database, or `JSON.parse`, that pretense is a lie that becomes a crash.

**Incorrect ("trust me, bro"):**

```typescript
const res = await fetch('/api/user');
const user = (await res.json()) as User; // not a User if the API changes
```

Why it bites: the API renames `email` → `emailAddress`, your code doesn't crash at the cast — it crashes three function calls deeper, with a stack trace that doesn't point at the cause.

**Correct (validate, then trust):**

```typescript
const res = await fetch('/api/user');
const user = UserSchema.parse(await res.json()); // typed AND validated
```

If you need to surface the failure as a structured value rather than throw:

```typescript
const result = UserSchema.safeParse(await res.json());
if (!result.success) return err(result.error);
const user = result.data; // typed
```

**When `as` IS legitimate:**

- After a runtime check the compiler can't see, e.g. inside a custom type guard that already verified the shape.
- Const assertions: `as const` (different mechanism, preserves literal types).
- Test fixtures where you accept the lie deliberately and the consequences are local.

A handy mental rule: every `as` you write should answer "what runtime check made this safe?" If the answer is "nothing", it's a bug waiting to happen.
