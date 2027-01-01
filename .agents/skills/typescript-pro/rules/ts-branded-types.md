---
title: Brand domain identifiers
impact: HIGH
impactDescription: Structural typing means a `UserId` and a `PostId` are both `string` — and freely interchangeable until production.
domain: shared
tags: type-safety, branding, nominal-typing, identifiers
---

## Brand domain identifiers

TypeScript's structural typing happily lets you pass a `PostId` where a `UserId` was expected — they're both `string`, after all. That cross-talk is one of the most common causes of "obvious" bugs that ship to production. **Branded types** add a phantom marker that exists only at compile time, restoring nominal-typing safety with zero runtime cost.

**Incorrect (a single bug away from a data leak):**

```typescript
function getUser(id: string) { /* ... */ }
function getPost(id: string) { /* ... */ }

const postId = post.id;
const user = await getUser(postId); // typechecks. Wrong user. No warning.
```

**Correct (brand at the validation boundary, then enforce everywhere):**

```typescript
// src/ids.ts
declare const brand: unique symbol;
type Brand<T, B> = T & { readonly [brand]: B };

export type UserId = Brand<string, 'UserId'>;
export type PostId = Brand<string, 'PostId'>;

// Constructors validate the format and brand
import { z } from 'zod';
const UserIdSchema = z.string().uuid().brand<'UserId'>();
const PostIdSchema = z.string().uuid().brand<'PostId'>();

export const UserId = (raw: unknown): UserId => UserIdSchema.parse(raw);
export const PostId = (raw: unknown): PostId => PostIdSchema.parse(raw);
```

Now:

```typescript
function getUser(id: UserId) { /* ... */ }
const postId: PostId = PostId(post.id);
getUser(postId); // ❌ Type error: 'PostId' is not assignable to 'UserId'
```

**Where to brand:**

- Every domain identifier (`UserId`, `OrderId`, `OrgId`, `InvoiceId`).
- Specialized strings: `Email`, `Url`, `IsoDate`, `Slug`, `JwtToken`.
- Specialized numbers: `Cents`, `Milliseconds`, `Percent01`.

**The discipline:**

- IDs *enter* the type system only through their constructor (which validates).
- Inside the system, IDs flow as branded types — they cannot be confused.
- IDs *leave* the type system as plain strings (JSON serialization is automatic; the brand is a phantom).

Zod's `.brand<'Tag'>()` makes this nearly free. Use it.
