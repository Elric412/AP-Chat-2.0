# Zod Recipes

Schema-first patterns the model should reach for by default. Every snippet is a working pattern — not pseudo-code.

---

## 1. Branded ID schemas

```ts
import { z } from 'zod';

export const UserIdSchema  = z.string().uuid().brand<'UserId'>();
export const OrderIdSchema = z.string().uuid().brand<'OrderId'>();
export const EmailSchema   = z.string().email().brand<'Email'>();
export const SlugSchema    = z.string().regex(/^[a-z0-9-]+$/).brand<'Slug'>();

export type UserId  = z.infer<typeof UserIdSchema>;
export type OrderId = z.infer<typeof OrderIdSchema>;
export type Email   = z.infer<typeof EmailSchema>;
export type Slug    = z.infer<typeof SlugSchema>;
```

Use these everywhere — function signatures, repository methods, API contracts. A `UserId` cannot be passed where an `OrderId` is expected; the brand prevents the mistake at compile time.

---

## 2. Environment validation

```ts
// src/env.ts
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV:     z.enum(['development', 'test', 'production']).default('development'),
  PORT:         z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL:    z.string().url().optional(),
  JWT_SECRET:   z.string().min(32, 'must be ≥32 chars'),
  LOG_LEVEL:    z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  // Feature flags as a comma-separated list, transformed to a Set for O(1) lookups
  ENABLED_FEATURES: z.string()
    .default('')
    .transform(s => new Set(s.split(',').filter(Boolean))),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = Object.freeze(parsed.data);
export type Env = typeof env;
```

For Next.js, split into `serverEnv` (server-only) and `clientEnv` (`NEXT_PUBLIC_*`) so the secrets schema cannot leak.

---

## 3. Request body / query / params validators

```ts
// validators/middleware.ts
import { z, type ZodSchema } from 'zod';
import type { Request, Response, NextFunction } from 'express';

const factory =
  (source: 'body' | 'query' | 'params') =>
  <T>(schema: ZodSchema<T>) =>
  (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      return res.status(400).json({
        error: 'VALIDATION_FAILED',
        source,
        issues: result.error.flatten().fieldErrors,
      });
    }
    (req as any)[source] = result.data;
    next();
  };

export const validateBody   = factory('body');
export const validateQuery  = factory('query');
export const validateParams = factory('params');
```

Usage:

```ts
const CreateOrderSchema = z.object({
  userId: UserIdSchema,
  items:  z.array(OrderItemSchema).min(1),
});

app.post('/orders', validateBody(CreateOrderSchema), async (req, res) => {
  // req.body is z.infer<typeof CreateOrderSchema>
  res.status(201).json(await orderService.create(req.body));
});
```

---

## 4. Composable DTO patterns

```ts
const UserBaseSchema = z.object({
  email: EmailSchema,
  name:  z.string().min(1).max(100),
  role:  z.enum(['admin', 'user', 'guest']).default('user'),
});

// Create — server fills id and timestamps
export const CreateUserSchema = UserBaseSchema;
export type  CreateUser       = z.infer<typeof CreateUserSchema>;

// Read — full entity with server-side fields
export const UserSchema = UserBaseSchema.extend({
  id:        UserIdSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type  User       = z.infer<typeof UserSchema>;

// Update — patch DTO, all fields optional
export const UpdateUserSchema = UserBaseSchema.partial();
export type  UpdateUser       = z.infer<typeof UpdateUserSchema>;

// Public — strip sensitive/internal fields before returning
export const PublicUserSchema = UserSchema.omit({ /* nothing sensitive yet */ });
```

Schema composition (`extend`, `partial`, `omit`, `pick`, `merge`) is your refactor superpower. Add a field once, every derivative DTO updates automatically.

---

## 5. Discriminated-union schemas

```ts
const OrderStatusSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pending') }),
  z.object({ kind: z.literal('approved'),  approvedAt: z.string().datetime() }),
  z.object({ kind: z.literal('rejected'),  reason:     z.string() }),
  z.object({ kind: z.literal('cancelled'), cancelledBy: UserIdSchema, reason: z.string() }),
]);

type OrderStatus = z.infer<typeof OrderStatusSchema>;
```

`z.discriminatedUnion` (not just `z.union`) gives Zod the literal tag to short-circuit on, producing better errors and better-narrowed types.

---

## 6. Refinements & transforms (validate AND normalize)

```ts
const RegisterSchema = z.object({
  email:    EmailSchema,
  password: z.string().min(12),
  confirm:  z.string(),
}).refine(d => d.password === d.confirm, {
  message: 'Passwords must match',
  path:    ['confirm'],   // attaches the error to the confirm field
});

const TrimmedString = z.string().trim().min(1);
const NormalizedEmail = z.string().email().transform(s => s.trim().toLowerCase());
const SortedTags = z.array(z.string()).transform(arr => [...arr].sort());

const PaginationSchema = z.object({
  cursor: z.string().optional(),
  limit:  z.coerce.number().int().positive().max(100).default(25),
});
```

Transforms run *after* validation. The output type reflects the post-transform shape.

---

## 7. Async refinements (e.g. uniqueness)

```ts
const SignupSchema = z.object({
  email: EmailSchema.refine(
    async (email) => !(await db.users.exists({ email })),
    { message: 'Email already taken' },
  ),
  password: z.string().min(12),
});

// async parse:
const result = await SignupSchema.safeParseAsync(req.body);
```

Use sparingly — every async refinement is a DB roundtrip. Prefer `safeParseAsync` only for the boundary; pure validation should be sync.

---

## 8. Form-data & query-string coercion

URL `searchParams`, `FormData`, and HTML form values are all strings. Use `z.coerce.*` and friends:

```ts
const QuerySchema = z.object({
  page:     z.coerce.number().int().positive().default(1),
  active:   z.string().transform(s => s === 'true').default('false'),
  tags:     z.preprocess(
              v => Array.isArray(v) ? v : v ? [v] : [],
              z.array(z.string())
            ),
});

QuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));
```

For `FormData`:

```ts
const fd = new FormData(formEl);
const obj = Object.fromEntries(fd.entries());
const parsed = MyFormSchema.safeParse(obj);
```

---

## 9. Versioned localStorage schemas

```ts
const PrefsV1 = z.object({
  v: z.literal(1),
  theme: z.enum(['light', 'dark']),
});
const PrefsV2 = z.object({
  v: z.literal(2),
  theme: z.enum(['light', 'dark', 'system']),
  density: z.enum(['cozy', 'compact']).default('cozy'),
});
const PrefsAny = z.discriminatedUnion('v', [PrefsV1, PrefsV2]);

const migrate = (raw: z.infer<typeof PrefsAny>): z.infer<typeof PrefsV2> => {
  switch (raw.v) {
    case 1: return { v: 2, theme: raw.theme === 'dark' ? 'dark' : 'light', density: 'cozy' };
    case 2: return raw;
    default: return assertNever(raw);
  }
};

const loadPrefs = () => {
  const raw = localStorage.getItem('prefs');
  if (!raw) return { v: 2 as const, theme: 'system' as const, density: 'cozy' as const };
  const parsed = PrefsAny.safeParse(JSON.parse(raw));
  if (!parsed.success) return /* default */;
  return migrate(parsed.data);
};
```

Schema-versioned localStorage survives deploys without breaking returning users.

---

## 10. Error-shape helper

Translate Zod issues into a consistent API error body:

```ts
import type { ZodError } from 'zod';

export const formatZodError = (err: ZodError) => ({
  error: 'VALIDATION_FAILED' as const,
  message: 'One or more fields failed validation',
  fields: err.flatten().fieldErrors,         // { email: ['must be a valid email'] }
});
```

Standardize this across every endpoint so frontends can render field-level errors uniformly.
