---
title: Return `Result<T, E>` for fallible operations
impact: HIGH
impactDescription: Throwing for expected failures hides the failure mode from the type signature; consumers forget to handle it.
domain: shared
tags: error-handling, result, neverthrow, railway
---

## Return `Result<T, E>` for fallible operations

`Promise<User>` lies — it doesn't say what kinds of failures the call can produce. Reserve `throw` for *programmer errors* (invariant violations, "should never happen"). For *expected failures* — not-found, validation, third-party rejection — return a `Result<T, E>` so failure becomes visible in the type.

**Incorrect (failure modes are invisible):**

```typescript
async function getUser(id: UserId): Promise<User> {
  const user = await db.users.findById(id);
  if (!user) throw new Error('Not found');     // ← only known by reading the source
  if (user.banned) throw new Error('Banned');  // ← same
  return user;
}

// caller has no idea what to handle
const user = await getUser(id);
```

**Correct (failure is in the signature):**

```typescript
type Result<T, E> =
  | { ok: true;  value: T }
  | { ok: false; error: E };

const ok  = <T>(value: T): Result<T, never>          => ({ ok: true,  value });
const err = <E>(error: E): Result<never, E>          => ({ ok: false, error });

type GetUserError =
  | { kind: 'not_found' }
  | { kind: 'banned'; userId: UserId };

async function getUser(id: UserId): Promise<Result<User, GetUserError>> {
  const user = await db.users.findById(id);
  if (!user) return err({ kind: 'not_found' });
  if (user.banned) return err({ kind: 'banned', userId: id });
  return ok(user);
}

// caller is forced to handle every case
const r = await getUser(id);
if (!r.ok) {
  switch (r.error.kind) {
    case 'not_found': return res.status(404).end();
    case 'banned':    return res.status(403).end();
    default:          return assertNever(r.error);
  }
}
const user = r.value;
```

If you prefer, drop in [`neverthrow`](https://github.com/supermacro/neverthrow) and use `ok()`, `err()`, and the chainable `.map`, `.andThen`, `.mapErr` helpers. The shape is the same, the ergonomics are nicer for long pipelines.

**Reserve `throw` for:**

- Programmer errors (`assertNever`, "this should never happen", broken invariants).
- Constructor failures where there's nothing meaningful to return.
- Truly exceptional infrastructure failures where a global handler is the right place to react (DB connection lost). Use a typed error class (`val-error-class-discriminant.md`).

**The architectural payoff:**

- Service-layer errors become a typed sum type per service.
- HTTP layer maps `error.kind` → status code exhaustively (via `assertNever`).
- New error variants can't ship without the consumer updating, because the union narrowed.

This rule is what separates "code that compiles" from "code that handles every failure path the team thought about."
