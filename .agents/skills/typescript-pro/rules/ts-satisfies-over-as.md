---
title: Prefer `satisfies` to `as` for config validation
impact: MEDIUM-HIGH
impactDescription: `as` widens or narrows blindly; `satisfies` validates while preserving the literal types you need downstream.
domain: shared
tags: type-safety, satisfies, as, config
---

## Prefer `satisfies` to `as` for config validation

`as` says "treat this as that". `satisfies` says "verify this fits that, but keep its specific type." The difference is whether you can still see literal types after the check. For config objects, route tables, theme tokens, and feature-flag definitions, you almost always want the literal types preserved.

**Incorrect (`as` widens — literal types are lost):**

```typescript
type RouteConfig = Record<string, { method: string; path: string }>;

const routes = {
  getUser:    { method: 'GET',  path: '/users/:id' },
  createUser: { method: 'POST', path: '/users' },
} as RouteConfig;

routes.getUser.method;
//             ^? string  ← lost the 'GET' literal
routes.unknownKey; // ❌ allowed at compile time, undefined at runtime
```

**Correct (`satisfies` validates and preserves):**

```typescript
const routes = {
  getUser:    { method: 'GET',  path: '/users/:id' },
  createUser: { method: 'POST', path: '/users' },
} as const satisfies RouteConfig;

routes.getUser.method;
//             ^? 'GET'        ← exact literal preserved
routes.unknownKey; // ❌ compile error: property does not exist
```

The combo `as const satisfies T` is the production sweet spot:
- `as const` freezes literal types and makes everything `readonly`.
- `satisfies T` checks that the frozen object meets the contract.

**Where it pays off:**

- Route tables → drives type-safe URL generation downstream.
- Theme tokens → `theme.colors.primary[500]` keeps its hex literal type.
- Feature flag manifests → narrowed flag names propagate to consumers.
- Message dispatch tables → handler arg types remain specific per key.

**When `as` is still right:**

- After a runtime check the compiler can't see (write a type guard instead, ideally).
- Const assertions (`as const`) — different mechanism.
- DOM/library casts where a structural mismatch is unavoidable, with a comment explaining why.

Default to `satisfies` for any config-shaped object. Reach for `as` only when forced.
