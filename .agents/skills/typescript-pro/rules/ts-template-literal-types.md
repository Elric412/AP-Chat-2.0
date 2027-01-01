---
title: Use template literal types for structured strings
impact: MEDIUM
impactDescription: Routes, event names, and key prefixes are strings with rules — encode the rules in the type.
domain: shared
tags: type-safety, template-literal, routes, events
---

## Use template literal types for structured strings

Strings that follow a pattern — `/api/v1/users/:id`, `onClick`, `cache:user:42`, `2026-05-07` — should not be typed as plain `string`. Template literal types let you express the pattern at the type level so typos fail at compile time.

**Incorrect (a string is a string):**

```typescript
type RouteHandler = (path: string, fn: Handler) => void;
router.add('/api/v1/users/:id', getUser);
router.add('/api/v1/uses/:id',  getUser); // typo. Compiler doesn't notice.
```

**Correct (the type knows the shape):**

```typescript
type ApiRoute = `/api/v${1 | 2}/${'users' | 'orders' | 'invoices'}/${string}`;

function add(path: ApiRoute, fn: Handler) { /* ... */ }
add('/api/v1/users/:id',  getUser); // ok
add('/api/v1/uses/:id',  getUser);  // ❌ does not match ApiRoute
add('/api/v3/users/:id',  getUser); // ❌ v3 isn't allowed
```

**Extracting params from a route pattern:**

```typescript
type ParamsOf<T extends string> =
  T extends `${string}:${infer P}/${infer Rest}` ? P | ParamsOf<`/${Rest}`> :
  T extends `${string}:${infer P}`               ? P :
  never;

type UserPostParams = ParamsOf<'/users/:userId/posts/:postId'>;
// 'userId' | 'postId'
```

Combine with discriminated route tables to drive type-safe URL builders and OpenAPI generation directly from your code.

**Other high-leverage uses:**

- Event handler prop names: `` `on${Capitalize<EventName>}` `` → `'onClick' | 'onSubmit'`.
- Cache key prefixes: `` `user:${UserId}:profile` ``.
- CSS variable names with theme constraints.
- I18n key paths derived from translation tables.

**When NOT to use:**

- Truly free-form text.
- When the pattern complexity exceeds what fits on a screen — at some point a runtime check is cleaner than a type that takes 20 minutes to read. Use Zod's `.regex()` plus `z.infer` for those cases.
