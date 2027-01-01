---
title: `as const` objects tree-shake; `enum` doesn't
impact: MEDIUM-HIGH
impactDescription: Every `enum` you ship is a runtime object that bundlers conservatively keep alive. `as const` objects evaporate when unused.
domain: shared
tags: performance, bundle, enum, as-const, tree-shake
---

## `as const` objects tree-shake; `enum` doesn't

TypeScript `enum` emits a real JavaScript object at runtime, complete with reverse mappings for numeric enums. Bundlers see this as a value with side effects and keep it alive even if you only use one member. `as const` objects are plain JS, fully tree-shakeable, and produce a tighter type as a bonus.

**Incorrect (enum bundled in full, even for one usage):**

```typescript
// roles.ts
export enum UserRole {
  Admin  = 'admin',
  Editor = 'editor',
  Viewer = 'viewer',
}

// only-uses-admin.ts
import { UserRole } from './roles';
const isAdmin = (r: UserRole) => r === UserRole.Admin;
// Bundle still ships UserRole.Editor, UserRole.Viewer, plus reverse-mapping object
```

**Correct (`as const` + derived type):**

```typescript
// roles.ts
export const UserRole = {
  Admin:  'admin',
  Editor: 'editor',
  Viewer: 'viewer',
} as const;
export type UserRole = typeof UserRole[keyof typeof UserRole];
// type UserRole = 'admin' | 'editor' | 'viewer'

// only-uses-admin.ts — Editor and Viewer can tree-shake out
import { UserRole } from './roles';
const isAdmin = (r: UserRole) => r === UserRole.Admin;
```

The runtime emission is still an object, but it's a plain JS literal with no reverse-mapping; bundlers handle it the same as any other constant.

**The `ValueOf` helper for the derived type:**

```typescript
// utils/types.ts
export type ValueOf<T> = T[keyof T];

// roles.ts
export const UserRole = {
  Admin:  'admin',
  Editor: 'editor',
  Viewer: 'viewer',
} as const;
export type UserRole = ValueOf<typeof UserRole>;
```

**Three more reasons `as const` wins:**

1. **Iterable in plain JS:** `Object.values(UserRole).map(...)` works directly; you don't need `Object.values(UserRole).filter(v => typeof v === 'string')` like you do for numeric enums.
2. **Real string-literal union type:** `UserRole` is `'admin' | 'editor' | 'viewer'` — narrower than the structural `string` type a string enum produces. The compiler catches `if (role === 'admni')` typos.
3. **No `--isolatedModules` quirks:** TypeScript `const enum` plays badly with Babel-only pipelines and isolated transpilation. `as const` is universally compatible.

**Where `enum` may still earn its place:**

- **Numeric flag bitsets** (`enum Flags { A = 1, B = 2, C = 4 }`) — plain objects work, but the enum syntax is slightly nicer.
- **Code-generated types** from a tool that emits `enum` (some OpenAPI generators) — match the generator's convention rather than fight it.
- **Existing codebases on `enum`** — don't refactor for the sake of it. Apply this rule to new code.

**Reinforcing ESLint rule:**

```js
'no-restricted-syntax': [
  'warn',
  {
    selector: 'TSEnumDeclaration[const=false]',
    message: 'Prefer `as const` objects with derived types over `enum`. See rules/ts-const-objects-over-enums.md.',
  },
],
```

**Wow factor:** in client code, this rule alone can drop the bundle by 5–20 KB on enum-heavy codebases. The user feels it without knowing why.

**Pair with `ts-const-objects-over-enums.md`** (the type-system rule) — they cover the same pattern from different angles.
