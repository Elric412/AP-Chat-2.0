---
title: Prefer `readonly` for shared state and config
impact: MEDIUM
impactDescription: Mutable shared state causes spooky-action-at-a-distance bugs that types can't catch.
domain: shared
tags: immutability, readonly, state
---

## Prefer `readonly` for shared state and config

Mutability is a license to surprise. For values that are *passed around* — config objects, cached query results, action payloads, shared caches — declare them `readonly` and treat updates as new objects. The cost is microscopic; the bug class it eliminates is large.

**Incorrect (mutation at a distance):**

```typescript
function updateUser(user: User, patch: Partial<User>) {
  Object.assign(user, patch); // mutates the caller's object
  return user;
}
```

Why it bites: any other reference to that user (a cache, a UI state) sees the change immediately. Consumers can't tell from the function signature that this happens.

**Correct (immutable by construction):**

```typescript
function updateUser(user: Readonly<User>, patch: Partial<User>): User {
  return { ...user, ...patch };
}
```

For shapes you fully control:

```typescript
type User = {
  readonly id: UserId;
  readonly email: Email;
  readonly createdAt: IsoDate;
  // mutable-by-design fields stay un-readonly
  displayName: string;
};

const numbers: readonly number[] = [1, 2, 3];
numbers.push(4); // ❌ Property 'push' does not exist on 'readonly number[]'
```

**Where to apply:**

- Config / env objects — must never be mutated after load.
- Cache entries — mutation invalidates other cached references.
- Action payloads in reducers — Redux Toolkit + Immer make this implicit; outside that ecosystem, do it explicitly.
- API response types — they cross processes; treating them as immutable in TS matches reality.
- Tuples and shared constants (`readonly [string, number, boolean]`).

**When mutation is the *point*:**

- Local accumulators in tight loops where allocation matters.
- Builder patterns where the builder is intentionally mutable.
- Performance-critical inner loops with measured profiling.

The default flips: explain *why* something is mutable, not *why* something is `readonly`.
