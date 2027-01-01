---
title: Defer `await` to the branch that needs it
impact: HIGH
impactDescription: Awaiting before an early-return path means every cold-path request still pays the full latency for data it ignored.
domain: shared
tags: async, performance, early-return
---

## Defer `await` to the branch that needs it

Every `await` blocks. Move them as late as possible — specifically, into the branch that actually consumes the result. Code paths that early-return shouldn't wait on data they'll never read.

**Incorrect (every request pays for permissions, even the not-found path):**

```typescript
async function updateResource(resourceId: string, userId: string) {
  const permissions = await fetchPermissions(userId);   // always paid
  const resource    = await getResource(resourceId);    // always paid

  if (!resource) return { error: 'Not found' };          // permissions wasted
  if (!permissions.canEdit) return { error: 'Forbidden' };

  return updateResourceData(resource, permissions);
}
```

**Correct (each branch pays for what it needs):**

```typescript
async function updateResource(resourceId: string, userId: string) {
  const resource = await getResource(resourceId);
  if (!resource) return { error: 'Not found' };

  const permissions = await fetchPermissions(userId);
  if (!permissions.canEdit) return { error: 'Forbidden' };

  return updateResourceData(resource, permissions);
}
```

If both `resource` and `permissions` are needed in the success path and neither depends on the other, fire them in parallel and gate on the cheap synchronous condition first:

```typescript
async function updateResource(resourceId: string, userId: string) {
  const resource = await getResource(resourceId);
  if (!resource) return { error: 'Not found' };           // cheap guard, skip parallel work

  const permissionsPromise = fetchPermissions(userId);
  // ... do other prep work that doesn't need permissions ...
  const permissions = await permissionsPromise;
  if (!permissions.canEdit) return { error: 'Forbidden' };

  return updateResourceData(resource, permissions);
}
```

**The "cheap guard before expensive await" rule:**

```typescript
// Bad — pays for getFlag() even when someCondition is false
const flag = await getFlag();
if (flag && someCheapCondition) doThing();

// Good — skips getFlag() entirely on the cheap-false path
if (someCheapCondition) {
  const flag = await getFlag();
  if (flag) doThing();
}
```

This pattern matters most when the await hits a network call, a feature-flag service, a DB, or `React.cache`-protected work — exactly the calls that benefit from being skipped.

**Where this rule does NOT apply:**

- When the "cheap" condition itself depends on the awaited value.
- When the side effects of fetching must run in a fixed order (e.g., logging, audit trail).
- When the await is essentially free (already-cached, in-memory).

**Pair with `ts-async-promise-all.md`** for the parallel-vs-sequential decision.
