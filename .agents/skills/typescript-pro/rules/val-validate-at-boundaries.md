---
title: Validate every request at the boundary
impact: CRITICAL
impactDescription: Skipping validation on a single endpoint is enough to cause data corruption that takes weeks to trace.
domain: backend
tags: validation, zod, http, middleware, boundaries
---

## Validate every request at the boundary

Every HTTP handler, server action, queue consumer, and webhook receiver is a public endpoint to attackers and to drunk-Friday-night-developers. They all need the same discipline: validate input with a schema *before* it reaches business logic.

**Incorrect (the "it's an internal API" trap):**

```typescript
app.post('/orders', async (req, res) => {
  const { userId, items, total } = req.body;            // unknown shape
  const order = await orderService.create(userId, items, total); // crash later
  res.json(order);
});
```

**Correct (one validator middleware, one schema per route):**

```typescript
// utils/validate.ts
import { z, ZodSchema } from 'zod';
import type { Request, Response, NextFunction } from 'express';

export const validateBody = <T>(schema: ZodSchema<T>) =>
  (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        error: 'VALIDATION_FAILED',
        issues: result.error.flatten().fieldErrors,
      });
    }
    req.body = result.data;
    next();
  };
```

Generic siblings: `validateQuery`, `validateParams`, `validateHeaders`. Same shape, different `req.*` source.

```typescript
const CreateOrderSchema = z.object({
  userId: z.string().uuid().brand<'UserId'>(),
  items:  z.array(OrderItemSchema).min(1),
});

app.post(
  '/orders',
  validateBody(CreateOrderSchema),
  async (req, res) => {
    // req.body is fully typed and validated here
    const order = await orderService.create(req.body);
    res.status(201).json(order);
  },
);
```

For Fastify: schema lives in route options. For Hono: `zValidator('json', schema)`. For Next.js server actions: see `fe-server-action-validation.md` and `references/nextjs-server-actions-typing.md`. The pattern is identical; the wiring differs.

**Boundary inventory** — every one of these gets a schema:
- Request body, query, params, important headers (auth tokens, request IDs).
- Server action / RPC arguments.
- Queue / pub-sub payloads.
- Webhook bodies (and verify their signatures separately).
- File uploads (size, mime, content).
- WebSocket messages.

**Errors are first-class output, not exceptions.** Return `400` with structured issues so frontends can surface field-level errors. Don't dump raw Zod messages to end users — translate at the API layer.
