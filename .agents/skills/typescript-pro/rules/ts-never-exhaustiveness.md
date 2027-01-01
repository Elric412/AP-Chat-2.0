---
title: Add an `assertNever` default to every union switch
impact: HIGH
impactDescription: Without exhaustiveness, adding a new variant silently breaks every switch that used to handle "all" cases.
domain: shared
tags: type-safety, exhaustiveness, never, switch
---

## Add an `assertNever` default to every union switch

When a switch handles every variant of a discriminated union *today*, add a `default` branch that asserts `never`. The next person who adds a fifth variant gets a compile-time error in every place that needs updating — instead of a silent fallthrough at runtime.

**Incorrect (silent gap):**

```typescript
function statusLabel(s: OrderStatus) {
  switch (s.kind) {
    case 'pending':   return 'Waiting';
    case 'approved':  return 'OK';
    case 'rejected':  return 'Denied';
    // ‼ When 'cancelled' is added later, this returns undefined silently
  }
}
```

**Correct (compile-time proof of completeness):**

```typescript
export function assertNever(x: never): never {
  throw new Error(`Unhandled union variant: ${JSON.stringify(x)}`);
}

function statusLabel(s: OrderStatus): string {
  switch (s.kind) {
    case 'pending':   return 'Waiting';
    case 'approved':  return 'OK';
    case 'rejected':  return 'Denied';
    default:          return assertNever(s);
  }
}
```

Why it works: in the `default`, TypeScript has narrowed `s` to whatever's left. If you've handled everything, that's `never`, and `assertNever(s)` typechecks. If a new variant is added, `s` is no longer `never` and you get an immediate error pointing at this exact line.

**Where to put `assertNever`:**

Once per app, in `src/utils/assertNever.ts` (or wherever your shared utilities live). Import it everywhere you switch on a union.

**Beyond switch:**

- `if/else if` chains over a union — same pattern, end with `else { return assertNever(x); }`.
- Async event/message dispatchers — exhaustively map kinds to handlers.
- Reducers — every action type must be reachable, the rest is `never`.

This rule converts a class of "I forgot to update three files" bugs into a class of "compiler told me where to go." That's the trade you want.
