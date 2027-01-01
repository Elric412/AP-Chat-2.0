---
title: Define one Zod schema; derive the type from it
impact: CRITICAL
impactDescription: Separate validators and types drift apart. A single schema as source of truth eliminates that whole class of bug.
domain: shared
tags: validation, zod, schema-first, single-source-of-truth
---

## Define one Zod schema; derive the type from it

When the type and the validator are written separately, they will drift. The fix is to write the schema once and derive the type from it via `z.infer`. The schema is the truth; the type is its shadow.

**Incorrect (two truths, slowly diverging):**

```typescript
interface User {
  id: string;
  email: string;
  age: number;
}

const userValidator = (raw: unknown): User => {
  // hand-rolled checks that don't match User
};
```

A month later someone adds `role` to `User`. The validator still passes records without `role`. Production receives unvalidated data through a function with a green type.

**Correct (schema first, type second):**

```typescript
import { z } from 'zod';

export const UserSchema = z.object({
  id:    z.string().uuid().brand<'UserId'>(),
  email: z.string().email(),
  age:   z.number().int().nonnegative(),
  role:  z.enum(['admin', 'editor', 'viewer']),
});

export type User = z.infer<typeof UserSchema>;
```

`User` literally cannot drift from `UserSchema` — TypeScript computes one from the other.

**Patterns that stack on top:**

- **Partial / patch types:** `const UserPatchSchema = UserSchema.partial();` → `type UserPatch = z.infer<typeof UserPatchSchema>` for `PATCH` endpoints.
- **Pick / omit:** `UserSchema.pick({ email: true })` for narrow request DTOs.
- **Transforms:** `z.string().transform(s => s.trim().toLowerCase())` validates *and* normalizes — the inferred type reflects the post-transform shape.
- **Refinements:** `.refine(x => x.password === x.confirm, 'mismatch')` for cross-field rules.
- **Compose:** `RegisterSchema = UserSchema.omit({id: true}).extend({ password: z.string().min(12) })`.

**Apply this everywhere data crosses a boundary:**

- HTTP request bodies, queries, params (`val-validate-at-boundaries.md`)
- Environment variables (`val-env-validation.md`)
- localStorage/sessionStorage reads
- Form inputs (`fe-zod-rhf-forms.md`)
- Third-party API responses
- Database raw-query results

**The mantra:** never write a type whose shape isn't enforced by something at runtime. Either it has a Zod schema, or it's an internal type derived from one that does.
