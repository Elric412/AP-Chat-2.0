---
title: Annotate return types on public exports
impact: MEDIUM-HIGH
impactDescription: Inferred return types make exported API contracts implicit; small implementation tweaks become silent breaking changes.
domain: shared
tags: type-safety, public-api, return-types, contracts
---

## Annotate return types on public exports

Inference is a productivity tool for *private* code. For *public* code — anything `export`-ed from a module that other modules consume — write the return type explicitly. It pins the contract, gives consumers a stable surface, and makes implementation refactors reveal themselves as contract changes.

**Incorrect (the slow leak):**

```typescript
// internal helper changes from sync to async — type breaks for every caller
export function getUser(id: UserId) {
  return cache.get(id) ?? db.users.findById(id); // inferred as User | Promise<User>
}
```

A consumer wrote `const u = getUser(id); u.name` last week. Today it's a `Promise<User>` half the time. The compiler now flags every consumer; the change author thought they were tweaking implementation.

**Correct (the contract is stated, not derived):**

```typescript
export async function getUser(id: UserId): Promise<User | undefined> {
  const cached = cache.get(id);
  if (cached) return cached;
  return db.users.findById(id);
}
```

Now any implementation change that violates the contract fails *at the function*, not at every caller — and the author has to make an explicit decision about whether to update the contract.

**Apply to:**

- All `export function` and `export const` arrow functions.
- Class methods marked `public` (or any class methods if the class is exported).
- Hooks (`useFoo()`) — return types change behavior of every consumer.
- Higher-order functions and factories — write the return type even if it's a complex generic.

**Where inference is fine:**

- Local variables.
- Arrow functions passed inline as callbacks (`array.map(x => ...)`).
- Internal helpers not exported from their module.
- Tests.

**Bonus rule:** `Promise<T | undefined>` is honest where `Promise<T | null>` or `Promise<T>` would lie. Pick the one that matches reality and let strict-null-checks help downstream consumers handle absence.
