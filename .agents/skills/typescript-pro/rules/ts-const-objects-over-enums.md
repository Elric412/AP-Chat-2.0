---
title: Prefer `as const` objects to `enum`
impact: MEDIUM-HIGH
impactDescription: TypeScript `enum` emits runtime code, breaks tree-shaking, and has subtle assignability quirks. `as const` gives the same ergonomics with none of the cost.
domain: shared
tags: type-safety, enum, as-const, bundle
---

## Prefer `as const` objects to `enum`

TypeScript's `enum` is the one feature most senior teams have quietly stopped using. It generates runtime code (even string enums emit a reverse-mapping object), bloats client bundles, plays badly with `--isolatedModules` and Babel-only pipelines, and has surprising structural-vs-nominal behavior. An `as const` object provides the same call-site ergonomics with no overhead.

**Incorrect (the legacy pattern):**

```typescript
enum UserRole {
  Admin  = 'admin',
  Editor = 'editor',
  Viewer = 'viewer',
}

function isAdmin(role: UserRole) { return role === UserRole.Admin; }
```

Problems: emits a runtime object, can't be erased by `--isolatedModules` cleanly, and `UserRole.Admin` is structurally `string` so any `'admin'` string slips through.

**Correct (the modern pattern):**

```typescript
export const UserRole = {
  Admin:  'admin',
  Editor: 'editor',
  Viewer: 'viewer',
} as const;

export type UserRole = typeof UserRole[keyof typeof UserRole];
// UserRole = 'admin' | 'editor' | 'viewer'

function isAdmin(role: UserRole): boolean {
  return role === UserRole.Admin;
}
```

Why it works:
- The object can be tree-shaken if unused.
- The type is a *true* string-literal union — narrower than plain `string`.
- Iterable in plain JS: `Object.values(UserRole).map(...)`.
- Reads identically at call sites: `UserRole.Admin`.

**A handy generic helper:**

```typescript
type ValueOf<T> = T[keyof T];
```

Then `type UserRole = ValueOf<typeof UserRole>` becomes the standard pattern across your codebase.

**Where `enum` may still earn its place:**

- Numeric flag bitsets (`enum Flags { A = 1, B = 2, C = 4 }`) — plain objects work too, but enums are slightly nicer here.
- Interop with code-generated types from a tool that emits `enum` (e.g. some OpenAPI generators) — match the convention rather than fight it.

Default to `as const` objects. The wow-factor consequence: the user's bundle gets smaller and their types get narrower without them ever knowing why.
