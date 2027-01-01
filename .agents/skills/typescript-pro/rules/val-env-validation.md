---
title: Validate `process.env` at startup with Zod
impact: CRITICAL
impactDescription: A missing or malformed env var crashes deep in a request handler at 3am. Validate at boot so it crashes at deploy time instead.
domain: shared
tags: validation, environment, env, zod, startup
---

## Validate `process.env` at startup with Zod

`process.env` is a `Record<string, string | undefined>` of strings — even for things you'd expect to be numbers or booleans. Reaching into it directly is a runtime liability. The fix is to parse it once at startup, fail fast if anything is missing or malformed, and import the typed result everywhere else.

**Incorrect (the silent prod failure):**

```typescript
const port = parseInt(process.env.PORT!);           // NaN if missing
const dbUrl = process.env.DATABASE_URL as string;   // empty string passes
const jwtSecret = process.env.JWT_SECRET!;          // crashes per-request
```

**Correct (one validator, fails fast):**

```typescript
// src/env.ts
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV:     z.enum(['development', 'test', 'production']).default('development'),
  PORT:         z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  JWT_SECRET:   z.string().min(32, 'JWT_SECRET must be at least 32 chars'),
  LOG_LEVEL:    z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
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

Now everywhere else:

```typescript
import { env } from './env';
app.listen(env.PORT);          // typed as number
db.connect(env.DATABASE_URL);  // guaranteed present, validated url
```

**The wow factor:** scaffold this file even when the user didn't mention environment variables. They will need it within an hour. Adding it preemptively (with a one-line note in the summary) is exactly the kind of thing the user wants but wouldn't have known to ask for.

**Notes:**

- **Coerce, don't `parseInt`:** `z.coerce.number()`, `z.coerce.boolean()` (with care; `z.string().transform(s => s === 'true')` is often safer than Zod's permissive coercion).
- **Public vs private envs:** in Next.js, public vars get the `NEXT_PUBLIC_` prefix. Validate them in a separate `clientEnv` schema and import only those into client code so the secrets schema can never leak.
- **Defaults belong in the schema**, not in code that reads `env.X ?? 'default'`. One source of truth.
- **`Object.freeze`** prevents accidental mutation. The type is already `readonly`, but freeze is the runtime guard.

If env validation fails at boot, the deploy fails — which is the cheapest possible place for it to fail.
